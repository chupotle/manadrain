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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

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
 * - Task A: Full upright frame (`x = 0..1, y = 0..1`, `maxTargetWidth = 640`, normal polarity,
 *   4x3 local-band contrast stretch) extracts up to 8 top-to-bottom `candidateLines` + `titleText`
 *   + any collector lines anywhere in the frame, keeping smoky/extended-art title bars sharp even
 *   against bright white chute walls.
 * - Task B: Sharper high-res bottom-left dark-inverted collector crop (`x = 0..0.65, y = 0.58..0.98`,
 *   `maxTargetWidth = 640`, ALWAYS inverted `255 - v` + up to 2x bilinear upscale + local contrast
 *   stretch) gives tiny white-on-black collector codes (`R 0402 / MSH · EN`, `C 0103 / MKM · EN`)
 *   ~2x more pixels per glyph.
 * - Dark borderless title fallback: if Task A finds no candidate lines (e.g. `Warleader's Call`
 *   white text on dark art), runs a fast async inverted pass over the upper 60% derived from Task A's
 *   bitmap on the background executor before publishing `completedOcr`.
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
    private const val ZSCORE_MIN_STD = 2.0
    private const val MAX_CANDIDATE_LINES = 8
    private const val DEFAULT_FALLBACK_CONFIDENCE = 0.95
    private const val GLARE_LUMA_THRESHOLD = 250

    private val FULL_FRAME_STATS_RECT = NormalizedRect(0.05, 0.05, 0.90, 0.90)
    private val FULL_FRAME_OCR_RECT = NormalizedRect(0.0, 0.0, 1.0, 1.0)
    private val LOWER_COLLECTOR_OCR_RECT = NormalizedRect(0.0, 0.58, 0.65, 0.40)

    private val KNOWN_LANG_PATTERN =
      "(?:EN|JP|JA|DE|FR|IT|ES|SP|PT|KO|KR|RU|CS|CT|ZHS|ZHT|PH)"

    private val COLLECTOR_SET_LANG_RE = Regex(
      "(?:^|[\\s·•\\-|,])([A-Z0-9]{3,5})\\s*[·•\\-|.,:]\\s*$KNOWN_LANG_PATTERN(?=$|[\\s·•\\-|,])",
      RegexOption.IGNORE_CASE
    )
    private val COLLECTOR_SPACE_SET_LANG_RE = Regex(
      "^[A-Z0-9]{3,4}\\s+$KNOWN_LANG_PATTERN(?=$|\\s)"
    )
    private val COLLECTOR_RARITY_NUM_RE = Regex(
      "(?:^|[\\s·•\\-|])([CURMPLSBT])\\s+([O0-9]{2,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_LEADING_RARITY_NUM_RE = Regex(
      "^([CURMPLSBT])\\s+(\\d{1,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_FRACTION_RE = Regex(
      "(?:^|[\\s·•\\-|])[O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?\\s*/\\s*\\d{2,4}(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_PADDED_NUM_RE = Regex(
      "(?:^|[\\s·•\\-|])0\\d{2,3}[a-zA-Z]{0,2}[★☆*]?(?=$|[\\s·•\\-|])"
    )
    private val STANDALONE_TYPE_LINE_RE = Regex(
      "^(?:(?:legendary|basic|snow|token|kindred|tribal|world|ongoing)\\s+)*(?:artifact|battle|creature|enchantment|instant|land|planeswalker|sorcery)(?:\\s*[—–\\-]\\s*.*)?$",
      RegexOption.IGNORE_CASE
    )
    private val PURE_MANA_COST_LINE_RE = Regex(
      "^(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}[WUBRGXCO@©®]{0,6}|X[0-9]{0,2}[WUBRGXC]{0,5}|[WUBRGXC]{1,2}|[0-9]+)(?:\\s+(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}|[WUBRGXC]{1,3}|[O@©®•●○]))*$"
    )
    private val LEADING_FRAME_JUNK_RE = Regex("^[\\s|\\[\\]_=—–~•·*]+")
    private val TRAILING_FRAME_JUNK_RE = Regex("[\\s|\\[\\]_=—–~•·*]+$")
    private val TRAILING_BRACES_RE = Regex("(?:\\s*\\{[0-9WUBRGXCSPTQE/\\s]+\\})+\\s*$", RegexOption.IGNORE_CASE)
    private val TRAILING_GLYPHS_RE = Regex(
      "[\\s|]*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+(?:\\s*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+)*\\s*$"
    )
    private val TRAILING_PARENS_RE = Regex(
      "(?:\\s*\\((?:[0-9]{1,2}|[WUBRGXC]{1,3}|[0-9]/[WUBRG]|[WUBRG]/[WUBRG]|[WUBRG]/P)\\))+\\s*$"
    )
    private val TRAILING_MANA_RE = Regex(
      "(?:\\s{2,}|\\s+\\|\\s*|\\s+)(?:(?:[0-9]{1,2}[WUBRGXCO@©®]{0,6}|[WUBRGXC]{1,6}|X[0-9]{0,2}[WUBRGXC]{0,5})(?:\\s+(?:[0-9]{1,2}|[WUBRGXC]{1,4}|[O@©®•]))*)\\s*$"
    )
    private val TRAILING_WORD_GUARD_RE = Regex("^(?:and|of|the|in|to)$", RegexOption.IGNORE_CASE)
    private val MULTI_SPACE_O_RE = Regex("\\s{2,}O\\s*$")
    private val SET_CODE_TOKEN_RE = Regex("^[A-Z0-9]{3,5}$")
    private val SET_CODE_ADJACENT_RE = Regex("^[A-Z0-9]{3,4}$")
    private val COLLECTOR_NUM_SHAPE_RE = Regex("^0\\d+[A-Z]$|^\\d{3,4}[A-Z]$")
    private val FOUR_DIGIT_RE = Regex("^\\d{4}$")

    private val SET_CODE_STOPWORDS = setOf(
      "THE", "AND", "FOR", "NOT", "INC", "LLC", "WIZ", "ILL", "ART", "TM",
      "OF", "BY", "CO", "WOTC", "MTG", "NEW", "ALL", "YES", "NO", "YOU",
      "ARE", "WAS", "HAS", "HAD", "CAN", "MAY", "ITS", "ONE", "TWO", "END"
    )
  }

  private val recognizer: TextRecognizer =
    TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)

  private val ocrExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainOcrPost").apply { isDaemon = true }
  }

  private val ocrInFlight = AtomicBoolean(false)
  private val completedOcr = AtomicReference<CompletedOcrPayload?>(null)

  @Volatile
  private var prevLumaSignature: List<Double>? = null

  @Volatile
  private var prevIsLatched: Boolean = false

  @Volatile
  private var prevLatchedSignature: List<Double>? = null

  @Volatile
  private var motionWakeRetriesRemaining: Int = 0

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

  private data class DetectedLine(
    val text: String,
    val left: Double,
    val top: Double,
    val right: Double,
    val bottom: Double,
    val confidence: Double
  )

  private data class ExtractedTitle(
    val titleText: String,
    val titleConfidence: Double,
    val candidateLines: List<String>
  )

  private data class ExtractedCollector(
    val lines: List<String>,
    val text: String,
    val confidence: Double
  )

  private data class CompletedOcrPayload(
    val titleText: String,
    val bottomText: String,
    val titleConfidence: Double,
    val bottomConfidence: Double,
    val candidateLines: List<String>,
    val stats: YPlaneStats
  )

  override fun callback(frame: Frame, params: Map<String, Any>?): Any {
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
  ): Map<String, Any> {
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
        startNs = startNs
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
      parseDoubleCsv(params, "latchedSignatureCsv") ?: readDoubleList(params, "latchedSignature")

    // 2. Stage 0: Full-frame (`0.05..0.95`) Y-plane stats with 4x4 top-quartile tile sharpness
    val stats = computeYPlaneStats(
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

    val motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if (stats.lumaSignature.isNotEmpty()) {
      prevLumaSignature = stats.lumaSignature
    }

    // Track zero-tap stack-scanning wake state (`motionWakeRetriesRemaining = 3`)
    val latchedChanged =
      (isLatched != prevIsLatched) ||
        (isLatched && signaturesDiffer(prevLatchedSignature, latchedSignature))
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
        computeSignatureDelta(latchedSignature, stats.lumaSignature) >= wakeOcrDelta

    val latchedIdle =
      isLatched && !pendingRefine && !forceWakeOcr && !wakeFromMotionSettled && !wakeFromSigDelta

    val gatesPass =
      !skipOcrIfGated ||
        (motionDelta <= maxMotionDelta &&
          stats.meanLuma >= minMeanLuma &&
          stats.sharpness >= minSharpness &&
          stats.glareRatio <= maxGlareRatio)

    // 3. Launch non-blocking async dual-pass ML Kit OCR (Task A full frame + Task B inverted bottom-left)
    if (runOcr && !latchedIdle && gatesPass && !ocrInFlight.get()) {
      if (ocrInFlight.compareAndSet(false, true)) {
        if (wakeFromMotionSettled && motionWakeRetriesRemaining > 0) {
          motionWakeRetriesRemaining -= 1
        }

        var fullFrameBitmap: Bitmap? = null
        var collectorBitmap: Bitmap? = null
        var launchedAsync = false

        try {
          fullFrameBitmap = cropUprightGrayscaleBitmap(
            yBuffer = yBuffer,
            srcWidth = srcWidth,
            srcHeight = srcHeight,
            rowStride = rowStride,
            pixelStride = pixelStride,
            rotationDegrees = rotationDegrees,
            uprightWidth = uprightWidth,
            uprightHeight = uprightHeight,
            roi = FULL_FRAME_OCR_RECT,
            maxTargetWidth = 640,
            enhanceContrast = enhanceContrast,
            forceInvert = false,
            upscaleIfNarrow = false,
            bandRows = 4,
            bandCols = 3
          )

          collectorBitmap = cropUprightGrayscaleBitmap(
            yBuffer = yBuffer,
            srcWidth = srcWidth,
            srcHeight = srcHeight,
            rowStride = rowStride,
            pixelStride = pixelStride,
            rotationDegrees = rotationDegrees,
            uprightWidth = uprightWidth,
            uprightHeight = uprightHeight,
            roi = LOWER_COLLECTOR_OCR_RECT,
            maxTargetWidth = 640,
            enhanceContrast = enhanceContrast,
            forceInvert = true,
            upscaleIfNarrow = true,
            bandRows = 2,
            bandCols = 2
          )

          var fullTask: Task<Text>? = null
          var collectorTask: Task<Text>? = null
          val fBmp = fullFrameBitmap
          if (fBmp != null && fBmp.width >= 8 && fBmp.height >= 8) {
            fullTask = recognizer.process(InputImage.fromBitmap(fBmp, 0))
          }
          val cBmp = collectorBitmap
          if (cBmp != null && cBmp.width >= 8 && cBmp.height >= 8) {
            collectorTask = recognizer.process(InputImage.fromBitmap(cBmp, 0))
          }

          val pendingTasks = ArrayList<Task<*>>(2)
          if (fullTask != null) pendingTasks.add(fullTask)
          if (collectorTask != null) pendingTasks.add(collectorTask)

          if (pendingTasks.isNotEmpty()) {
            val capturedFullTask = fullTask
            val capturedCollectorTask = collectorTask
            val capturedFullBmp = fullFrameBitmap
            val capturedCollectorBmp = collectorBitmap
            val capturedStats = stats
            val capturedEnhance = enhanceContrast

            Tasks.whenAllComplete(pendingTasks).addOnCompleteListener(ocrExecutor) {
              var handedOffToFallback = false
              try {
                val fullW = capturedFullBmp?.width ?: 0
                val fullH = capturedFullBmp?.height ?: 0
                val colW = capturedCollectorBmp?.width ?: 0
                val colH = capturedCollectorBmp?.height ?: 0

                val linesA = extractDetectedLines(capturedFullTask, fullW, fullH)
                val linesB = extractDetectedLines(capturedCollectorTask, colW, colH)

                val titleRes = extractTitleFromLines(linesA, fullW, fullH)
                val collectorA = extractTaskACollectorLines(linesA, fullW, fullH)
                val combinedCollector = combineCollectorLines(
                  taskBLines = linesB,
                  taskBImgW = colW,
                  taskBImgH = colH,
                  taskACollectorLines = collectorA.lines,
                  taskACollectorConfidence = collectorA.confidence
                )

                // Dark borderless title fallback (e.g. Warleader's Call: white title on dark art)
                if (
                  titleRes.candidateLines.isEmpty() &&
                  capturedFullBmp != null &&
                  !capturedFullBmp.isRecycled
                ) {
                  val invUpperBmp = createInvertedSubBitmap(
                    source = capturedFullBmp,
                    widthRatio = 1.0,
                    heightRatio = 0.60,
                    enhanceContrast = capturedEnhance
                  )
                  if (invUpperBmp != null) {
                    val fallbackTask = recognizer.process(InputImage.fromBitmap(invUpperBmp, 0))
                    fallbackTask.addOnCompleteListener(ocrExecutor) { completedFallback ->
                      try {
                        val invLines = extractDetectedLines(
                          completedFallback,
                          invUpperBmp.width,
                          invUpperBmp.height
                        )
                        val invTitle = extractTitleFromLines(
                          invLines,
                          invUpperBmp.width,
                          invUpperBmp.height
                        )
                        // Also fold in any non-collector title candidates from Task B (inverted lower half)
                        val lowerInvTitle = extractTitleFromLines(linesB, colW, colH)
                        val mergedCandidates = mergeCandidateLists(
                          invTitle.candidateLines,
                          lowerInvTitle.candidateLines
                        )
                        val finalTitle = mergedCandidates.firstOrNull() ?: ""
                        val finalConf = when {
                          invTitle.titleText.isNotEmpty() -> invTitle.titleConfidence
                          lowerInvTitle.titleText.isNotEmpty() -> lowerInvTitle.titleConfidence
                          else -> 0.0
                        }
                        completedOcr.set(
                          CompletedOcrPayload(
                            titleText = finalTitle,
                            bottomText = combinedCollector.text,
                            titleConfidence = finalConf,
                            bottomConfidence = combinedCollector.confidence,
                            candidateLines = mergedCandidates,
                            stats = capturedStats
                          )
                        )
                      } catch (_: Throwable) {
                        // Never allow background ML Kit exceptions to crash ocrExecutor
                      } finally {
                        if (!invUpperBmp.isRecycled) invUpperBmp.recycle()
                        if (!capturedFullBmp.isRecycled) capturedFullBmp.recycle()
                        if (capturedCollectorBmp != null && !capturedCollectorBmp.isRecycled) {
                          capturedCollectorBmp.recycle()
                        }
                        ocrInFlight.set(false)
                      }
                    }
                    handedOffToFallback = true
                  }
                }

                if (!handedOffToFallback) {
                  // If Task A had no title lines and no fallback bitmap ran, check inverted Task B
                  val finalTitleRes = if (titleRes.candidateLines.isEmpty() && linesB.isNotEmpty()) {
                    extractTitleFromLines(linesB, colW, colH)
                  } else {
                    titleRes
                  }
                  completedOcr.set(
                    CompletedOcrPayload(
                      titleText = finalTitleRes.titleText,
                      bottomText = combinedCollector.text,
                      titleConfidence = finalTitleRes.titleConfidence,
                      bottomConfidence = combinedCollector.confidence,
                      candidateLines = finalTitleRes.candidateLines,
                      stats = capturedStats
                    )
                  )
                }
              } catch (_: Throwable) {
                // Never allow background ML Kit exceptions to crash ocrExecutor
              } finally {
                if (!handedOffToFallback) {
                  if (capturedFullBmp != null && !capturedFullBmp.isRecycled) {
                    capturedFullBmp.recycle()
                  }
                  if (capturedCollectorBmp != null && !capturedCollectorBmp.isRecycled) {
                    capturedCollectorBmp.recycle()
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
            if (fullFrameBitmap != null && !fullFrameBitmap.isRecycled) {
              fullFrameBitmap.recycle()
            }
            if (collectorBitmap != null && !collectorBitmap.isRecycled) {
              collectorBitmap.recycle()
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
      candidateLines = emptyList(),
      stats = stats,
      ocrSkipped = true,
      asyncResult = false,
      startNs = startNs
    )
  }

  // ---------------------------------------------------------------------------
  // Bounding-Box Line Extraction (mirrors `ocrLineExtractor.ts`)
  // ---------------------------------------------------------------------------

  private fun extractDetectedLines(task: Task<Text>?, imgW: Int, imgH: Int): List<DetectedLine> {
    if (task == null || !task.isSuccessful) {
      return emptyList()
    }
    return try {
      val result = task.result ?: return emptyList()
      val out = ArrayList<DetectedLine>()
      for (block in result.textBlocks) {
        val blockBox = block.boundingBox
        for (line in block.lines) {
          val text = line.text.trim()
          if (text.isEmpty()) continue
          val box = line.boundingBox ?: blockBox
          val left = (box?.left ?: 0).toDouble()
          val top = (box?.top ?: 0).toDouble()
          val right = (box?.right ?: imgW).toDouble()
          val bottom = (box?.bottom ?: imgH).toDouble()
          val rawConf = line.confidence
          val conf = if (rawConf > 0f) rawConf.toDouble().coerceIn(0.0, 1.0) else DEFAULT_FALLBACK_CONFIDENCE
          out.add(DetectedLine(text, left, top, right, bottom, conf))
        }
      }
      out
    } catch (_: Throwable) {
      emptyList()
    }
  }

  private fun sortLinesTopThenLeft(lines: List<DetectedLine>): List<DetectedLine> {
    return lines
      .filter { it.text.isNotBlank() }
      .sortedWith(compareBy<DetectedLine>({ it.top }, { it.left }))
  }

  private fun countLetters(text: String): Int {
    var count = 0
    for (ch in text) {
      if (ch.isLetter()) count += 1
    }
    return count
  }

  private fun countAlnum(text: String): Int {
    var count = 0
    for (ch in text) {
      if (ch.isLetterOrDigit()) count += 1
    }
    return count
  }

  private fun isLikelyCopyrightYear(raw: String): Boolean {
    if (!FOUR_DIGIT_RE.matches(raw)) return false
    val n = raw.toIntOrNull() ?: return false
    return n in 1993..2035
  }

  private fun isPlausibleSetCodeToken(token: String): Boolean {
    val upper = token.uppercase()
    if (upper.length !in 3..5) return false
    if (!SET_CODE_TOKEN_RE.matches(upper)) return false
    if (!upper.any { it in 'A'..'Z' }) return false
    if (COLLECTOR_NUM_SHAPE_RE.matches(upper)) return false
    return !SET_CODE_STOPWORDS.contains(upper)
  }

  private fun cleanCandidateTitleLine(raw: String): String {
    var text = raw.trim()
      .replace(LEADING_FRAME_JUNK_RE, "")
      .replace(TRAILING_FRAME_JUNK_RE, "")
      .trim()
    if (text.isEmpty()) return ""

    val afterBraces = text.replace(TRAILING_BRACES_RE, "").trim()
    if (countLetters(afterBraces) >= 2) {
      text = afterBraces
    }

    val afterGlyphs = text.replace(TRAILING_GLYPHS_RE, "").trim()
    if (countLetters(afterGlyphs) >= 2) {
      text = afterGlyphs
    }

    val afterParens = text.replace(TRAILING_PARENS_RE, "").trim()
    if (countLetters(afterParens) >= 2) {
      text = afterParens
    }

    for (i in 0 until 3) {
      val match = TRAILING_MANA_RE.find(text) ?: break
      val candidatePrefix = text.substring(0, match.range.first).trim()
      val strippedSegment = match.value.trim()

      if (countLetters(candidatePrefix) < 2) break

      val lastWord = candidatePrefix.split(Regex("\\s+")).lastOrNull() ?: ""
      if (TRAILING_WORD_GUARD_RE.matches(lastWord)) break

      if (strippedSegment == "O" && !MULTI_SPACE_O_RE.containsMatchIn(text)) break

      text = candidatePrefix
    }

    return text.trim()
  }

  private fun isPureManaCostLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return true
    if (countLetters(trimmed) < 2) return true
    return PURE_MANA_COST_LINE_RE.matches(trimmed)
  }

  private fun looksLikeCollectorLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return false

    val setLangMatch = COLLECTOR_SET_LANG_RE.find(trimmed)
    if (setLangMatch != null && isPlausibleSetCodeToken(setLangMatch.groupValues[1])) {
      return true
    }

    if (COLLECTOR_SPACE_SET_LANG_RE.containsMatchIn(trimmed)) {
      val firstTok = trimmed.split(Regex("\\s+")).firstOrNull() ?: ""
      if (isPlausibleSetCodeToken(firstTok)) {
        return true
      }
    }

    val rarityNumMatch = COLLECTOR_RARITY_NUM_RE.find(trimmed)
    if (rarityNumMatch != null) {
      val num = rarityNumMatch.groupValues[2]
      if (num.any { it.isDigit() } && (!isLikelyCopyrightYear(num) || num.startsWith("0"))) {
        return true
      }
    }

    val leadingRarityMatch = COLLECTOR_LEADING_RARITY_NUM_RE.find(trimmed)
    if (leadingRarityMatch != null) {
      val num = leadingRarityMatch.groupValues[2]
      if (!isLikelyCopyrightYear(num) || num.startsWith("0")) {
        return true
      }
    }

    if (COLLECTOR_FRACTION_RE.containsMatchIn(trimmed)) {
      return true
    }

    if (COLLECTOR_PADDED_NUM_RE.containsMatchIn(trimmed)) {
      return true
    }

    return false
  }

  private fun isBoilerplateLine(raw: String): Boolean {
    val lower = raw.lowercase()
    return lower.contains("wizards of the coast") ||
      lower.contains("illustrated by") ||
      lower.contains("illus.") ||
      lower.contains("™ & ©") ||
      lower.contains("tm & ©") ||
      lower.contains("© 199") ||
      lower.contains("© 20")
  }

  private fun isCopyrightOnlyLine(raw: String): Boolean {
    return isBoilerplateLine(raw) && !looksLikeCollectorLine(raw)
  }

  private fun looksLikeAdjacentSetCodeLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || isBoilerplateLine(trimmed)) return false
    val firstTok = trimmed.split(Regex("[\\s·•\\-|.,:]+")).firstOrNull() ?: ""
    return SET_CODE_ADJACENT_RE.matches(firstTok) && isPlausibleSetCodeToken(firstTok)
  }

  private fun extractTitleFromLines(
    lines: List<DetectedLine>,
    imgW: Int,
    imgH: Int
  ): ExtractedTitle {
    if (imgW <= 0 || imgH <= 0 || lines.isEmpty()) {
      return ExtractedTitle("", 0.0, emptyList())
    }

    val sorted = sortLinesTopThenLeft(lines)
    val strong = ArrayList<Pair<String, Double>>(MAX_CANDIDATE_LINES)
    val short = ArrayList<Pair<String, Double>>(2)
    val seen = HashSet<String>()

    for (line in sorted) {
      val raw = line.text.trim()
      if (raw.isEmpty()) continue
      if (isBoilerplateLine(raw) || looksLikeCollectorLine(raw) || isPureManaCostLine(raw)) {
        continue
      }

      val cleaned = cleanCandidateTitleLine(raw)
      if (cleaned.isEmpty() || countLetters(cleaned) < 2) continue
      if (STANDALONE_TYPE_LINE_RE.matches(cleaned)) continue
      if (cleaned.length > 56 || cleaned.contains(". ")) continue

      val key = cleaned.lowercase()
      if (!seen.add(key)) continue

      if (cleaned.length >= 3 && countAlnum(cleaned) >= 3) {
        strong.add(Pair(cleaned, line.confidence))
        if (strong.size >= MAX_CANDIDATE_LINES) break
      } else if (short.size < 2) {
        short.add(Pair(cleaned, line.confidence))
      }
    }

    val ordered = if (strong.isNotEmpty()) strong else short
    if (ordered.isEmpty()) {
      return ExtractedTitle("", 0.0, emptyList())
    }

    return ExtractedTitle(
      titleText = ordered[0].first,
      titleConfidence = ordered[0].second,
      candidateLines = ordered.take(MAX_CANDIDATE_LINES).map { it.first }
    )
  }

  private fun extractTaskACollectorLines(
    lines: List<DetectedLine>,
    imgW: Int,
    imgH: Int
  ): ExtractedCollector {
    if (imgW <= 0 || imgH <= 0 || lines.isEmpty()) {
      return ExtractedCollector(emptyList(), "", 0.0)
    }

    val sorted = sortLinesTopThenLeft(lines)
    val selected = ArrayList<String>()
    val seen = HashSet<String>()
    var confSum = 0.0
    var confCount = 0

    for (i in sorted.indices) {
      val line = sorted[i]
      val text = line.text.trim()
      if (text.isEmpty()) continue

      if (looksLikeCollectorLine(text)) {
        if (seen.add(text.lowercase())) {
          selected.add(text)
          confSum += line.confidence
          confCount += 1
        }
        val next = sorted.getOrNull(i + 1)
        if (next != null && (next.top - line.top) <= imgH * 0.10) {
          val nextText = next.text.trim()
          if (
            nextText.isNotEmpty() &&
            !looksLikeCollectorLine(nextText) &&
            looksLikeAdjacentSetCodeLine(nextText) &&
            seen.add(nextText.lowercase())
          ) {
            selected.add(nextText)
            confSum += next.confidence
            confCount += 1
          }
        }
      }
    }

    val avgConf = if (confCount > 0) confSum / confCount else 0.0
    return ExtractedCollector(selected, selected.joinToString("\n"), avgConf)
  }

  private fun combineCollectorLines(
    taskBLines: List<DetectedLine>,
    taskBImgW: Int,
    taskBImgH: Int,
    taskACollectorLines: List<String>,
    taskACollectorConfidence: Double
  ): ExtractedCollector {
    val sortedB = sortLinesTopThenLeft(taskBLines)
    val matched = ArrayList<String>()
    val seen = HashSet<String>()
    var confSum = 0.0
    var confCount = 0

    fun addLine(text: String, conf: Double) {
      val trimmed = text.trim()
      if (trimmed.isEmpty()) return
      if (!seen.add(trimmed.lowercase())) return
      matched.add(trimmed)
      confSum += conf
      confCount += 1
    }

    for (i in sortedB.indices) {
      val line = sortedB[i]
      val text = line.text.trim()
      if (text.isEmpty()) continue

      if (looksLikeCollectorLine(text)) {
        addLine(text, line.confidence)
        val next = sortedB.getOrNull(i + 1)
        if (next != null && (taskBImgH <= 0 || (next.top - line.top) <= taskBImgH * 0.25)) {
          val nextText = next.text.trim()
          if (
            nextText.isNotEmpty() &&
            !looksLikeCollectorLine(nextText) &&
            looksLikeAdjacentSetCodeLine(nextText)
          ) {
            addLine(nextText, next.confidence)
          }
        }
      }
    }

    val taskAConf = if (taskACollectorConfidence > 0.0) taskACollectorConfidence else DEFAULT_FALLBACK_CONFIDENCE
    for (lineText in taskACollectorLines) {
      addLine(lineText, taskAConf)
    }

    if (matched.isNotEmpty()) {
      val avgConf = if (confCount > 0) confSum / confCount else DEFAULT_FALLBACK_CONFIDENCE
      return ExtractedCollector(matched, matched.joinToString("\n"), avgConf)
    }

    val nonCopyrightB = sortedB.filter {
      !isCopyrightOnlyLine(it.text) && (taskBImgW <= 0 || it.text.trim().length <= 48)
    }
    if (nonCopyrightB.isEmpty()) {
      return ExtractedCollector(emptyList(), "", 0.0)
    }

    val lowerHalf = if (taskBImgH > 0) {
      nonCopyrightB.filter { it.top >= taskBImgH * 0.45 }
    } else {
      nonCopyrightB
    }
    val pool = if (lowerHalf.isNotEmpty()) lowerHalf else nonCopyrightB.takeLast(1)
    val tail = pool.takeLast(2)
    val fallbackLines = tail.map { it.text.trim() }
    val avgConf = tail.sumOf { it.confidence } / tail.size.toDouble()
    return ExtractedCollector(fallbackLines, fallbackLines.joinToString("\n"), avgConf)
  }

  private fun mergeCandidateLists(primary: List<String>, secondary: List<String>): List<String> {
    val merged = ArrayList<String>(MAX_CANDIDATE_LINES)
    val seen = HashSet<String>()
    for (item in primary) {
      if (merged.size >= MAX_CANDIDATE_LINES) break
      if (seen.add(item.lowercase())) merged.add(item)
    }
    for (item in secondary) {
      if (merged.size >= MAX_CANDIDATE_LINES) break
      if (seen.add(item.lowercase())) merged.add(item)
    }
    return merged
  }

  /**
   * Derives a dark-inverted (`255 - v`) + soft-stretched upper sub-bitmap from Task A's
   * grayscale bitmap on the background executor (0 ms camera-thread cost).
   */
  private fun createInvertedSubBitmap(
    source: Bitmap,
    widthRatio: Double,
    heightRatio: Double,
    enhanceContrast: Boolean
  ): Bitmap? {
    if (source.isRecycled) return null
    val subW = (source.width * widthRatio).roundToInt().coerceIn(8, source.width)
    val subH = (source.height * heightRatio).roundToInt().coerceIn(8, source.height)
    val total = subW * subH
    val srcPixels = IntArray(total)
    source.getPixels(srcPixels, 0, subW, 0, 0, subW, subH)

    val inverted = IntArray(total)
    val histogram = IntArray(256)
    for (i in 0 until total) {
      val gray = srcPixels[i] and 0xFF
      val inv = 255 - gray
      inverted[i] = inv
      histogram[inv] += 1
    }

    val pLowTarget = (total * 0.04).toInt()
    val pHighTarget = (total * 0.96).toInt()
    var lowCut = 0
    var highCut = 255
    var foundLow = false
    var acc = 0
    for (i in 0..255) {
      acc += histogram[i]
      if (!foundLow && acc >= pLowTarget) {
        lowCut = i
        foundLow = true
      }
      if (acc >= pHighTarget) {
        highCut = i
        break
      }
    }

    val span = max(1, highCut - lowCut)
    val shouldStretch = enhanceContrast && span >= 16 && span < 245

    val outPixels = IntArray(total)
    for (i in 0 until total) {
      val v = if (shouldStretch) {
        (((inverted[i] - lowCut) * 255) / span).coerceIn(0, 255)
      } else {
        inverted[i]
      }
      outPixels[i] = Color.argb(255, v, v, v)
    }

    val bitmap = Bitmap.createBitmap(subW, subH, Bitmap.Config.ARGB_8888)
    bitmap.setPixels(outPixels, 0, subW, 0, 0, subW, subH)
    return bitmap
  }

  // ---------------------------------------------------------------------------
  // Stage 0 Full-Frame Y-Plane Stats & Signatures
  // ---------------------------------------------------------------------------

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
    if (a == null || b == null) return 0.0
    val len = min(a.size, b.size)
    if (len == 0) return 0.0

    var meanA = 0.0
    var meanB = 0.0
    var l1Sum = 0.0
    for (i in 0 until len) {
      val va = a[i]
      val vb = b[i]
      meanA += va
      meanB += vb
      l1Sum += abs(vb - va)
    }
    meanA /= len.toDouble()
    meanB /= len.toDouble()

    var varA = 0.0
    var varB = 0.0
    var cov = 0.0
    for (i in 0 until len) {
      val da = a[i] - meanA
      val db = b[i] - meanB
      varA += da * da
      varB += db * db
      cov += da * db
    }
    varA /= len.toDouble()
    varB /= len.toDouble()
    cov /= len.toDouble()

    if (varA > 1e-4 && varB > 1e-4) {
      val corr = (cov / sqrt(varA * varB)).coerceIn(-1.0, 1.0)
      return (1.0 - corr).coerceIn(0.0, 1.0)
    }
    return min(1.0, l1Sum / len.toDouble())
  }

  private fun parseDoubleCsv(params: Map<String, Any>?, key: String): List<Double>? {
    val raw = params?.get(key) as? String ?: return null
    if (raw.isEmpty()) return null
    val out = ArrayList<Double>(64)
    var start = 0
    val len = raw.length
    while (start < len) {
      val commaIdx = raw.indexOf(',', start)
      val end = if (commaIdx == -1) len else commaIdx
      if (end > start) {
        val value = raw.substring(start, end).trim().toDoubleOrNull()
        if (value != null && value.isFinite()) {
          out.add(value)
        }
      }
      if (commaIdx == -1) break
      start = commaIdx + 1
    }
    return if (out.isEmpty()) null else out
  }

  private fun readDoubleList(params: Map<String, Any>?, key: String): List<Double>? {
    val raw = params?.get(key) ?: return null
    if (raw is List<*>) {
      if (raw.isEmpty()) return null
      val out = ArrayList<Double>(raw.size)
      for (item in raw) {
        val value = (item as? Number)?.toDouble() ?: continue
        if (value.isFinite()) out.add(value)
      }
      return if (out.isEmpty()) null else out
    }
    if (raw is DoubleArray) {
      if (raw.isEmpty()) return null
      return raw.toList()
    }
    return null
  }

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
    statsRect: NormalizedRect
  ): YPlaneStats {
    val x0 = (statsRect.x * uprightWidth).roundToInt().coerceIn(0, uprightWidth - 1)
    val y0 = (statsRect.y * uprightHeight).roundToInt().coerceIn(0, uprightHeight - 1)
    val roiW = max(8, (statsRect.width * uprightWidth).roundToInt()).coerceAtMost(uprightWidth - x0)
    val roiH = max(8, (statsRect.height * uprightHeight).roundToInt()).coerceAtMost(uprightHeight - y0)

    // 1. Dense area-averaged 8x8 full-frame cells -> z-scored exposure-immune signature + meanLuma + glare
    val gridSize = 8
    val rawCells = DoubleArray(gridSize * gridSize)
    var totalLuma = 0.0
    var saturatedSamples = 0
    var totalSamples = 0

    for (gy in 0 until gridSize) {
      val cellY0 = y0 + (gy * roiH) / gridSize
      val cellY1 = y0 + ((gy + 1) * roiH) / gridSize
      val stepY = max(1, (cellY1 - cellY0) / 6)

      for (gx in 0 until gridSize) {
        val cellX0 = x0 + (gx * roiW) / gridSize
        val cellX1 = x0 + ((gx + 1) * roiW) / gridSize
        val stepX = max(1, (cellX1 - cellX0) / 6)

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
            if (luma >= GLARE_LUMA_THRESHOLD) {
              saturatedSamples += 1
            }
            totalSamples += 1
            px += stepX
          }
          py += stepY
        }

        rawCells[gy * gridSize + gx] = if (cellCount > 0) cellSum / cellCount.toDouble() else 0.0
      }
    }

    var cellMean = 0.0
    for (v in rawCells) cellMean += v
    cellMean /= rawCells.size.toDouble()

    var cellVar = 0.0
    for (v in rawCells) {
      val d = v - cellMean
      cellVar += d * d
    }
    val cellStd = sqrt(cellVar / rawCells.size.toDouble())

    val signature = ArrayList<Double>(rawCells.size)
    if (cellStd < ZSCORE_MIN_STD) {
      for (i in rawCells.indices) signature.add(0.0)
    } else {
      for (v in rawCells) signature.add((v - cellMean) / cellStd)
    }

    // 2. 4x4 tile 4-neighbor Laplacian variance -> mean of top 3 tiles (top quartile).
    //    Ensures a sharp off-center or partial card passes even if 75% of the frame is blank white!
    val tileGrid = 4
    val tileVars = DoubleArray(tileGrid * tileGrid)
    val tileSamplesPerAxis = 8

    for (ty in 0 until tileGrid) {
      val tileY0 = y0 + (ty * roiH) / tileGrid
      val tileY1 = y0 + ((ty + 1) * roiH) / tileGrid
      val tileH = tileY1 - tileY0
      val stepY = max(2, tileH / tileSamplesPerAxis)

      for (tx in 0 until tileGrid) {
        val tileX0 = x0 + (tx * roiW) / tileGrid
        val tileX1 = x0 + ((tx + 1) * roiW) / tileGrid
        val tileW = tileX1 - tileX0
        val stepX = max(2, tileW / tileSamplesPerAxis)

        var lapSum = 0.0
        var lapSqSum = 0.0
        var lapCount = 0

        var py = max(1, tileY0 + stepY / 2)
        val maxPy = min(uprightHeight - 2, tileY1 - 1)
        while (py <= maxPy) {
          var px = max(1, tileX0 + stepX / 2)
          val maxPx = min(uprightWidth - 2, tileX1 - 1)
          while (px <= maxPx) {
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

        tileVars[ty * tileGrid + tx] = if (lapCount > 0) {
          val meanLap = lapSum / lapCount
          max(0.0, (lapSqSum / lapCount) - (meanLap * meanLap))
        } else {
          0.0
        }
      }
    }

    tileVars.sort()
    val sharpness = (tileVars[13] + tileVars[14] + tileVars[15]) / 3.0
    val meanLuma = if (totalSamples > 0) totalLuma / totalSamples else 0.0
    val glareRatio = if (totalSamples > 0) saturatedSamples.toDouble() / totalSamples.toDouble() else 0.0

    return YPlaneStats(
      meanLuma = meanLuma,
      sharpness = sharpness,
      glareRatio = glareRatio,
      lumaSignature = signature
    )
  }

  /**
   * Crops a single upright ROI directly from the Y-plane into a compact grayscale `Bitmap`
   * with optional up-to-2x bilinear upscale, optional forced polarity inversion (`255 - v`),
   * and fast bilinearly-interpolated local/band percentile contrast stretch so bright white
   * chute margins never crush contrast on smoky/extended-art title bars or tiny collector codes.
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
    enhanceContrast: Boolean,
    forceInvert: Boolean,
    upscaleIfNarrow: Boolean,
    bandRows: Int = 1,
    bandCols: Int = 1
  ): Bitmap? {
    val x0 = (roi.x * uprightWidth).roundToInt().coerceIn(0, uprightWidth - 1)
    val y0 = (roi.y * uprightHeight).roundToInt().coerceIn(0, uprightHeight - 1)
    val cropW = (roi.width * uprightWidth).roundToInt().coerceIn(1, uprightWidth - x0)
    val cropH = (roi.height * uprightHeight).roundToInt().coerceIn(1, uprightHeight - y0)

    if (cropW < 8 || cropH < 8) {
      return null
    }

    val scale = when {
      cropW > maxTargetWidth -> maxTargetWidth.toDouble() / cropW.toDouble()
      upscaleIfNarrow && cropW < maxTargetWidth ->
        min(2.0, maxTargetWidth.toDouble() / cropW.toDouble())
      else -> 1.0
    }
    val outW = max(8, (cropW * scale).roundToInt())
    val outH = max(8, (cropH * scale).roundToInt())

    val total = outW * outH
    val oriented = IntArray(total)
    val useBilinear = scale > 1.01
    val maxUx = x0 + cropW - 1
    val maxUy = y0 + cropH - 1

    for (dy in 0 until outH) {
      val rowOffset = dy * outW
      if (useBilinear) {
        val srcYf = y0 + ((dy + 0.5) * cropH.toDouble() / outH.toDouble()) - 0.5
        val uy0 = srcYf.toInt().coerceIn(y0, maxUy)
        val uy1 = min(maxUy, uy0 + 1)
        val fy = (srcYf - uy0).coerceIn(0.0, 1.0)
        val iy0 = 1.0 - fy

        for (dx in 0 until outW) {
          val srcXf = x0 + ((dx + 0.5) * cropW.toDouble() / outW.toDouble()) - 0.5
          val ux0 = srcXf.toInt().coerceIn(x0, maxUx)
          val ux1 = min(maxUx, ux0 + 1)
          val fx = (srcXf - ux0).coerceIn(0.0, 1.0)
          val ix0 = 1.0 - fx

          val v00 = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux0, uy0)
          val v10 = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux1, uy0)
          val v01 = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux0, uy1)
          val v11 = sampleUprightLuma(yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux1, uy1)

          val top = v00 * ix0 + v10 * fx
          val bot = v01 * ix0 + v11 * fx
          val raw = (top * iy0 + bot * fy).roundToInt().coerceIn(0, 255)
          oriented[rowOffset + dx] = if (forceInvert) 255 - raw else raw
        }
      } else {
        val uy = y0 + ((dy * cropH) / outH)
        for (dx in 0 until outW) {
          val ux = x0 + ((dx * cropW) / outW)
          val raw = sampleUprightLuma(
            yBuffer, srcWidth, srcHeight, rowStride, pixelStride, rotationDegrees, ux, uy
          )
          oriented[rowOffset + dx] = if (forceInvert) 255 - raw else raw
        }
      }
    }

    val pixels = IntArray(total)
    if (!enhanceContrast) {
      for (i in 0 until total) {
        val v = oriented[i]
        pixels[i] = Color.argb(255, v, v, v)
      }
    } else {
      val rows = max(1, min(bandRows, outH / 8))
      val cols = max(1, min(bandCols, outW / 8))
      val lowPct = if (forceInvert) 0.01 else 0.04
      val highPct = 0.96

      val tileLows = DoubleArray(rows * cols)
      val tileHighs = DoubleArray(rows * cols)
      val tileHist = IntArray(256)

      for (by in 0 until rows) {
        val ry0 = (by * outH) / rows
        val ry1 = ((by + 1) * outH) / rows
        for (bx in 0 until cols) {
          val rx0 = (bx * outW) / cols
          val rx1 = ((bx + 1) * outW) / cols
          tileHist.fill(0)
          var count = 0
          for (y in ry0 until ry1) {
            val rowOff = y * outW
            for (x in rx0 until rx1) {
              tileHist[oriented[rowOff + x]] += 1
              count += 1
            }
          }

          var lowCut = 0
          var highCut = 255
          if (count > 0) {
            val pLowTarget = max(1, (count * lowPct).toInt())
            val pHighTarget = max(pLowTarget, (count * highPct).toInt())
            var foundLow = false
            var acc = 0
            for (i in 0..255) {
              acc += tileHist[i]
              if (!foundLow && acc >= pLowTarget) {
                lowCut = i
                foundLow = true
              }
              if (acc >= pHighTarget) {
                highCut = i
                break
              }
            }
          }

          val span = highCut - lowCut
          val idx = by * cols + bx
          if (span >= 18 && span < 245) {
            tileLows[idx] = lowCut.toDouble()
            tileHighs[idx] = highCut.toDouble()
          } else {
            tileLows[idx] = 0.0
            tileHighs[idx] = 255.0
          }
        }
      }

      val bandH = outH.toDouble() / rows.toDouble()
      val bandW = outW.toDouble() / cols.toDouble()
      for (dy in 0 until outH) {
        val fyCoord = ((dy + 0.5) / bandH) - 0.5
        val by0 = (if (fyCoord < 0.0) 0 else fyCoord.toInt()).coerceIn(0, rows - 1)
        val by1 = min(rows - 1, by0 + 1)
        val wy = (fyCoord - by0).coerceIn(0.0, 1.0)
        val iwy = 1.0 - wy
        val rowOff = dy * outW

        for (dx in 0 until outW) {
          val fxCoord = ((dx + 0.5) / bandW) - 0.5
          val bx0 = (if (fxCoord < 0.0) 0 else fxCoord.toInt()).coerceIn(0, cols - 1)
          val bx1 = min(cols - 1, bx0 + 1)
          val wx = (fxCoord - bx0).coerceIn(0.0, 1.0)
          val iwx = 1.0 - wx

          val i00 = by0 * cols + bx0
          val i10 = by0 * cols + bx1
          val i01 = by1 * cols + bx0
          val i11 = by1 * cols + bx1

          val localLow =
            (tileLows[i00] * iwx + tileLows[i10] * wx) * iwy +
              (tileLows[i01] * iwx + tileLows[i11] * wx) * wy
          val localHigh =
            (tileHighs[i00] * iwx + tileHighs[i10] * wx) * iwy +
              (tileHighs[i01] * iwx + tileHighs[i11] * wx) * wy

          val localSpan = max(16.0, localHigh - localLow)
          val v = (((oriented[rowOff + dx].toDouble() - localLow) * 255.0) / localSpan)
            .roundToInt()
            .coerceIn(0, 255)
          pixels[rowOff + dx] = Color.argb(255, v, v, v)
        }
      }
    }

    val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
    bitmap.setPixels(pixels, 0, outW, 0, 0, outW, outH)
    return bitmap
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
    if (candidateLines.isNotEmpty()) {
      map["candidateLines"] = ArrayList(candidateLines)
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
      candidateLines = emptyList(),
      stats = YPlaneStats(0.0, 0.0, 0.0, emptyList()),
      ocrSkipped = ocrSkipped,
      asyncResult = false,
      startNs = startNs
    )
  }
}
