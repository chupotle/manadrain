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
}

public struct ComputedArtHash {
  public let h0: UInt64
  public let h1: UInt64
  public let h2: UInt64
  public let h3: UInt64
  public let isMonochrome: Bool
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

public struct ArtHashDebugInfo {
  public let loadedCount: Int
  public let usedBounds: Bool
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

  private static let cardAspectMin = 0.58
  private static let cardAspectMax = 0.86
  private static let boundsGridSize = 64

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
    let loaded = (table?.count ?? 0) > 0
    lock.unlock()
    return loaded
  }

  public func getLoadedCount() -> Int {
    lock.lock()
    let c = table?.count ?? 0
    lock.unlock()
    return c
  }

  public func clear() {
    lock.lock()
    table = nil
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

  /// Loads `art_hashes(art_id, oracle_row_id, hash)` from a read-only SQLite catalog DB
  /// into flat arrays and atomically swaps the active index.
  /// Returns `0` gracefully on legacy pre-art-hash catalogs or missing files.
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

    // Check if `art_hashes` table exists (graceful 0 on legacy catalogs)
    var checkStmt: OpaquePointer?
    let checkSql = "SELECT name FROM sqlite_master WHERE type='table' AND name='art_hashes'"
    guard sqlite3_prepare_v2(handle, checkSql, -1, &checkStmt, nil) == SQLITE_OK else {
      clear()
      return 0
    }
    let hasTable = (sqlite3_step(checkStmt) == SQLITE_ROW)
    sqlite3_finalize(checkStmt)
    guard hasTable else {
      clear()
      return 0
    }

    // Count rows for exact pre-allocation
    var countStmt: OpaquePointer?
    var expectedCount = 0
    if sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM art_hashes", -1, &countStmt, nil) == SQLITE_OK {
      if sqlite3_step(countStmt) == SQLITE_ROW {
        expectedCount = Int(sqlite3_column_int(countStmt, 0))
      }
      sqlite3_finalize(countStmt)
    }
    guard expectedCount > 0 else {
      clear()
      return 0
    }

    var hashes = [UInt64](repeating: 0, count: expectedCount * 4)
    var artIds = [Int32](repeating: 0, count: expectedCount)
    var oracleRowIds = [Int32](repeating: 0, count: expectedCount)
    var idx = 0

    var stmt: OpaquePointer?
    let selectSql = "SELECT art_id, oracle_row_id, hash FROM art_hashes ORDER BY art_id"
    guard sqlite3_prepare_v2(handle, selectSql, -1, &stmt, nil) == SQLITE_OK else {
      clear()
      return 0
    }
    defer { sqlite3_finalize(stmt) }

    while sqlite3_step(stmt) == SQLITE_ROW && idx < expectedCount {
      let byteCount = sqlite3_column_bytes(stmt, 2)
      guard byteCount == 32, let rawBlob = sqlite3_column_blob(stmt, 2) else {
        continue
      }
      let ptr = rawBlob.assumingMemoryBound(to: UInt8.self)
      artIds[idx] = sqlite3_column_int(stmt, 0)
      oracleRowIds[idx] = sqlite3_column_int(stmt, 1)
      let base = idx << 2
      hashes[base] = readLeUInt64(ptr, offset: 0)
      hashes[base + 1] = readLeUInt64(ptr, offset: 8)
      hashes[base + 2] = readLeUInt64(ptr, offset: 16)
      hashes[base + 3] = readLeUInt64(ptr, offset: 24)
      idx += 1
    }

    let newTable: ArtHashTable? = idx > 0
      ? ArtHashTable(count: idx, hashes: hashes, artIds: artIds, oracleRowIds: oracleRowIds)
      : nil
    lock.lock()
    table = newTable
    lock.unlock()
    return idx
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
        hashDurationMs: hashDurationMs
      )
    }

    return MatchScanResult(match: hit, loadedCount: count, bestDist: bestDist, margin: margin)
  }

  /// Zero-copy Stage 0.5 art-hash extraction & matching directly from a locked `CVPixelBuffer`.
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

    let detected = detectCardBoundsOnLightBg(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      sampleLuma: { Int(sampleY($0, $1)) }
    )
    let usedBounds: Bool = {
      guard let det = detected else { return false }
      let aspect = (Double(det.width) * Double(uprightWidth)) / max(1.0, Double(det.height) * Double(uprightHeight))
      return aspect >= Self.cardAspectMin && aspect <= Self.cardAspectMax
    }()
    let cardRect: CGRect = (usedBounds ? detected : nil) ?? Self.defaultCardGuideRect

    func computeForArtRect(_ artRect: CGRect, flip180: Bool) -> ComputedArtHash {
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

      // 1. 32x32 Y
      for dr in 0..<32 {
        let srcDr = flip180 ? (31 - dr) : dr
        let y0 = cropY0 + (srcDr * cropH) / 32
        let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 32))
        let stepY = max(1, (y1 - y0) / 4)
        for dc in 0..<32 {
          let srcDc = flip180 ? (31 - dc) : dc
          let x0 = cropX0 + (srcDc * cropW) / 32
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 32))
          let stepX = max(1, (x1 - x0) / 4)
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
        let srcDr = flip180 ? (7 - dr) : dr
        let y0 = cropY0 + (srcDr * cropH) / 8
        let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 8))
        let stepY = max(1, (y1 - y0) / 6)
        for dc in 0..<9 {
          let srcDc = flip180 ? (8 - dc) : dc
          let x0 = cropX0 + (srcDc * cropW) / 9
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 9))
          let stepX = max(1, (x1 - x0) / 6)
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
        let srcDr = flip180 ? (7 - dr) : dr
        let y0 = cropY0 + (srcDr * cropH) / 8
        let y1 = min(cropYMax, max(y0 + 1, cropY0 + ((srcDr + 1) * cropH) / 8))
        let stepY = max(2, (y1 - y0) / 6)
        for dc in 0..<8 {
          let srcDc = flip180 ? (7 - dc) : dc
          let x0 = cropX0 + (srcDc * cropW) / 8
          let x1 = min(cropXMax, max(x0 + 1, cropX0 + ((srcDc + 1) * cropW) / 8))
          let stepX = max(2, (x1 - x0) / 6)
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

    // 0° Upright art box: x: 9.5%..90.5%, y: 12.5%..54.5%
    let uprightArtRect = CGRect(
      x: cardRect.minX + cardRect.width * 0.095,
      y: cardRect.minY + cardRect.height * 0.125,
      width: cardRect.width * 0.81,
      height: cardRect.height * 0.42
    )
    let uprightHash = computeForArtRect(uprightArtRect, flip180: false)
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
    if let uprightMatch = uprightScan.match {
      lock.lock()
      _lastDebugInfo = ArtHashDebugInfo(
        loadedCount: uprightScan.loadedCount,
        usedBounds: usedBounds,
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
    let invertedHash = computeForArtRect(invertedArtRect, flip180: true)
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
    let bestScan = invertedScan.bestDist < uprightScan.bestDist ? invertedScan : uprightScan
    lock.lock()
    _lastDebugInfo = ArtHashDebugInfo(
      loadedCount: bestScan.loadedCount,
      usedBounds: usedBounds,
      bestDist: bestScan.bestDist,
      margin: bestScan.margin,
      rect: usedBounds ? cardRect : nil
    )
    lock.unlock()
    return invertedScan.match
  }

  private func findLongestSpan(_ active: [Bool]) -> (Int, Int)? {
    let n = active.count
    var bridged = active
    for i in 1..<(n - 1) {
      if !bridged[i] && active[i - 1] && active[i + 1] {
        bridged[i] = true
      }
    }
    var bestStart = -1
    var bestEnd = -1
    var bestLen = 0
    let center = Double(n - 1) / 2.0
    var i = 0
    while i < n {
      if !bridged[i] {
        i += 1
        continue
      }
      let start = i
      while i < n && bridged[i] {
        i += 1
      }
      let end = i - 1
      let len = end - start + 1
      if len > bestLen {
        bestStart = start
        bestEnd = end
        bestLen = len
      } else if len == bestLen && bestStart >= 0 {
        let mid = Double(start + end) / 2.0
        let bestMid = Double(bestStart + bestEnd) / 2.0
        if abs(mid - center) < abs(bestMid - center) {
          bestStart = start
          bestEnd = end
        }
      }
    }
    return bestStart >= 0 ? (bestStart, bestEnd) : nil
  }

  /// Fast `< 0.25 ms` 64x64 light-background card bounds detector using dual-strip chute `p25`
  /// (left/right + top/bottom margin strips, handling both 0.5x and 1x zoom with or without flash)
  /// + center-seeded 4-connected BFS flood-fill bounded away from outer desk edges.
  func detectCardBoundsOnLightBg(
    uprightWidth: Int,
    uprightHeight: Int,
    sampleLuma: (Int, Int) -> Int
  ) -> CGRect? {
    guard uprightWidth >= 64 && uprightHeight >= 64 else { return nil }
    let g = Self.boundsGridSize
    var grid = [Int](repeating: 0, count: g * g)
    var lrHist = [Int](repeating: 0, count: 256)
    var lrCount = 0
    var tbHist = [Int](repeating: 0, count: 256)
    var tbCount = 0

    for gy in 0..<g {
      let uy = min(max(Int(((Double(gy) + 0.5) * Double(uprightHeight)) / Double(g)), 0), uprightHeight - 1)
      let rowOffset = gy * g
      let inLrY = gy >= 12 && gy < 48
      let inTbY = (gy >= 2 && gy < 10) || (gy >= 54 && gy < 62)
      for gx in 0..<g {
        let ux = min(max(Int(((Double(gx) + 0.5) * Double(uprightWidth)) / Double(g)), 0), uprightWidth - 1)
        let luma = min(max(sampleLuma(ux, uy), 0), 255)
        grid[rowOffset + gx] = luma
        if inLrY && ((gx >= 4 && gx < 12) || (gx >= 52 && gx < 60)) {
          lrHist[luma] += 1
          lrCount += 1
        }
        if inTbY && gx >= 12 && gx < 52 {
          tbHist[luma] += 1
          tbCount += 1
        }
      }
    }

    guard lrCount > 0 || tbCount > 0 else { return nil }

    func histP25(_ hist: [Int], _ count: Int) -> Int {
      guard count > 0 else { return 0 }
      let target = (count * 25) / 100
      var acc = 0
      for i in 0..<256 {
        acc += hist[i]
        if acc >= target { return i }
      }
      return 255
    }

    let lrP25 = histP25(lrHist, lrCount)
    let tbP25 = histP25(tbHist, tbCount)
    let chuteP25 = max(lrP25, tbP25)
    guard chuteP25 >= 48 else { return nil }

    let darkCutoff = min(92, (chuteP25 * 72) / 100)
    var isCard = [Bool](repeating: false, count: g * g)
    for gy in 2..<(g - 2) {
      let rowOffset = gy * g
      for gx in 1..<(g - 1) {
        let idx = rowOffset + gx
        if grid[idx] < darkCutoff {
          isCard[idx] = true
        }
      }
    }

    // 4-connected BFS flood-fill seeded from dark card pixels near the center (gx: 18..46, gy: 16..42),
    // bounded to ny in 2..<(g - 2), nx in 1..<(g - 1) so dark desk edges never connect.
    var visited = [Bool](repeating: false, count: g * g)
    var queue = [Int](repeating: 0, count: g * g)
    var bestCount = 0
    var bestMinX = g
    var bestMaxX = -1
    var bestMinY = g
    var bestMaxY = -1

    for sy in 16...42 {
      let rowOff = sy * g
      for sx in 18...46 {
        let seedIdx = rowOff + sx
        if !isCard[seedIdx] || visited[seedIdx] { continue }

        var head = 0
        var tail = 0
        queue[tail] = seedIdx
        tail += 1
        visited[seedIdx] = true

        var compCount = 0
        var minX = sx
        var maxX = sx
        var minY = sy
        var maxY = sy

        while head < tail {
          let cur = queue[head]
          head += 1
          let cy = cur / g
          let cx = cur - cy * g
          compCount += 1
          if cx < minX { minX = cx }
          if cx > maxX { maxX = cx }
          if cy < minY { minY = cy }
          if cy > maxY { maxY = cy }

          if cx > 1 {
            let nIdx = cur - 1
            if isCard[nIdx] && !visited[nIdx] {
              visited[nIdx] = true
              queue[tail] = nIdx
              tail += 1
            }
          }
          if cx < g - 2 {
            let nIdx = cur + 1
            if isCard[nIdx] && !visited[nIdx] {
              visited[nIdx] = true
              queue[tail] = nIdx
              tail += 1
            }
          }
          if cy > 2 {
            let nIdx = cur - g
            if isCard[nIdx] && !visited[nIdx] {
              visited[nIdx] = true
              queue[tail] = nIdx
              tail += 1
            }
          }
          if cy < g - 3 {
            let nIdx = cur + g
            if isCard[nIdx] && !visited[nIdx] {
              visited[nIdx] = true
              queue[tail] = nIdx
              tail += 1
            }
          }
        }

        if compCount > bestCount {
          bestCount = compCount
          bestMinX = minX
          bestMaxX = maxX
          bestMinY = minY
          bestMaxY = maxY
        }
      }
    }

    guard bestCount >= 120, bestMaxX >= bestMinX, bestMaxY >= bestMinY else { return nil }

    let x = Double(bestMinX) / Double(g)
    let y = Double(bestMinY) / Double(g)
    let width = Double(bestMaxX - bestMinX + 1) / Double(g)
    let height = Double(bestMaxY - bestMinY + 1) / Double(g)
    guard width >= 0.25 && width <= 0.97 && height >= 0.22 && height <= 0.95 else { return nil }

    let physAspect = (width * Double(uprightWidth)) / max(1.0, height * Double(uprightHeight))
    guard physAspect >= Self.cardAspectMin && physAspect <= Self.cardAspectMax else { return nil }

    let clampedX = min(max(x, 0.0), 0.9)
    let clampedY = min(max(y, 0.0), 0.9)
    let clampedW = min(max(width, 0.25), 1.0 - clampedX)
    let clampedH = min(max(height, 0.22), 1.0 - clampedY)
    return CGRect(x: clampedX, y: clampedY, width: clampedW, height: clampedH)
  }
}
