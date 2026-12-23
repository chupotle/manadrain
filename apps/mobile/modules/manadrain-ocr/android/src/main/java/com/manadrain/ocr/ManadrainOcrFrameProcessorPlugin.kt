package com.manadrain.ocr

import android.graphics.Bitmap
import android.graphics.ImageFormat
import android.media.Image
import androidx.annotation.Keep
import com.facebook.proguard.annotations.DoNotStrip
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import com.mrousavy.camera.core.types.Orientation
import com.mrousavy.camera.frameprocessors.Frame
import com.mrousavy.camera.frameprocessors.FrameProcessorPlugin
import com.mrousavy.camera.frameprocessors.VisionCameraProxy
import java.nio.ByteBuffer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max

/**
 * Thin non-blocking native VisionCamera v4 Frame Processor Plugin (`"scanCardRois"`).
 *
 * Full-frame, off-center & partial-card OCR architecture:
 *
 * Stage 0 (native Y-plane, `<0.5 ms` on camera thread):
 * - Measures `meanLuma`, `glareRatio` (`luma >= 250`), an exposure-immune z-scored 8x8
 *   `lumaSignature`, and 4x4 top-quartile tile `sharpness` across the full frame (`0.05..0.95`).
 * - Top-3-tile Laplacian variance ensures a sharp card in ANY corner or partially in frame
 *   passes sharpness even when 70%+ of the frame is a smooth white chute/desk background!
 * - Tracks native motion (`1 - Pearson`) and `motionWakeRetriesRemaining` (3 steady retries)
 *   for zero-tap stack scanning without getting stuck on 1 blurry settling frame.
 *
 * Stage 1 (100% non-blocking async ML Kit on background executor — ZERO `Tasks.await`):
 * - Fresh card scan (`!collectorOnlyPass`):
 *   - Fast Title-First Pass: crops the upper title band (`x = 0..1, y = 0.0..0.60`,
 *     `maxTargetWidth = 640`, normal polarity, 3x3 local-band contrast stretch) and runs a SINGLE
 *     ML Kit OCR pass to commit the card to the HUD immediately with full 640px crispness!
 *   - Smart Fallback: if the fast upper-half pass returns no plausible title line (no line with
 *     at least 3 `[A-Za-z]` letters — e.g. dark-on-dark extended-art title like `Warleader's Call`,
 *     1–2 char noise hit, or card sitting in the bottom half of the frame), runs inverted upper-half
 *     + lower-half (`y = 0.48..1.0`) passes in the same worker cycle before publishing `completedOcr`.
 * - Collector-Strip Refine Pass (`isLatched && pendingRefine` while card is steady):
 *   - Runs ONLY the high-res bottom-left dark-inverted collector crop (`x = 0..0.85, y = 0.55..1.0`,
 *     `maxTargetWidth = 640`, ALWAYS inverted `255 - v` + up to 2x bilinear upscale) to silently
 *     refine exact printing/set in place without delaying the initial scan.
 */
@DoNotStrip
@Keep
class ManadrainOcrFrameProcessorPlugin(
  @Suppress("UNUSED_PARAMETER") proxy: VisionCameraProxy,
  @Suppress("UNUSED_PARAMETER") options: Map<String, Any>?
) : FrameProcessorPlugin() {

  companion object {
    private const val LATCH_MOTION_SPIKE_THRESHOLD = 0.055
    private const val LATCH_SETTLED_MOTION_THRESHOLD = 0.045
    private const val MOTION_WAKE_RETRY_PASSES = 3
    private const val FAST_TITLE_MAX_WIDTH = 640

    private val FULL_FRAME_STATS_RECT = NormalizedRect(0.05, 0.05, 0.90, 0.90)
    private val FAST_TITLE_OCR_RECT = NormalizedRect(0.0, 0.0, 1.0, 0.60)
    private val LOWER_FALLBACK_OCR_RECT = NormalizedRect(0.0, 0.48, 1.0, 0.52)
  }

  private val recognizer: TextRecognizer =
    TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)

  private val ocrExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainOcrPost").apply { isDaemon = true }
  }

  private val ocrInFlight = AtomicBoolean(false)
  private val ocrGeneration = AtomicInteger(0)
  private val lastIdleHeartbeatNs = AtomicLong(0L)
  private val forceWideNextOcr = AtomicBoolean(false)
  private val completedOcr = AtomicReference<CompletedOcrPayload?>(null)

  @Volatile
  private var prevLumaSignature: List<Double>? = null

  @Volatile
  private var prevIsLatched: Boolean = false

  @Volatile
  private var prevLatchedSignature: List<Double>? = null

  @Volatile
  private var motionWakeRetriesRemaining: Int = 0


  private data class CompletedOcrPayload(
    val titleText: String,
    val bottomText: String,
    val titleConfidence: Double,
    val bottomConfidence: Double,
    val candidateLines: List<String>,
    val stats: YPlaneStats,
    val ocrDurationMs: Double,
    val artHashDebug: ArtHashDebugInfo? = null
  )

  private fun publishCompletedOcr(expectedGen: Int, payload: CompletedOcrPayload) {
    if (ocrGeneration.get() == expectedGen) {
      completedOcr.set(payload)
    }
  }

  override fun callback(frame: Frame, params: Map<String, Any>?): Any? {
    val startNs = System.nanoTime()
    return try {
      processFrameSafely(frame, params, startNs)
    } catch (_: Throwable) {
      // Never allow an uncaught exception (e.g. IllegalStateException: Image is already closed
      // during CameraX unbind/rebind when switching rear lenses) to cross JNI and crash the app.
      emptyResult(startNs, ocrSkipped = true)
    }
  }

  private fun processFrameSafely(
    frame: Frame,
    params: Map<String, Any>?,
    startNs: Long
  ): Map<String, Any>? {
    // 1. Immediately deliver any completed background ML Kit OCR pass (<0.1 ms)
    val ready = completedOcr.getAndSet(null)
    if (ready != null) {
      return buildResultMap(
        titleText = ready.titleText,
        bottomText = ready.bottomText,
        titleConfidence = ready.titleConfidence,
        bottomConfidence = ready.bottomConfidence,
        candidateLines = ready.candidateLines,
        stats = ready.stats,
        ocrSkipped = false,
        asyncResult = true,
        startNs = startNs,
        ocrDurationMs = ready.ocrDurationMs,
        artHashDebug = ready.artHashDebug
      )
    }

    val mediaImage: Image = try {
      frame.image
    } catch (_: Throwable) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    val imageFormat: Int
    val planes: Array<Image.Plane>
    val srcWidth: Int
    val srcHeight: Int
    try {
      imageFormat = mediaImage.format
      planes = mediaImage.planes
      srcWidth = mediaImage.width
      srcHeight = mediaImage.height
    } catch (_: Throwable) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    if (
      imageFormat != ImageFormat.YUV_420_888 ||
      planes.isEmpty() ||
      srcWidth < 16 ||
      srcHeight < 16
    ) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    val yPlane = planes[0]
    val yBuffer: ByteBuffer
    val rowStride: Int
    val pixelStride: Int
    try {
      yBuffer = yPlane.buffer
      rowStride = yPlane.rowStride
      pixelStride = yPlane.pixelStride
    } catch (_: Throwable) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    if (rowStride <= 0 || pixelStride <= 0 || yBuffer.limit() <= 0) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    val rotationDegrees = try {
      when (frame.orientation) {
        Orientation.PORTRAIT -> 0
        Orientation.LANDSCAPE_RIGHT -> 90
        Orientation.PORTRAIT_UPSIDE_DOWN -> 180
        Orientation.LANDSCAPE_LEFT -> 270
      }
    } catch (_: Throwable) {
      0
    }

    val uprightWidth = if (rotationDegrees == 90 || rotationDegrees == 270) srcHeight else srcWidth
    val uprightHeight = if (rotationDegrees == 90 || rotationDegrees == 270) srcWidth else srcHeight
    if (uprightWidth < 16 || uprightHeight < 16) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    val minSharpness = readDouble(params, "minSharpness", 10.0)
    val maxGlareRatio = readDouble(params, "maxGlareRatio", 0.45)
    val minMeanLuma = readDouble(params, "minMeanLuma", 12.0)
    val maxMotionDelta = readDouble(params, "maxMotionDelta", 0.11)
    val runOcr = readBoolean(params, "runOcr", true)
    val skipOcrIfGated = readBoolean(params, "skipOcrIfGated", true)
    val enhanceContrast = readBoolean(params, "enhanceContrast", true)
    val isLatched = readBoolean(params, "isLatched", false)
    val wakeOcrDelta = readDouble(params, "wakeOcrDelta", 0.07)
    val pendingRefine = readBoolean(params, "pendingRefine", false)
    val forceWakeOcr = readBoolean(params, "forceWakeOcr", false)
    val latchedSignature =
      YuvFrameImageOps.parseDoubleCsv(params, "latchedSignatureCsv") ?: YuvFrameImageOps.readDoubleList(params, "latchedSignature")

    // 2. Stage 0: Full-frame (`0.05..0.95`) Y-plane stats with 4x4 top-quartile tile sharpness
    val stats = YuvFrameImageOps.computeYPlaneStats(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      statsRect = FULL_FRAME_STATS_RECT,
    )

    val motionDelta = YuvFrameImageOps.computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if (stats.lumaSignature.isNotEmpty()) {
      prevLumaSignature = stats.lumaSignature
    }

    // Track zero-tap stack-scanning wake state (`motionWakeRetriesRemaining = 3`)
    val latchedChanged =
      (isLatched != prevIsLatched) ||
        (isLatched && YuvFrameImageOps.signaturesDiffer(prevLatchedSignature, latchedSignature))
    if (!isLatched || latchedChanged) {
      motionWakeRetriesRemaining = 0
    }
    prevIsLatched = isLatched
    prevLatchedSignature = if (isLatched && latchedSignature != null) latchedSignature else null

    if (isLatched && motionDelta >= LATCH_MOTION_SPIKE_THRESHOLD) {
      motionWakeRetriesRemaining = MOTION_WAKE_RETRY_PASSES
    }

    val wakeFromMotionSettled =
      isLatched && motionWakeRetriesRemaining > 0 && motionDelta < LATCH_SETTLED_MOTION_THRESHOLD
    val wakeFromSigDelta =
      isLatched &&
        latchedSignature != null &&
        latchedSignature.isNotEmpty() &&
        stats.lumaSignature.isNotEmpty() &&
        YuvFrameImageOps.computeSignatureDelta(latchedSignature, stats.lumaSignature) >= wakeOcrDelta

    val latchedIdle =
      isLatched && !pendingRefine && !forceWakeOcr && !wakeFromMotionSettled && !wakeFromSigDelta

    val gatesPass =
      !skipOcrIfGated ||
        (motionDelta <= maxMotionDelta &&
          stats.meanLuma >= minMeanLuma &&
          stats.sharpness >= minSharpness &&
          stats.glareRatio <= maxGlareRatio)

    val collectorOnlyPass =
      pendingRefine && !wakeFromMotionSettled && !wakeFromSigDelta

    // 2.5 Stage 0.5: Sub-ms Progressive MIH 256-bit YCbCr perceptual matcher
    // Runs on EVERY gated frame regardless of `ocrInFlight` so the fast visual path is never
    // throttled by slower ML Kit OCR passes!
    var frameArtHashDebug: ArtHashDebugInfo? = null
    if (
      ArtHashIndex.isLoaded() &&
      runOcr &&
      !latchedIdle &&
      gatesPass &&
      !collectorOnlyPass &&
      planes.size >= 3
    ) {
      val artMatch = try {
        val uPlane = planes[1]
        val vPlane = planes[2]
        ArtHashIndex.computeAndMatchFromYuvPlanes(
          yBuffer = yBuffer,
          yRowStride = rowStride,
          yPixelStride = pixelStride,
          uBuffer = uPlane.buffer,
          uRowStride = uPlane.rowStride,
          uPixelStride = uPlane.pixelStride,
          vBuffer = vPlane.buffer,
          vRowStride = vPlane.rowStride,
          vPixelStride = vPlane.pixelStride,
          srcWidth = srcWidth,
          srcHeight = srcHeight,
          rotationDegrees = rotationDegrees,
          uprightWidth = uprightWidth,
          uprightHeight = uprightHeight
        )
      } catch (_: Throwable) {
        null
      }

      frameArtHashDebug = ArtHashIndex.getLastDebugInfo()
      if (artMatch != null) {
        // Bump generation and discard any stale in-flight OCR pass
        ocrGeneration.incrementAndGet()
        completedOcr.set(null)
        if (wakeFromMotionSettled && motionWakeRetriesRemaining > 0) {
          motionWakeRetriesRemaining -= 1
        }
        return buildResultMap(
          titleText = "",
          bottomText = "",
          titleConfidence = 0.0,
          bottomConfidence = 0.0,
          candidateLines = emptyList(),
          stats = stats,
          ocrSkipped = false,
          asyncResult = false,
          startNs = startNs,
          artMatch = artMatch,
          artHashDebug = frameArtHashDebug
        )
      }
    }

    // 3. Launch non-blocking async decoupled ML Kit OCR:
    //    - Collector-Only Refine Pass when latched + pendingRefine + steady (skips title pass!)
    //    - Fast Title-First Pass (640px upper 60%) otherwise, with smart fallback on no plausible title line
    if (runOcr && !latchedIdle && gatesPass && !ocrInFlight.get()) {
      if (ocrInFlight.compareAndSet(false, true)) {
        val ocrStartNs = System.nanoTime()
        val capturedOcrGen = ocrGeneration.get()
        if (wakeFromMotionSettled && motionWakeRetriesRemaining > 0) {
          motionWakeRetriesRemaining -= 1
        }

        if (collectorOnlyPass) {
          var collectorBitmap: Bitmap? = null
          var collectorNormalBitmap: Bitmap? = null
          var launchedAsync = false
          try {
            val detectedBounds = ArtHashIndex.detectCardBounds(
              yBuffer = yBuffer,
              srcWidth = srcWidth,
              srcHeight = srcHeight,
              yRowStride = rowStride,
              yPixelStride = pixelStride,
              rotationDegrees = rotationDegrees,
              uprightWidth = uprightWidth,
              uprightHeight = uprightHeight
            )
            val detectedCardRect = if (detectedBounds != null && !detectedBounds.isLandscape) {
              detectedBounds.rect
            } else {
              null
            }
            val collectorRoi = YuvFrameImageOps.resolveCollectorRoi(detectedCardRect, uprightWidth, uprightHeight)

            collectorBitmap = YuvFrameImageOps.cropUprightGrayscaleBitmap(
              yBuffer = yBuffer,
              srcWidth = srcWidth,
              srcHeight = srcHeight,
              rowStride = rowStride,
              pixelStride = pixelStride,
              rotationDegrees = rotationDegrees,
              uprightWidth = uprightWidth,
              uprightHeight = uprightHeight,
              roi = collectorRoi,
              maxTargetWidth = 640,
              enhanceContrast = enhanceContrast,
              forceInvert = true,
              upscaleIfNarrow = true,
              bandRows = 2,
              bandCols = 2
            )

            // Normal-polarity fallback crop prepared while mediaImage is open; only sent to ML Kit
            // if the inverted pass returns no usable collector lines.
            collectorNormalBitmap = YuvFrameImageOps.cropUprightGrayscaleBitmap(
              yBuffer = yBuffer,
              srcWidth = srcWidth,
              srcHeight = srcHeight,
              rowStride = rowStride,
              pixelStride = pixelStride,
              rotationDegrees = rotationDegrees,
              uprightWidth = uprightWidth,
              uprightHeight = uprightHeight,
              roi = collectorRoi,
              maxTargetWidth = 640,
              enhanceContrast = enhanceContrast,
              forceInvert = false,
              upscaleIfNarrow = true,
              bandRows = 2,
              bandCols = 2
            )

            val cBmp = collectorBitmap
            if (cBmp != null && cBmp.width >= 8 && cBmp.height >= 8) {
              val capturedNormalBmp = collectorNormalBitmap
              val capturedStats = stats
              val collectorTask = recognizer.process(InputImage.fromBitmap(cBmp, 0))
              collectorTask.addOnCompleteListener(ocrExecutor) { completedTask ->
                var handedOffToNormalFallback = false
                try {
                  val linesB = OcrLineFilter.extractDetectedLines(completedTask, cBmp.width, cBmp.height)
                  val combinedCollector = OcrLineFilter.combineCollectorLines(
                    taskBLines = linesB,
                    taskBImgW = cBmp.width,
                    taskBImgH = cBmp.height,
                    taskACollectorLines = emptyList(),
                    taskACollectorConfidence = 0.0
                  )

                  if (
                    combinedCollector.text.isEmpty() &&
                    capturedNormalBmp != null &&
                    !capturedNormalBmp.isRecycled &&
                    capturedNormalBmp.width >= 8 &&
                    capturedNormalBmp.height >= 8
                  ) {
                    val normalTask = recognizer.process(InputImage.fromBitmap(capturedNormalBmp, 0))
                    normalTask.addOnCompleteListener(ocrExecutor) { completedNormalTask ->
                      try {
                        val normalLines = OcrLineFilter.extractDetectedLines(
                          completedNormalTask,
                          capturedNormalBmp.width,
                          capturedNormalBmp.height
                        )
                        val fallbackCollector = OcrLineFilter.combineCollectorLines(
                          taskBLines = normalLines,
                          taskBImgW = capturedNormalBmp.width,
                          taskBImgH = capturedNormalBmp.height,
                          taskACollectorLines = emptyList(),
                          taskACollectorConfidence = 0.0
                        )
                        val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                        publishCompletedOcr(capturedOcrGen,
                          CompletedOcrPayload(
                            titleText = "",
                            bottomText = fallbackCollector.text,
                            titleConfidence = 0.0,
                            bottomConfidence = fallbackCollector.confidence,
                            candidateLines = emptyList(),
                            stats = capturedStats,
                            ocrDurationMs = ocrDurationMs
                          )
                        )
                      } catch (_: Throwable) {
                        // Never allow background ML Kit exceptions to crash ocrExecutor
                      } finally {
                        if (!cBmp.isRecycled) cBmp.recycle()
                        if (!capturedNormalBmp.isRecycled) capturedNormalBmp.recycle()
                        ocrInFlight.set(false)
                      }
                    }
                    handedOffToNormalFallback = true
                  } else {
                    val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                    publishCompletedOcr(capturedOcrGen,
                      CompletedOcrPayload(
                        titleText = "",
                        bottomText = combinedCollector.text,
                        titleConfidence = 0.0,
                        bottomConfidence = combinedCollector.confidence,
                        candidateLines = emptyList(),
                        stats = capturedStats,
                        ocrDurationMs = ocrDurationMs
                      )
                    )
                  }
                } catch (_: Throwable) {
                  // Never allow background ML Kit exceptions to crash ocrExecutor
                } finally {
                  if (!handedOffToNormalFallback) {
                    if (!cBmp.isRecycled) cBmp.recycle()
                    if (capturedNormalBmp != null && !capturedNormalBmp.isRecycled) {
                      capturedNormalBmp.recycle()
                    }
                    ocrInFlight.set(false)
                  }
                }
              }
              launchedAsync = true
            }
          } catch (_: Throwable) {
            // Ensure ocrInFlight and bitmaps are always released below
          } finally {
            if (!launchedAsync) {
              if (collectorBitmap != null && !collectorBitmap.isRecycled) {
                collectorBitmap.recycle()
              }
              if (collectorNormalBitmap != null && !collectorNormalBitmap.isRecycled) {
                collectorNormalBitmap.recycle()
              }
              ocrInFlight.set(false)
            }
          }
        } else {
          val fastCardRect = if (!forceWideNextOcr.getAndSet(false)) frameArtHashDebug?.rect else null
          val fastTitleRoi = YuvFrameImageOps.resolveTitleRoi(fastCardRect, uprightWidth, uprightHeight)

          if (fastTitleRoi != null && fastCardRect != null) {
            // Ultra-fast Single-Pass Stitched Title + Collector OCR (~480x160px, zero rules text!):
            // Cuts ML Kit from ~420ms to ~50-80ms, eliminates 10MB ARGB_8888 GC pauses, and
            // returns BOTH title and collector strip in 1 pass (eliminating pendingPrintingHold!).
            var stitched: StitchedOcrBitmap? = null
            var launchedAsync = false
            try {
              val fastCollectorRoi = YuvFrameImageOps.resolveCollectorRoi(fastCardRect, uprightWidth, uprightHeight)
              stitched = YuvFrameImageOps.cropStitchedTitleAndCollectorBitmap(
                yBuffer = yBuffer,
                srcWidth = srcWidth,
                srcHeight = srcHeight,
                rowStride = rowStride,
                pixelStride = pixelStride,
                rotationDegrees = rotationDegrees,
                uprightWidth = uprightWidth,
                uprightHeight = uprightHeight,
                titleRoi = fastTitleRoi,
                collectorRoi = fastCollectorRoi,
                enhanceContrast = enhanceContrast
              )

              val s = stitched
              if (s != null && s.bitmap.width >= 8 && s.bitmap.height >= 8) {
                val capturedStats = stats
                val capturedArtHashDebug = frameArtHashDebug
                val stitchedTask = recognizer.process(InputImage.fromBitmap(s.bitmap, 0))
                stitchedTask.addOnCompleteListener(ocrExecutor) { completedTask ->
                  try {
                    val imgW = s.bitmap.width
                    val imgH = s.bitmap.height
                    val allLines = OcrLineFilter.extractDetectedLines(completedTask, imgW, imgH)
                    val splitY = s.titleHeight + (s.separatorHeight * 0.5)
                    val titleLines = ArrayList<DetectedLine>()
                    val collectorLines = ArrayList<DetectedLine>()
                    for (line in allLines) {
                      val centerY = (line.top + line.bottom) * 0.5
                      if (centerY < splitY) {
                        titleLines.add(line)
                      } else {
                        collectorLines.add(line)
                      }
                    }

                    val titleRes = OcrLineFilter.extractTitleFromLines(titleLines, imgW, s.titleHeight)
                    val collectorH = max(1, imgH - s.titleHeight - s.separatorHeight)
                    val collectorRes = OcrLineFilter.combineCollectorLines(
                      taskBLines = collectorLines,
                      taskBImgW = imgW,
                      taskBImgH = collectorH,
                      taskACollectorLines = emptyList(),
                      taskACollectorConfidence = 0.0
                    )

                    if (OcrLineFilter.hasPlausibleTitleLine(titleRes.candidateLines)) {
                      val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                      publishCompletedOcr(
                        capturedOcrGen,
                        CompletedOcrPayload(
                          titleText = titleRes.titleText,
                          bottomText = collectorRes.text,
                          titleConfidence = titleRes.titleConfidence,
                          bottomConfidence = collectorRes.confidence,
                          candidateLines = titleRes.candidateLines,
                          stats = capturedStats,
                          ocrDurationMs = ocrDurationMs,
                          artHashDebug = capturedArtHashDebug
                        )
                      )
                    } else {
                      // Tight stitched crop missed title (e.g. upside-down 180° card or off-bounds):
                      // fall back to wide upper-half + inverted/lower pass on the very next frame!
                      forceWideNextOcr.set(true)
                    }
                  } catch (_: Throwable) {
                    // Never allow background ML Kit exceptions to crash ocrExecutor
                  } finally {
                    if (!s.bitmap.isRecycled) s.bitmap.recycle()
                    ocrInFlight.set(false)
                  }
                }
                launchedAsync = true
              }
            } catch (_: Throwable) {
              // Ensure ocrInFlight and bitmap are always released below
            } finally {
              if (!launchedAsync) {
                if (stitched != null && !stitched.bitmap.isRecycled) {
                  stitched.bitmap.recycle()
                }
                ocrInFlight.set(false)
              }
            }
          } else {
            // Wide Title-First Pass fallback (dark playmats without bounds, or after stitched miss)
            var titleBitmap: Bitmap? = null
            var lowerFallbackBitmap: Bitmap? = null
            var launchedAsync = false

            try {
              titleBitmap = YuvFrameImageOps.cropUprightGrayscaleBitmap(
                yBuffer = yBuffer,
                srcWidth = srcWidth,
                srcHeight = srcHeight,
                rowStride = rowStride,
                pixelStride = pixelStride,
                rotationDegrees = rotationDegrees,
                uprightWidth = uprightWidth,
                uprightHeight = uprightHeight,
                roi = FAST_TITLE_OCR_RECT,
                maxTargetWidth = FAST_TITLE_MAX_WIDTH,
                enhanceContrast = enhanceContrast,
                forceInvert = false,
                upscaleIfNarrow = false,
                bandRows = 3,
                bandCols = 3
              )

            // Lightweight CPU crop prepared while mediaImage is open; NEVER sent to ML Kit
            // unless the fast upper-half pass returns no plausible title line!
            lowerFallbackBitmap = YuvFrameImageOps.cropUprightGrayscaleBitmap(
              yBuffer = yBuffer,
              srcWidth = srcWidth,
              srcHeight = srcHeight,
              rowStride = rowStride,
              pixelStride = pixelStride,
              rotationDegrees = rotationDegrees,
              uprightWidth = uprightWidth,
              uprightHeight = uprightHeight,
              roi = LOWER_FALLBACK_OCR_RECT,
              maxTargetWidth = FAST_TITLE_MAX_WIDTH,
              enhanceContrast = enhanceContrast,
              forceInvert = false,
              upscaleIfNarrow = false,
              bandRows = 3,
              bandCols = 3
            )

            val tBmp = titleBitmap
            if (tBmp != null && tBmp.width >= 8 && tBmp.height >= 8) {
              val capturedLowerBmp = lowerFallbackBitmap
              val capturedStats = stats
              val capturedEnhance = enhanceContrast
              val capturedArtHashDebug = frameArtHashDebug
              val titleTask = recognizer.process(InputImage.fromBitmap(tBmp, 0))

              titleTask.addOnCompleteListener(ocrExecutor) { completedTitleTask ->
                var handedOffToFallback = false
                try {
                  val titleW = tBmp.width
                  val titleH = tBmp.height
                  val linesTitle = OcrLineFilter.extractDetectedLines(completedTitleTask, titleW, titleH)
                  val titleRes = OcrLineFilter.extractTitleFromLines(linesTitle, titleW, titleH)
                  val collectorFromTitle = OcrLineFilter.extractTaskACollectorLines(linesTitle, titleW, titleH)

                  if (OcrLineFilter.hasPlausibleTitleLine(titleRes.candidateLines)) {
                    val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                    publishCompletedOcr(capturedOcrGen,
                      CompletedOcrPayload(
                        titleText = titleRes.titleText,
                        bottomText = collectorFromTitle.text,
                        titleConfidence = titleRes.titleConfidence,
                        bottomConfidence = collectorFromTitle.confidence,
                        candidateLines = titleRes.candidateLines,
                        stats = capturedStats,
                        ocrDurationMs = ocrDurationMs,
                        artHashDebug = capturedArtHashDebug
                      )
                    )
                  } else {
                    // Smart Fallback: when fast upper-half returns no plausible title line
                    // (no line with >= 3 [A-Za-z] letters: e.g. 1-2 char noise hit, dark-on-dark
                    // extended-art title, OR card positioned in bottom half of frame)
                    val invUpperBmp = if (!tBmp.isRecycled) {
                      YuvFrameImageOps.createInvertedSubBitmap(
                        source = tBmp,
                        widthRatio = 1.0,
                        heightRatio = 1.0,
                        enhanceContrast = capturedEnhance
                      )
                    } else {
                      null
                    }

                    val invUpperTask: Task<Text>? = if (invUpperBmp != null && invUpperBmp.width >= 8 && invUpperBmp.height >= 8) {
                      recognizer.process(InputImage.fromBitmap(invUpperBmp, 0))
                    } else {
                      null
                    }
                    val lowerTask: Task<Text>? = if (
                      capturedLowerBmp != null &&
                      !capturedLowerBmp.isRecycled &&
                      capturedLowerBmp.width >= 8 &&
                      capturedLowerBmp.height >= 8
                    ) {
                      recognizer.process(InputImage.fromBitmap(capturedLowerBmp, 0))
                    } else {
                      null
                    }

                    val fallbackTasks = ArrayList<Task<*>>(2)
                    if (invUpperTask != null) fallbackTasks.add(invUpperTask)
                    if (lowerTask != null) fallbackTasks.add(lowerTask)

                    if (fallbackTasks.isNotEmpty()) {
                      Tasks.whenAllComplete(fallbackTasks).addOnCompleteListener(ocrExecutor) {
                        try {
                          val invW = invUpperBmp?.width ?: 0
                          val invH = invUpperBmp?.height ?: 0
                          val lowW = capturedLowerBmp?.width ?: 0
                          val lowH = capturedLowerBmp?.height ?: 0

                          val invLines = OcrLineFilter.extractDetectedLines(invUpperTask, invW, invH)
                          val lowerLines = OcrLineFilter.extractDetectedLines(lowerTask, lowW, lowH)

                          val invTitle = OcrLineFilter.extractTitleFromLines(invLines, invW, invH)
                          val lowerTitle = OcrLineFilter.extractTitleFromLines(lowerLines, lowW, lowH)
                          val lowerCollector = OcrLineFilter.extractTaskACollectorLines(lowerLines, lowW, lowH)

                          val mergedFallback = OcrLineFilter.mergeCandidateLists(
                            invTitle.candidateLines,
                            lowerTitle.candidateLines
                          )
                          val mergedCandidates = OcrLineFilter.mergeCandidateLists(
                            mergedFallback,
                            titleRes.candidateLines
                          )
                          val finalTitle = mergedCandidates.firstOrNull() ?: ""
                          val finalConf = when {
                            invTitle.titleText.isNotEmpty() -> invTitle.titleConfidence
                            lowerTitle.titleText.isNotEmpty() -> lowerTitle.titleConfidence
                            titleRes.titleText.isNotEmpty() -> titleRes.titleConfidence
                            else -> 0.0
                          }
                          val finalCollector = if (lowerCollector.text.isNotEmpty()) {
                            lowerCollector
                          } else {
                            collectorFromTitle
                          }

                          val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                          publishCompletedOcr(capturedOcrGen,
                            CompletedOcrPayload(
                              titleText = finalTitle,
                              bottomText = finalCollector.text,
                              titleConfidence = finalConf,
                              bottomConfidence = finalCollector.confidence,
                              candidateLines = mergedCandidates,
                              stats = capturedStats,
                              ocrDurationMs = ocrDurationMs,
                              artHashDebug = capturedArtHashDebug
                            )
                          )
                        } catch (_: Throwable) {
                          // Never allow background ML Kit exceptions to crash ocrExecutor
                        } finally {
                          if (invUpperBmp != null && !invUpperBmp.isRecycled) invUpperBmp.recycle()
                          if (!tBmp.isRecycled) tBmp.recycle()
                          if (capturedLowerBmp != null && !capturedLowerBmp.isRecycled) {
                            capturedLowerBmp.recycle()
                          }
                          ocrInFlight.set(false)
                        }
                      }
                      handedOffToFallback = true
                    } else {
                      if (invUpperBmp != null && !invUpperBmp.isRecycled) invUpperBmp.recycle()
                      val ocrDurationMs = (System.nanoTime() - ocrStartNs) / 1_000_000.0
                      publishCompletedOcr(capturedOcrGen,
                        CompletedOcrPayload(
                          titleText = titleRes.titleText,
                          bottomText = collectorFromTitle.text,
                          titleConfidence = titleRes.titleConfidence,
                          bottomConfidence = collectorFromTitle.confidence,
                          candidateLines = titleRes.candidateLines,
                          stats = capturedStats,
                          ocrDurationMs = ocrDurationMs,
                          artHashDebug = capturedArtHashDebug
                        )
                      )
                    }
                  }
                } catch (_: Throwable) {
                  // Never allow background ML Kit exceptions to crash ocrExecutor
                } finally {
                  if (!handedOffToFallback) {
                    if (!tBmp.isRecycled) tBmp.recycle()
                    if (capturedLowerBmp != null && !capturedLowerBmp.isRecycled) {
                      capturedLowerBmp.recycle()
                    }
                    ocrInFlight.set(false)
                  }
                }
              }
              launchedAsync = true
            }
          } catch (_: Throwable) {
            // Ensure ocrInFlight and bitmaps are always released below
          } finally {
            if (!launchedAsync) {
              if (titleBitmap != null && !titleBitmap.isRecycled) {
                titleBitmap.recycle()
              }
              if (lowerFallbackBitmap != null && !lowerFallbackBitmap.isRecycled) {
                lowerFallbackBitmap.recycle()
              }
              ocrInFlight.set(false)
            }
          }
          }
        }
      }
    }

    // 4. Event-driven idle throttle: while latchedIdle with no new OCR/artMatch, only emit
    //    a lightweight heartbeat every 250 ms so the JS thread isn't woken 24x/sec while idle!
    if (latchedIdle) {
      val lastNs = lastIdleHeartbeatNs.get()
      if (startNs - lastNs < 250_000_000L) {
        return null
      }
      lastIdleHeartbeatNs.set(startNs)
    }

    return buildResultMap(
      titleText = "",
      bottomText = "",
      titleConfidence = 0.0,
      bottomConfidence = 0.0,
      candidateLines = emptyList(),
      stats = stats,
      ocrSkipped = true,
      asyncResult = false,
      startNs = startNs,
      artHashDebug = frameArtHashDebug
    )
  }

  private fun readDouble(params: Map<String, Any>?, key: String, fallback: Double): Double {
    return (params?.get(key) as? Number)?.toDouble() ?: fallback
  }

  private fun readBoolean(params: Map<String, Any>?, key: String, fallback: Boolean): Boolean {
    return (params?.get(key) as? Boolean) ?: fallback
  }

  private fun buildResultMap(
    titleText: String,
    bottomText: String,
    titleConfidence: Double,
    bottomConfidence: Double,
    candidateLines: List<String>,
    stats: YPlaneStats,
    ocrSkipped: Boolean,
    asyncResult: Boolean,
    startNs: Long,
    ocrDurationMs: Double = 0.0,
    artMatch: ArtHashMatchResult? = null,
    artHashDebug: ArtHashDebugInfo? = null
  ): Map<String, Any> {
    val nativeMs = (System.nanoTime() - startNs) / 1_000_000.0
    val map = HashMap<String, Any>(16)
    map["titleText"] = titleText
    map["bottomText"] = bottomText
    map["titleConfidence"] = titleConfidence
    map["bottomConfidence"] = bottomConfidence
    map["meanLuma"] = stats.meanLuma
    map["sharpness"] = stats.sharpness
    map["glareRatio"] = stats.glareRatio
    map["lumaSignature"] = stats.lumaSignature
    map["ocrSkipped"] = ocrSkipped
    map["nativeMs"] = nativeMs
    if (ocrDurationMs > 0.0) {
      map["ocrDurationMs"] = ocrDurationMs
    }
    if (candidateLines.isNotEmpty()) {
      map["candidateLines"] = ArrayList(candidateLines)
    }
    if (asyncResult) {
      map["asyncResult"] = true
    }
    if (artMatch != null) {
      val artMap = HashMap<String, Any>(12)
      artMap["artId"] = artMatch.artId
      artMap["oracleRowId"] = artMatch.oracleRowId
      artMap["distance"] = artMatch.distance
      artMap["margin"] = artMatch.margin
      artMap["tier"] = artMatch.tier
      artMap["orientation"] = artMatch.orientation
      artMap["hashDurationMs"] = artMatch.hashDurationMs
      artMap["matchKind"] = artMatch.matchKind
      artMap["printingRowId"] = artMatch.printingRowId
      if (artMatch.sameOracleMargin >= 0) {
        artMap["sameOracleMargin"] = artMatch.sameOracleMargin
      }
      if (artMatch.printingAmbiguous) {
        artMap["printingAmbiguous"] = true
      }
      if (artMatch.artGlareRatio > 0.0) {
        artMap["artGlareRatio"] = artMatch.artGlareRatio
      }
      map["artMatch"] = artMap
    }
    if (artHashDebug != null) {
      val debugMap = HashMap<String, Any>(12)
      debugMap["loadedCount"] = artHashDebug.loadedCount
      debugMap["fullCount"] = artHashDebug.fullCount
      debugMap["usedBounds"] = artHashDebug.usedBounds
      debugMap["boundsSource"] = artHashDebug.boundsSource
      debugMap["bestDist"] = artHashDebug.bestDist
      debugMap["margin"] = artHashDebug.margin
      if (artHashDebug.boundsMs > 0.0) debugMap["boundsMs"] = artHashDebug.boundsMs
      if (artHashDebug.hashMs > 0.0) debugMap["hashMs"] = artHashDebug.hashMs
      if (artHashDebug.searchMs > 0.0) debugMap["searchMs"] = artHashDebug.searchMs
      if (artHashDebug.glareRatio > 0.0) debugMap["glareRatio"] = artHashDebug.glareRatio
      val r = artHashDebug.rect
      if (r != null) {
        val rectMap = HashMap<String, Any>(4)
        rectMap["x"] = Math.round(r.x * 1000.0) / 1000.0
        rectMap["y"] = Math.round(r.y * 1000.0) / 1000.0
        rectMap["width"] = Math.round(r.width * 1000.0) / 1000.0
        rectMap["height"] = Math.round(r.height * 1000.0) / 1000.0
        debugMap["rect"] = rectMap
        map["detectedCardRect"] = rectMap
      }
      map["artHashDebug"] = debugMap
    }
    return map
  }

  private fun emptyResult(startNs: Long, ocrSkipped: Boolean): Map<String, Any> {
    return buildResultMap(
      titleText = "",
      bottomText = "",
      titleConfidence = 0.0,
      bottomConfidence = 0.0,
      candidateLines = emptyList(),
      stats = YPlaneStats(0.0, 0.0, 0.0, emptyList()),
      ocrSkipped = ocrSkipped,
      asyncResult = false,
      startNs = startNs
    )
  }
}
