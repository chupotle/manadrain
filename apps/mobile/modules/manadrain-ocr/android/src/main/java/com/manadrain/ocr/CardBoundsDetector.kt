package com.manadrain.ocr

import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Native Y-plane card boundary detector for portrait and landscape MTG cards.
 *
 * Uses a 64x64 luma grid to detect card bounds across three lighting/background regimes:
 * 1. Light background (`light_bg`) via border contrast & interior fill.
 * 2. Edge-quad fallback (`edge_quad`) via Sobel-like X/Y gradient projections.
 */
object CardBoundsDetector {
  private const val CARD_ASPECT_MIN = 0.58
  private const val CARD_ASPECT_MAX = 0.86
  private const val LANDSCAPE_ASPECT_MIN = 1.16
  private const val LANDSCAPE_ASPECT_MAX = 1.72
  private const val BOUNDS_GRID_SIZE = 64

  internal fun sampleY(
    yBuffer: ByteBuffer,
    yLimit: Int,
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
    val cx = sx.coerceIn(0, srcWidth - 1)
    val cy = sy.coerceIn(0, srcHeight - 1)
    val offset = cy * rowStride + cx * pixelStride
    if (offset < 0 || offset >= yLimit) return 0
    return yBuffer.get(offset).toInt() and 0xFF
  }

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

  /**
   * Unified `< 0.35 ms` 64x64 card bounds detector:
   * 1. Tries fast light-background dual-strip chute BFS (`source = "light_bg"`).
   * 2. Falls back to background-agnostic Sobel/gradient edge-quad detection (`source = "edge_quad"`)
   *    for dark playmats, wood desks, and cards held in hand.
   * Both detectors accept portrait (`[0.58, 0.86]`) and landscape/sideways (`[1.16, 1.72]`) aspects.
   */
  fun detectCardBounds(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    yRowStride: Int,
    yPixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): DetectedCardBounds? {
    if (uprightWidth < 64 || uprightHeight < 64) return null
    val g = BOUNDS_GRID_SIZE
    val yLimit = yBuffer.limit()
    val grid = IntArray(g * g)
    val lrHist = IntArray(256)
    var lrCount = 0
    val tbHist = IntArray(256)
    var tbCount = 0

    for (gy in 0 until g) {
      val uy = (((gy + 0.5) * uprightHeight) / g).toInt().coerceIn(0, uprightHeight - 1)
      val rowOffset = gy * g
      val inLrY = gy in 12 until 48
      val inTbY = gy in 2 until 10 || gy in 54 until 62
      for (gx in 0 until g) {
        val ux = (((gx + 0.5) * uprightWidth) / g).toInt().coerceIn(0, uprightWidth - 1)
        val luma = sampleY(yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, ux, uy)
        grid[rowOffset + gx] = luma
        if (inLrY && (gx in 4 until 12 || gx in 52 until 60)) {
          lrHist[luma] += 1
          lrCount += 1
        }
        if (inTbY && gx in 12 until 52) {
          tbHist[luma] += 1
          tbCount += 1
        }
      }
    }

    val lightBg = detectCardBoundsOnLightBgFromGrid(
      grid = grid,
      lrHist = lrHist,
      lrCount = lrCount,
      tbHist = tbHist,
      tbCount = tbCount,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )
    if (lightBg != null) return lightBg

    return detectCardBoundsByEdgesFromGrid(
      grid = grid,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )
  }

  /**
   * Fast `< 0.25 ms` 64x64 light-background card bounds detector using dual-strip chute `p25`
   * + center-seeded 4-connected BFS flood-fill bounded away from outer desk edges.
   */
  fun detectCardBoundsOnLightBg(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    yRowStride: Int,
    yPixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): ArtHashCardRect? {
    if (uprightWidth < 64 || uprightHeight < 64) return null
    val g = BOUNDS_GRID_SIZE
    val yLimit = yBuffer.limit()
    val grid = IntArray(g * g)
    val lrHist = IntArray(256)
    var lrCount = 0
    val tbHist = IntArray(256)
    var tbCount = 0

    for (gy in 0 until g) {
      val uy = (((gy + 0.5) * uprightHeight) / g).toInt().coerceIn(0, uprightHeight - 1)
      val rowOffset = gy * g
      val inLrY = gy in 12 until 48
      val inTbY = gy in 2 until 10 || gy in 54 until 62
      for (gx in 0 until g) {
        val ux = (((gx + 0.5) * uprightWidth) / g).toInt().coerceIn(0, uprightWidth - 1)
        val luma = sampleY(yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, ux, uy)
        grid[rowOffset + gx] = luma
        if (inLrY && (gx in 4 until 12 || gx in 52 until 60)) {
          lrHist[luma] += 1
          lrCount += 1
        }
        if (inTbY && gx in 12 until 52) {
          tbHist[luma] += 1
          tbCount += 1
        }
      }
    }

    val detected = detectCardBoundsOnLightBgFromGrid(
      grid = grid,
      lrHist = lrHist,
      lrCount = lrCount,
      tbHist = tbHist,
      tbCount = tbCount,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )
    return if (detected != null && !detected.isLandscape) detected.rect else null
  }

  private fun detectCardBoundsOnLightBgFromGrid(
    grid: IntArray,
    lrHist: IntArray,
    lrCount: Int,
    tbHist: IntArray,
    tbCount: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): DetectedCardBounds? {
    val g = BOUNDS_GRID_SIZE
    if (lrCount == 0 && tbCount == 0) return null

    fun histP25(hist: IntArray, count: Int): Int {
      if (count <= 0) return 0
      val target = (count * 25) / 100
      var acc = 0
      for (i in 0 until 256) {
        acc += hist[i]
        if (acc >= target) return i
      }
      return 255
    }

    val lrP25 = histP25(lrHist, lrCount)
    val tbP25 = histP25(tbHist, tbCount)
    val chuteP25 = max(lrP25, tbP25)
    if (chuteP25 < 48) return null

    val darkCutoff = min(92, (chuteP25 * 72) / 100)
    val isCard = BooleanArray(g * g)
    for (gy in 2 until g - 2) {
      val rowOffset = gy * g
      for (gx in 1 until g - 1) {
        val idx = rowOffset + gx
        if (grid[idx] < darkCutoff) {
          isCard[idx] = true
        }
      }
    }

    val compIds = IntArray(g * g)
    val queue = IntArray(g * g)
    var nextCompId = 0
    var bestCompId = 0
    var bestCount = 0
    var bestMinX = g
    var bestMaxX = -1
    var bestMinY = g
    var bestMaxY = -1

    for (sy in 16..42) {
      val rowOff = sy * g
      for (sx in 18..46) {
        val seedIdx = rowOff + sx
        if (!isCard[seedIdx] || compIds[seedIdx] != 0) continue

        nextCompId += 1
        val curCompId = nextCompId
        var head = 0
        var tail = 0
        queue[tail++] = seedIdx
        compIds[seedIdx] = curCompId

        var compCount = 0
        var minX = sx
        var maxX = sx
        var minY = sy
        var maxY = sy

        while (head < tail) {
          val cur = queue[head++]
          val cy = cur / g
          val cx = cur - cy * g
          compCount += 1
          if (cx < minX) minX = cx
          if (cx > maxX) maxX = cx
          if (cy < minY) minY = cy
          if (cy > maxY) maxY = cy

          if (cx > 1) {
            val nIdx = cur - 1
            if (isCard[nIdx] && compIds[nIdx] == 0) {
              compIds[nIdx] = curCompId
              queue[tail++] = nIdx
            }
          }
          if (cx < g - 2) {
            val nIdx = cur + 1
            if (isCard[nIdx] && compIds[nIdx] == 0) {
              compIds[nIdx] = curCompId
              queue[tail++] = nIdx
            }
          }
          if (cy > 2) {
            val nIdx = cur - g
            if (isCard[nIdx] && compIds[nIdx] == 0) {
              compIds[nIdx] = curCompId
              queue[tail++] = nIdx
            }
          }
          if (cy < g - 3) {
            val nIdx = cur + g
            if (isCard[nIdx] && compIds[nIdx] == 0) {
              compIds[nIdx] = curCompId
              queue[tail++] = nIdx
            }
          }
        }

        if (compCount > bestCount) {
          bestCount = compCount
          bestCompId = curCompId
          bestMinX = minX
          bestMaxX = maxX
          bestMinY = minY
          bestMaxY = maxY
        }
      }
    }

    if (bestCount < 120 || bestCompId == 0 || bestMaxX < bestMinX || bestMaxY < bestMinY) return null

    // Trim outer rows/cols with sparse coverage (<35% of peak span) so a peeking card
    // underneath in a white chute stack does not inflate the top card's bounding box.
    val colCounts = IntArray(g)
    val rowCounts = IntArray(g)
    var maxColCount = 0
    var maxRowCount = 0
    for (gy in bestMinY..bestMaxY) {
      val rowOff = gy * g
      var rCount = 0
      for (gx in bestMinX..bestMaxX) {
        if (compIds[rowOff + gx] == bestCompId) {
          colCounts[gx] += 1
          rCount += 1
        }
      }
      rowCounts[gy] = rCount
      if (rCount > maxRowCount) maxRowCount = rCount
    }
    for (gx in bestMinX..bestMaxX) {
      if (colCounts[gx] > maxColCount) maxColCount = colCounts[gx]
    }
    val colThresh = max(2, (maxColCount * 35) / 100)
    val rowThresh = max(2, (maxRowCount * 35) / 100)
    var trimMinX = bestMinX
    var trimMaxX = bestMaxX
    var trimMinY = bestMinY
    var trimMaxY = bestMaxY
    while (trimMinX < trimMaxX && colCounts[trimMinX] < colThresh) trimMinX += 1
    while (trimMaxX > trimMinX && colCounts[trimMaxX] < colThresh) trimMaxX -= 1
    while (trimMinY < trimMaxY && rowCounts[trimMinY] < rowThresh) trimMinY += 1
    while (trimMaxY > trimMinY && rowCounts[trimMaxY] < rowThresh) trimMaxY -= 1
    if (trimMaxX - trimMinX >= 10 && trimMaxY - trimMinY >= 10) {
      bestMinX = trimMinX
      bestMaxX = trimMaxX
      bestMinY = trimMinY
      bestMaxY = trimMaxY
    }

    val x = bestMinX.toDouble() / g
    val y = bestMinY.toDouble() / g
    val width = (bestMaxX - bestMinX + 1).toDouble() / g
    val height = (bestMaxY - bestMinY + 1).toDouble() / g
    if (width < 0.25 || width > 0.97 || height < 0.22 || height > 0.95) return null

    val physAspect = (width * uprightWidth.toDouble()) / max(1.0, height * uprightHeight.toDouble())
    val isPortrait = physAspect in CARD_ASPECT_MIN..CARD_ASPECT_MAX
    val isLandscape = physAspect in LANDSCAPE_ASPECT_MIN..LANDSCAPE_ASPECT_MAX
    if (!isPortrait && !isLandscape) return null

    val clampedX = x.coerceIn(0.0, 0.9)
    val clampedY = y.coerceIn(0.0, 0.9)
    val clampedW = width.coerceIn(0.25, 1.0 - clampedX)
    val clampedH = height.coerceIn(0.22, 1.0 - clampedY)
    return DetectedCardBounds(
      rect = ArtHashCardRect(clampedX, clampedY, clampedW, clampedH),
      isLandscape = isLandscape,
      source = "light_bg"
    )
  }

  /**
   * Background-agnostic `< 0.35 ms` card edge-quad detector on the 64x64 Y grid.
   * Computes horizontal (`|Y[x+1,y] - Y[x-1,y]|`) and vertical (`|Y[x,y+1] - Y[x,y-1]|`)
   * gradient energy, picks top candidate edge lines on each side of frame center, and selects
   * the highest-contrast portrait (`[0.58, 0.86]`) or landscape (`[1.16, 1.72]`) rectangle
   * whose 4 perimeter segments strongly exceed the background gradient floor.
   */
  fun detectCardBoundsByEdges(
    yBuffer: ByteBuffer,
    srcWidth: Int,
    srcHeight: Int,
    yRowStride: Int,
    yPixelStride: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): DetectedCardBounds? {
    if (uprightWidth < 64 || uprightHeight < 64) return null
    val g = BOUNDS_GRID_SIZE
    val yLimit = yBuffer.limit()
    val grid = IntArray(g * g)
    for (gy in 0 until g) {
      val uy = (((gy + 0.5) * uprightHeight) / g).toInt().coerceIn(0, uprightHeight - 1)
      val rowOffset = gy * g
      for (gx in 0 until g) {
        val ux = (((gx + 0.5) * uprightWidth) / g).toInt().coerceIn(0, uprightWidth - 1)
        grid[rowOffset + gx] = sampleY(
          yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, ux, uy
        )
      }
    }
    return detectCardBoundsByEdgesFromGrid(grid, uprightWidth, uprightHeight)
  }

  private fun detectCardBoundsByEdgesFromGrid(
    grid: IntArray,
    uprightWidth: Int,
    uprightHeight: Int
  ): DetectedCardBounds? {
    val g = BOUNDS_GRID_SIZE
    val gxGrad = IntArray(g * g)
    val gyGrad = IntArray(g * g)
    val colEnergy = IntArray(g)
    val rowEnergy = IntArray(g)

    var totalGradSum = 0L
    var totalGradCount = 0

    for (y in 1 until g - 1) {
      val rowOff = y * g
      for (x in 1 until g - 1) {
        val idx = rowOff + x
        val hx = abs(grid[idx + 1] - grid[idx - 1])
        val vy = abs(grid[idx + g] - grid[idx - g])
        gxGrad[idx] = hx
        gyGrad[idx] = vy
        if (y in 4 until g - 4 && x in 4 until g - 4) {
          totalGradSum += (hx + vy).toLong()
          totalGradCount += 2
        }
        if (y in 6 until g - 6) {
          colEnergy[x] += hx
        }
        if (x in 6 until g - 6) {
          rowEnergy[y] += vy
        }
      }
    }

    val noiseFloor = if (totalGradCount > 0) totalGradSum.toDouble() / totalGradCount else 0.0

    fun topKIndices(energy: IntArray, start: Int, endInclusive: Int, k: Int): IntArray {
      val bestIdx = IntArray(k) { -1 }
      val bestVal = IntArray(k) { -1 }
      for (i in start..endInclusive) {
        val v = energy[i]
        // Prefer local peaks or strong ridges
        if (v <= 0) continue
        var pos = -1
        for (j in 0 until k) {
          if (v > bestVal[j]) {
            pos = j
            break
          }
        }
        if (pos >= 0) {
          for (j in k - 1 downTo pos + 1) {
            bestVal[j] = bestVal[j - 1]
            bestIdx[j] = bestIdx[j - 1]
          }
          bestVal[pos] = v
          bestIdx[pos] = i
        }
      }
      return bestIdx
    }

    val leftCandidates = topKIndices(colEnergy, 2, 28, 5)
    val rightCandidates = topKIndices(colEnergy, 35, g - 3, 5)
    val topCandidates = topKIndices(rowEnergy, 2, 28, 5)
    val bottomCandidates = topKIndices(rowEnergy, 35, g - 3, 5)

    val minSideThreshold = max(14.0, noiseFloor * 1.35)
    val minMeanThreshold = max(20.0, noiseFloor * 1.65)

    var bestScore = -1.0
    var bestL = -1
    var bestR = -1
    var bestT = -1
    var bestB = -1
    var bestIsLandscape = false

    for (l in leftCandidates) {
      if (l < 0) continue
      for (r in rightCandidates) {
        if (r < 0) continue
        val wCells = r - l
        if (wCells < 16 || wCells > g - 4) continue
        val normW = wCells.toDouble() / g
        for (t in topCandidates) {
          if (t < 0) continue
          for (b in bottomCandidates) {
            if (b < 0) continue
            val hCells = b - t
            if (hCells < 14 || hCells > g - 4) continue
            val normH = hCells.toDouble() / g
            val physAspect =
              (normW * uprightWidth.toDouble()) / max(1.0, normH * uprightHeight.toDouble())
            val isPortrait = physAspect in CARD_ASPECT_MIN..CARD_ASPECT_MAX
            val isLandscape = physAspect in LANDSCAPE_ASPECT_MIN..LANDSCAPE_ASPECT_MAX
            if (!isPortrait && !isLandscape) continue

            var leftSum = 0
            var rightSum = 0
            for (y in t..b) {
              val rowOff = y * g
              leftSum += gxGrad[rowOff + l]
              rightSum += gxGrad[rowOff + r]
            }
            val leftMean = leftSum.toDouble() / (hCells + 1)
            val rightMean = rightSum.toDouble() / (hCells + 1)

            var topSum = 0
            var bottomSum = 0
            val topOff = t * g
            val botOff = b * g
            for (x in l..r) {
              topSum += gyGrad[topOff + x]
              bottomSum += gyGrad[botOff + x]
            }
            val topMean = topSum.toDouble() / (wCells + 1)
            val bottomMean = bottomSum.toDouble() / (wCells + 1)

            val minSide = min(min(leftMean, rightMean), min(topMean, bottomMean))
            if (minSide < minSideThreshold) continue
            val perimMean = (leftMean + rightMean + topMean + bottomMean) * 0.25
            if (perimMean < minMeanThreshold) continue

            val cx = (l + r) * 0.5 / g
            val cy = (t + b) * 0.5 / g
            val centerDist = abs(cx - 0.5) + abs(cy - 0.5)
            val targetAspect = if (isLandscape) 1.40 else 0.714
            val aspectErr = abs(physAspect - targetAspect) / targetAspect
            val score = (perimMean * 0.65 + minSide * 0.35) * (1.0 - centerDist * 0.25) * (1.0 - aspectErr * 0.2)

            if (score > bestScore) {
              bestScore = score
              bestL = l
              bestR = r
              bestT = t
              bestB = b
              bestIsLandscape = isLandscape
            }
          }
        }
      }
    }

    if (bestScore <= 0.0 || bestL < 0 || bestR <= bestL || bestT < 0 || bestB <= bestT) {
      return null
    }

    val x = (bestL.toDouble() / g).coerceIn(0.0, 0.9)
    val y = (bestT.toDouble() / g).coerceIn(0.0, 0.9)
    val width = ((bestR - bestL).toDouble() / g).coerceIn(0.25, 1.0 - x)
    val height = ((bestB - bestT).toDouble() / g).coerceIn(0.22, 1.0 - y)
    return DetectedCardBounds(
      rect = ArtHashCardRect(x, y, width, height),
      isLandscape = bestIsLandscape,
      source = "edge_quad"
    )
  }
}
