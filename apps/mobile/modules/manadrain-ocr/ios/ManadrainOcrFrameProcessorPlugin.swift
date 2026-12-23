import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UIKit
import Vision
import VisionCamera

/// Thin non-blocking native iOS VisionCamera v4 Frame Processor Plugin (`"scanCardRois"`).
///
/// Full-frame, off-center & partial-card OCR architecture:
///
/// Stage 0 (`<0.5 ms` Y-plane on camera thread):
/// - Measures `meanLuma`, `glareRatio` (`luma >= 250`), an exposure-immune z-scored 8x8
///   `lumaSignature`, and 4x4 top-quartile tile `sharpness` across the full frame (`0.05..0.95`).
/// - Top-3-tile Laplacian variance ensures a sharp card in ANY corner or partially in frame
///   passes sharpness even when 70%+ of the frame is a smooth white chute/desk background.
/// - Tracks native motion (`1 - Pearson`) and `motionWakeRetriesRemaining` (3 steady retries)
///   for zero-tap stack scanning without getting stuck on 1 blurry settling frame.
///
/// Stage 1 (100% non-blocking async Apple Vision):
/// - Fresh card scan (`!collectorOnlyPass`):
///   - Fast Title-First Pass: crops the upper title band (`x = 0..1, y = 0.0..0.60`,
///     `maxTargetWidth = 640`, normal polarity, 3x3 local-band contrast stretch) and runs a SINGLE
///     Vision OCR pass to commit the card to the HUD immediately with full 640px crispness!
///   - Smart Fallback: if the fast upper-half pass returns no plausible title line (no line with
///     at least 3 `[A-Za-z]` letters — e.g. dark-on-dark extended-art title like `Warleader's Call`,
///     1–2 char noise hit, or card sitting in the bottom half of the frame), runs inverted upper-half
///     + lower-half (`y = 0.48..1.0`) passes in the same worker cycle before publishing `completedOcr`.
/// - Collector-Strip Refine Pass (`isLatched && pendingRefine` while card is steady):
///   - Runs ONLY the high-res bottom-left dark-inverted collector crop (`x = 0..0.85, y = 0.55..1.0`,
///     `maxTargetWidth = 640`, ALWAYS inverted `255 - v` + up to 2x bilinear upscale) to silently
///     refine exact printing/set in place without delaying the initial scan.
@objc(ManadrainOcrFrameProcessorPlugin)
public class ManadrainOcrFrameProcessorPlugin: FrameProcessorPlugin {

  private static let latchMotionSpikeThreshold = 0.055
  private static let latchSettledMotionThreshold = 0.045
  private static let motionWakeRetryPasses = 3
  private static let fastTitleMaxWidth = 640

  private static let fullFrameStatsRect = CGRect(x: 0.05, y: 0.05, width: 0.90, height: 0.90)
  private static let fastTitleOcrRect = CGRect(x: 0.0, y: 0.0, width: 1.0, height: 0.60)
  private static let lowerFallbackOcrRect = CGRect(x: 0.0, y: 0.48, width: 1.0, height: 0.52)

  internal struct YStats {
    let meanLuma: Double
    let sharpness: Double
    let glareRatio: Double
    let lumaSignature: [Double]
  }

  internal struct CroppedGrayscale {
    let image: CGImage
    let pixels: [UInt8]
    let width: Int
    let height: Int
  }

  internal struct DetectedLine {
    let text: String
    let left: Double
    let top: Double
    let right: Double
    let bottom: Double
    let confidence: Double
  }

  internal struct ExtractedTitle {
    let titleText: String
    let titleConfidence: Double
    let candidateLines: [String]
  }

  internal struct ExtractedCollector {
    let lines: [String]
    let text: String
    let confidence: Double
  }

  private struct CompletedOcrPayload {
    let titleText: String
    let bottomText: String
    let titleConfidence: Double
    let bottomConfidence: Double
    let candidateLines: [String]
    let stats: YStats
    let ocrDurationMs: Double
    let artHashDebug: ArtHashDebugInfo?
  }

  private let defaultRecognitionLevel: VNRequestTextRecognitionLevel
  private let stateLock = NSLock()
  private var ocrInFlight: Bool = false
  private var completedOcr: CompletedOcrPayload? = nil

  private var prevLumaSignature: [Double]?
  private var prevIsLatched: Bool = false
  private var prevLatchedSignature: [Double]?
  private var motionWakeRetriesRemaining: Int = 0

  public override init(proxy: VisionCameraProxyHolder, options: [AnyHashable: Any]! = [:]) {
    let mode = (options?["recognitionLevel"] as? String)?.lowercased() ?? "fast"
    self.defaultRecognitionLevel = mode == "accurate" ? .accurate : .fast
    super.init(proxy: proxy, options: options)
  }

  public override func callback(_ frame: Frame, withArguments arguments: [AnyHashable: Any]?) -> Any? {
    let startTime = CFAbsoluteTimeGetCurrent()

    // 1. Immediately return any completed background Vision OCR pass
    stateLock.lock()
    let ready = completedOcr
    completedOcr = nil
    stateLock.unlock()

    if let ready = ready {
      return buildResult(
        titleText: ready.titleText,
        bottomText: ready.bottomText,
        titleConfidence: ready.titleConfidence,
        bottomConfidence: ready.bottomConfidence,
        candidateLines: ready.candidateLines,
        stats: ready.stats,
        ocrSkipped: false,
        asyncResult: true,
        startTime: startTime,
        ocrDurationMs: ready.ocrDurationMs,
        artHashDebug: ready.artHashDebug
      )
    }

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(frame.buffer) else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }

    let minSharpness = readDouble(arguments, "minSharpness", 10.0)
    let maxGlareRatio = readDouble(arguments, "maxGlareRatio", 0.45)
    let minMeanLuma = readDouble(arguments, "minMeanLuma", 12.0)
    let maxMotionDelta = readDouble(arguments, "maxMotionDelta", 0.11)
    let runOcr = readBool(arguments, "runOcr", true)
    let skipOcrIfGated = readBool(arguments, "skipOcrIfGated", true)
    let enhanceContrast = readBool(arguments, "enhanceContrast", true)
    let isLatched = readBool(arguments, "isLatched", false)
    let wakeOcrDelta = readDouble(arguments, "wakeOcrDelta", 0.07)
    let pendingRefine = readBool(arguments, "pendingRefine", false)
    let forceWakeOcr = readBool(arguments, "forceWakeOcr", false)
    let latchedSignature =
      parseDoubleCsv(arguments, "latchedSignatureCsv") ?? readDoubleArray(arguments, "latchedSignature")

    let levelParam = (arguments?["recognitionLevel"] as? String)?.lowercased()
    let recognitionLevel: VNRequestTextRecognitionLevel = {
      if levelParam == "accurate" { return .accurate }
      if levelParam == "fast" { return .fast }
      return self.defaultRecognitionLevel
    }()

    let orientation = frame.orientation

    let lockStatus = CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    guard lockStatus == kCVReturnSuccess else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let isPlanar = CVPixelBufferIsPlanar(pixelBuffer)
    let srcWidth = isPlanar ? CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) : CVPixelBufferGetWidth(pixelBuffer)
    let srcHeight = isPlanar ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) : CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = isPlanar
      ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      : CVPixelBufferGetBytesPerRow(pixelBuffer)
    let bytesPerPixel = isPlanar ? 1 : 4

    guard
      srcWidth >= 16,
      srcHeight >= 16,
      bytesPerRow >= srcWidth * bytesPerPixel,
      let baseAddress = isPlanar
        ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)
        : CVPixelBufferGetBaseAddress(pixelBuffer)
    else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }

    let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
    let totalBytes = bytesPerRow * srcHeight

    let rotationDegrees: Int = {
      switch orientation {
      case .right, .rightMirrored: return 90
      case .down, .downMirrored: return 180
      case .left, .leftMirrored: return 270
      default: return 0
      }
    }()

    let uprightWidth = (rotationDegrees == 90 || rotationDegrees == 270) ? srcHeight : srcWidth
    let uprightHeight = (rotationDegrees == 90 || rotationDegrees == 270) ? srcWidth : srcHeight
    guard uprightWidth >= 16, uprightHeight >= 16 else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }

    func sampleUprightLuma(_ ux: Int, _ uy: Int) -> Int {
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
      let cx = min(max(sx, 0), srcWidth - 1)
      let cy = min(max(sy, 0), srcHeight - 1)
      let offset = cy * bytesPerRow + cx * bytesPerPixel
      if isPlanar {
        guard offset >= 0, offset < totalBytes else { return 0 }
        return Int(bytes[offset])
      }
      guard offset >= 0, offset + 2 < totalBytes else { return 0 }
      let b = Int(bytes[offset])
      let g = Int(bytes[offset + 1])
      let r = Int(bytes[offset + 2])
      return (29 * b + 150 * g + 77 * r) >> 8
    }

    // 2. Stage 0: Full-frame (`0.05..0.95`) Y-plane stats with 4x4 top-quartile tile sharpness
    let stats = computeYPlaneStats(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      statsRect: Self.fullFrameStatsRect,
      sampleLuma: sampleUprightLuma
    )

    let motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if !stats.lumaSignature.isEmpty {
      prevLumaSignature = stats.lumaSignature
    }

    // Track zero-tap stack-scanning wake state (`motionWakeRetriesRemaining = 3`)
    let latchedChanged =
      (isLatched != prevIsLatched) ||
      (isLatched && signaturesDiffer(prevLatchedSignature, latchedSignature))
    if !isLatched || latchedChanged {
      motionWakeRetriesRemaining = 0
    }
    prevIsLatched = isLatched
    prevLatchedSignature = (isLatched && latchedSignature != nil) ? latchedSignature : nil

    if isLatched && motionDelta >= Self.latchMotionSpikeThreshold {
      motionWakeRetriesRemaining = Self.motionWakeRetryPasses
    }

    let wakeFromMotionSettled =
      isLatched && motionWakeRetriesRemaining > 0 && motionDelta < Self.latchSettledMotionThreshold
    let wakeFromSigDelta: Bool = {
      guard isLatched, let latched = latchedSignature, !latched.isEmpty, !stats.lumaSignature.isEmpty else {
        return false
      }
      return computeSignatureDelta(latched, stats.lumaSignature) >= wakeOcrDelta
    }()

    let latchedIdle =
      isLatched && !pendingRefine && !forceWakeOcr && !wakeFromMotionSettled && !wakeFromSigDelta

    let gatesPass =
      !skipOcrIfGated || (
        motionDelta <= maxMotionDelta &&
        stats.meanLuma >= minMeanLuma &&
        stats.sharpness >= minSharpness &&
        stats.glareRatio <= maxGlareRatio
      )

    let collectorOnlyPass =
      pendingRefine && !wakeFromMotionSettled && !wakeFromSigDelta

    // 2.5 Stage 0.5: Sub-ms 256-bit YCbCr perceptual matcher (decoupled from `ocrInFlight`!)
    var frameArtHashDebug: ArtHashDebugInfo? = nil
    if ArtHashIndex.shared.isLoaded() && runOcr && !latchedIdle && gatesPass && !collectorOnlyPass {
      let artMatch = ArtHashIndex.shared.computeAndMatchFromPixelBuffer(
        pixelBuffer,
        rotationDegrees: rotationDegrees,
        uprightWidth: uprightWidth,
        uprightHeight: uprightHeight
      )
      frameArtHashDebug = ArtHashIndex.shared.getLastDebugInfo()
      if let artMatch = artMatch {
        stateLock.lock()
        completedOcr = nil
        stateLock.unlock()
        if wakeFromMotionSettled && motionWakeRetriesRemaining > 0 {
          motionWakeRetriesRemaining -= 1
        }
        return buildResult(
          titleText: "",
          bottomText: "",
          titleConfidence: 0.0,
          bottomConfidence: 0.0,
          candidateLines: [],
          stats: stats,
          ocrSkipped: false,
          asyncResult: false,
          startTime: startTime,
          artMatch: artMatch,
          artHashDebug: frameArtHashDebug
        )
      }
    }

    // 3. Crop compact upright grayscale buffers & dispatch decoupled Apple Vision asynchronously:
    //    - Collector-Only Refine Pass when latched + pendingRefine + steady (skips title pass!)
    //    - Fast Title-First Pass (640px upper 60%) otherwise, with smart fallback on no plausible title line
    if runOcr && !latchedIdle && gatesPass {
      var acquiredFlight = false
      stateLock.lock()
      if !ocrInFlight {
        ocrInFlight = true
        acquiredFlight = true
      }
      stateLock.unlock()

      if acquiredFlight {
        let ocrStartTime = CFAbsoluteTimeGetCurrent()
        if wakeFromMotionSettled && motionWakeRetriesRemaining > 0 {
          motionWakeRetriesRemaining -= 1
        }

        if collectorOnlyPass {
          let detectedBounds = ArtHashIndex.shared.detectCardBounds(
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight,
            sampleLuma: sampleUprightLuma
          )
          let detectedCardRect: CGRect? =
            (detectedBounds != nil && !detectedBounds!.isLandscape) ? detectedBounds!.rect : nil
          let collectorRoi = resolveCollectorRoi(
            cardRect: detectedCardRect,
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight
          )

          let collectorCrop = cropUprightGrayscale(
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight,
            roi: collectorRoi,
            maxTargetWidth: 640,
            enhanceContrast: enhanceContrast,
            forceInvert: true,
            upscaleIfNarrow: true,
            bandRows: 2,
            bandCols: 2,
            sampleLuma: sampleUprightLuma
          )

          // Normal-polarity fallback crop prepared while CVPixelBuffer is locked; only sent to
          // Apple Vision if the inverted pass returns no usable collector lines.
          let collectorNormalCrop = cropUprightGrayscale(
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight,
            roi: collectorRoi,
            maxTargetWidth: 640,
            enhanceContrast: enhanceContrast,
            forceInvert: false,
            upscaleIfNarrow: true,
            bandRows: 2,
            bandCols: 2,
            sampleLuma: sampleUprightLuma
          )

          if let cc = collectorCrop {
            let capturedStats = stats
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
              guard let self = self else { return }
              defer {
                self.stateLock.lock()
                self.ocrInFlight = false
                self.stateLock.unlock()
              }

              var linesB: [DetectedLine] = []
              let req = self.makeTextRequest(level: recognitionLevel)
              let handler = VNImageRequestHandler(cgImage: cc.image, orientation: .up, options: [:])
              if (try? handler.perform([req])) != nil {
                linesB = self.extractDetectedLines(from: req, imgW: cc.width, imgH: cc.height)
              }

              var combinedCollector = self.combineCollectorLines(
                taskBLines: linesB,
                taskBImgW: cc.width,
                taskBImgH: cc.height,
                taskACollectorLines: [],
                taskACollectorConfidence: 0.0
              )

              if combinedCollector.text.isEmpty, let normalCrop = collectorNormalCrop {
                var normalLines: [DetectedLine] = []
                let normalReq = self.makeTextRequest(level: recognitionLevel)
                let normalHandler = VNImageRequestHandler(cgImage: normalCrop.image, orientation: .up, options: [:])
                if (try? normalHandler.perform([normalReq])) != nil {
                  normalLines = self.extractDetectedLines(
                    from: normalReq,
                    imgW: normalCrop.width,
                    imgH: normalCrop.height
                  )
                }
                combinedCollector = self.combineCollectorLines(
                  taskBLines: normalLines,
                  taskBImgW: normalCrop.width,
                  taskBImgH: normalCrop.height,
                  taskACollectorLines: [],
                  taskACollectorConfidence: 0.0
                )
              }

              let ocrDurationMs = (CFAbsoluteTimeGetCurrent() - ocrStartTime) * 1000.0
              let payload = CompletedOcrPayload(
                titleText: "",
                bottomText: combinedCollector.text,
                titleConfidence: 0.0,
                bottomConfidence: combinedCollector.confidence,
                candidateLines: [],
                stats: capturedStats,
                ocrDurationMs: ocrDurationMs,
                artHashDebug: nil
              )

              self.stateLock.lock()
              self.completedOcr = payload
              self.stateLock.unlock()
            }
          } else {
            stateLock.lock()
            ocrInFlight = false
            stateLock.unlock()
          }
        } else {
          // Fast Title-First Pass: single 640px upper-half Vision pass (3x3 local contrast bands)
          let titleCrop = cropUprightGrayscale(
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight,
            roi: Self.fastTitleOcrRect,
            maxTargetWidth: Self.fastTitleMaxWidth,
            enhanceContrast: enhanceContrast,
            forceInvert: false,
            upscaleIfNarrow: false,
            bandRows: 3,
            bandCols: 3,
            sampleLuma: sampleUprightLuma
          )

          // Lightweight CPU crop prepared while CVPixelBuffer is locked; NEVER sent to Vision
          // unless the fast upper-half pass returns no plausible title line!
          let lowerFallbackCrop = cropUprightGrayscale(
            uprightWidth: uprightWidth,
            uprightHeight: uprightHeight,
            roi: Self.lowerFallbackOcrRect,
            maxTargetWidth: Self.fastTitleMaxWidth,
            enhanceContrast: enhanceContrast,
            forceInvert: false,
            upscaleIfNarrow: false,
            bandRows: 3,
            bandCols: 3,
            sampleLuma: sampleUprightLuma
          )

          if let tc = titleCrop {
            let capturedStats = stats
            let capturedEnhance = enhanceContrast
            let capturedArtHashDebug = frameArtHashDebug

            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
              guard let self = self else { return }
              defer {
                self.stateLock.lock()
                self.ocrInFlight = false
                self.stateLock.unlock()
              }

              var linesTitle: [DetectedLine] = []
              let titleReq = self.makeTextRequest(level: recognitionLevel)
              let titleHandler = VNImageRequestHandler(cgImage: tc.image, orientation: .up, options: [:])
              if (try? titleHandler.perform([titleReq])) != nil {
                linesTitle = self.extractDetectedLines(from: titleReq, imgW: tc.width, imgH: tc.height)
              }

              var titleRes = self.extractTitleFromLines(linesTitle, imgW: tc.width, imgH: tc.height)
              var collectorRes = self.extractTaskACollectorLines(linesTitle, imgW: tc.width, imgH: tc.height)

              // Smart Fallback: when fast upper-half returns no plausible title line
              // (no line with >= 3 [A-Za-z] letters: e.g. 1-2 char noise hit, dark-on-dark
              // extended-art title, OR card positioned in bottom half of frame)
              if !self.hasPlausibleTitleLine(titleRes.candidateLines) {
                var invLines: [DetectedLine] = []
                var invW = 0
                var invH = 0
                var lowerLines: [DetectedLine] = []
                let resultsLock = NSLock()
                let group = DispatchGroup()

                if let invSub = self.createInvertedSubCGImage(
                  from: tc,
                  widthRatio: 1.0,
                  heightRatio: 1.0,
                  enhanceContrast: capturedEnhance
                ) {
                  invW = invSub.width
                  invH = invSub.height
                  group.enter()
                  DispatchQueue.global(qos: .userInitiated).async {
                    defer { group.leave() }
                    let req = self.makeTextRequest(level: recognitionLevel)
                    let handler = VNImageRequestHandler(cgImage: invSub.image, orientation: .up, options: [:])
                    if (try? handler.perform([req])) != nil {
                      let extracted = self.extractDetectedLines(from: req, imgW: invSub.width, imgH: invSub.height)
                      resultsLock.lock()
                      invLines = extracted
                      resultsLock.unlock()
                    }
                  }
                }

                if let lc = lowerFallbackCrop {
                  group.enter()
                  DispatchQueue.global(qos: .userInitiated).async {
                    defer { group.leave() }
                    let req = self.makeTextRequest(level: recognitionLevel)
                    let handler = VNImageRequestHandler(cgImage: lc.image, orientation: .up, options: [:])
                    if (try? handler.perform([req])) != nil {
                      let extracted = self.extractDetectedLines(from: req, imgW: lc.width, imgH: lc.height)
                      resultsLock.lock()
                      lowerLines = extracted
                      resultsLock.unlock()
                    }
                  }
                }

                group.wait()

                let lowW = lowerFallbackCrop?.width ?? 0
                let lowH = lowerFallbackCrop?.height ?? 0
                let invTitle = self.extractTitleFromLines(invLines, imgW: invW, imgH: invH)
                let lowerTitle = self.extractTitleFromLines(lowerLines, imgW: lowW, imgH: lowH)
                let lowerCollector = self.extractTaskACollectorLines(lowerLines, imgW: lowW, imgH: lowH)

                let mergedFallback = self.mergeCandidateLists(invTitle.candidateLines, lowerTitle.candidateLines)
                let merged = self.mergeCandidateLists(mergedFallback, titleRes.candidateLines)
                let finalTitle = merged.first ?? ""
                let finalConf: Double = !invTitle.titleText.isEmpty
                  ? invTitle.titleConfidence
                  : (!lowerTitle.titleText.isEmpty
                    ? lowerTitle.titleConfidence
                    : (!titleRes.titleText.isEmpty ? titleRes.titleConfidence : 0.0))
                titleRes = ExtractedTitle(
                  titleText: finalTitle,
                  titleConfidence: finalConf,
                  candidateLines: merged
                )
                if !lowerCollector.text.isEmpty {
                  collectorRes = lowerCollector
                }
              }

              let ocrDurationMs = (CFAbsoluteTimeGetCurrent() - ocrStartTime) * 1000.0
              let payload = CompletedOcrPayload(
                titleText: titleRes.titleText,
                bottomText: collectorRes.text,
                titleConfidence: titleRes.titleConfidence,
                bottomConfidence: collectorRes.confidence,
                candidateLines: titleRes.candidateLines,
                stats: capturedStats,
                ocrDurationMs: ocrDurationMs,
                artHashDebug: capturedArtHashDebug
              )

              self.stateLock.lock()
              self.completedOcr = payload
              self.stateLock.unlock()
            }
          } else {
            stateLock.lock()
            ocrInFlight = false
            stateLock.unlock()
          }
        }
      }
    }

    // 4. Return immediately in <2 ms with lightweight Stage 0 stats while Vision runs asynchronously
    return buildResult(
      titleText: "",
      bottomText: "",
      titleConfidence: 0.0,
      bottomConfidence: 0.0,
      candidateLines: [],
      stats: stats,
      ocrSkipped: true,
      asyncResult: false,
      startTime: startTime
    )
  }

  private func buildResult(
    titleText: String,
    bottomText: String,
    titleConfidence: Double,
    bottomConfidence: Double,
    candidateLines: [String],
    stats: YStats,
    ocrSkipped: Bool,
    asyncResult: Bool,
    startTime: CFAbsoluteTime,
    ocrDurationMs: Double = 0.0,
    artMatch: ArtHashMatchResult? = nil,
    artHashDebug: ArtHashDebugInfo? = nil
  ) -> [String: Any] {
    let nativeMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
    var dict: [String: Any] = [
      "titleText": titleText,
      "bottomText": bottomText,
      "titleConfidence": titleConfidence,
      "bottomConfidence": bottomConfidence,
      "meanLuma": stats.meanLuma,
      "sharpness": stats.sharpness,
      "glareRatio": stats.glareRatio,
      "lumaSignature": stats.lumaSignature,
      "ocrSkipped": ocrSkipped,
      "nativeMs": nativeMs,
    ]
    if ocrDurationMs > 0.0 {
      dict["ocrDurationMs"] = ocrDurationMs
    }
    if !candidateLines.isEmpty {
      dict["candidateLines"] = candidateLines
    }
    if asyncResult {
      dict["asyncResult"] = true
    }
    if let match = artMatch {
      var artDict: [String: Any] = [
        "artId": match.artId,
        "oracleRowId": match.oracleRowId,
        "distance": match.distance,
        "margin": match.margin,
        "tier": match.tier,
        "orientation": match.orientation,
        "hashDurationMs": match.hashDurationMs,
        "matchKind": match.matchKind,
        "printingRowId": match.printingRowId,
      ]
      if match.sameOracleMargin >= 0 {
        artDict["sameOracleMargin"] = match.sameOracleMargin
      }
      if match.printingAmbiguous {
        artDict["printingAmbiguous"] = true
      }
      dict["artMatch"] = artDict
    }
    if let dbg = artHashDebug {
      var debugDict: [String: Any] = [
        "loadedCount": dbg.loadedCount,
        "fullCount": dbg.fullCount,
        "usedBounds": dbg.usedBounds,
        "boundsSource": dbg.boundsSource,
        "bestDist": dbg.bestDist,
        "margin": dbg.margin,
      ]
      if let r = dbg.rect {
        let rectDict: [String: Double] = [
          "x": (Double(r.origin.x) * 1000.0).rounded() / 1000.0,
          "y": (Double(r.origin.y) * 1000.0).rounded() / 1000.0,
          "width": (Double(r.size.width) * 1000.0).rounded() / 1000.0,
          "height": (Double(r.size.height) * 1000.0).rounded() / 1000.0,
        ]
        debugDict["rect"] = rectDict
        dict["detectedCardRect"] = rectDict
      }
      dict["artHashDebug"] = debugDict
    }
    return dict
  }

  private func emptyResult(startTime: CFAbsoluteTime, ocrSkipped: Bool) -> [String: Any] {
    return buildResult(
      titleText: "",
      bottomText: "",
      titleConfidence: 0.0,
      bottomConfidence: 0.0,
      candidateLines: [],
      stats: YStats(meanLuma: 0, sharpness: 0, glareRatio: 0, lumaSignature: []),
      ocrSkipped: ocrSkipped,
      asyncResult: false,
      startTime: startTime
    )
  }
}
