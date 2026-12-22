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
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Thin native VisionCamera v4 Frame Processor Plugin (`"scanCardRois"`).
 *
 * Stage 0 (native Y-plane):
 * - Computes `meanLuma`, `sharpness` (4-neighbor Laplacian variance), `glareRatio`
 *   (saturated pixel ratio >= 248), and an 8x8 downsampled `lumaSignature` inside
 *   the portrait card guide ROI with zero full-frame bitmap allocations.
 * - Tracks previous frame luma signature natively to skip OCR during rapid hand motion
 *   and skips OCR in `<1 ms` when holding a latched card whose signature delta stays
 *   below `wakeOcrDelta`.
 *
 * Stage 1 (native dual-ROI crop + concurrent ML Kit):
 * - Only when motion/latch/sharpness/glare gates pass, crops ONLY the top title strip
 *   (~6%-16% of the card guide) and bottom collector strip (~88%-98% of the card guide)
 *   directly from the Y-plane into compact upright grayscale bitmaps (`<= 480 px` wide),
 *   applies a fast local contrast stretch, and runs both ML Kit Text Recognition tasks
 *   concurrently via `Tasks.whenAllComplete`.
 */
@DoNotStrip
@Keep
class ManadrainOcrFrameProcessorPlugin(
  @Suppress("UNUSED_PARAMETER") proxy: VisionCameraProxy,
  @Suppress("UNUSED_PARAMETER") options: Map<String, Any>?
) : FrameProcessorPlugin() {

  private val recognizer: TextRecognizer =
    TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)

  @Volatile
  private var prevLumaSignature: List<Double>? = null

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

  override fun callback(frame: Frame, params: Map<String, Any>?): Any {
    val startNs = System.nanoTime()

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

    val titleYStart = readDouble(params, "titleYStart", 0.06).coerceIn(0.0, 0.45)
    val titleYEnd = readDouble(params, "titleYEnd", 0.16).coerceIn(titleYStart + 0.02, 0.50)
    val bottomYStart = readDouble(params, "bottomYStart", 0.88).coerceIn(0.55, 0.96)
    val bottomYEnd = readDouble(params, "bottomYEnd", 0.98).coerceIn(bottomYStart + 0.02, 1.0)

    val minSharpness = readDouble(params, "minSharpness", 18.0)
    val maxGlareRatio = readDouble(params, "maxGlareRatio", 0.18)
    val minMeanLuma = readDouble(params, "minMeanLuma", 12.0)
    val maxMotionDelta = readDouble(params, "maxMotionDelta", 0.11)
    val runOcr = readBoolean(params, "runOcr", true)
    val skipOcrIfGated = readBoolean(params, "skipOcrIfGated", true)
    val enhanceContrast = readBoolean(params, "enhanceContrast", true)
    val timeoutMs = readDouble(params, "ocrTimeoutMs", 220.0).toLong().coerceIn(50L, 1000L)
    val isLatched = readBoolean(params, "isLatched", false)
    val wakeOcrDelta = readDouble(params, "wakeOcrDelta", 0.14)
    val latchedSignature = readDoubleList(params, "latchedSignature")

    // Stage 0: Fast Y-plane luma, sharpness, glare, and 8x8 signature inside card guide
    val stats = computeYPlaneStats(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      cardRect = cardRect
    )

    // Native frame-to-frame motion delta (skip bitmaps + ML Kit immediately when moving fast)
    val motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if (stats.lumaSignature.isNotEmpty()) {
      prevLumaSignature = stats.lumaSignature
    }

    // Native latched idle fast-skip (<1 ms, zero bitmap allocations, zero ML Kit calls)
    val latchedIdle =
      isLatched &&
        latchedSignature != null &&
        latchedSignature.isNotEmpty() &&
        stats.lumaSignature.isNotEmpty() &&
        computeSignatureDelta(latchedSignature, stats.lumaSignature) < wakeOcrDelta

    val gatedOut =
      !runOcr ||
        latchedIdle ||
        (skipOcrIfGated &&
          (motionDelta > maxMotionDelta ||
            stats.meanLuma < minMeanLuma ||
            stats.sharpness < minSharpness ||
            stats.glareRatio > maxGlareRatio))

    if (gatedOut) {
      return buildResultMap(
        titleText = "",
        bottomText = "",
        titleConfidence = 0.0,
        bottomConfidence = 0.0,
        stats = stats,
        ocrSkipped = true,
        startNs = startNs
      )
    }

    // Stage 1: Native dual-ROI crop (top title ~6%-16%, bottom collector strip ~88%-98%)
    val titleRect = NormalizedRect(
      x = cardRect.x + cardRect.width * 0.04,
      y = cardRect.y + cardRect.height * titleYStart,
      width = cardRect.width * 0.92,
      height = cardRect.height * (titleYEnd - titleYStart)
    )

    val bottomRect = NormalizedRect(
      x = cardRect.x + cardRect.width * 0.03,
      y = cardRect.y + cardRect.height * bottomYStart,
      width = cardRect.width * 0.94,
      height = cardRect.height * (bottomYEnd - bottomYStart)
    )

    var titleBitmap: Bitmap? = null
    var bottomBitmap: Bitmap? = null
    var titleTask: Task<Text>? = null
    var bottomTask: Task<Text>? = null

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

      // Launch both ML Kit recognition tasks concurrently and await once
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
        try {
          Tasks.await(Tasks.whenAllComplete(pendingTasks), timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
          // Timed out or interrupted; read any completed strip below
        }
      }

      val titleOcr = extractCompletedOcr(titleTask)
      val bottomOcr = extractCompletedOcr(bottomTask)

      return buildResultMap(
        titleText = titleOcr.text,
        bottomText = bottomOcr.text,
        titleConfidence = titleOcr.confidence,
        bottomConfidence = bottomOcr.confidence,
        stats = stats,
        ocrSkipped = false,
        startNs = startNs
      )
    } finally {
      val tTask = titleTask
      val tBmp = titleBitmap
      if (tTask == null || tTask.isComplete) {
        tBmp?.recycle()
      } else if (tBmp != null) {
        tTask.addOnCompleteListener { tBmp.recycle() }
      }

      val bTask = bottomTask
      val bBmp = bottomBitmap
      if (bTask == null || bTask.isComplete) {
        bBmp?.recycle()
      } else if (bBmp != null) {
        bTask.addOnCompleteListener { bBmp.recycle() }
      }
    }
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
    // ML Kit Latin recognizer may report 0.0f on some models; fallback to high baseline when non-empty
    return 0.88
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

    // 2. Fast strided 4-neighbor Laplacian variance across card guide interior (sharpness proxy)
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
   * `Bitmap` with optional fast local contrast stretch (5th–95th percentile).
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
    val w = ((raw?.get("width") as? Number)?.toDouble() ?: defaultW).coerceIn(0.1, 1.0 - x)
    val h = ((raw?.get("height") as? Number)?.toDouble() ?: defaultH).coerceIn(0.1, 1.0 - y)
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
    ocrSkipped: Boolean,
    startNs: Long
  ): Map<String, Any> {
    val nativeMs = (System.nanoTime() - startNs) / 1_000_000.0
    val map = HashMap<String, Any>(10)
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
    return map
  }

  private fun emptyResult(startNs: Long, ocrSkipped: Boolean): Map<String, Any> {
    return buildResultMap(
      titleText = "",
      bottomText = "",
      titleConfidence = 0.0,
      bottomConfidence = 0.0,
      stats = YPlaneStats(0.0, 0.0, 0.0, emptyList()),
      ocrSkipped = ocrSkipped,
      startNs = startNs
    )
  }
}
