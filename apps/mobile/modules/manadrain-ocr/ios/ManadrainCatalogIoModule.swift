import CommonCrypto
import Foundation
import zlib

/// Native streaming SHA-256 verifier + GZIP decompressor for ManaDrain's daily
/// SQLite catalog snapshot (~30 MB `.sqlite.gz` -> ~127 MB `.db`).
///
/// Streams in 64 KB chunks on `DispatchQueue.global(qos: .utility)` using
/// `CommonCrypto` (`CC_SHA256`) and `zlib` (`inflateInit2_` with `16 + MAX_WBITS`)
/// so the JavaScript heap never holds the full SQLite database in memory.
@objc(ManadrainCatalogIo)
public class ManadrainCatalogIo: NSObject {

  private static let chunkSize = 64 * 1024

  @objc
  public static func requiresMainQueueSetup() -> Bool {
    return false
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

  private func hexString(from digest: [UInt8]) -> String {
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  private func computeFileSha256(at url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer {
      try? handle.close()
    }

    var ctx = CC_SHA256_CTX()
    CC_SHA256_Init(&ctx)

    while true {
      var done = false
      try autoreleasepool {
        if let chunk = try handle.read(upToCount: Self.chunkSize), !chunk.isEmpty {
          chunk.withUnsafeBytes { rawBuf in
            if let base = rawBuf.baseAddress {
              CC_SHA256_Update(&ctx, base, CC_LONG(chunk.count))
            }
          }
        } else {
          done = true
        }
      }
      if done {
        break
      }
    }

    var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    CC_SHA256_Final(&digest, &ctx)
    return hexString(from: digest)
  }

  private func gunzipAndHash(
    from sourceURL: URL,
    to tempURL: URL
  ) throws -> (bytesWritten: Int64, uncompressedSha256: String) {
    let fm = FileManager.default
    if fm.fileExists(atPath: tempURL.path) {
      try fm.removeItem(at: tempURL)
    }
    guard fm.createFile(atPath: tempURL.path, contents: nil, attributes: nil) else {
      throw NSError(
        domain: "ManadrainCatalogIo",
        code: 1001,
        userInfo: [NSLocalizedDescriptionKey: "Failed to create temp file at \(tempURL.path)"]
      )
    }

    let inHandle = try FileHandle(forReadingFrom: sourceURL)
    let outHandle = try FileHandle(forWritingTo: tempURL)
    defer {
      try? inHandle.close()
      try? outHandle.close()
    }

    var stream = z_stream()
    let initStatus = inflateInit2_(
      &stream,
      16 + MAX_WBITS,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else {
      throw NSError(
        domain: "ManadrainCatalogIo",
        code: Int(initStatus),
        userInfo: [NSLocalizedDescriptionKey: "zlib inflateInit2_ failed with status \(initStatus)"]
      )
    }
    defer {
      inflateEnd(&stream)
    }

    var dbCtx = CC_SHA256_CTX()
    CC_SHA256_Init(&dbCtx)

    var outBuffer = [UInt8](repeating: 0, count: Self.chunkSize)
    var bytesWritten: Int64 = 0
    var streamFinished = false

    while !streamFinished {
      var eof = false
      try autoreleasepool {
        guard let inChunk = try inHandle.read(upToCount: Self.chunkSize), !inChunk.isEmpty else {
          eof = true
          return
        }

        try inChunk.withUnsafeBytes { rawIn in
          guard let inBase = rawIn.baseAddress else { return }
          stream.next_in = UnsafeMutablePointer<Bytef>(
            mutating: inBase.assumingMemoryBound(to: Bytef.self)
          )
          stream.avail_in = uInt(inChunk.count)

          while stream.avail_in > 0 {
            let status: Int32 = outBuffer.withUnsafeMutableBytes { rawOut in
              guard let outBase = rawOut.baseAddress else { return Z_MEM_ERROR }
              stream.next_out = outBase.assumingMemoryBound(to: Bytef.self)
              stream.avail_out = uInt(Self.chunkSize)
              return inflate(&stream, Z_NO_FLUSH)
            }

            let produced = Self.chunkSize - Int(stream.avail_out)
            if produced > 0 {
              let outData = Data(bytes: outBuffer, count: produced)
              try outHandle.write(contentsOf: outData)
              CC_SHA256_Update(&dbCtx, outBuffer, CC_LONG(produced))
              bytesWritten += Int64(produced)
            }

            if status == Z_STREAM_END {
              streamFinished = true
              break
            }
            if status == Z_BUF_ERROR && produced == 0 {
              break
            }
            if status != Z_OK && status != Z_BUF_ERROR {
              throw NSError(
                domain: "ManadrainCatalogIo",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "zlib inflate failed with status \(status)"]
              )
            }
          }
        }
      }

      if eof {
        break
      }
    }

    guard streamFinished else {
      throw NSError(
        domain: "ManadrainCatalogIo",
        code: 1002,
        userInfo: [NSLocalizedDescriptionKey: "Unexpected end of gzip stream"]
      )
    }

    try outHandle.synchronize()

    var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    CC_SHA256_Final(&digest, &dbCtx)
    return (bytesWritten, hexString(from: digest))
  }

  @objc(verifyAndGunzip:destDbPath:expectedGzSha256:expectedUncompressedSha256:resolver:rejecter:)
  public func verifyAndGunzip(
    _ sourceGzPath: String,
    destDbPath: String,
    expectedGzSha256: String,
    expectedUncompressedSha256: String?,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self = self else {
        reject("CATALOG_IO_ERROR", "ManadrainCatalogIo deallocated", nil)
        return
      }

      let srcPath = self.normalizePath(sourceGzPath)
      let dstPath = self.normalizePath(destDbPath)
      let sourceURL = URL(fileURLWithPath: srcPath)
      let destURL = URL(fileURLWithPath: dstPath)
      let tempURL = URL(fileURLWithPath: "\(dstPath).tmp")
      let fm = FileManager.default

      do {
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: srcPath, isDirectory: &isDir), !isDir.boolValue else {
          reject("ENOENT", "Compressed catalog file not found at \(srcPath)", nil)
          return
        }

        let parentURL = destURL.deletingLastPathComponent()
        if !fm.fileExists(atPath: parentURL.path) {
          try fm.createDirectory(at: parentURL, withIntermediateDirectories: true)
        }

        if fm.fileExists(atPath: tempURL.path) {
          try? fm.removeItem(at: tempURL)
        }

        // Pass 1: Verify compressed SHA-256
        let actualGzSha256 = try self.computeFileSha256(at: sourceURL)
        let normalizedExpectedGz = expectedGzSha256
          .trimmingCharacters(in: .whitespacesAndNewlines)
          .lowercased()
        if !normalizedExpectedGz.isEmpty && actualGzSha256 != normalizedExpectedGz {
          try? fm.removeItem(at: tempURL)
          try? fm.removeItem(at: sourceURL)
          reject(
            "SHA256_MISMATCH",
            "Catalog SHA-256 mismatch: expected \(normalizedExpectedGz), got \(actualGzSha256)",
            nil
          )
          return
        }

        // Pass 2: Stream gunzip + uncompressed SHA-256 into .tmp
        let gunzipResult = try self.gunzipAndHash(from: sourceURL, to: tempURL)

        let normalizedExpectedDb = expectedUncompressedSha256?
          .trimmingCharacters(in: .whitespacesAndNewlines)
          .lowercased() ?? ""
        if !normalizedExpectedDb.isEmpty && gunzipResult.uncompressedSha256 != normalizedExpectedDb {
          try? fm.removeItem(at: tempURL)
          reject(
            "SHA256_MISMATCH",
            "Decompressed catalog SHA-256 mismatch: expected \(normalizedExpectedDb), got \(gunzipResult.uncompressedSha256)",
            nil
          )
          return
        }

        // Atomically move tempURL -> destURL
        if fm.fileExists(atPath: destURL.path) {
          _ = try fm.replaceItemAt(destURL, withItemAt: tempURL)
        } else {
          try fm.moveItem(at: tempURL, to: destURL)
        }

        resolve([
          "ok": true,
          "bytesWritten": gunzipResult.bytesWritten,
          "gzSha256": actualGzSha256,
          "uncompressedSha256": gunzipResult.uncompressedSha256,
        ])
      } catch {
        try? fm.removeItem(at: tempURL)
        reject("CATALOG_IO_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc(loadArtHashIndex:resolver:rejecter:)
  public func loadArtHashIndex(
    _ catalogPath: String,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.global(qos: .utility).async {
      let count = ArtHashIndex.shared.loadFromCatalogDb(catalogPath)
      resolve(count)
    }
  }
}
