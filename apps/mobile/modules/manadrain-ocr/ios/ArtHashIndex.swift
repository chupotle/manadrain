import CoreGraphics
import CoreVideo
import Foundation
import SQLite3

/// Thread-safe native iOS 256-bit YCbCr Perceptual Art-Hash index & zero-copy CVPixelBuffer matcher.
///
/// Implements exact bit-for-bit parity with `packages/core/src/matching/artHash.ts` (`ART_HASH_VERSION = 1`):
/// - `h0` (64 bits): 32x32 Y separable orthonormal 2D DCT-II (float64), top-left 9x9 AC coeffs
///   (`(u=0..7, v=0..7)` skipping `(0,0)`, plus `(0,8)`), `median = (sorted[31] + sorted[32]) * 0.5`,
///   bit `i = ac[i] > median`.
/// - `h1` (64 bits): 9x8 Y horizontal dHash (`y[r*9+c] > y[r*9+c+1]`).
/// - `h2` (64 bits): 8x8 Cb mean-centered aHash (`cb[i] > mean(cb)`).
/// - `h3` (64 bits): 8x8 Cr mean-centered aHash (`cr[i] > mean(cr)`).
///
/// Stores all ~55k art hashes in flat arrays (`hashes: [UInt64]` of length `N * 4`,
/// `artIds: [Int32]`, `oracleRowIds: [Int32]` -> ~2.2 MB RAM) and scans in `< 1.5 ms`
/// using hardware `UInt64.nonzeroBitCount`.
public struct ArtHashMatchResult {
  public let artId: Int
  public let oracleRowId: Int
  public let distance: Int
  public let margin: Int
  public let tier: String
  public let orientation: Int
  public let hashDurationMs: Double
  public let matchKind: String
  public let printingRowId: Int
  public let sameOracleMargin: Int
  public let printingAmbiguous: Bool

  public init(
    artId: Int,
    oracleRowId: Int,
    distance: Int,
    margin: Int,
    tier: String,
    orientation: Int,
    hashDurationMs: Double,
    matchKind: String = "art_crop",
    printingRowId: Int = 0,
    sameOracleMargin: Int = -1,
    printingAmbiguous: Bool = false
  ) {
    self.artId = artId
    self.oracleRowId = oracleRowId
    self.distance = distance
    self.margin = margin
    self.tier = tier
    self.orientation = orientation
    self.hashDurationMs = hashDurationMs
    self.matchKind = matchKind
    self.printingRowId = printingRowId
    self.sameOracleMargin = sameOracleMargin
    self.printingAmbiguous = printingAmbiguous
  }
}

public struct ComputedArtHash {
  public let h0: UInt64
  public let h1: UInt64
  public let h2: UInt64
  public let h3: UInt64
  public let isMonochrome: Bool
}

public struct DetectedCardBounds {
  public let rect: CGRect
  public let isLandscape: Bool
  public let source: String
}

private final class ArtHashTable {
  let count: Int
  let hashes: [UInt64]
  let artIds: [Int32]
  let oracleRowIds: [Int32]

  init(count: Int, hashes: [UInt64], artIds: [Int32], oracleRowIds: [Int32]) {
    self.count = count
    self.hashes = hashes
    self.artIds = artIds
    self.oracleRowIds = oracleRowIds
  }
}

private final class FullCardHashTable {
  let count: Int
  let hashes: [UInt64]
  let printingRowIds: [Int32]
  let oracleRowIds: [Int32]

  init(count: Int, hashes: [UInt64], printingRowIds: [Int32], oracleRowIds: [Int32]) {
    self.count = count
    self.hashes = hashes
    self.printingRowIds = printingRowIds
    self.oracleRowIds = oracleRowIds
  }
}

public struct ArtHashDebugInfo {
  public let loadedCount: Int
  public let fullCount: Int
  public let usedBounds: Bool
  public let boundsSource: String
  public let bestDist: Int
  public let margin: Int
  public let rect: CGRect?
}

public final class ArtHashIndex {
  public static let shared = ArtHashIndex()

  private static let dctSize = 32
  private static let dctLow = 9
  private static let invSqrt2 = 1.0 / sqrt(2.0)

  private static let tierAMaxDist = 38
  private static let tierAMinMargin = 16
  private static let tierBMaxDist = 46
  private static let tierBMinMargin = 10
  private static let monoStdThreshold = 3.0
  private static let monoMaxDist = 16
  private static let monoMinMargin = 7

  private static let fullCardInsetRatio = 0.03

  public static let defaultCardGuideRect = CGRect(x: 0.08, y: 0.14, width: 0.84, height: 0.66)

  private static let dctCos: [Double] = {
    var table = [Double](repeating: 0.0, count: dctLow * dctSize)
    for k in 0..<dctLow {
      let factor = (Double(k) * Double.pi) / (2.0 * Double(dctSize))
      for n in 0..<dctSize {
        table[k * dctSize + n] = cos(Double(2 * n + 1) * factor)
      }
    }
    return table
  }()

  private let lock = NSLock()
  private var table: ArtHashTable?
  private var fullTable: FullCardHashTable?
  private var _lastDebugInfo: ArtHashDebugInfo?

  private init() {}

  public func getLastDebugInfo() -> ArtHashDebugInfo? {
    lock.lock()
    let info = _lastDebugInfo
    lock.unlock()
    return info
  }

  public func isLoaded() -> Bool {
    lock.lock()
    let loaded = (table?.count ?? 0) > 0 || (fullTable?.count ?? 0) > 0
    lock.unlock()
    return loaded
  }

  public func getLoadedCount() -> Int {
    lock.lock()
    let c = table?.count ?? 0
    lock.unlock()
    return c
  }

  public func getFullCardLoadedCount() -> Int {
    lock.lock()
    let c = fullTable?.count ?? 0
    lock.unlock()
    return c
  }

  public func clear() {
    lock.lock()
    table = nil
    fullTable = nil
    lock.unlock()
  }

  private func normalizePath(_ rawPath: String) -> String {
    var normalized = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    var strippedScheme = false

    while normalized.lowercased().hasPrefix("file:") {
      strippedScheme = true
      let lower = normalized.lowercased()
      if lower.hasPrefix("file://localhost/") {
        normalized = String(normalized.dropFirst("file://localhost".count))
      } else if lower.hasPrefix("file://") {
        normalized = String(normalized.dropFirst("file://".count))
      } else {
        normalized = String(normalized.dropFirst("file:".count))
      }
    }

    if strippedScheme {
      if let qIdx = normalized.firstIndex(of: "?") {
        normalized = String(normalized[..<qIdx])
      }
      if let decoded = normalized.removingPercentEncoding {
        normalized = decoded
      }
      while normalized.hasPrefix("//") {
        normalized = String(normalized.dropFirst())
      }
    }

    return normalized
  }

  private func readLeUInt64(_ ptr: UnsafePointer<UInt8>, offset: Int) -> UInt64 {
    return UInt64(ptr[offset]) |
      (UInt64(ptr[offset + 1]) << 8) |
      (UInt64(ptr[offset + 2]) << 16) |
      (UInt64(ptr[offset + 3]) << 24) |
      (UInt64(ptr[offset + 4]) << 32) |
      (UInt64(ptr[offset + 5]) << 40) |
      (UInt64(ptr[offset + 6]) << 48) |
      (UInt64(ptr[offset + 7]) << 56)
  }

  /// Loads `art_hashes(art_id, oracle_row_id, hash)` and `full_card_hashes(printing_row_id, oracle_row_id, hash)`
  /// (when present) from a read-only SQLite catalog DB into flat arrays and atomically swaps both active indexes.
  /// Returns total loaded count (`0` gracefully on legacy catalogs or missing files).
  public func loadFromCatalogDb(_ dbPath: String) -> Int {
    let path = normalizePath(dbPath)
    guard !path.isEmpty, FileManager.default.fileExists(atPath: path) else {
      clear()
      return 0
    }

    var db: OpaquePointer?
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let handle = db else {
      if db != nil { sqlite3_close(db) }
      clear()
      return 0
    }
    defer { sqlite3_close(handle) }

    func hasTable(_ tableName: String) -> Bool {
      var checkStmt: OpaquePointer?
      let sql = "SELECT name FROM sqlite_master WHERE type='table' AND name='\(tableName)'"
      guard sqlite3_prepare_v2(handle, sql, -1, &checkStmt, nil) == SQLITE_OK else {
        return false
      }
      let exists = (sqlite3_step(checkStmt) == SQLITE_ROW)
      sqlite3_finalize(checkStmt)
      return exists
    }

    func countRows(_ tableName: String) -> Int {
      var countStmt: OpaquePointer?
      var cnt = 0
      if sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM \(tableName)", -1, &countStmt, nil) == SQLITE_OK {
        if sqlite3_step(countStmt) == SQLITE_ROW {
          cnt = Int(sqlite3_column_int(countStmt, 0))
        }
        sqlite3_finalize(countStmt)
      }
      return cnt
    }

    // 1. Load art_hashes if present
    var newArtTable: ArtHashTable? = nil
    var artIdx = 0
    if hasTable("art_hashes") {
      let expectedArt = countRows("art_hashes")
      if expectedArt > 0 {
        var hashes = [UInt64](repeating: 0, count: expectedArt * 4)
        var artIds = [Int32](repeating: 0, count: expectedArt)
        var oracleRowIds = [Int32](repeating: 0, count: expectedArt)
        var stmt: OpaquePointer?
        let selectSql = "SELECT art_id, oracle_row_id, hash FROM art_hashes ORDER BY art_id"
        if sqlite3_prepare_v2(handle, selectSql, -1, &stmt, nil) == SQLITE_OK {
          defer { sqlite3_finalize(stmt) }
          while sqlite3_step(stmt) == SQLITE_ROW && artIdx < expectedArt {
            let byteCount = sqlite3_column_bytes(stmt, 2)
            guard byteCount == 32, let rawBlob = sqlite3_column_blob(stmt, 2) else {
              continue
            }
            let ptr = rawBlob.assumingMemoryBound(to: UInt8.self)
            artIds[artIdx] = sqlite3_column_int(stmt, 0)
            oracleRowIds[artIdx] = sqlite3_column_int(stmt, 1)
            let base = artIdx << 2
            hashes[base] = readLeUInt64(ptr, offset: 0)
            hashes[base + 1] = readLeUInt64(ptr, offset: 8)
            hashes[base + 2] = readLeUInt64(ptr, offset: 16)
            hashes[base + 3] = readLeUInt64(ptr, offset: 24)
            artIdx += 1
          }
          if artIdx > 0 {
            newArtTable = ArtHashTable(count: artIdx, hashes: hashes, artIds: artIds, oracleRowIds: oracleRowIds)
          }
        }
      }
    }

    // 2. Load full_card_hashes if present
    var newFullTable: FullCardHashTable? = nil
    var fullIdx = 0
    if hasTable("full_card_hashes") {
      let expectedFull = countRows("full_card_hashes")
      if expectedFull > 0 {
        var fullHashes = [UInt64](repeating: 0, count: expectedFull * 4)
        var printingRowIds = [Int32](repeating: 0, count: expectedFull)
        var fullOracleRowIds = [Int32](repeating: 0, count: expectedFull)
        var stmt: OpaquePointer?
        let selectSql = "SELECT printing_row_id, oracle_row_id, hash FROM full_card_hashes ORDER BY printing_row_id"
        if sqlite3_prepare_v2(handle, selectSql, -1, &stmt, nil) == SQLITE_OK {
          defer { sqlite3_finalize(stmt) }
          while sqlite3_step(stmt) == SQLITE_ROW && fullIdx < expectedFull {
            let byteCount = sqlite3_column_bytes(stmt, 2)
            guard byteCount == 32, let rawBlob = sqlite3_column_blob(stmt, 2) else {
              continue
            }
            let ptr = rawBlob.assumingMemoryBound(to: UInt8.self)
            printingRowIds[fullIdx] = sqlite3_column_int(stmt, 0)
            fullOracleRowIds[fullIdx] = sqlite3_column_int(stmt, 1)
            let base = fullIdx << 2
            fullHashes[base] = readLeUInt64(ptr, offset: 0)
            fullHashes[base + 1] = readLeUInt64(ptr, offset: 8)
            fullHashes[base + 2] = readLeUInt64(ptr, offset: 16)
            fullHashes[base + 3] = readLeUInt64(ptr, offset: 24)
            fullIdx += 1
          }
          if fullIdx > 0 {
            newFullTable = FullCardHashTable(
              count: fullIdx,
              hashes: fullHashes,
              printingRowIds: printingRowIds,
              oracleRowIds: fullOracleRowIds
            )
          }
        }
      }
    }

    lock.lock()
    table = newArtTable
    fullTable = newFullTable
    lock.unlock()
    return artIdx + fullIdx
  }

  /// Computes canonical 256-bit YCbCr perceptual art-hash words (`h0, h1, h2, h3`) + monochrome
  /// guard flag from downsampled `y32x32`, `y9x8`, `cb8x8`, `cr8x8` grids.
  /// Bit-for-bit identical to `computeArtHash256FromYCbCr` in `packages/core/src/matching/artHash.ts`.
  public func computeHashWordsFromYCbCr(
    y32x32: [Float],
    y9x8: [Float],
    cb8x8: [Float],
    cr8x8: [Float]
  ) -> ComputedArtHash {
    let dctCos = Self.dctCos
    let dctSize = Self.dctSize
    let dctLow = Self.dctLow
    let invSqrt2 = Self.invSqrt2

    // --- h0: Separable 32x32 -> 9x9 2D DCT-II on Y ---
    var tmp = [Double](repeating: 0.0, count: dctSize * dctLow)
    for r in 0..<dctSize {
      let rowOff = r * dctSize
      let tmpOff = r * dctLow
      for v in 0..<dctLow {
        let cosOff = v * dctSize
        var sum = 0.0
        for c in 0..<dctSize {
          sum += Double(y32x32[rowOff + c]) * dctCos[cosOff + c]
        }
        tmp[tmpOff + v] = (v == 0) ? (sum * invSqrt2) : sum
      }
    }

    var ac = [Double](repeating: 0.0, count: 64)
    var acIdx = 0
    for u in 0..<8 {
      let cosOff = u * dctSize
      let alphaU = (u == 0) ? invSqrt2 : 1.0
      for v in 0..<8 {
        if u == 0 && v == 0 { continue }
        var sum = 0.0
        for r in 0..<dctSize {
          sum += tmp[r * dctLow + v] * dctCos[cosOff + r]
        }
        ac[acIdx] = sum * alphaU
        acIdx += 1
      }
    }
    // 64th coefficient (index 63): (u = 0, v = 8)
    do {
      var sum = 0.0
      for r in 0..<dctSize {
        sum += tmp[r * dctLow + 8] * dctCos[r]
      }
      ac[63] = sum * invSqrt2
    }

    let sorted = ac.sorted()
    let median = (sorted[31] + sorted[32]) * 0.5
    var h0: UInt64 = 0
    for i in 0..<64 {
      if ac[i] > median {
        h0 |= (UInt64(1) << UInt64(i))
      }
    }

    // --- h1: 9x8 Y horizontal dHash ---
    var h1: UInt64 = 0
    for r in 0..<8 {
      let rowOff = r * 9
      let bitRowOff = r * 8
      for c in 0..<8 {
        if y9x8[rowOff + c] > y9x8[rowOff + c + 1] {
          h1 |= (UInt64(1) << UInt64(bitRowOff + c))
        }
      }
    }

    // --- h2 & h3: 8x8 Cb/Cr mean-centered aHash + monochrome std guard ---
    var cbSum = 0.0
    var crSum = 0.0
    for i in 0..<64 {
      cbSum += Double(cb8x8[i])
      crSum += Double(cr8x8[i])
    }
    let cbMean = cbSum / 64.0
    let crMean = crSum / 64.0

    var cbVarSum = 0.0
    var crVarSum = 0.0
    var h2: UInt64 = 0
    var h3: UInt64 = 0
    for i in 0..<64 {
      let cbVal = Double(cb8x8[i])
      let crVal = Double(cr8x8[i])
      if cbVal > cbMean {
        h2 |= (UInt64(1) << UInt64(i))
      }
      if crVal > crMean {
        h3 |= (UInt64(1) << UInt64(i))
      }
      let dCb = cbVal - cbMean
      let dCr = crVal - crMean
      cbVarSum += dCb * dCb
      crVarSum += dCr * dCr
    }

    let cbStd = sqrt(cbVarSum / 64.0)
    let crStd = sqrt(crVarSum / 64.0)
    let isMonochrome = cbStd < Self.monoStdThreshold && crStd < Self.monoStdThreshold

    return ComputedArtHash(h0: h0, h1: h1, h2: h2, h3: h3, isMonochrome: isMonochrome)
  }

  private struct MatchScanResult {
    let match: ArtHashMatchResult?
    let loadedCount: Int
    let bestDist: Int
    let margin: Int
  }

  /// Scans the loaded art-hash table in a tight loop using `UInt64.nonzeroBitCount`.
  public func match(
    h0: UInt64,
    h1: UInt64,
    h2: UInt64,
    h3: UInt64,
    isMonochrome: Bool,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0
  ) -> ArtHashMatchResult? {
    return matchWithStats(
      h0: h0,
      h1: h1,
      h2: h2,
      h3: h3,
      isMonochrome: isMonochrome,
      orientation: orientation,
      hashDurationMs: hashDurationMs
    ).match
  }

  private func matchWithStats(
    h0: UInt64,
    h1: UInt64,
    h2: UInt64,
    h3: UInt64,
    isMonochrome: Bool,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0
  ) -> MatchScanResult {
    lock.lock()
    let activeTable = table
    lock.unlock()

    guard let activeTable = activeTable, activeTable.count > 0 else {
      return MatchScanResult(match: nil, loadedCount: 0, bestDist: Int.max, margin: 0)
    }

    let count = activeTable.count
    var bestDist = Int.max
    var bestIdx = -1
    var bestOracle: Int32 = -1
    var secondDiffOracleDist = Int.max

    activeTable.hashes.withUnsafeBufferPointer { hashPtr in
      activeTable.oracleRowIds.withUnsafeBufferPointer { oraclePtr in
        if isMonochrome {
          for i in 0..<count {
            let base = i << 2
            let d = (h0 ^ hashPtr[base]).nonzeroBitCount +
              (h1 ^ hashPtr[base + 1]).nonzeroBitCount
            let oracle = oraclePtr[i]
            if d < bestDist {
              if bestIdx >= 0 && oracle != bestOracle {
                secondDiffOracleDist = bestDist
              }
              bestDist = d
              bestIdx = i
              bestOracle = oracle
            } else if oracle != bestOracle && d < secondDiffOracleDist {
              secondDiffOracleDist = d
            }
          }
        } else {
          for i in 0..<count {
            let base = i << 2
            let d = (h0 ^ hashPtr[base]).nonzeroBitCount +
              (h1 ^ hashPtr[base + 1]).nonzeroBitCount +
              (h2 ^ hashPtr[base + 2]).nonzeroBitCount +
              (h3 ^ hashPtr[base + 3]).nonzeroBitCount
            let oracle = oraclePtr[i]
            if d < bestDist {
              if bestIdx >= 0 && oracle != bestOracle {
                secondDiffOracleDist = bestDist
              }
              bestDist = d
              bestIdx = i
              bestOracle = oracle
            } else if oracle != bestOracle && d < secondDiffOracleDist {
              secondDiffOracleDist = d
            }
          }
        }
      }
    }

    guard bestIdx >= 0 else {
      return MatchScanResult(match: nil, loadedCount: count, bestDist: Int.max, margin: 0)
    }

    let maxBits = isMonochrome ? 128 : 256
    let effectiveSecond = (secondDiffOracleDist == Int.max) ? maxBits : secondDiffOracleDist
    let margin = effectiveSecond - bestDist

    let tier: String?
    if isMonochrome {
      tier = (bestDist <= Self.monoMaxDist && margin >= Self.monoMinMargin) ? "B" : nil
    } else if bestDist <= Self.tierAMaxDist && margin >= Self.tierAMinMargin {
      tier = "A"
    } else if bestDist <= Self.tierBMaxDist && margin >= Self.tierBMinMargin {
      tier = "B"
    } else {
      tier = nil
    }

    let hit: ArtHashMatchResult? = tier.map {
      ArtHashMatchResult(
        artId: Int(activeTable.artIds[bestIdx]),
        oracleRowId: Int(bestOracle),
        distance: bestDist,
        margin: margin,
        tier: $0,
        orientation: orientation,
        hashDurationMs: hashDurationMs,
        matchKind: "art_crop",
        printingRowId: 0
      )
    }

    return MatchScanResult(match: hit, loadedCount: count, bestDist: bestDist, margin: margin)
  }

  private func matchFullCardWithStats(
    h0: UInt64,
    h1: UInt64,
    h2: UInt64,
    h3: UInt64,
    isMonochrome: Bool,
    orientation: Int = 0,
    hashDurationMs: Double = 0.0
  ) -> MatchScanResult {
    lock.lock()
    let activeTable = fullTable
    lock.unlock()

    guard let activeTable = activeTable, activeTable.count > 0 else {
      return MatchScanResult(match: nil, loadedCount: 0, bestDist: Int.max, margin: 0)
    }

    let count = activeTable.count
    var bestDist = Int.max
    var bestIdx = -1
    var bestOracle: Int32 = -1
    var secondDiffOracleDist = Int.max
    var secondSameOracleDist = Int.max

    activeTable.hashes.withUnsafeBufferPointer { hashPtr in
      activeTable.oracleRowIds.withUnsafeBufferPointer { oraclePtr in
        if isMonochrome {
          for i in 0..<count {
            let base = i << 2
            let d = (h0 ^ hashPtr[base]).nonzeroBitCount +
              (h1 ^ hashPtr[base + 1]).nonzeroBitCount
            let oracle = oraclePtr[i]
            if d < bestDist {
              if bestIdx >= 0 {
                if oracle != bestOracle {
                  if bestDist < secondDiffOracleDist { secondDiffOracleDist = bestDist }
                  secondSameOracleDist = Int.max
                } else {
                  secondSameOracleDist = bestDist
                }
              }
              bestDist = d
              bestIdx = i
              bestOracle = oracle
            } else if oracle != bestOracle {
              if d < secondDiffOracleDist { secondDiffOracleDist = d }
            } else if i != bestIdx && d < secondSameOracleDist {
              secondSameOracleDist = d
            }
          }
        } else {
          for i in 0..<count {
            let base = i << 2
            let d = (h0 ^ hashPtr[base]).nonzeroBitCount +
              (h1 ^ hashPtr[base + 1]).nonzeroBitCount +
              (h2 ^ hashPtr[base + 2]).nonzeroBitCount +
              (h3 ^ hashPtr[base + 3]).nonzeroBitCount
            let oracle = oraclePtr[i]
            if d < bestDist {
              if bestIdx >= 0 {
                if oracle != bestOracle {
                  if bestDist < secondDiffOracleDist { secondDiffOracleDist = bestDist }
                  secondSameOracleDist = Int.max
                } else {
                  secondSameOracleDist = bestDist
                }
              }
              bestDist = d
              bestIdx = i
              bestOracle = oracle
            } else if oracle != bestOracle {
              if d < secondDiffOracleDist { secondDiffOracleDist = d }
            } else if i != bestIdx && d < secondSameOracleDist {
              secondSameOracleDist = d
            }
          }
        }
      }
    }

    guard bestIdx >= 0 else {
      return MatchScanResult(match: nil, loadedCount: count, bestDist: Int.max, margin: 0)
    }

    let maxBits = isMonochrome ? 128 : 256
    let effectiveSecond = (secondDiffOracleDist == Int.max) ? maxBits : secondDiffOracleDist
    let margin = effectiveSecond - bestDist
    let sameOracleMargin = (secondSameOracleDist <= maxBits) ? (secondSameOracleDist - bestDist) : -1
    let printingAmbiguous = sameOracleMargin >= 0 && sameOracleMargin < 10

    let tier: String?
    if isMonochrome {
      tier = (bestDist <= Self.monoMaxDist && margin >= Self.monoMinMargin) ? "B" : nil
    } else if bestDist <= Self.tierAMaxDist && margin >= Self.tierAMinMargin {
      tier = "A"
    } else if bestDist <= Self.tierBMaxDist && margin >= Self.tierBMinMargin {
      tier = "B"
    } else {
      tier = nil
    }

    let hit: ArtHashMatchResult? = tier.map {
      ArtHashMatchResult(
        artId: 0,
        oracleRowId: Int(bestOracle),
        distance: bestDist,
        margin: margin,
        tier: $0,
        orientation: orientation,
        hashDurationMs: hashDurationMs,
        matchKind: "full_card",
        printingRowId: Int(activeTable.printingRowIds[bestIdx]),
        sameOracleMargin: sameOracleMargin,
        printingAmbiguous: printingAmbiguous
      )
    }

    return MatchScanResult(match: hit, loadedCount: count, bestDist: bestDist, margin: margin)
  }

  /// Zero-copy Stage 0.5 dual-index hash extraction & matching directly from a locked `CVPixelBuffer`.
  /// Supports bi-planar YCbCr (`420v`/`420f`, plane 0 = Y, plane 1 = interleaved CbCr)
  /// as well as non-planar BGRA fallback.
  public func computeAndMatchFromPixelBuffer(
    _ pixelBuffer: CVPixelBuffer,
    rotationDegrees: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ) -> ArtHashMatchResult? {
    guard isLoaded() else { return nil }
    let startTime = CFAbsoluteTimeGetCurrent()

    let isPlanar = CVPixelBufferIsPlanar(pixelBuffer)
    let planeCount = isPlanar ? CVPixelBufferGetPlaneCount(pixelBuffer) : 0
    let srcWidth = isPlanar ? CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) : CVPixelBufferGetWidth(pixelBuffer)
    let srcHeight = isPlanar ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) : CVPixelBufferGetHeight(pixelBuffer)
    let yBytesPerRow = isPlanar
      ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      : CVPixelBufferGetBytesPerRow(pixelBuffer)

    guard
      srcWidth >= 16,
      srcHeight >= 16,
      let yBaseRaw = isPlanar
        ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)
        : CVPixelBufferGetBaseAddress(pixelBuffer)
    else {
      return nil
    }

    let yBytes = yBaseRaw.assumingMemoryBound(to: UInt8.self)
    let yTotalBytes = yBytesPerRow * srcHeight

    let hasChromaPlane = isPlanar && planeCount >= 2
    let uvBaseRaw = hasChromaPlane ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1) : nil
    let uvBytes = uvBaseRaw?.assumingMemoryBound(to: UInt8.self)
    let uvBytesPerRow = hasChromaPlane ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 1) : 0
    let uvWidth = hasChromaPlane ? CVPixelBufferGetWidthOfPlane(pixelBuffer, 1) : 0
    let uvHeight = hasChromaPlane ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 1) : 0
    let uvTotalBytes = uvBytesPerRow * uvHeight

    func mapToSensor(_ ux: Int, _ uy: Int) -> (Int, Int) {
      let sx: Int
      let sy: Int
      switch rotationDegrees {
      case 90:
        sx = uy
        sy = srcHeight - 1 - ux
      case 180:
        sx = srcWidth - 1 - ux
        sy = srcHeight - 1 - uy
      case 270:
        sx = srcWidth - 1 - uy
        sy = ux
      default:
        sx = ux
        sy = uy
      }
      return (min(max(sx, 0), srcWidth - 1), min(max(sy, 0), srcHeight - 1))
    }

    func sampleY(_ ux: Int, _ uy: Int) -> Double {
      let (cx, cy) = mapToSensor(ux, uy)
      if isPlanar {
        let off = cy * yBytesPerRow + cx
        guard off >= 0 && off < yTotalBytes else { return 0.0 }
        return Double(yBytes[off])
      } else {
        let off = cy * yBytesPerRow + cx * 4
        guard off >= 0 && off + 2 < yTotalBytes else { return 0.0 }
        let b = Double(yBytes[off])
        let g = Double(yBytes[off + 1])
        let r = Double(yBytes[off + 2])
        return 0.299 * r + 0.587 * g + 0.114 * b
      }
    }

    func sampleCbCr(_ ux: Int, _ uy: Int) -> (Double, Double) {
      let (cx, cy) = mapToSensor(ux, uy)
      if let uvPtr = uvBytes, hasChromaPlane, uvWidth > 0, uvHeight > 0 {
        let chromaX = min(cx >> 1, uvWidth - 1)
        let chromaY = min(cy >> 1, uvHeight - 1)
        let off = chromaY * uvBytesPerRow + chromaX * 2
        guard off >= 0 && off + 1 < uvTotalBytes else { return (128.0, 128.0) }
        return (Double(uvPtr[off]), Double(uvPtr[off + 1]))
      } else if !isPlanar {
        let off = cy * yBytesPerRow + cx * 4
        guard off >= 0 && off + 2 < yTotalBytes else { return (128.0, 128.0) }
        let b = Double(yBytes[off])
        let g = Double(yBytes[off + 1])
        let r = Double(yBytes[off + 2])
        let cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
        let cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
        return (cb, cr)
      }
      return (128.0, 128.0)
    }

    let bounds = detectCardBounds(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      sampleLuma: { Int(sampleY($0, $1)) }
    )
    let usedBounds = bounds != nil
    let boundsSource = bounds?.source ?? "guide"
    let isLandscape = bounds?.isLandscape ?? false
    let cardRect: CGRect = bounds?.rect ?? Self.defaultCardGuideRect

    let artCount = getLoadedCount()
    let fullCount = getFullCardLoadedCount()

    func computeForRect(_ artRect: CGRect, cardRotation: Int) -> ComputedArtHash {
      let cropX0 = min(max(Int(Double(artRect.minX) * Double(uprightWidth)), 0), uprightWidth - 1)
      let cropY0 = min(max(Int(Double(artRect.minY) * Double(uprightHeight)), 0), uprightHeight - 1)
      let cropXMax = min(max(Int(Double(artRect.maxX) * Double(uprightWidth)), cropX0 + 1), uprightWidth)
      let cropYMax = min(max(Int(Double(artRect.maxY) * Double(uprightHeight)), cropY0 + 1), uprightHeight)
      let cropW = max(1, cropXMax - cropX0)
      let cropH = max(1, cropYMax - cropY0)

      var y32 = [Float](repeating: 0, count: 32 * 32)
      var y9x8 = [Float](repeating: 0, count: 9 * 8)
      var cb8 = [Float](repeating: 128, count: 8 * 8)
      var cr8 = [Float](repeating: 128, count: 8 * 8)

      let rot = (cardRotation == 90 || cardRotation == 180 || cardRotation == 270) ? cardRotation : 0

      func cellBounds(dr: Int, dc: Int, outRows: Int, outCols: Int) -> (Int, Int, Int, Int) {
        switch rot {
        case 180:
          let srcDr = outRows - 1 - dr
          let srcDc = outCols - 1 - dc
          let x0 = cropX0 + (srcDc * cropW) / outCols
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / outCols))
          let y0 = cropY0 + (srcDr * cropH) / outRows
          let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / outRows))
          return (x0, x1, y0, y1)
        case 90:
          let srcXIdx = outRows - 1 - dr
          let srcYIdx = dc
          let x0 = cropX0 + (srcXIdx * cropW) / outRows
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / outRows))
          let y0 = cropY0 + (srcYIdx * cropH) / outCols
          let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / outCols))
          return (x0, x1, y0, y1)
        case 270:
          let srcXIdx = dr
          let srcYIdx = outCols - 1 - dc
          let x0 = cropX0 + (srcXIdx * cropW) / outRows
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcXIdx + 1) * cropW) / outRows))
          let y0 = cropY0 + (srcYIdx * cropH) / outCols
          let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcYIdx + 1) * cropH) / outCols))
          return (x0, x1, y0, y1)
        default:
          let x0 = cropX0 + (dc * cropW) / outCols
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((dc + 1) * cropW) / outCols))
          let y0 = cropY0 + (dr * cropH) / outRows
          let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((dr + 1) * cropH) / outRows))
          return (x0, x1, y0, y1)
        }
      }

      // 1. 32x32 Y
      for dr in 0..<32 {
        for dc in 0..<32 {
          let (x0, x1, y0, y1) = cellBounds(dr: dr, dc: dc, outRows: 32, outCols: 32)
          let stepX = max(1, (x1 - x0) / 4)
          let stepY = max(1, (y1 - y0) / 4)
          var sum = 0.0
          var cnt = 0
          var py = y0
          while py < y1 {
            var px = x0
            while px < x1 {
              sum += sampleY(px, py)
              cnt += 1
              px += stepX
            }
            py += stepY
          }
          y32[dr * 32 + dc] = cnt > 0 ? Float(sum / Double(cnt)) : 0
        }
      }

      // 2. 9x8 Y
      for dr in 0..<8 {
        for dc in 0..<9 {
          let (x0, x1, y0, y1) = cellBounds(dr: dr, dc: dc, outRows: 8, outCols: 9)
          let stepX = max(1, (x1 - x0) / 6)
          let stepY = max(1, (y1 - y0) / 6)
          var sum = 0.0
          var cnt = 0
          var py = y0
          while py < y1 {
            var px = x0
            while px < x1 {
              sum += sampleY(px, py)
              cnt += 1
              px += stepX
            }
            py += stepY
          }
          y9x8[dr * 9 + dc] = cnt > 0 ? Float(sum / Double(cnt)) : 0
        }
      }

      // 3. 8x8 Cb & Cr
      for dr in 0..<8 {
        for dc in 0..<8 {
          let (x0, x1, y0, y1) = cellBounds(dr: dr, dc: dc, outRows: 8, outCols: 8)
          let stepX = max(2, (x1 - x0) / 6)
          let stepY = max(2, (y1 - y0) / 6)
          var cbSum = 0.0
          var crSum = 0.0
          var cnt = 0
          var py = y0
          while py < y1 {
            var px = x0
            while px < x1 {
              let (cb, cr) = sampleCbCr(px, py)
              cbSum += cb
              crSum += cr
              cnt += 1
              px += stepX
            }
            py += stepY
          }
          let idx = dr * 8 + dc
          cb8[idx] = cnt > 0 ? Float(cbSum / Double(cnt)) : 128
          cr8[idx] = cnt > 0 ? Float(crSum / Double(cnt)) : 128
        }
      }

      return computeHashWordsFromYCbCr(y32x32: y32, y9x8: y9x8, cb8x8: cb8, cr8x8: cr8)
    }

    var bestDebugDist = Int.max
    var bestDebugMargin = 0

    // 1. Full-Card Hash Pass (when full_card_hashes is populated)
    if fullCount > 0 {
      let insetX = Double(cardRect.width) * Self.fullCardInsetRatio
      let insetY = Double(cardRect.height) * Self.fullCardInsetRatio
      let fullRect = CGRect(
        x: Double(cardRect.minX) + insetX,
        y: Double(cardRect.minY) + insetY,
        width: max(0.01, Double(cardRect.width) - 2.0 * insetX),
        height: max(0.01, Double(cardRect.height) - 2.0 * insetY)
      )
      let orientations = isLandscape ? [90, 270, 0, 180] : [0, 180, 90, 270]
      for ori in orientations {
        let fullHash = computeForRect(fullRect, cardRotation: ori)
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
        let scan = matchFullCardWithStats(
          h0: fullHash.h0,
          h1: fullHash.h1,
          h2: fullHash.h2,
          h3: fullHash.h3,
          isMonochrome: fullHash.isMonochrome,
          orientation: ori,
          hashDurationMs: elapsedMs
        )
        if scan.bestDist < bestDebugDist {
          bestDebugDist = scan.bestDist
          bestDebugMargin = scan.margin
        }
        if let hit = scan.match {
          lock.lock()
          _lastDebugInfo = ArtHashDebugInfo(
            loadedCount: artCount,
            fullCount: fullCount,
            usedBounds: usedBounds,
            boundsSource: boundsSource,
            bestDist: scan.bestDist,
            margin: scan.margin,
            rect: usedBounds ? cardRect : nil
          )
          lock.unlock()
          return hit
        }
      }
    }

    // 2. Art-Crop Hash Pass (when full-card misses or isn't seeded yet)
    if artCount > 0 && !isLandscape {
      // 0° Upright art box: x: 9.5%..90.5%, y: 12.5%..54.5%
      let uprightArtRect = CGRect(
        x: cardRect.minX + cardRect.width * 0.095,
        y: cardRect.minY + cardRect.height * 0.125,
        width: cardRect.width * 0.81,
        height: cardRect.height * 0.42
      )
      let uprightHash = computeForRect(uprightArtRect, cardRotation: 0)
      let uprightMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
      let uprightScan = matchWithStats(
        h0: uprightHash.h0,
        h1: uprightHash.h1,
        h2: uprightHash.h2,
        h3: uprightHash.h3,
        isMonochrome: uprightHash.isMonochrome,
        orientation: 0,
        hashDurationMs: uprightMs
      )
      if uprightScan.bestDist < bestDebugDist {
        bestDebugDist = uprightScan.bestDist
        bestDebugMargin = uprightScan.margin
      }
      if let uprightMatch = uprightScan.match {
        lock.lock()
        _lastDebugInfo = ArtHashDebugInfo(
          loadedCount: artCount,
          fullCount: fullCount,
          usedBounds: usedBounds,
          boundsSource: boundsSource,
          bestDist: uprightScan.bestDist,
          margin: uprightScan.margin,
          rect: usedBounds ? cardRect : nil
        )
        lock.unlock()
        return uprightMatch
      }

      // 180° Upside-Down art box (only if 0° misses): x: 9.5%..90.5%, y: 45.5%..87.5%
      let invertedArtRect = CGRect(
        x: cardRect.minX + cardRect.width * 0.095,
        y: cardRect.minY + cardRect.height * 0.455,
        width: cardRect.width * 0.81,
        height: cardRect.height * 0.42
      )
      let invertedHash = computeForRect(invertedArtRect, cardRotation: 180)
      let totalMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
      let invertedScan = matchWithStats(
        h0: invertedHash.h0,
        h1: invertedHash.h1,
        h2: invertedHash.h2,
        h3: invertedHash.h3,
        isMonochrome: invertedHash.isMonochrome,
        orientation: 180,
        hashDurationMs: totalMs
      )
      if invertedScan.bestDist < bestDebugDist {
        bestDebugDist = invertedScan.bestDist
        bestDebugMargin = invertedScan.margin
      }
      lock.lock()
      _lastDebugInfo = ArtHashDebugInfo(
        loadedCount: artCount,
        fullCount: fullCount,
        usedBounds: usedBounds,
        boundsSource: boundsSource,
        bestDist: bestDebugDist,
        margin: bestDebugMargin,
        rect: usedBounds ? cardRect : nil
      )
      lock.unlock()
      return invertedScan.match
    }

    lock.lock()
    _lastDebugInfo = ArtHashDebugInfo(
      loadedCount: artCount,
      fullCount: fullCount,
      usedBounds: usedBounds,
      boundsSource: boundsSource,
      bestDist: bestDebugDist,
      margin: bestDebugMargin,
      rect: usedBounds ? cardRect : nil
    )
    lock.unlock()
    return nil
  }

}
