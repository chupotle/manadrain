package com.manadrain.ocr

import android.graphics.Bitmap
import android.graphics.Color
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

internal data class NormalizedRect(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double
)

internal data class StitchedOcrBitmap(
  val bitmap: Bitmap,
  val titleHeight: Int,
  val separatorHeight: Int
)

internal data class YPlaneStats(
  val meanLuma: Double,
  val sharpness: Double,
  val glareRatio: Double,
  val lumaSignature: List<Double>
)

/**
 * Y-plane luma statistics, exposure-immune z-scored signature motion delta,
 * ROI resolution, and upright grayscale / stitched / inverted bitmap cropping.
 */
internal object YuvFrameImageOps {
  private const val ZSCORE_MIN_STD = 2.0
  private const val GLARE_LUMA_THRESHOLD = 250
  internal val LOWER_COLLECTOR_OCR_RECT = NormalizedRect(0.0, 0.55, 0.85, 0.45)

  /**
   * Derives a dark-inverted (`255 - v`) + soft-stretched upper sub-bitmap from Task A's
   * grayscale bitmap on the background executor (0 ms camera-thread cost).
   */
  fun createInvertedSubBitmap(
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

  fun signaturesDiffer(a: List<Double>?, b: List<Double>?): Boolean {
    if (a == null && b == null) return false
    if (a == null || b == null) return true
    if (a.size != b.size) return true
    for (i in a.indices) {
      if (abs(a[i] - b[i]) > 1e-4) return true
    }
    return false
  }

  fun computeSignatureDelta(a: List<Double>?, b: List<Double>?): Double {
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

  fun parseDoubleCsv(params: Map<String, Any>?, key: String): List<Double>? {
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

  fun readDoubleList(params: Map<String, Any>?, key: String): List<Double>? {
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

  fun computeYPlaneStats(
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
   * Computes a tight card-relative top title bar crop (top 22% of the detected portrait card)
   * so ML Kit sees ONLY the card title with zero art/type-line/rules-text distraction.
   */
  fun resolveTitleRoi(
    cardRect: ArtHashCardRect?,
    uprightWidth: Int,
    uprightHeight: Int
  ): NormalizedRect? {
    if (cardRect == null || cardRect.width < 0.25 || cardRect.height < 0.22) {
      return null
    }
    val physAspect =
      (cardRect.width * uprightWidth.toDouble()) / max(1.0, cardRect.height * uprightHeight.toDouble())
    if (physAspect < 0.55 || physAspect > 0.88) {
      return null
    }
    val left = max(0.0, cardRect.x - cardRect.width * 0.02)
    val right = min(1.0, cardRect.x + cardRect.width * 1.02)
    val top = max(0.0, cardRect.y - cardRect.height * 0.01)
    val bottom = min(1.0, cardRect.y + cardRect.height * 0.22)
    val w = right - left
    val h = bottom - top
    if (w < 0.12 || h < 0.03) {
      return null
    }
    return NormalizedRect(left, top, w, h)
  }

  /**
   * Crops the card's tight top title band (normal polarity) and bottom-left collector strip
   * (inverted polarity) and stitches them vertically into a single compact grayscale Bitmap
   * (~480x160px) separated by a 16px white bar so ML Kit reads BOTH in one ~50-80ms pass.
   */
  fun cropStitchedTitleAndCollectorBitmap(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    rowStride: Int,
    pixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int,
    titleRoi: NormalizedRect,
    collectorRoi: NormalizedRect,
    enhanceContrast: Boolean
  ): StitchedOcrBitmap? {
    val titleBmp = cropUprightGrayscaleBitmap(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      roi = titleRoi,
      maxTargetWidth = 480,
      enhanceContrast = enhanceContrast,
      forceInvert = false,
      upscaleIfNarrow = false,
      bandRows = 1,
      bandCols = 2
    ) ?: return null

    val collectorBmp = cropUprightGrayscaleBitmap(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rowStride = rowStride,
      pixelStride = pixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      roi = collectorRoi,
      maxTargetWidth = 480,
      enhanceContrast = enhanceContrast,
      forceInvert = true,
      upscaleIfNarrow = true,
      bandRows = 1,
      bandCols = 2
    )

    if (collectorBmp == null) {
      return StitchedOcrBitmap(titleBmp, titleBmp.height, 0)
    }

    return try {
      val sepH = 16
      val outW = max(titleBmp.width, collectorBmp.width)
      val outH = titleBmp.height + sepH + collectorBmp.height
      val stitchedPixels = IntArray(outW * outH) { Color.WHITE }

      val tW = titleBmp.width
      val tH = titleBmp.height
      val tPix = IntArray(tW * tH)
      titleBmp.getPixels(tPix, 0, tW, 0, 0, tW, tH)
      for (y in 0 until tH) {
        System.arraycopy(tPix, y * tW, stitchedPixels, y * outW, tW)
      }

      val cW = collectorBmp.width
      val cH = collectorBmp.height
      val cPix = IntArray(cW * cH)
      collectorBmp.getPixels(cPix, 0, cW, 0, 0, cW, cH)
      val cStartY = tH + sepH
      for (y in 0 until cH) {
        System.arraycopy(cPix, y * cW, stitchedPixels, (cStartY + y) * outW, cW)
      }

      val stitchedBmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
      stitchedBmp.setPixels(stitchedPixels, 0, outW, 0, 0, outW, outH)
      StitchedOcrBitmap(stitchedBmp, tH, sepH)
    } finally {
      if (!titleBmp.isRecycled) titleBmp.recycle()
      if (!collectorBmp.isRecycled) collectorBmp.recycle()
    }
  }

  /**
   * Computes a tight card-relative bottom-left collector crop when a valid MTG card rectangle
   * was detected on a light background (e.g. white card-slinger chute), falling back seamlessly
   * to the wide `LOWER_COLLECTOR_OCR_RECT` on dark playmats or invalid bounds.
   */
  fun resolveCollectorRoi(
    cardRect: ArtHashCardRect?,
    uprightWidth: Int,
    uprightHeight: Int
  ): NormalizedRect {
    if (cardRect == null || cardRect.width < 0.25 || cardRect.height < 0.22) {
      return LOWER_COLLECTOR_OCR_RECT
    }
    val physAspect =
      (cardRect.width * uprightWidth.toDouble()) / max(1.0, cardRect.height * uprightHeight.toDouble())
    if (physAspect < 0.55 || physAspect > 0.88) {
      return LOWER_COLLECTOR_OCR_RECT
    }
    val left = max(0.0, cardRect.x - cardRect.width * 0.02)
    val right = min(1.0, cardRect.x + cardRect.width * 0.65)
    val top = max(0.0, cardRect.y + cardRect.height * 0.80)
    val bottom = min(1.0, cardRect.y + cardRect.height * 1.02)
    val w = right - left
    val h = bottom - top
    if (w < 0.05 || h < 0.03) {
      return LOWER_COLLECTOR_OCR_RECT
    }
    return NormalizedRect(left, top, w, h)
  }

  /**
   * Crops a single upright ROI directly from the Y-plane into a compact grayscale `Bitmap`
   * with optional up-to-3x bilinear upscale, optional forced polarity inversion (`255 - v`),
   * and fast bilinearly-interpolated local/band percentile contrast stretch so bright white
   * chute margins never crush contrast on smoky/extended-art title bars or tiny collector codes.
   */
  fun cropUprightGrayscaleBitmap(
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
        min(3.0, maxTargetWidth.toDouble() / cropW.toDouble())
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
}
