package com.manadrain.ocr

import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Thread-safe native 256-bit YCbCr Perceptual Art-Hash index & zero-copy YUV matcher.
 *
 * Implements exact bit-for-bit parity with `packages/core/src/matching/artHash.ts` (`ART_HASH_VERSION = 1`):
 * - `h0` (64 bits): 32x32 Y separable orthonormal 2D DCT-II (float64), top-left 9x9 AC coeffs
 *   (`(u=0..7, v=0..7)` skipping `(0,0)`, plus `(0,8)`), `median = (sorted[31] + sorted[32]) * 0.5`,
 *   bit `i = ac[i] > median`.
 * - `h1` (64 bits): 9x8 Y horizontal dHash (`y[r*9+c] > y[r*9+c+1]`).
 * - `h2` (64 bits): 8x8 Cb mean-centered aHash (`cb[i] > mean(cb)`).
 * - `h3` (64 bits): 8x8 Cr mean-centered aHash (`cr[i] > mean(cr)`).
 *
 * Stores all ~55k art hashes in flat primitive arrays (`hashes: LongArray(N * 4)`,
 * `artIds: IntArray(N)`, `oracleRowIds: IntArray(N)` -> ~2.2 MB RAM) and scans in
 * `< 1.5 ms` using hardware `java.lang.Long.bitCount(a xor b)`.
 */
data class ArtHashMatchResult(
  val artId: Int,
  val oracleRowId: Int,
  val distance: Int,
  val margin: Int,
  val tier: String,
  val orientation: Int,
  val hashDurationMs: Double
)

data class ComputedArtHash(
  val h0: Long,
  val h1: Long,
  val h2: Long,
  val h3: Long,
  val isMonochrome: Boolean
)

data class ArtHashCardRect(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double
)

private class ArtHashTable(
  val count: Int,
  val hashes: LongArray,
  val artIds: IntArray,
  val oracleRowIds: IntArray
)

object ArtHashIndex {
  private const val DCT_SIZE = 32
  private const val DCT_LOW = 9
  private val INV_SQRT2 = 1.0 / sqrt(2.0)

  private const val TIER_A_MAX_DIST = 38
  private const val TIER_A_MIN_MARGIN = 16
  private const val TIER_B_MAX_DIST = 46
  private const val TIER_B_MIN_MARGIN = 10
  private const val MONO_STD_THRESHOLD = 3.0
  private const val MONO_MAX_DIST = 16
  private const val MONO_MIN_MARGIN = 7

  private const val CARD_ASPECT_MIN = 0.62
  private const val CARD_ASPECT_MAX = 0.82
  private const val BOUNDS_GRID_SIZE = 64

  val DEFAULT_CARD_GUIDE_RECT = ArtHashCardRect(0.08, 0.14, 0.84, 0.66)

  private val DCT_COS = DoubleArray(DCT_LOW * DCT_SIZE).also { table ->
    for (k in 0 until DCT_LOW) {
      val factor = (k.toDouble() * PI) / (2.0 * DCT_SIZE)
      for (n in 0 until DCT_SIZE) {
        table[k * DCT_SIZE + n] = cos((2 * n + 1).toDouble() * factor)
      }
    }
  }

  private val tableRef = AtomicReference<ArtHashTable?>(null)

  fun isLoaded(): Boolean {
    val t = tableRef.get()
    return t != null && t.count > 0
  }

  fun getLoadedCount(): Int = tableRef.get()?.count ?: 0

  fun clear() {
    tableRef.set(null)
  }

  private fun normalizePath(rawPath: String): String {
    var normalized = rawPath.trim()
    var strippedScheme = false

    while (normalized.startsWith("file:", ignoreCase = true)) {
      strippedScheme = true
      normalized = when {
        normalized.startsWith("file://localhost/", ignoreCase = true) ->
          normalized.substring("file://localhost".length)
        normalized.startsWith("file://", ignoreCase = true) ->
          normalized.substring("file://".length)
        else ->
          normalized.substring("file:".length)
      }
    }

    if (strippedScheme) {
      val queryIdx = normalized.indexOf('?')
      if (queryIdx >= 0) {
        normalized = normalized.substring(0, queryIdx)
      }
      normalized = Uri.decode(normalized)
      while (normalized.startsWith("//")) {
        normalized = normalized.substring(1)
      }
    }

    return normalized
  }

  private fun readLeLong(buf: ByteArray, offset: Int): Long {
    return (buf[offset].toLong() and 0xFFL) or
      ((buf[offset + 1].toLong() and 0xFFL) shl 8) or
      ((buf[offset + 2].toLong() and 0xFFL) shl 16) or
      ((buf[offset + 3].toLong() and 0xFFL) shl 24) or
      ((buf[offset + 4].toLong() and 0xFFL) shl 32) or
      ((buf[offset + 5].toLong() and 0xFFL) shl 40) or
      ((buf[offset + 6].toLong() and 0xFFL) shl 48) or
      ((buf[offset + 7].toLong() and 0xFFL) shl 56)
  }

  /**
   * Loads `art_hashes(art_id, oracle_row_id, hash)` from a read-only SQLite catalog DB
   * into flat primitive arrays and atomically swaps the active index.
   * Returns `0` gracefully on legacy pre-art-hash catalogs or missing files.
   */
  fun loadFromCatalogDb(dbPath: String): Int {
    val path = normalizePath(dbPath)
    if (path.isEmpty() || !File(path).isFile) {
      tableRef.set(null)
      return 0
    }

    var db: SQLiteDatabase? = null
    return try {
      db = SQLiteDatabase.openDatabase(path, null, SQLiteDatabase.OPEN_READONLY)

      val hasTable = db.rawQuery(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='art_hashes'",
        null
      ).use { cursor ->
        cursor.moveToFirst()
      }

      if (!hasTable) {
        tableRef.set(null)
        return 0
      }

      val expectedCount = db.rawQuery("SELECT COUNT(*) FROM art_hashes", null).use { cursor ->
        if (cursor.moveToFirst()) cursor.getInt(0) else 0
      }

      if (expectedCount <= 0) {
        tableRef.set(null)
        return 0
      }

      val hashes = LongArray(expectedCount * 4)
      val artIds = IntArray(expectedCount)
      val oracleRowIds = IntArray(expectedCount)
      var idx = 0

      db.rawQuery(
        "SELECT art_id, oracle_row_id, hash FROM art_hashes ORDER BY art_id",
        null
      ).use { cursor ->
        while (cursor.moveToNext() && idx < expectedCount) {
          val blob = cursor.getBlob(2) ?: continue
          if (blob.size != 32) continue

          artIds[idx] = cursor.getInt(0)
          oracleRowIds[idx] = cursor.getInt(1)
          val base = idx shl 2
          hashes[base] = readLeLong(blob, 0)
          hashes[base + 1] = readLeLong(blob, 8)
          hashes[base + 2] = readLeLong(blob, 16)
          hashes[base + 3] = readLeLong(blob, 24)
          idx += 1
        }
      }

      if (idx > 0) {
        tableRef.set(ArtHashTable(idx, hashes, artIds, oracleRowIds))
      } else {
        tableRef.set(null)
      }
      idx
    } catch (_: Throwable) {
      tableRef.set(null)
      0
    } finally {
      try {
        db?.close()
      } catch (_: Throwable) {
        // Ignore close errors
      }
    }
  }

  /**
   * Computes canonical 256-bit YCbCr perceptual art-hash words (`h0, h1, h2, h3`) + monochrome
   * guard flag from downsampled `y32x32`, `y9x8`, `cb8x8`, `cr8x8` grids.
   * Bit-for-bit identical to `computeArtHash256FromYCbCr` in `packages/core/src/matching/artHash.ts`.
   */
  fun computeHashWordsFromYCbCr(
    y32x32: FloatArray,
    y9x8: FloatArray,
    cb8x8: FloatArray,
    cr8x8: FloatArray
  ): ComputedArtHash {
    // --- h0: Separable 32x32 -> 9x9 2D DCT-II on Y ---
    val tmp = DoubleArray(DCT_SIZE * DCT_LOW)
    for (r in 0 until DCT_SIZE) {
      val rowOff = r * DCT_SIZE
      val tmpOff = r * DCT_LOW
      for (v in 0 until DCT_LOW) {
        val cosOff = v * DCT_SIZE
        var sum = 0.0
        for (c in 0 until DCT_SIZE) {
          sum += y32x32[rowOff + c].toDouble() * DCT_COS[cosOff + c]
        }
        tmp[tmpOff + v] = if (v == 0) sum * INV_SQRT2 else sum
      }
    }

    val ac = DoubleArray(64)
    var acIdx = 0
    for (u in 0 until 8) {
      val cosOff = u * DCT_SIZE
      val alphaU = if (u == 0) INV_SQRT2 else 1.0
      for (v in 0 until 8) {
        if (u == 0 && v == 0) continue
        var sum = 0.0
        for (r in 0 until DCT_SIZE) {
          sum += tmp[r * DCT_LOW + v] * DCT_COS[cosOff + r]
        }
        ac[acIdx] = sum * alphaU
        acIdx += 1
      }
    }
    // 64th coefficient (index 63): (u = 0, v = 8)
    run {
      var sum = 0.0
      for (r in 0 until DCT_SIZE) {
        sum += tmp[r * DCT_LOW + 8] * DCT_COS[r]
      }
      ac[63] = sum * INV_SQRT2
    }

    val sorted = ac.copyOf()
    sorted.sort()
    val median = (sorted[31] + sorted[32]) * 0.5
    var h0 = 0L
    for (i in 0 until 64) {
      if (ac[i] > median) {
        h0 = h0 or (1L shl i)
      }
    }

    // --- h1: 9x8 Y horizontal dHash ---
    var h1 = 0L
    for (r in 0 until 8) {
      val rowOff = r * 9
      val bitRowOff = r * 8
      for (c in 0 until 8) {
        if (y9x8[rowOff + c] > y9x8[rowOff + c + 1]) {
          h1 = h1 or (1L shl (bitRowOff + c))
        }
      }
    }

    // --- h2 & h3: 8x8 Cb/Cr mean-centered aHash + monochrome std guard ---
    var cbSum = 0.0
    var crSum = 0.0
    for (i in 0 until 64) {
      cbSum += cb8x8[i].toDouble()
      crSum += cr8x8[i].toDouble()
    }
    val cbMean = cbSum / 64.0
    val crMean = crSum / 64.0

    var cbVarSum = 0.0
    var crVarSum = 0.0
    var h2 = 0L
    var h3 = 0L
    for (i in 0 until 64) {
      val cbVal = cb8x8[i].toDouble()
      val crVal = cr8x8[i].toDouble()
      if (cbVal > cbMean) {
        h2 = h2 or (1L shl i)
      }
      if (crVal > crMean) {
        h3 = h3 or (1L shl i)
      }
      val dCb = cbVal - cbMean
      val dCr = crVal - crMean
      cbVarSum += dCb * dCb
      crVarSum += dCr * dCr
    }

    val cbStd = sqrt(cbVarSum / 64.0)
    val crStd = sqrt(crVarSum / 64.0)
    val isMonochrome = cbStd < MONO_STD_THRESHOLD && crStd < MONO_STD_THRESHOLD

    return ComputedArtHash(h0 = h0, h1 = h1, h2 = h2, h3 = h3, isMonochrome = isMonochrome)
  }

  /**
   * Scans the loaded art-hash table in a tight branchless loop using `Long.bitCount(a xor b)`.
   * Tracks `bestDist`, `bestIdx`, and exact `secondDiffOracleDist` (best distance among entries
   * with `oracleRowIds[i] != bestOracleRowId`).
   */
  fun match(
    h0: Long,
    h1: Long,
    h2: Long,
    h3: Long,
    isMonochrome: Boolean,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0
  ): ArtHashMatchResult? {
    val table = tableRef.get() ?: return null
    val count = table.count
    if (count <= 0) return null

    val hashes = table.hashes
    val artIds = table.artIds
    val oracleRowIds = table.oracleRowIds

    var bestDist = Int.MAX_VALUE
    var bestIdx = -1
    var bestOracle = -1
    var secondDiffOracleDist = Int.MAX_VALUE

    if (isMonochrome) {
      for (i in 0 until count) {
        val base = i shl 2
        val d =
          java.lang.Long.bitCount(h0 xor hashes[base]) +
            java.lang.Long.bitCount(h1 xor hashes[base + 1])
        val oracle = oracleRowIds[i]
        if (d < bestDist) {
          if (bestIdx >= 0 && oracle != bestOracle) {
            secondDiffOracleDist = bestDist
          }
          bestDist = d
          bestIdx = i
          bestOracle = oracle
        } else if (oracle != bestOracle && d < secondDiffOracleDist) {
          secondDiffOracleDist = d
        }
      }
    } else {
      for (i in 0 until count) {
        val base = i shl 2
        val d =
          java.lang.Long.bitCount(h0 xor hashes[base]) +
            java.lang.Long.bitCount(h1 xor hashes[base + 1]) +
            java.lang.Long.bitCount(h2 xor hashes[base + 2]) +
            java.lang.Long.bitCount(h3 xor hashes[base + 3])
        val oracle = oracleRowIds[i]
        if (d < bestDist) {
          if (bestIdx >= 0 && oracle != bestOracle) {
            secondDiffOracleDist = bestDist
          }
          bestDist = d
          bestIdx = i
          bestOracle = oracle
        } else if (oracle != bestOracle && d < secondDiffOracleDist) {
          secondDiffOracleDist = d
        }
      }
    }

    if (bestIdx < 0) return null

    val maxBits = if (isMonochrome) 128 else 256
    val effectiveSecond = if (secondDiffOracleDist == Int.MAX_VALUE) maxBits else secondDiffOracleDist
    val margin = effectiveSecond - bestDist

    val tier: String = if (isMonochrome) {
      if (bestDist <= MONO_MAX_DIST && margin >= MONO_MIN_MARGIN) "B" else return null
    } else {
      when {
        bestDist <= TIER_A_MAX_DIST && margin >= TIER_A_MIN_MARGIN -> "A"
        bestDist <= TIER_B_MAX_DIST && margin >= TIER_B_MIN_MARGIN -> "B"
        else -> return null
      }
    }

    return ArtHashMatchResult(
      artId = artIds[bestIdx],
      oracleRowId = bestOracle,
      distance = bestDist,
      margin = margin,
      tier = tier,
      orientation = orientation,
      hashDurationMs = hashDurationMs
    )
  }

  /**
   * Zero-copy Stage 0.5 art-hash extraction & matching directly from `YUV_420_888` planes.
   * Detects tight card bounds on a light background if aspect is in `[0.62, 0.82]`,
   * otherwise falls back to `DEFAULT_CARD_GUIDE_RECT`.
   * Checks 0° upright art box first; only tries 180° upside-down if 0° misses.
   */
  fun computeAndMatchFromYuvPlanes(
    yBuffer: ByteBuffer,
    yRowStride: Int,
    yPixelStride: Int,
    uBuffer: ByteBuffer,
    uRowStride: Int,
    uPixelStride: Int,
    vBuffer: ByteBuffer,
    vRowStride: Int,
    vPixelStride: Int,
    srcWidth: Int,
    srcHeight: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ): ArtHashMatchResult? {
    if (!isLoaded()) return null
    val startNs = System.nanoTime()

    val detected = detectCardBoundsOnLightBg(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      yRowStride = yRowStride,
      yPixelStride = yPixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )

    val cardRect = if (detected != null) {
      val aspect = (detected.width * uprightWidth) / max(1.0, detected.height * uprightHeight)
      if (aspect in CARD_ASPECT_MIN..CARD_ASPECT_MAX) detected else DEFAULT_CARD_GUIDE_RECT
    } else {
      DEFAULT_CARD_GUIDE_RECT
    }

    // 0° Upright art box: x: 9.5%..90.5%, y: 12.5%..54.5%
    val uprightHash = computeHash256FromYuvPlanes(
      yBuffer = yBuffer,
      yRowStride = yRowStride,
      yPixelStride = yPixelStride,
      uBuffer = uBuffer,
      uRowStride = uRowStride,
      uPixelStride = uPixelStride,
      vBuffer = vBuffer,
      vRowStride = vRowStride,
      vPixelStride = vPixelStride,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      artRect = ArtHashCardRect(
        x = cardRect.x + cardRect.width * 0.095,
        y = cardRect.y + cardRect.height * 0.125,
        width = cardRect.width * 0.81,
        height = cardRect.height * 0.42
      ),
      flip180 = false
    )

    val uprightMs = (System.nanoTime() - startNs) / 1_000_000.0
    val uprightMatch = match(
      h0 = uprightHash.h0,
      h1 = uprightHash.h1,
      h2 = uprightHash.h2,
      h3 = uprightHash.h3,
      isMonochrome = uprightHash.isMonochrome,
      orientation = 0,
      hashDurationMs = uprightMs
    )
    if (uprightMatch != null) {
      return uprightMatch
    }

    // 180° Upside-Down art box (only if 0° misses): x: 9.5%..90.5%, y: 45.5%..87.5%
    val invertedHash = computeHash256FromYuvPlanes(
      yBuffer = yBuffer,
      yRowStride = yRowStride,
      yPixelStride = yPixelStride,
      uBuffer = uBuffer,
      uRowStride = uRowStride,
      uPixelStride = uPixelStride,
      vBuffer = vBuffer,
      vRowStride = vRowStride,
      vPixelStride = vPixelStride,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight,
      artRect = ArtHashCardRect(
        x = cardRect.x + cardRect.width * 0.095,
        y = cardRect.y + cardRect.height * 0.455,
        width = cardRect.width * 0.81,
        height = cardRect.height * 0.42
      ),
      flip180 = true
    )

    val totalMs = (System.nanoTime() - startNs) / 1_000_000.0
    return match(
      h0 = invertedHash.h0,
      h1 = invertedHash.h1,
      h2 = invertedHash.h2,
      h3 = invertedHash.h3,
      isMonochrome = invertedHash.isMonochrome,
      orientation = 180,
      hashDurationMs = totalMs
    )
  }

  /**
   * Samples Y, Cb, Cr directly from `YUV_420_888` planes with zero RGB/Bitmap allocation
   * and computes the 256-bit art hash for `artRect`.
   */
  fun computeHash256FromYuvPlanes(
    yBuffer: ByteBuffer,
    yRowStride: Int,
    yPixelStride: Int,
    uBuffer: ByteBuffer,
    uRowStride: Int,
    uPixelStride: Int,
    vBuffer: ByteBuffer,
    vRowStride: Int,
    vPixelStride: Int,
    srcWidth: Int,
    srcHeight: Int,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int,
    artRect: ArtHashCardRect,
    flip180: Boolean = false
  ): ComputedArtHash {
    val cropX0 = (artRect.x * uprightWidth).toInt().coerceIn(0, uprightWidth - 1)
    val cropY0 = (artRect.y * uprightHeight).toInt().coerceIn(0, uprightHeight - 1)
    val cropXMax = ((artRect.x + artRect.width) * uprightWidth).toInt().coerceIn(cropX0 + 1, uprightWidth)
    val cropYMax = ((artRect.y + artRect.height) * uprightHeight).toInt().coerceIn(cropY0 + 1, uprightHeight)
    val cropW = max(1, cropXMax - cropX0)
    val cropH = max(1, cropYMax - cropY0)

    val yLimit = yBuffer.limit()
    val uLimit = uBuffer.limit()
    val vLimit = vBuffer.limit()
    val chromaMaxX = max(0, (srcWidth shr 1) - 1)
    val chromaMaxY = max(0, (srcHeight shr 1) - 1)

    val y32 = FloatArray(32 * 32)
    val y9x8 = FloatArray(9 * 8)
    val cb8 = FloatArray(8 * 8)
    val cr8 = FloatArray(8 * 8)

    // 1. Box-average Y into 32x32 (capped to <=4x4 samples/cell for sub-0.3ms budget)
    for (dr in 0 until 32) {
      val srcDr = if (flip180) 31 - dr else dr
      val y0 = cropY0 + (srcDr * cropH) / 32
      val y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 32))
      val stepY = max(1, (y1 - y0) / 4)
      for (dc in 0 until 32) {
        val srcDc = if (flip180) 31 - dc else dc
        val x0 = cropX0 + (srcDc * cropW) / 32
        val x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 32))
        val stepX = max(1, (x1 - x0) / 4)
        var ySum = 0.0
        var count = 0
        var py = y0
        while (py < y1) {
          var px = x0
          while (px < x1) {
            ySum += sampleY(yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, px, py)
            count += 1
            px += stepX
          }
          py += stepY
        }
        y32[dr * 32 + dc] = if (count > 0) (ySum / count).toFloat() else 0f
      }
    }

    // 2. Box-average Y into 9x8 (8 rows x 9 cols)
    for (dr in 0 until 8) {
      val srcDr = if (flip180) 7 - dr else dr
      val y0 = cropY0 + (srcDr * cropH) / 8
      val y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 8))
      val stepY = max(1, (y1 - y0) / 6)
      for (dc in 0 until 9) {
        val srcDc = if (flip180) 8 - dc else dc
        val x0 = cropX0 + (srcDc * cropW) / 9
        val x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 9))
        val stepX = max(1, (x1 - x0) / 6)
        var ySum = 0.0
        var count = 0
        var py = y0
        while (py < y1) {
          var px = x0
          while (px < x1) {
            ySum += sampleY(yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, px, py)
            count += 1
            px += stepX
          }
          py += stepY
        }
        y9x8[dr * 9 + dc] = if (count > 0) (ySum / count).toFloat() else 0f
      }
    }

    // 3. Box-average Cb and Cr into 8x8 directly from U and V planes
    for (dr in 0 until 8) {
      val srcDr = if (flip180) 7 - dr else dr
      val y0 = cropY0 + (srcDr * cropH) / 8
      val y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 8))
      val stepY = max(2, (y1 - y0) / 6)
      for (dc in 0 until 8) {
        val srcDc = if (flip180) 7 - dc else dc
        val x0 = cropX0 + (srcDc * cropW) / 8
        val x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 8))
        val stepX = max(2, (x1 - x0) / 6)
        var cbSum = 0.0
        var crSum = 0.0
        var count = 0
        var py = y0
        while (py < y1) {
          var px = x0
          while (px < x1) {
            val sx: Int
            val sy: Int
            when (rotationDegrees) {
              90 -> {
                sx = py
                sy = srcHeight - 1 - px
              }
              180 -> {
                sx = srcWidth - 1 - px
                sy = srcHeight - 1 - py
              }
              270 -> {
                sx = srcWidth - 1 - py
                sy = px
              }
              else -> {
                sx = px
                sy = py
              }
            }
            val cx = (sx.coerceIn(0, srcWidth - 1) shr 1).coerceIn(0, chromaMaxX)
            val cy = (sy.coerceIn(0, srcHeight - 1) shr 1).coerceIn(0, chromaMaxY)
            val uOff = cy * uRowStride + cx * uPixelStride
            val vOff = cy * vRowStride + cx * vPixelStride
            if (uOff in 0 until uLimit && vOff in 0 until vLimit) {
              cbSum += (uBuffer.get(uOff).toInt() and 0xFF).toDouble()
              crSum += (vBuffer.get(vOff).toInt() and 0xFF).toDouble()
              count += 1
            }
            px += stepX
          }
          py += stepY
        }
        val idx = dr * 8 + dc
        cb8[idx] = if (count > 0) (cbSum / count).toFloat() else 128f
        cr8[idx] = if (count > 0) (crSum / count).toFloat() else 128f
      }
    }

    return computeHashWordsFromYCbCr(y32, y9x8, cb8, cr8)
  }

  private fun sampleY(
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
   * Fast `< 0.2 ms` 64x64 light-background card bounds detector (mirrors `cardBounds.ts`).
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
    val borderHist = IntArray(256)
    var borderCount = 0
    var centerSum = 0
    var centerCount = 0

    for (gy in 0 until g) {
      val uy = (((gy + 0.5) * uprightHeight) / g).toInt().coerceIn(0, uprightHeight - 1)
      val rowOffset = gy * g
      val isBorderRow = gy < 3 || gy >= g - 3
      val isCenterRow = gy in 20..43
      for (gx in 0 until g) {
        val ux = (((gx + 0.5) * uprightWidth) / g).toInt().coerceIn(0, uprightWidth - 1)
        val luma = sampleY(yBuffer, yLimit, srcWidth, srcHeight, yRowStride, yPixelStride, rotationDegrees, ux, uy)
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

    if (borderCount == 0 || centerCount == 0) return null
    val p75Target = (borderCount * 3) / 4
    var acc = 0
    var bgLuma = 0
    for (i in 0 until 256) {
      acc += borderHist[i]
      if (acc >= p75Target) {
        bgLuma = i
        break
      }
    }
    val centerLuma = centerSum.toDouble() / centerCount.toDouble()
    if (bgLuma < 120 || bgLuma - centerLuma < 18.0) return null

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
          val maxGrad = max(
            max(abs(c - grid[idx - 1]), abs(c - grid[idx + 1])),
            max(abs(c - grid[idx - g]), abs(c - grid[idx + g]))
          )
          if (maxGrad >= 18) {
            isCard[idx] = true
          }
        }
      }
    }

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
    if (initialRowCount < 16) return null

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
    if (colCount < 14) return null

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
    val refinedSpan = findLongestSpan(refinedRowActive)
    if (refinedSpan != null && refinedSpan.second - refinedSpan.first + 1 >= 16) {
      topRow = refinedSpan.first
      bottomRow = refinedSpan.second
    }

    val x = leftCol.toDouble() / g
    val y = topRow.toDouble() / g
    val width = (rightCol - leftCol + 1).toDouble() / g
    val height = (bottomRow - topRow + 1).toDouble() / g
    if (width < 0.3 || width > 0.95 || height < 0.35 || height > 0.92) return null

    val clampedX = x.coerceIn(0.0, 0.9)
    val clampedY = y.coerceIn(0.0, 0.9)
    val clampedW = width.coerceIn(0.3, 1.0 - clampedX)
    val clampedH = height.coerceIn(0.35, 1.0 - clampedY)
    return ArtHashCardRect(clampedX, clampedY, clampedW, clampedH)
  }
}
