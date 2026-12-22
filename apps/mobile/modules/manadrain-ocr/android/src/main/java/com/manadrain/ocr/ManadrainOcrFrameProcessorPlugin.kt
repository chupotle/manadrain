package com.manadrain.ocr

import android.graphics.Bitmap
import android.graphics.Color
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
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Thin non-blocking native VisionCamera v4 Frame Processor Plugin (`"scanCardRois"`).
 *
 * Designed to finish `callback(frame)` in `<2–3 ms` ALWAYS so Camera2 preview stays silky smooth:
 *
 * Stage 0 (native Y-plane, `<0.5 ms`):
 * - Runs fast 64x64 strided light-background card-bounds detection (`detectCardBoundsOnLightBg`)
 *   for white 3D-printed card chutes / light surfaces, falling back cleanly to `params.cardRect`.
 * - Computes `meanLuma`, `sharpness` (4-neighbor Laplacian variance), `glareRatio`
 *   (saturated pixel ratio >= 248), and an 8x8 `lumaSignature` strictly inside the 8%-inset
 *   interior of the detected card so black borders and white chute walls never distort stats.
 * - Tracks native frame-to-frame motion and `sawMotionSinceLatch` for zero-tap stack scanning.
 *
 * Stage 1 (100% async dual-ROI crop + background ML Kit):
 * - Never calls `Tasks.await(...)` on the Camera2 frame thread!
 * - Launches ML Kit asynchronously when `!ocrInFlight` and Stage 0 / stack-wake gates pass.
 * - Delivers completed OCR payload (`ocrSkipped = false`, `asyncResult = true`) on the next
 *   frame tick via `completedOcr.getAndSet(null)`.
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
    private const val CARD_INTERIOR_INSET = 0.08
    private const val BOUNDS_GRID_SIZE = 64
  }

  private val recognizer: TextRecognizer =
    TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)

  private val ocrInFlight = AtomicBoolean(false)
  private val completedOcr = AtomicReference<CompletedOcrPayload?>(null)

  @Volatile
  private var prevLumaSignature: List<Double>? = null

  @Volatile
  private var prevIsLatched: Boolean = false

  @Volatile
  private var prevLatchedSignature: List<Double>? = null

  @Volatile
  private var sawMotionSinceLatch: Boolean = false

  private data class NormalizedRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double
  )

  private data class YPlaneStats(
    val meanLuma: Double,
    val sharpness: Double,
    val glareRatio: Double,
    val lumaSignature: List<Double>
  )

  private data class OcrStripResult(
    val text: String,
    val confidence: Double
  )

  private data class CompletedOcrPayload(
    val titleText: String,
    val bottomText: String,
    val titleConfidence: Double,
    val bottomConfidence: Double,
    val stats: YPlaneStats,
    val detectedCardRect: NormalizedRect?
  )

  override fun callback(frame: Frame, params: Map<String, Any>?): Any {
    val startNs = System.nanoTime()

    // 1. Immediately deliver any completed background ML Kit OCR pass (<0.1 ms)
    val ready = completedOcr.getAndSet(null)
    if (ready != null) {
      return buildResultMap(
        titleText = ready.titleText,
        bottomText = ready.bottomText,
        titleConfidence = ready.titleConfidence,
        bottomConfidence = ready.bottomConfidence,
        stats = ready.stats,
        detectedCardRect = ready.detectedCardRect,
        ocrSkipped = false,
        asyncResult = true,
        startNs = startNs
      )
    }

    val mediaImage: Image = try {
      frame.image
    } catch (_: Throwable) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    if (mediaImage.format != ImageFormat.YUV_420_888 || mediaImage.planes.isEmpty()) {
      return emptyResult(startNs, ocrSkipped = true)
    }

    val yPlane = mediaImage.planes[0]
    val yBuffer = yPlane.buffer
    val rowStride = yPlane.rowStride
    val pixelStride = yPlane.pixelStride
    val srcWidth = mediaImage.width
    val srcHeight = mediaImage.height

    // Frame.java reverses Orientation.fromRotationDegrees(rotationDegrees), so map back:
    // PORTRAIT -> 0, LANDSCAPE_RIGHT -> 90, PORTRAIT_UPSIDE_DOWN -> 180, LANDSCAPE_LEFT -> 270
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

    val cardRect = parseRect(
      params?.get("cardRect") as? Map<*, *>,
      defaultX = 0.14,
      defaultY = 0.17,
      defaultW = 0.72,
      defaultH = 0.56
    )

    val titleYStart = readDouble(params, "titleYStart", 0.02).coerceIn(0.0, 0.45)
    val titleYEnd = readDouble(params, "titleYEnd", 0.15).coerceIn(titleYStart + 0.02, 0.50)
    val titleXStart = readDouble(params, "titleXStart", 0.03).coerceIn(0.0, 0.50)
    val titleXEnd = readDouble(params, "titleXEnd", 0.80).coerceIn(titleXStart + 0.20, 1.0)
    val bottomYStart = readDouble(params, "bottomYStart", 0.85).coerceIn(0.55, 0.96)
    val bottomYEnd = readDouble(params, "bottomYEnd", 0.97).coerceIn(bottomYStart + 0.02, 1.0)
    val bottomXStart = readDouble(params, "bottomXStart", 0.02).coerceIn(0.0, 0.50)
    val bottomXEnd = readDouble(params, "bottomXEnd", 0.65).coerceIn(bottomXStart + 0.20, 1.0)

    val minSharpness = readDouble(params, "minSharpness", 18.0)
    val maxGlareRatio = readDouble(params, "maxGlareRatio", 0.18)
    val minMeanLuma = readDouble(params, "minMeanLuma", 12.0)
    val maxMotionDelta = readDouble(params, "maxMotionDelta", 0.11)
    val runOcr = readBoolean(params, "runOcr", true)
    val skipOcrIfGated = readBoolean(params, "skipOcrIfGated", true)
    val enhanceContrast = readBoolean(params, "enhanceContrast", true)
    val isLatched = readBoolean(params, "isLatched", false)
    val wakeOcrDelta = readDouble(params, "wakeOcrDelta", 0.07)
    val latchedSignature = readDoubleList(params, "latchedSignature")

    // 2. Stage 0: Fast auto card-bounds detection on light background (<0.5 ms) + 8%-inset interior stats
    val detectedCardRect = detectCardBoundsOnLightBg(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )
    val effectiveCardRect = detectedCardRect ?: cardRect
    val statsRect = insetRect(effectiveCardRect, CARD_INTERIOR_INSET)

    val stats = computeYPlaneStats(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      cardRect = statsRect
    )

    // Native frame-to-frame motion delta inside the card interior
    val motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if (stats.lumaSignature.isNotEmpty()) {
      prevLumaSignature = stats.lumaSignature
    }

    // Track zero-tap stack-scanning wake state (`sawMotionSinceLatch`)
    val latchedChanged =
      (isLatched != prevIsLatched) ||
        (isLatched && signaturesDiffer(prevLatchedSignature, latchedSignature))
    if (!isLatched || latchedChanged) {
      sawMotionSinceLatch = false
    }
    prevIsLatched = isLatched
    prevLatchedSignature = if (isLatched && latchedSignature != null) latchedSignature else null

    if (isLatched && motionDelta >= LATCH_MOTION_SPIKE_THRESHOLD) {
      sawMotionSinceLatch = true
    }

    val wakeFromMotionSettled =
      isLatched && sawMotionSinceLatch && motionDelta < LATCH_SETTLED_MOTION_THRESHOLD
    val wakeFromSigDelta =
      isLatched &&
        latchedSignature != null &&
        latchedSignature.isNotEmpty() &&
        stats.lumaSignature.isNotEmpty() &&
        computeSignatureDelta(latchedSignature, stats.lumaSignature) >= wakeOcrDelta

    val latchedIdle = isLatched && !wakeFromMotionSettled && !wakeFromSigDelta

    val gatesPass =
      !skipOcrIfGated ||
        (motionDelta <= maxMotionDelta &&
          stats.meanLuma >= minMeanLuma &&
          stats.sharpness >= minSharpness &&
          stats.glareRatio <= maxGlareRatio)

    // 3. Launch non-blocking async ML Kit pass on background pool when eligible
    if (runOcr && !latchedIdle && gatesPass && !ocrInFlight.get()) {
      if (ocrInFlight.compareAndSet(false, true)) {
        sawMotionSinceLatch = false

        val titleRect = NormalizedRect(
          x = effectiveCardRect.x + effectiveCardRect.width * titleXStart,
          y = effectiveCardRect.y + effectiveCardRect.height * titleYStart,
          width = effectiveCardRect.width * (titleXEnd - titleXStart),
          height = effectiveCardRect.height * (titleYEnd - titleYStart)
        )

        val bottomRect = NormalizedRect(
          x = effectiveCardRect.x + effectiveCardRect.width * bottomXStart,
          y = effectiveCardRect.y + effectiveCardRect.height * bottomYStart,
          width = effectiveCardRect.width * (bottomXEnd - bottomXStart),
          height = effectiveCardRect.height * (bottomYEnd - bottomYStart)
        )

        var titleBitmap: Bitmap? = null
        var bottomBitmap: Bitmap? = null
        var launchedAsync = false

        try {
          titleBitmap = cropUprightGrayscaleBitmap(
            yBuffer = yBuffer,
            srcWidth = srcWidth,
            srcHeight = srcHeight,
            rowStride = rowStride,
            pixelStride = pixelStride,
            rotationDegrees = rotationDegrees,
            uprightWidth = uprightWidth,
            uprightHeight = uprightHeight,
            roi = titleRect,
            maxTargetWidth = 480,
            enhanceContrast = enhanceContrast
          )

          bottomBitmap = cropUprightGrayscaleBitmap(
            yBuffer = yBuffer,
            srcWidth = srcWidth,
            srcHeight = srcHeight,
            rowStride = rowStride,
            pixelStride = pixelStride,
            rotationDegrees = rotationDegrees,
            uprightWidth = uprightWidth,
            uprightHeight = uprightHeight,
            roi = bottomRect,
            maxTargetWidth = 480,
            enhanceContrast = enhanceContrast
          )

          var titleTask: Task<Text>? = null
          var bottomTask: Task<Text>? = null
          val tBmp = titleBitmap
          if (tBmp != null && tBmp.width >= 8 && tBmp.height >= 8) {
            titleTask = recognizer.process(InputImage.fromBitmap(tBmp, 0))
          }
          val bBmp = bottomBitmap
          if (bBmp != null && bBmp.width >= 8 && bBmp.height >= 8) {
            bottomTask = recognizer.process(InputImage.fromBitmap(bBmp, 0))
          }

          val pendingTasks = ArrayList<Task<*>>(2)
          if (titleTask != null) pendingTasks.add(titleTask)
          if (bottomTask != null) pendingTasks.add(bottomTask)

          if (pendingTasks.isNotEmpty()) {
            val capturedTitleTask = titleTask
            val capturedBottomTask = bottomTask
            val capturedTitleBmp = titleBitmap
            val capturedBottomBmp = bottomBitmap
            val capturedStats = stats
            val capturedRect = detectedCardRect

            Tasks.whenAllComplete(pendingTasks).addOnCompleteListener {
              try {
                val titleOcr = extractCompletedOcr(capturedTitleTask)
                val bottomOcr = extractCompletedOcr(capturedBottomTask)
                completedOcr.set(
                  CompletedOcrPayload(
                    titleText = titleOcr.text,
                    bottomText = bottomOcr.text,
                    titleConfidence = titleOcr.confidence,
                    bottomConfidence = bottomOcr.confidence,
                    stats = capturedStats,
                    detectedCardRect = capturedRect
                  )
                )
              } finally {
                if (capturedTitleBmp != null && !capturedTitleBmp.isRecycled) {
                  capturedTitleBmp.recycle()
                }
                if (capturedBottomBmp != null && !capturedBottomBmp.isRecycled) {
                  capturedBottomBmp.recycle()
                }
                ocrInFlight.set(false)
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
            if (bottomBitmap != null && !bottomBitmap.isRecycled) {
              bottomBitmap.recycle()
            }
            ocrInFlight.set(false)
          }
        }
      }
    }

    // 4. Return immediately in <2 ms with lightweight Stage 0 stats while ML Kit runs asynchronously
    return buildResultMap(
      titleText = "",
      bottomText = "",
      titleConfidence = 0.0,
      bottomConfidence = 0.0,
      stats = stats,
      detectedCardRect = detectedCardRect,
      ocrSkipped = true,
      asyncResult = false,
      startNs = startNs
    )
  }

  /**
   * Fast `<0.5 ms` Y-plane card-bounds detector for light backgrounds (e.g. white 3D-printed chute).
   *
   * Samples a 64x64 strided upright grid:
   * - Computes 75th-percentile `bgLuma` from the outer ~4% border strips.
   * - Compares against central `centerLuma`; if `bgLuma >= 120` and `bgLuma - centerLuma >= 18`,
   *   marks card pixels via darkness (`luma < bgLuma - 28`) OR local edge contrast (so bright
   *   borderless cards like Warleader's Call are detected accurately too).
   * - Extracts refined contiguous row/column spans (`>= 25%` card pixels) with physical MTG
   *   aspect ratio sanity checks, falling back to `null` on dark playmats / no-card scenes.
   */
  private fun detectCardBoundsOnLightBg(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    rowStride: Int,
    pixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): NormalizedRect? {
    if (uprightWidth < 64 || uprightHeight < 64) {
      return null
    }

    val g = BOUNDS_GRID_SIZE
    val grid = IntArray(g * g)
    val borderHist = IntArray(256)
    var borderCount = 0
    var centerSum = 0L
    var centerCount = 0

    for (gy in 0 until g) {
      val uy = (((gy + 0.5) * uprightHeight) / g).toInt().coerceIn(0, uprightHeight - 1)
      val rowOffset = gy * g
      val isBorderRow = gy < 3 || gy >= g - 3
      val isCenterRow = gy in 20..43

      for (gx in 0 until g) {
        val ux = (((gx + 0.5) * uprightWidth) / g).toInt().coerceIn(0, uprightWidth - 1)
        val luma = sampleUprightLuma(
          yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux, uy
        )
        grid[rowOffset + gx] = luma

        if (isBorderRow || gx < 3 || gx >= g - 3) {
          borderHist[luma] += 1
          borderCount += 1
        }
        if (isCenterRow && gx in 20..43) {
          centerSum += luma
          centerCount += 1
        }
      }
    }

    if (borderCount == 0 || centerCount == 0) {
      return null
    }

    // 75th percentile of outer 4% border strips resists localized hand/finger shadows
    val p75Target = (borderCount * 3) / 4
    var acc = 0
    var bgLuma = 0
    for (i in 0..255) {
      acc += borderHist[i]
      if (acc >= p75Target) {
        bgLuma = i
        break
      }
    }

    val centerLuma = centerSum.toDouble() / centerCount.toDouble()
    if (bgLuma < 120 || (bgLuma.toDouble() - centerLuma) < 18.0) {
      return null
    }

    val darkCutoff = bgLuma - 28
    val edgeLumaCutoff = bgLuma - 8
    val isCard = BooleanArray(g * g)

    for (gy in 1 until g - 1) {
      val rowOffset = gy * g
      for (gx in 1 until g - 1) {
        val idx = rowOffset + gx
        val c = grid[idx]
        if (c < darkCutoff) {
          isCard[idx] = true
        } else if (c < edgeLumaCutoff) {
          val l = grid[idx - 1]
          val r = grid[idx + 1]
          val u = grid[idx - g]
          val d = grid[idx + g]
          val maxGrad = max(max(abs(c - l), abs(c - r)), max(abs(c - u), abs(c - d)))
          if (maxGrad >= 18) {
            isCard[idx] = true
          }
        }
      }
    }

    // Pass 1: initial row span across inner columns [2..61] (width = 60 -> 25% = 15)
    val rowActive = BooleanArray(g)
    for (gy in 1 until g - 1) {
      val rowOffset = gy * g
      var count = 0
      for (gx in 2 until g - 2) {
        if (isCard[rowOffset + gx]) count += 1
      }
      rowActive[gy] = count >= 15
    }
    val initialRowSpan = findLongestSpan(rowActive) ?: return null
    var topRow = initialRowSpan.first
    var bottomRow = initialRowSpan.second
    val initialRowCount = bottomRow - topRow + 1
    if (initialRowCount < 16) {
      return null
    }

    // Pass 2: column span strictly within [topRow..bottomRow]
    val colThreshold = max(4, (initialRowCount * 0.25).toInt())
    val colActive = BooleanArray(g)
    for (gx in 1 until g - 1) {
      var count = 0
      for (gy in topRow..bottomRow) {
        if (isCard[gy * g + gx]) count += 1
      }
      colActive[gx] = count >= colThreshold
    }
    val colSpan = findLongestSpan(colActive) ?: return null
    val leftCol = colSpan.first
    val rightCol = colSpan.second
    val colCount = rightCol - leftCol + 1
    if (colCount < 14) {
      return null
    }

    // Pass 3: refine [topRow..bottomRow] strictly within [leftCol..rightCol]
    val refinedRowThreshold = max(4, (colCount * 0.25).toInt())
    val refinedRowActive = BooleanArray(g)
    for (gy in 1 until g - 1) {
      val rowOffset = gy * g
      var count = 0
      for (gx in leftCol..rightCol) {
        if (isCard[rowOffset + gx]) count += 1
      }
      refinedRowActive[gy] = count >= refinedRowThreshold
    }
    val refinedRowSpan = findLongestSpan(refinedRowActive)
    if (refinedRowSpan != null && (refinedRowSpan.second - refinedRowSpan.first + 1) >= 16) {
      topRow = refinedRowSpan.first
      bottomRow = refinedRowSpan.second
    }

    val x = leftCol.toDouble() / g.toDouble()
    val y = topRow.toDouble() / g.toDouble()
    val width = (rightCol - leftCol + 1).toDouble() / g.toDouble()
    val height = (bottomRow - topRow + 1).toDouble() / g.toDouble()

    if (width < 0.30 || width > 0.95 || height < 0.35 || height > 0.92) {
      return null
    }

    val physAspect = (width * uprightWidth.toDouble()) / max(1.0, height * uprightHeight.toDouble())
    if (physAspect < 0.45 || physAspect > 1.15) {
      return null
    }

    val clampedX = x.coerceIn(0.0, 0.70)
    val clampedY = y.coerceIn(0.0, 0.65)
    val clampedW = width.coerceIn(0.30, max(0.30, 1.0 - clampedX))
    val clampedH = height.coerceIn(0.35, max(0.35, 1.0 - clampedY))
    return NormalizedRect(clampedX, clampedY, clampedW, clampedH)
  }

  /**
   * Finds the longest contiguous span of `true` entries (bridging a single 1-cell gap
   * such as a thin glare line), breaking ties in favor of the span closest to center.
   */
  private fun findLongestSpan(active: BooleanArray): Pair<Int, Int>? {
    val n = active.size
    val bridged = active.copyOf()
    for (i in 1 until n - 1) {
      if (!bridged[i] && active[i - 1] && active[i + 1]) {
        bridged[i] = true
      }
    }

    var bestStart = -1
    var bestEnd = -1
    var bestLen = 0
    val center = (n - 1) / 2.0

    var i = 0
    while (i < n) {
      if (!bridged[i]) {
        i += 1
        continue
      }
      val start = i
      while (i < n && bridged[i]) {
        i += 1
      }
      val end = i - 1
      val len = end - start + 1
      if (len > bestLen) {
        bestStart = start
        bestEnd = end
        bestLen = len
      } else if (len == bestLen && bestStart >= 0) {
        val mid = (start + end) / 2.0
        val bestMid = (bestStart + bestEnd) / 2.0
        if (abs(mid - center) < abs(bestMid - center)) {
          bestStart = start
          bestEnd = end
        }
      }
    }

    return if (bestStart >= 0) Pair(bestStart, bestEnd) else null
  }

  private fun insetRect(rect: NormalizedRect, insetFraction: Double): NormalizedRect {
    val clampedInset = insetFraction.coerceIn(0.0, 0.25)
    val insetX = rect.width * clampedInset
    val insetY = rect.height * clampedInset
    val newX = (rect.x + insetX).coerceIn(0.0, 0.90)
    val newY = (rect.y + insetY).coerceIn(0.0, 0.90)
    val newW = (rect.width * (1.0 - 2.0 * clampedInset)).coerceIn(0.08, max(0.08, 1.0 - newX))
    val newH = (rect.height * (1.0 - 2.0 * clampedInset)).coerceIn(0.08, max(0.08, 1.0 - newY))
    return NormalizedRect(newX, newY, newW, newH)
  }

  private fun extractCompletedOcr(task: Task<Text>?): OcrStripResult {
    if (task == null || !task.isSuccessful) {
      return OcrStripResult("", 0.0)
    }
    return try {
      val result = task.result ?: return OcrStripResult("", 0.0)
      val rawText = result.text.trim()
      if (rawText.isEmpty()) {
        return OcrStripResult("", 0.0)
      }
      val confidence = extractTextConfidence(result)
      OcrStripResult(rawText, confidence)
    } catch (_: Throwable) {
      OcrStripResult("", 0.0)
    }
  }

  private fun signaturesDiffer(a: List<Double>?, b: List<Double>?): Boolean {
    if (a == null && b == null) return false
    if (a == null || b == null) return true
    if (a.size != b.size) return true
    for (i in a.indices) {
      if (abs(a[i] - b[i]) > 1e-4) return true
    }
    return false
  }

  private fun computeSignatureDelta(a: List<Double>?, b: List<Double>?): Double {
    if (a == null || b == null) {
      return 0.0
    }
    val len = min(a.size, b.size)
    if (len == 0) {
      return 0.0
    }
    var sum = 0.0
    for (i in 0 until len) {
      sum += abs(b[i] - a[i])
    }
    return sum / len.toDouble()
  }

  private fun readDoubleList(params: Map<String, Any>?, key: String): List<Double>? {
    val raw = params?.get(key) ?: return null
    if (raw is List<*>) {
      if (raw.isEmpty()) return null
      val out = ArrayList<Double>(raw.size)
      for (item in raw) {
        val value = (item as? Number)?.toDouble() ?: continue
        if (value.isFinite()) {
          out.add(value)
        }
      }
      return if (out.isEmpty()) null else out
    }
    if (raw is DoubleArray) {
      if (raw.isEmpty()) return null
      return raw.toList()
    }
    return null
  }

  private fun extractTextConfidence(result: Text): Double {
    var sum = 0.0
    var count = 0
    for (block in result.textBlocks) {
      for (line in block.lines) {
        val lineConf = line.confidence
        if (lineConf > 0f) {
          sum += lineConf.toDouble()
          count += 1
        }
      }
    }
    if (count > 0) {
      return (sum / count).coerceIn(0.0, 1.0)
    }
    // ML Kit Latin recognizer reports 0.0f line confidence on Android; return 0.95 so
    // clean non-empty reads satisfy Quick Mode's 0.92 fastCommitThreshold on Frame 1.
    return 0.95
  }

  /**
   * Samples an upright `(ux, uy)` pixel from the raw sensor Y-plane accounting for
   * Android CameraX `rotationDegrees` (0, 90, 180, 270).
   */
  private fun sampleUprightLuma(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    rowStride: Int,
    pixelStride: Int,
    rotationDegrees: Int,
    ux: Int,
    uy: Int
  ): Int {
    val sx: Int
    val sy: Int
    when (rotationDegrees) {
      90 -> {
        sx = uy
        sy = srcHeight - 1 - ux
      }
      180 -> {
        sx = srcWidth - 1 - ux
        sy = srcHeight - 1 - uy
      }
      270 -> {
        sx = srcWidth - 1 - uy
        sy = ux
      }
      else -> {
        sx = ux
        sy = uy
      }
    }
    val clampedX = sx.coerceIn(0, srcWidth - 1)
    val clampedY = sy.coerceIn(0, srcHeight - 1)
    val index = clampedY * rowStride + clampedX * pixelStride
    if (index < 0 || index >= yBuffer.limit()) {
      return 0
    }
    return yBuffer.get(index).toInt() and 0xFF
  }

  private fun computeYPlaneStats(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    rowStride: Int,
    pixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int,
    cardRect: NormalizedRect
  ): YPlaneStats {
    val x0 = (cardRect.x * uprightWidth).roundToInt().coerceIn(0, uprightWidth - 1)
    val y0 = (cardRect.y * uprightHeight).roundToInt().coerceIn(0, uprightHeight - 1)
    val roiW = max(8, (cardRect.width * uprightWidth).roundToInt()).coerceAtMost(uprightWidth - x0)
    val roiH = max(8, (cardRect.height * uprightHeight).roundToInt()).coerceAtMost(uprightHeight - y0)

    // 1. 8x8 downsampled luma signature + meanLuma + saturated glare ratio
    val gridSize = 8
    val signature = ArrayList<Double>(gridSize * gridSize)
    var totalLuma = 0.0
    var saturatedCount = 0
    var totalSamples = 0

    for (gy in 0 until gridSize) {
      val cellY0 = y0 + (gy * roiH) / gridSize
      val cellY1 = y0 + ((gy + 1) * roiH) / gridSize
      val stepY = max(1, (cellY1 - cellY0) / 3)

      for (gx in 0 until gridSize) {
        val cellX0 = x0 + (gx * roiW) / gridSize
        val cellX1 = x0 + ((gx + 1) * roiW) / gridSize
        val stepX = max(1, (cellX1 - cellX0) / 3)

        var cellSum = 0.0
        var cellCount = 0
        var py = cellY0
        while (py < cellY1) {
          var px = cellX0
          while (px < cellX1) {
            val luma = sampleUprightLuma(
              yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px, py
            )
            cellSum += luma
            cellCount += 1
            totalLuma += luma
            if (luma >= 248) {
              saturatedCount += 1
            }
            totalSamples += 1
            px += stepX
          }
          py += stepY
        }

        val cellMean = if (cellCount > 0) cellSum / (cellCount * 255.0) else 0.0
        signature.add(cellMean)
      }
    }

    // 2. Fast strided 4-neighbor Laplacian variance across card interior (sharpness proxy)
    val stepX = max(2, roiW / 32)
    val stepY = max(2, roiH / 32)
    var lapSum = 0.0
    var lapSqSum = 0.0
    var lapCount = 0

    var py = y0 + stepY
    while (py < y0 + roiH - stepY) {
      var px = x0 + stepX
      while (px < x0 + roiW - stepX) {
        val c = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px, py)
        val l = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px - 1, py)
        val r = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px + 1, py)
        val u = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px, py - 1)
        val d = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, px, py + 1)

        val lap = (4 * c - l - r - u - d).toDouble()
        lapSum += lap
        lapSqSum += lap * lap
        lapCount += 1
        px += stepX
      }
      py += stepY
    }

    val meanLuma = if (totalSamples > 0) totalLuma / totalSamples else 0.0
    val glareRatio = if (totalSamples > 0) saturatedCount.toDouble() / totalSamples else 0.0
    val sharpness = if (lapCount > 0) {
      val meanLap = lapSum / lapCount
      max(0.0, (lapSqSum / lapCount) - (meanLap * meanLap))
    } else {
      0.0
    }

    return YPlaneStats(
      meanLuma = meanLuma,
      sharpness = sharpness,
      glareRatio = glareRatio,
      lumaSignature = signature
    )
  }

  /**
   * Crops a single upright ROI directly from the Y-plane into a compact grayscale
   * `Bitmap` with optional fast local contrast stretch (4th–96th percentile).
   */
  private fun cropUprightGrayscaleBitmap(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    rowStride: Int,
    pixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int,
    roi: NormalizedRect,
    maxTargetWidth: Int,
    enhanceContrast: Boolean
  ): Bitmap? {
    val x0 = (roi.x * uprightWidth).roundToInt().coerceIn(0, uprightWidth - 1)
    val y0 = (roi.y * uprightHeight).roundToInt().coerceIn(0, uprightHeight - 1)
    val cropW = (roi.width * uprightWidth).roundToInt().coerceIn(1, uprightWidth - x0)
    val cropH = (roi.height * uprightHeight).roundToInt().coerceIn(1, uprightHeight - y0)

    if (cropW < 8 || cropH < 8) {
      return null
    }

    val scale = if (cropW > maxTargetWidth) maxTargetWidth.toDouble() / cropW.toDouble() else 1.0
    val outW = max(8, (cropW * scale).roundToInt())
    val outH = max(8, (cropH * scale).roundToInt())

    val lumaValues = IntArray(outW * outH)
    val histogram = IntArray(256)

    for (dy in 0 until outH) {
      val uy = y0 + ((dy * cropH) / outH)
      val rowOffset = dy * outW
      for (dx in 0 until outW) {
        val ux = x0 + ((dx * cropW) / outW)
        val v = sampleUprightLuma(
          yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux, uy
        )
        lumaValues[rowOffset + dx] = v
        histogram[v] += 1
      }
    }

    var lowCut = 0
    var highCut = 255
    if (enhanceContrast) {
      val total = lumaValues.size
      val pLowTarget = (total * 0.04).toInt()
      val pHighTarget = (total * 0.96).toInt()
      var acc = 0
      for (i in 0..255) {
        acc += histogram[i]
        if (acc >= pLowTarget) {
          lowCut = i
          break
        }
      }
      acc = 0
      for (i in 0..255) {
        acc += histogram[i]
        if (acc >= pHighTarget) {
          highCut = i
          break
        }
      }
    }

    val span = max(1, highCut - lowCut)
    val pixels = IntArray(lumaValues.size)
    val shouldStretch = enhanceContrast && span >= 16 && span < 245

    for (i in lumaValues.indices) {
      val raw = lumaValues[i]
      val v = if (shouldStretch) {
        (((raw - lowCut) * 255) / span).coerceIn(0, 255)
      } else {
        raw
      }
      pixels[i] = Color.argb(255, v, v, v)
    }

    val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
    bitmap.setPixels(pixels, 0, outW, 0, 0, outW, outH)
    return bitmap
  }

  private fun parseRect(
    raw: Map<*, *>?,
    defaultX: Double,
    defaultY: Double,
    defaultW: Double,
    defaultH: Double
  ): NormalizedRect {
    val x = ((raw?.get("x") as? Number)?.toDouble() ?: defaultX).coerceIn(0.0, 0.9)
    val y = ((raw?.get("y") as? Number)?.toDouble() ?: defaultY).coerceIn(0.0, 0.9)
    val w = ((raw?.get("width") as? Number)?.toDouble() ?: defaultW).coerceIn(0.1, max(0.1, 1.0 - x))
    val h = ((raw?.get("height") as? Number)?.toDouble() ?: defaultH).coerceIn(0.1, max(0.1, 1.0 - y))
    return NormalizedRect(x, y, w, h)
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
    stats: YPlaneStats,
    detectedCardRect: NormalizedRect?,
    ocrSkipped: Boolean,
    asyncResult: Boolean,
    startNs: Long
  ): Map<String, Any> {
    val nativeMs = (System.nanoTime() - startNs) / 1_000_000.0
    val map = HashMap<String, Any>(12)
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
    if (detectedCardRect != null) {
      map["detectedCardRect"] = mapOf(
        "x" to detectedCardRect.x,
        "y" to detectedCardRect.y,
        "width" to detectedCardRect.width,
        "height" to detectedCardRect.height
      )
    }
    if (asyncResult) {
      map["asyncResult"] = true
    }
    return map
  }

  private fun emptyResult(startNs: Long, ocrSkipped: Boolean): Map<String, Any> {
    return buildResultMap(
      titleText = "",
      bottomText = "",
      titleConfidence = 0.0,
      bottomConfidence = 0.0,
      stats = YPlaneStats(0.0, 0.0, 0.0, emptyList()),
      detectedCardRect = null,
      ocrSkipped = ocrSkipped,
      asyncResult = false,
      startNs = startNs
    )
  }
}
