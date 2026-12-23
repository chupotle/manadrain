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
  val hashDurationMs: Double,
  val matchKind: String = "art_crop",
  val printingRowId: Int = 0,
  val sameOracleMargin: Int = -1,
  val printingAmbiguous: Boolean = false,
  val artGlareRatio: Double = 0.0
)

data class ComputedArtHash(
  val h0: Long,
  val h1: Long,
  val h2: Long,
  val h3: Long,
  val isMonochrome: Boolean,
  val glareRatio: Double = 0.0
)

data class ArtHashCardRect(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double
)

data class DetectedCardBounds(
  val rect: ArtHashCardRect,
  val isLandscape: Boolean,
  val source: String
)

data class ArtHashDebugInfo(
  val loadedCount: Int,
  val fullCount: Int = 0,
  val usedBounds: Boolean,
  val boundsSource: String = "guide",
  val bestDist: Int,
  val margin: Int,
  val rect: ArtHashCardRect? = null,
  val boundsMs: Double = 0.0,
  val hashMs: Double = 0.0,
  val searchMs: Double = 0.0,
  val glareRatio: Double = 0.0
)

/**
 * Compact 16x16-bit CSR Multi-Index Hashing table built once on catalog load.
 * Enables exact sub-millisecond Hamming search via progressive radius probing
 * (Radius 0 -> Radius 1 pigeonhole early-exit -> Radius 2 fallback).
 */
private class MihBucketIndex(
  val count: Int,
  val offsets: Array<IntArray>,
  val entries: Array<IntArray>
) {
  companion object {
    fun build(hashes: LongArray, count: Int): MihBucketIndex {
      val offsets = Array(16) { IntArray(65537) }
      val entries = Array(16) { IntArray(count) }
      val counts = IntArray(65536)
      val cursor = IntArray(65536)

      for (c in 0 until 16) {
        counts.fill(0)
        val wordIdx = c ushr 2
        val shift = (c and 3) shl 4
        for (i in 0 until count) {
          val key = ((hashes[(i shl 2) + wordIdx] ushr shift) and 0xFFFFL).toInt()
          counts[key] += 1
        }
        val off = offsets[c]
        var sum = 0
        for (k in 0 until 65536) {
          off[k] = sum
          cursor[k] = sum
          sum += counts[k]
        }
        off[65536] = sum

        val ent = entries[c]
        for (i in 0 until count) {
          val key = ((hashes[(i shl 2) + wordIdx] ushr shift) and 0xFFFFL).toInt()
          ent[cursor[key]] = i
          cursor[key] += 1
        }
      }
      return MihBucketIndex(count, offsets, entries)
    }
  }
}

private class ArtHashTable(
  val count: Int,
  val hashes: LongArray,
  val artIds: IntArray,
  val oracleRowIds: IntArray,
  val mih: MihBucketIndex
)

private class FullCardHashTable(
  val count: Int,
  val hashes: LongArray,
  val printingRowIds: IntArray,
  val oracleRowIds: IntArray,
  val mih: MihBucketIndex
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
  private const val SAME_ORACLE_MIN_MARGIN = 10
  private const val GLARE_LUMA_CUTOFF = 245
  private const val GLARE_DOWNGRADE_RATIO = 0.08

  private const val CARD_ASPECT_MIN = 0.58
  private const val CARD_ASPECT_MAX = 0.86
  private const val LANDSCAPE_ASPECT_MIN = 1.16
  private const val LANDSCAPE_ASPECT_MAX = 1.72
  private const val FULL_CARD_INSET_RATIO = 0.03
  private const val BOUNDS_GRID_SIZE = 64

  // Pre-allocated thread-local visited stamp arrays for zero-alloc MIH queries
  private val artStampTl = ThreadLocal<IntArray>()
  private val artStampCurTl = ThreadLocal<Int>()
  private val fullStampTl = ThreadLocal<IntArray>()
  private val fullStampCurTl = ThreadLocal<Int>()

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
  private val fullTableRef = AtomicReference<FullCardHashTable?>(null)
  private val lastDebugRef = AtomicReference<ArtHashDebugInfo?>(null)

  fun getLastDebugInfo(): ArtHashDebugInfo? = lastDebugRef.get()

  fun isLoaded(): Boolean {
    val art = tableRef.get()
    val full = fullTableRef.get()
    return (art != null && art.count > 0) || (full != null && full.count > 0)
  }

  fun getLoadedCount(): Int = tableRef.get()?.count ?: 0

  fun getFullCardLoadedCount(): Int = fullTableRef.get()?.count ?: 0

  fun clear() {
    tableRef.set(null)
    fullTableRef.set(null)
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
   * Loads `art_hashes(art_id, oracle_row_id, hash)` and `full_card_hashes(printing_row_id, oracle_row_id, hash)`
   * (when present) from a read-only SQLite catalog DB into flat primitive arrays and atomically swaps
   * both active indexes. Returns total loaded count (`0` gracefully on legacy catalogs or missing files).
   */
  fun loadFromCatalogDb(dbPath: String): Int {
    val path = normalizePath(dbPath)
    if (path.isEmpty() || !File(path).isFile) {
      clear()
      return 0
    }

    var db: SQLiteDatabase? = null
    return try {
      db = SQLiteDatabase.openDatabase(path, null, SQLiteDatabase.OPEN_READONLY)

      var artTable: ArtHashTable? = null
      var artIdx = 0
      val hasArtTable = db.rawQuery(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='art_hashes'",
        null
      ).use { cursor -> cursor.moveToFirst() }

      if (hasArtTable) {
        val expectedArt = db.rawQuery("SELECT COUNT(*) FROM art_hashes", null).use { cursor ->
          if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
        if (expectedArt > 0) {
          val hashes = LongArray(expectedArt * 4)
          val artIds = IntArray(expectedArt)
          val oracleRowIds = IntArray(expectedArt)
          db.rawQuery(
            "SELECT art_id, oracle_row_id, hash FROM art_hashes ORDER BY art_id",
            null
          ).use { cursor ->
            while (cursor.moveToNext() && artIdx < expectedArt) {
              val blob = cursor.getBlob(2) ?: continue
              if (blob.size != 32) continue

              artIds[artIdx] = cursor.getInt(0)
              oracleRowIds[artIdx] = cursor.getInt(1)
              val base = artIdx shl 2
              hashes[base] = readLeLong(blob, 0)
              hashes[base + 1] = readLeLong(blob, 8)
              hashes[base + 2] = readLeLong(blob, 16)
              hashes[base + 3] = readLeLong(blob, 24)
              artIdx += 1
            }
          }
          if (artIdx > 0) {
            artTable = ArtHashTable(
              artIdx,
              hashes,
              artIds,
              oracleRowIds,
              MihBucketIndex.build(hashes, artIdx)
            )
          }
        }
      }

      var fullTable: FullCardHashTable? = null
      var fullIdx = 0
      val hasFullTable = db.rawQuery(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='full_card_hashes'",
        null
      ).use { cursor -> cursor.moveToFirst() }

      if (hasFullTable) {
        val expectedFull = db.rawQuery("SELECT COUNT(*) FROM full_card_hashes", null).use { cursor ->
          if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
        if (expectedFull > 0) {
          val fullHashes = LongArray(expectedFull * 4)
          val printingRowIds = IntArray(expectedFull)
          val fullOracleRowIds = IntArray(expectedFull)
          db.rawQuery(
            "SELECT printing_row_id, oracle_row_id, hash FROM full_card_hashes ORDER BY printing_row_id",
            null
          ).use { cursor ->
            while (cursor.moveToNext() && fullIdx < expectedFull) {
              val blob = cursor.getBlob(2) ?: continue
              if (blob.size != 32) continue

              printingRowIds[fullIdx] = cursor.getInt(0)
              fullOracleRowIds[fullIdx] = cursor.getInt(1)
              val base = fullIdx shl 2
              fullHashes[base] = readLeLong(blob, 0)
              fullHashes[base + 1] = readLeLong(blob, 8)
              fullHashes[base + 2] = readLeLong(blob, 16)
              fullHashes[base + 3] = readLeLong(blob, 24)
              fullIdx += 1
            }
          }
          if (fullIdx > 0) {
            fullTable = FullCardHashTable(
              fullIdx,
              fullHashes,
              printingRowIds,
              fullOracleRowIds,
              MihBucketIndex.build(fullHashes, fullIdx)
            )
          }
        }
      }

      tableRef.set(artTable)
      fullTableRef.set(fullTable)
      artIdx + fullIdx
    } catch (_: Throwable) {
      clear()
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

  private data class MatchScanResult(
    val match: ArtHashMatchResult?,
    val loadedCount: Int,
    val bestDist: Int,
    val margin: Int
  )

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
    return matchWithStats(h0, h1, h2, h3, isMonochrome, orientation, hashDurationMs).match
  }

  private fun nextStamp(
    stampTl: ThreadLocal<IntArray>,
    curTl: ThreadLocal<Int>,
    size: Int
  ): Pair<IntArray, Int> {
    var stamps = stampTl.get()
    if (stamps == null || stamps.size < size) {
      stamps = IntArray(size)
      stampTl.set(stamps)
      curTl.set(0)
    }
    var cur = (curTl.get() ?: 0) + 1
    if (cur >= 0x7FFFFFF0) {
      stamps.fill(0)
      cur = 1
    }
    curTl.set(cur)
    return Pair(stamps, cur)
  }

  private fun scanMih(
    hashes: LongArray,
    ids: IntArray,
    oracleRowIds: IntArray,
    mih: MihBucketIndex,
    stampTl: ThreadLocal<IntArray>,
    curTl: ThreadLocal<Int>,
    h0: Long,
    h1: Long,
    h2: Long,
    h3: Long,
    isMonochrome: Boolean,
    glareRatio: Double,
    orientation: Int,
    hashDurationMs: Double,
    matchKind: String
  ): MatchScanResult {
    val count = mih.count
    if (count <= 0) return MatchScanResult(null, 0, Int.MAX_VALUE, 0)

    val maxBits = if (isMonochrome) 128 else 256
    val chunkCount = if (isMonochrome) 8 else 16
    val (stamps, stamp) = nextStamp(stampTl, curTl, count)

    var bestDist = maxBits + 1
    var bestIdx = -1
    var bestOracle = -1
    var secondDiffOracleDist = maxBits + 1
    var secondSameOracleDist = maxBits + 1

    val offsetsAll = mih.offsets
    val entriesAll = mih.entries

    fun evalBucket(chunk: Int, key: Int) {
      val off = offsetsAll[chunk]
      val ent = entriesAll[chunk]
      val start = off[key]
      val end = off[key + 1]
      for (p in start until end) {
        val idx = ent[p]
        if (stamps[idx] == stamp) continue
        stamps[idx] = stamp
        val base = idx shl 2
        val d = if (isMonochrome) {
          java.lang.Long.bitCount(h0 xor hashes[base]) +
            java.lang.Long.bitCount(h1 xor hashes[base + 1])
        } else {
          java.lang.Long.bitCount(h0 xor hashes[base]) +
            java.lang.Long.bitCount(h1 xor hashes[base + 1]) +
            java.lang.Long.bitCount(h2 xor hashes[base + 2]) +
            java.lang.Long.bitCount(h3 xor hashes[base + 3])
        }
        val oracle = oracleRowIds[idx]
        if (d < bestDist) {
          if (bestIdx >= 0) {
            if (oracle != bestOracle) {
              if (bestDist < secondDiffOracleDist) secondDiffOracleDist = bestDist
              secondSameOracleDist = maxBits + 1
            } else {
              secondSameOracleDist = bestDist
            }
          }
          bestDist = d
          bestIdx = idx
          bestOracle = oracle
        } else if (oracle != bestOracle) {
          if (d < secondDiffOracleDist) secondDiffOracleDist = d
        } else if (idx != bestIdx && d < secondSameOracleDist) {
          secondSameOracleDist = d
        }
      }
    }

    val keys = IntArray(chunkCount)
    for (c in 0 until chunkCount) {
      val w = when (c ushr 2) {
        0 -> h0
        1 -> h1
        2 -> h2
        else -> h3
      }
      keys[c] = ((w ushr ((c and 3) shl 4)) and 0xFFFFL).toInt()
    }

    // Radius 0
    for (c in 0 until chunkCount) {
      evalBucket(c, keys[c])
    }
    // Radius 1 (covers all matches with d <= 31 in 256-bit or d <= 15 in 128-bit)
    for (c in 0 until chunkCount) {
      val k = keys[c]
      for (b in 0 until 16) {
        evalBucket(c, k xor (1 shl b))
      }
    }

    // Exact pigeonhole early-exit: after Radius 1, every unvisited 256-bit hash has d >= 32.
    val r1LowerBound = min(secondDiffOracleDist, 32)
    val canStopAfterR1 =
      !isMonochrome &&
        bestIdx >= 0 &&
        bestDist <= 15 &&
        (r1LowerBound - bestDist) >= TIER_A_MIN_MARGIN

    if (!canStopAfterR1) {
      // Radius 2 (covers all matches with d <= 47 in 256-bit or d <= 23 in 128-bit)
      for (c in 0 until chunkCount) {
        val k = keys[c]
        for (b1 in 0 until 16) {
          val k1 = k xor (1 shl b1)
          for (b2 in (b1 + 1) until 16) {
            evalBucket(c, k1 xor (1 shl b2))
          }
        }
      }
    }

    if (bestIdx < 0) return MatchScanResult(null, count, maxBits, 0)

    val effectiveSecond = if (secondDiffOracleDist > maxBits) maxBits else secondDiffOracleDist
    val margin = effectiveSecond - bestDist
    val sameOracleMargin =
      if (secondSameOracleDist <= maxBits) (secondSameOracleDist - bestDist) else -1
    val printingAmbiguous =
      matchKind == "full_card" && sameOracleMargin in 0 until SAME_ORACLE_MIN_MARGIN
    val glareDowngraded = glareRatio > GLARE_DOWNGRADE_RATIO

    val tier: String? = if (isMonochrome) {
      if (bestDist <= MONO_MAX_DIST && margin >= MONO_MIN_MARGIN) "B" else null
    } else {
      when {
        bestDist <= TIER_A_MAX_DIST && margin >= TIER_A_MIN_MARGIN ->
          if (glareDowngraded) "B" else "A"
        bestDist <= TIER_B_MAX_DIST && margin >= TIER_B_MIN_MARGIN -> "B"
        else -> null
      }
    }

    val hit = if (tier != null) {
      ArtHashMatchResult(
        artId = if (matchKind == "art_crop") ids[bestIdx] else 0,
        oracleRowId = bestOracle,
        distance = bestDist,
        margin = margin,
        tier = tier,
        orientation = orientation,
        hashDurationMs = hashDurationMs,
        matchKind = matchKind,
        printingRowId = if (matchKind == "full_card") ids[bestIdx] else 0,
        sameOracleMargin = sameOracleMargin,
        printingAmbiguous = printingAmbiguous,
        artGlareRatio = glareRatio
      )
    } else {
      null
    }

    return MatchScanResult(hit, count, bestDist, margin)
  }

  private fun matchWithStats(
    h0: Long,
    h1: Long,
    h2: Long,
    h3: Long,
    isMonochrome: Boolean,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0,
    glareRatio: Double = 0.0
  ): MatchScanResult {
    val table = tableRef.get() ?: return MatchScanResult(null, 0, Int.MAX_VALUE, 0)
    return scanMih(
      hashes = table.hashes,
      ids = table.artIds,
      oracleRowIds = table.oracleRowIds,
      mih = table.mih,
      stampTl = artStampTl,
      curTl = artStampCurTl,
      h0 = h0,
      h1 = h1,
      h2 = h2,
      h3 = h3,
      isMonochrome = isMonochrome,
      glareRatio = glareRatio,
      orientation = orientation,
      hashDurationMs = hashDurationMs,
      matchKind = "art_crop"
    )
  }

  private fun matchFullCardWithStats(
    h0: Long,
    h1: Long,
    h2: Long,
    h3: Long,
    isMonochrome: Boolean,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0,
    glareRatio: Double = 0.0
  ): MatchScanResult {
    val table = fullTableRef.get() ?: return MatchScanResult(null, 0, Int.MAX_VALUE, 0)
    return scanMih(
      hashes = table.hashes,
      ids = table.printingRowIds,
      oracleRowIds = table.oracleRowIds,
      mih = table.mih,
      stampTl = fullStampTl,
      curTl = fullStampCurTl,
      h0 = h0,
      h1 = h1,
      h2 = h2,
      h3 = h3,
      isMonochrome = isMonochrome,
      glareRatio = glareRatio,
      orientation = orientation,
      hashDurationMs = hashDurationMs,
      matchKind = "full_card"
    )
  }

  /**
   * Zero-copy Stage 0.5 dual-index hash extraction & Progressive MIH matching directly from `YUV_420_888` planes.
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

    val bounds = detectCardBounds(
      yBuffer = yBuffer,
      srcWidth = srcWidth,
      srcHeight = srcHeight,
      yRowStride = yRowStride,
      yPixelStride = yPixelStride,
      rotationDegrees = rotationDegrees,
      uprightWidth = uprightWidth,
      uprightHeight = uprightHeight
    )
    val boundsMs = (System.nanoTime() - startNs) / 1_000_000.0

    val usedBounds = bounds != null
    val boundsSource = bounds?.source ?: "guide"
    val isLandscape = bounds?.isLandscape ?: false
    val cardRect = bounds?.rect ?: DEFAULT_CARD_GUIDE_RECT

    val artCount = getLoadedCount()
    val fullCount = getFullCardLoadedCount()

    var bestDebugDist = Int.MAX_VALUE
    var bestDebugMargin = 0
    var totalHashMs = 0.0
    var totalSearchMs = 0.0
    var lastGlareRatio = 0.0

    // 1. Full-Card Hash Pass (skip impossible orientations when bounds are detected!)
    if (fullCount > 0) {
      val insetX = cardRect.width * FULL_CARD_INSET_RATIO
      val insetY = cardRect.height * FULL_CARD_INSET_RATIO
      val fullRect = ArtHashCardRect(
        x = cardRect.x + insetX,
        y = cardRect.y + insetY,
        width = max(0.01, cardRect.width - 2.0 * insetX),
        height = max(0.01, cardRect.height - 2.0 * insetY)
      )
      val orientations = when {
        usedBounds && isLandscape -> intArrayOf(90, 270)
        usedBounds && !isLandscape -> intArrayOf(0, 180)
        else -> intArrayOf(0, 180, 90, 270)
      }
      for (ori in orientations) {
        val tH0 = System.nanoTime()
        val fullHash = computeHash256FromYuvPlanes(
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
          artRect = fullRect,
          cardRotation = ori
        )
        val tS0 = System.nanoTime()
        totalHashMs += (tS0 - tH0) / 1_000_000.0
        lastGlareRatio = fullHash.glareRatio

        val elapsedMs = (tS0 - startNs) / 1_000_000.0
        val scan = matchFullCardWithStats(
          h0 = fullHash.h0,
          h1 = fullHash.h1,
          h2 = fullHash.h2,
          h3 = fullHash.h3,
          isMonochrome = fullHash.isMonochrome,
          orientation = ori,
          hashDurationMs = elapsedMs,
          glareRatio = fullHash.glareRatio
        )
        totalSearchMs += (System.nanoTime() - tS0) / 1_000_000.0
        if (scan.bestDist < bestDebugDist) {
          bestDebugDist = scan.bestDist
          bestDebugMargin = scan.margin
        }
        if (scan.match != null) {
          lastDebugRef.set(
            ArtHashDebugInfo(
              loadedCount = artCount,
              fullCount = fullCount,
              usedBounds = usedBounds,
              boundsSource = boundsSource,
              bestDist = scan.bestDist,
              margin = scan.margin,
              rect = if (usedBounds) cardRect else null,
              boundsMs = boundsMs,
              hashMs = totalHashMs,
              searchMs = totalSearchMs,
              glareRatio = lastGlareRatio
            )
          )
          return scan.match
        }
      }
    }

    // 2. Art-Crop Hash Pass (when full-card misses or isn't seeded yet)
    if (artCount > 0 && !isLandscape) {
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
        cardRotation = 0
      )

      val uprightMs = (System.nanoTime() - startNs) / 1_000_000.0
      val uprightScan = matchWithStats(
        h0 = uprightHash.h0,
        h1 = uprightHash.h1,
        h2 = uprightHash.h2,
        h3 = uprightHash.h3,
        isMonochrome = uprightHash.isMonochrome,
        orientation = 0,
        hashDurationMs = uprightMs
      )
      if (uprightScan.bestDist < bestDebugDist) {
        bestDebugDist = uprightScan.bestDist
        bestDebugMargin = uprightScan.margin
      }
      if (uprightScan.match != null) {
        lastDebugRef.set(
          ArtHashDebugInfo(
            loadedCount = artCount,
            fullCount = fullCount,
            usedBounds = usedBounds,
            boundsSource = boundsSource,
            bestDist = uprightScan.bestDist,
            margin = uprightScan.margin,
            rect = if (usedBounds) cardRect else null
          )
        )
        return uprightScan.match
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
        cardRotation = 180
      )

      val totalMs = (System.nanoTime() - startNs) / 1_000_000.0
      val invertedScan = matchWithStats(
        h0 = invertedHash.h0,
        h1 = invertedHash.h1,
        h2 = invertedHash.h2,
        h3 = invertedHash.h3,
        isMonochrome = invertedHash.isMonochrome,
        orientation = 180,
        hashDurationMs = totalMs
      )
      if (invertedScan.bestDist < bestDebugDist) {
        bestDebugDist = invertedScan.bestDist
        bestDebugMargin = invertedScan.margin
      }
      lastDebugRef.set(
        ArtHashDebugInfo(
          loadedCount = artCount,
          fullCount = fullCount,
          usedBounds = usedBounds,
          boundsSource = boundsSource,
          bestDist = bestDebugDist,
          margin = bestDebugMargin,
          rect = if (usedBounds) cardRect else null
        )
      )
      return invertedScan.match
    }

    lastDebugRef.set(
      ArtHashDebugInfo(
        loadedCount = artCount,
        fullCount = fullCount,
        usedBounds = usedBounds,
        boundsSource = boundsSource,
        bestDist = bestDebugDist,
        margin = bestDebugMargin,
        rect = if (usedBounds) cardRect else null
      )
    )
    return null
  }

  /**
   * Samples Y, Cb, Cr directly from `YUV_420_888` planes with zero RGB/Bitmap allocation
   * and computes the 256-bit perceptual hash for `artRect` at `cardRotation` (0, 90, 180, 270).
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
    flip180: Boolean = false,
    cardRotation: Int = if (flip180) 180 else 0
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

    val rot = when (cardRotation) {
      90, 180, 270 -> cardRotation
      else -> 0
    }

    // Helper to box-average Y into an arbitrary (outRows x outCols) grid with 0/90/180/270 rotation
    fun fillYGrid(out: FloatArray, outRows: Int, outCols: Int, maxSamplesPerAxis: Int) {
      for (dr in 0 until outRows) {
        for (dc in 0 until outCols) {
          val x0: Int
          val x1: Int
          val y0: Int
          val y1: Int
          when (rot) {
            180 -> {
              val srcDr = outRows - 1 - dr
              val srcDc = outCols - 1 - dc
              x0 = cropX0 + (srcDc * cropW) / outCols
              x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / outCols))
              y0 = cropY0 + (srcDr * cropH) / outRows
              y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / outRows))
            }
            90 -> {
              val srcXIdx = outRows - 1 - dr
              val srcYIdx = dc
              x0 = cropX0 + (srcXIdx * cropW) / outRows
              x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / outRows))
              y0 = cropY0 + (srcYIdx * cropH) / outCols
              y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / outCols))
            }
            270 -> {
              val srcXIdx = dr
              val srcYIdx = outCols - 1 - dc
              x0 = cropX0 + (srcXIdx * cropW) / outRows
              x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / outRows))
              y0 = cropY0 + (srcYIdx * cropH) / outCols
              y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / outCols))
            }
            else -> {
              x0 = cropX0 + (dc * cropW) / outCols
              x1 = min(cropXMax, max(x0 + 1, cropX0 + ((dc + 1) * cropW) / outCols))
              y0 = cropY0 + (dr * cropH) / outRows
              y1 = min(cropYMax, max(y0 + 1, cropY0 + ((dr + 1) * cropH) / outRows))
            }
          }
          val stepX = max(1, (x1 - x0) / maxSamplesPerAxis)
          val stepY = max(1, (y1 - y0) / maxSamplesPerAxis)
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
          out[dr * outCols + dc] = if (count > 0) (ySum / count).toFloat() else 0f
        }
      }
    }

    // 1. Box-average Y into 32x32 (capped to <=4x4 samples/cell for sub-0.3ms budget)
    fillYGrid(y32, 32, 32, 4)

    // 2. Box-average Y into 9x8 (8 rows x 9 cols)
    fillYGrid(y9x8, 8, 9, 6)

    // 3. Box-average Cb and Cr into 8x8 directly from U and V planes
    for (dr in 0 until 8) {
      for (dc in 0 until 8) {
        val x0: Int
        val x1: Int
        val y0: Int
        val y1: Int
        when (rot) {
          180 -> {
            val srcDr = 7 - dr
            val srcDc = 7 - dc
            x0 = cropX0 + (srcDc * cropW) / 8
            x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 8))
            y0 = cropY0 + (srcDr * cropH) / 8
            y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 8))
          }
          90 -> {
            val srcXIdx = 7 - dr
            val srcYIdx = dc
            x0 = cropX0 + (srcXIdx * cropW) / 8
            x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / 8))
            y0 = cropY0 + (srcYIdx * cropH) / 8
            y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / 8))
          }
          270 -> {
            val srcXIdx = dr
            val srcYIdx = 7 - dc
            x0 = cropX0 + (srcXIdx * cropW) / 8
            x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / 8))
            y0 = cropY0 + (srcYIdx * cropH) / 8
            y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / 8))
          }
          else -> {
            x0 = cropX0 + (dc * cropW) / 8
            x1 = min(cropXMax, max(x0 + 1, cropX0 + ((dc + 1) * cropW) / 8))
            y0 = cropY0 + (dr * cropH) / 8
            y1 = min(cropYMax, max(y0 + 1, cropY0 + ((dr + 1) * cropH) / 8))
          }
        }
        val stepX = max(2, (x1 - x0) / 6)
        val stepY = max(2, (y1 - y0) / 6)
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
