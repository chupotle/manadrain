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
  private static let zScoreMinStd = 2.0
  private static let maxCandidateLines = 8
  private static let defaultFallbackConfidence = 0.95
  private static let glareLumaThreshold = 250
  private static let fastTitleMaxWidth = 640

  private static let fullFrameStatsRect = CGRect(x: 0.05, y: 0.05, width: 0.90, height: 0.90)
  private static let fastTitleOcrRect = CGRect(x: 0.0, y: 0.0, width: 1.0, height: 0.60)
  private static let lowerFallbackOcrRect = CGRect(x: 0.0, y: 0.48, width: 1.0, height: 0.52)
  private static let lowerCollectorOcrRect = CGRect(x: 0.0, y: 0.55, width: 0.85, height: 0.45)

  private static let knownLangPattern =
    "(?:EN|JP|JA|DE|FR|IT|ES|SP|PT|KO|KR|RU|CS|CT|ZHS|ZHT|PH)"

  private static let collectorSetLangRegex = try! NSRegularExpression(
    pattern: "(?:^|[\\s·•\\-|,])([A-Z0-9]{3,5})\\s*[·•\\-|.,:]\\s*\(knownLangPattern)(?=$|[\\s·•\\-|,])",
    options: [.caseInsensitive]
  )
  private static let collectorSpaceSetLangRegex = try! NSRegularExpression(
    pattern: "^[A-Z0-9]{3,4}\\s+\(knownLangPattern)(?=$|\\s)",
    options: []
  )
  private static let collectorRarityNumRegex = try! NSRegularExpression(
    pattern: "(?:^|[\\s·•\\-|])([CURMPLSBT])\\s+([O0-9]{2,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])",
    options: []
  )
  private static let collectorFusedRarityNumRegex = try! NSRegularExpression(
    pattern: "(?:^|[\\s·•\\-|])([CURMPLSBT])([O0]\\d{2,3}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])",
    options: []
  )
  private static let collectorLeadingRarityNumRegex = try! NSRegularExpression(
    pattern: "^([CURMPLSBT])\\s+(\\d{1,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])",
    options: []
  )
  private static let collectorFractionRegex = try! NSRegularExpression(
    pattern: "(?:^|[\\s·•\\-|])[O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?\\s*/\\s*\\d{2,4}(?=$|[\\s·•\\-|])",
    options: []
  )
  private static let collectorPaddedNumRegex = try! NSRegularExpression(
    pattern: "(?:^|[\\s·•\\-|])0\\d{2,3}[a-zA-Z]{0,2}[★☆*]?(?=$|[\\s·•\\-|])",
    options: []
  )
  private static let standaloneTypeLineRegex = try! NSRegularExpression(
    pattern: "^(?:(?:legendary|basic|snow|token|kindred|tribal|world|ongoing)\\s+)*(?:artifact|battle|creature|enchantment|instant|land|planeswalker|sorcery)(?:\\s*[—–\\-]\\s*.*)?$",
    options: [.caseInsensitive]
  )
  private static let pureManaCostLineRegex = try! NSRegularExpression(
    pattern: "^(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}[WUBRGXCO@©®]{0,6}|X[0-9]{0,2}[WUBRGXC]{0,5}|[WUBRGXC]{1,2}|[0-9]+)(?:\\s+(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}|[WUBRGXC]{1,3}|[O@©®•●○]))*$",
    options: []
  )
  private static let leadingFrameJunkRegex = try! NSRegularExpression(
    pattern: "^[\\s|\\[\\]_=—–~•·*]+",
    options: []
  )
  private static let trailingFrameJunkRegex = try! NSRegularExpression(
    pattern: "[\\s|\\[\\]_=—–~•·*]+$",
    options: []
  )
  private static let trailingBracesRegex = try! NSRegularExpression(
    pattern: "(?:\\s*\\{[0-9WUBRGXCSPTQE/\\s]+\\})+\\s*$",
    options: [.caseInsensitive]
  )
  private static let trailingGlyphsRegex = try! NSRegularExpression(
    pattern: "[\\s|]*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+(?:\\s*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+)*\\s*$",
    options: []
  )
  private static let trailingParensRegex = try! NSRegularExpression(
    pattern: "(?:\\s*\\((?:[0-9]{1,2}|[WUBRGXC]{1,3}|[0-9]/[WUBRG]|[WUBRG]/[WUBRG]|[WUBRG]/P)\\))+\\s*$",
    options: []
  )
  private static let trailingManaRegex = try! NSRegularExpression(
    pattern: "(?:\\s{2,}|\\s+\\|\\s*|\\s+)(?:(?:[0-9]{1,2}[WUBRGXCO@©®]{0,6}|[WUBRGXC]{1,6}|X[0-9]{0,2}[WUBRGXC]{0,5})(?:\\s+(?:[0-9]{1,2}|[WUBRGXC]{1,4}|[O@©®•]))*)\\s*$",
    options: []
  )
  private static let trailingWordGuardRegex = try! NSRegularExpression(
    pattern: "^(?:and|of|the|in|to)$",
    options: [.caseInsensitive]
  )
  private static let multiSpaceORegex = try! NSRegularExpression(
    pattern: "\\s{2,}O\\s*$",
    options: []
  )
  private static let setCodeTokenRegex = try! NSRegularExpression(pattern: "^[A-Z0-9]{3,5}$", options: [])
  private static let setCodeAdjacentRegex = try! NSRegularExpression(pattern: "^[A-Z0-9]{3,4}$", options: [])
  private static let collectorNumShapeRegex = try! NSRegularExpression(pattern: "^0\\d+[A-Z]$|^\\d{3,4}[A-Z]$", options: [])
  private static let fourDigitRegex = try! NSRegularExpression(pattern: "^\\d{4}$", options: [])

  private static let setCodeStopwords: Set<String> = [
    "THE", "AND", "FOR", "NOT", "INC", "LLC", "WIZ", "ILL", "ART", "TM",
    "OF", "BY", "CO", "WOTC", "MTG", "NEW", "ALL", "YES", "NO", "YOU",
    "ARE", "WAS", "HAS", "HAD", "CAN", "MAY", "ITS", "ONE", "TWO", "END"
  ]

  private struct YStats {
    let meanLuma: Double
    let sharpness: Double
    let glareRatio: Double
    let lumaSignature: [Double]
  }

  private struct CroppedGrayscale {
    let image: CGImage
    let pixels: [UInt8]
    let width: Int
    let height: Int
  }

  private struct DetectedLine {
    let text: String
    let left: Double
    let top: Double
    let right: Double
    let bottom: Double
    let confidence: Double
  }

  private struct ExtractedTitle {
    let titleText: String
    let titleConfidence: Double
    let candidateLines: [String]
  }

  private struct ExtractedCollector {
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

  // ---------------------------------------------------------------------------
  // Bounding-Box Line Extraction (mirrors `ocrLineExtractor.ts`)
  // ---------------------------------------------------------------------------

  private func makeTextRequest(
    level: VNRequestTextRecognitionLevel
  ) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = level
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["en-US"]
    return request
  }

  private func extractDetectedLines(
    from request: VNRecognizeTextRequest,
    imgW: Int,
    imgH: Int
  ) -> [DetectedLine] {
    guard let observations = request.results, !observations.isEmpty, imgW > 0, imgH > 0 else {
      return []
    }
    var out: [DetectedLine] = []
    out.reserveCapacity(observations.count)
    let w = Double(imgW)
    let h = Double(imgH)
    for obs in observations {
      guard let candidate = obs.topCandidates(1).first else { continue }
      let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      // Vision boundingBox uses bottom-left normalized origin -> convert to top-left pixels
      let box = obs.boundingBox
      let left = Double(box.minX) * w
      let right = Double(box.maxX) * w
      let top = (1.0 - Double(box.maxY)) * h
      let bottom = (1.0 - Double(box.minY)) * h
      let rawConf = Double(candidate.confidence)
      let conf = rawConf > 0.0 ? clamp(rawConf, 0.0, 1.0) : Self.defaultFallbackConfidence
      out.append(DetectedLine(text: trimmed, left: left, top: top, right: right, bottom: bottom, confidence: conf))
    }
    return out
  }

  private func sortLinesTopThenLeft(_ lines: [DetectedLine]) -> [DetectedLine] {
    return lines
      .filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      .sorted { lhs, rhs in
        if lhs.top != rhs.top { return lhs.top < rhs.top }
        return lhs.left < rhs.left
      }
  }

  private func countLetters(_ text: String) -> Int {
    var count = 0
    for ch in text {
      if ch.isLetter { count += 1 }
    }
    return count
  }

  private func countAsciiLetters(_ text: String) -> Int {
    var count = 0
    for scalar in text.unicodeScalars {
      if (scalar.value >= 65 && scalar.value <= 90) || (scalar.value >= 97 && scalar.value <= 122) {
        count += 1
      }
    }
    return count
  }

  private func hasPlausibleTitleLine(_ candidateLines: [String]) -> Bool {
    return candidateLines.contains { countAsciiLetters($0) >= 3 }
  }

  private func countAlnum(_ text: String) -> Int {
    var count = 0
    for ch in text {
      if ch.isLetter || ch.isNumber { count += 1 }
    }
    return count
  }

  private func regexMatches(_ regex: NSRegularExpression, in text: String) -> Bool {
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    return regex.firstMatch(in: text, options: [], range: range) != nil
  }

  private func regexFirstMatch(_ regex: NSRegularExpression, in text: String) -> NSTextCheckingResult? {
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    return regex.firstMatch(in: text, options: [], range: range)
  }

  private func regexReplace(_ regex: NSRegularExpression, in text: String, with replacement: String) -> String {
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    return regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: replacement)
  }

  private func captureGroup(_ match: NSTextCheckingResult, at index: Int, in text: String) -> String? {
    guard index < match.numberOfRanges else { return nil }
    let r = match.range(at: index)
    guard r.location != NSNotFound, let swiftRange = Range(r, in: text) else { return nil }
    return String(text[swiftRange])
  }

  private func isLikelyCopyrightYear(_ raw: String) -> Bool {
    guard regexMatches(Self.fourDigitRegex, in: raw), let n = Int(raw) else { return false }
    return n >= 1993 && n <= 2035
  }

  private func isPlausibleSetCodeToken(_ token: String) -> Bool {
    let upper = token.uppercased()
    guard upper.count >= 3 && upper.count <= 5 else { return false }
    guard regexMatches(Self.setCodeTokenRegex, in: upper) else { return false }
    guard upper.contains(where: { $0 >= "A" && $0 <= "Z" }) else { return false }
    if regexMatches(Self.collectorNumShapeRegex, in: upper) { return false }
    return !Self.setCodeStopwords.contains(upper)
  }

  private func cleanCandidateTitleLine(_ raw: String) -> String {
    var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    text = regexReplace(Self.leadingFrameJunkRegex, in: text, with: "")
    text = regexReplace(Self.trailingFrameJunkRegex, in: text, with: "")
    text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { return "" }

    let afterBraces = regexReplace(Self.trailingBracesRegex, in: text, with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if countLetters(afterBraces) >= 2 {
      text = afterBraces
    }

    let afterGlyphs = regexReplace(Self.trailingGlyphsRegex, in: text, with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if countLetters(afterGlyphs) >= 2 {
      text = afterGlyphs
    }

    let afterParens = regexReplace(Self.trailingParensRegex, in: text, with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if countLetters(afterParens) >= 2 {
      text = afterParens
    }

    for _ in 0..<3 {
      guard let match = regexFirstMatch(Self.trailingManaRegex, in: text),
            let swiftRange = Range(match.range, in: text) else {
        break
      }
      let candidatePrefix = String(text[..<swiftRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
      let strippedSegment = String(text[swiftRange]).trimmingCharacters(in: .whitespacesAndNewlines)

      if countLetters(candidatePrefix) < 2 { break }

      let lastWord = candidatePrefix.split(whereSeparator: { $0.isWhitespace }).last.map(String.init) ?? ""
      if regexMatches(Self.trailingWordGuardRegex, in: lastWord) { break }

      if strippedSegment == "O" && !regexMatches(Self.multiSpaceORegex, in: text) { break }

      text = candidatePrefix
    }

    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func isPureManaCostLine(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    if countLetters(trimmed) < 2 { return true }
    return regexMatches(Self.pureManaCostLineRegex, in: trimmed)
  }

  private func looksLikeCollectorLine(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return false }

    if let match = regexFirstMatch(Self.collectorSetLangRegex, in: trimmed),
       let setTok = captureGroup(match, at: 1, in: trimmed),
       isPlausibleSetCodeToken(setTok) {
      return true
    }

    if regexMatches(Self.collectorSpaceSetLangRegex, in: trimmed) {
      let firstTok = trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
      if isPlausibleSetCodeToken(firstTok) {
        return true
      }
    }

    if let match = regexFirstMatch(Self.collectorRarityNumRegex, in: trimmed)
         ?? regexFirstMatch(Self.collectorFusedRarityNumRegex, in: trimmed),
       let num = captureGroup(match, at: 2, in: trimmed),
       num.contains(where: { $0.isNumber }),
       (!isLikelyCopyrightYear(num) || num.hasPrefix("0")) {
      return true
    }

    if let match = regexFirstMatch(Self.collectorLeadingRarityNumRegex, in: trimmed),
       let num = captureGroup(match, at: 2, in: trimmed),
       (!isLikelyCopyrightYear(num) || num.hasPrefix("0")) {
      return true
    }

    if regexMatches(Self.collectorFractionRegex, in: trimmed) {
      return true
    }

    if regexMatches(Self.collectorPaddedNumRegex, in: trimmed) {
      return true
    }

    return false
  }

  private func isBoilerplateLine(_ raw: String) -> Bool {
    let lower = raw.lowercased()
    return lower.contains("wizards of the coast") ||
      lower.contains("illustrated by") ||
      lower.contains("illus.") ||
      lower.contains("™ & ©") ||
      lower.contains("tm & ©") ||
      lower.contains("© 199") ||
      lower.contains("© 20")
  }

  private func isCopyrightOnlyLine(_ raw: String) -> Bool {
    return isBoilerplateLine(raw) && !looksLikeCollectorLine(raw)
  }

  private func looksLikeAdjacentSetCodeLine(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || isBoilerplateLine(trimmed) { return false }
    let seps = CharacterSet(charactersIn: " \t\n\r·•-|.,:")
    let firstTok = trimmed.components(separatedBy: seps).first(where: { !$0.isEmpty }) ?? ""
    return regexMatches(Self.setCodeAdjacentRegex, in: firstTok) && isPlausibleSetCodeToken(firstTok)
  }

  private func extractTitleFromLines(
    _ lines: [DetectedLine],
    imgW: Int,
    imgH: Int
  ) -> ExtractedTitle {
    guard imgW > 0, imgH > 0, !lines.isEmpty else {
      return ExtractedTitle(titleText: "", titleConfidence: 0.0, candidateLines: [])
    }

    let sorted = sortLinesTopThenLeft(lines)
    var strong: [(String, Double)] = []
    var short: [(String, Double)] = []
    var seen = Set<String>()

    for line in sorted {
      let raw = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if raw.isEmpty { continue }
      if isBoilerplateLine(raw) || looksLikeCollectorLine(raw) || isPureManaCostLine(raw) {
        continue
      }

      let cleaned = cleanCandidateTitleLine(raw)
      if cleaned.isEmpty || countLetters(cleaned) < 2 { continue }
      if regexMatches(Self.standaloneTypeLineRegex, in: cleaned) { continue }
      if cleaned.count > 56 || cleaned.contains(". ") { continue }

      let key = cleaned.lowercased()
      if !seen.insert(key).inserted { continue }

      if cleaned.count >= 3 && countAlnum(cleaned) >= 3 {
        strong.append((cleaned, line.confidence))
        if strong.count >= Self.maxCandidateLines { break }
      } else if short.count < 2 {
        short.append((cleaned, line.confidence))
      }
    }

    let ordered = !strong.isEmpty ? strong : short
    guard let first = ordered.first else {
      return ExtractedTitle(titleText: "", titleConfidence: 0.0, candidateLines: [])
    }

    return ExtractedTitle(
      titleText: first.0,
      titleConfidence: first.1,
      candidateLines: ordered.prefix(Self.maxCandidateLines).map { $0.0 }
    )
  }

  private func extractTaskACollectorLines(
    _ lines: [DetectedLine],
    imgW: Int,
    imgH: Int
  ) -> ExtractedCollector {
    guard imgW > 0, imgH > 0, !lines.isEmpty else {
      return ExtractedCollector(lines: [], text: "", confidence: 0.0)
    }

    let sorted = sortLinesTopThenLeft(lines)
    var selected: [String] = []
    var seen = Set<String>()
    var confSum = 0.0
    var confCount = 0

    for i in 0..<sorted.count {
      let line = sorted[i]
      let text = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty { continue }

      if looksLikeCollectorLine(text) {
        if seen.insert(text.lowercased()).inserted {
          selected.append(text)
          confSum += line.confidence
          confCount += 1
        }
        if i + 1 < sorted.count {
          let next = sorted[i + 1]
          if (next.top - line.top) <= Double(imgH) * 0.10 {
            let nextText = next.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !nextText.isEmpty &&
               !looksLikeCollectorLine(nextText) &&
               looksLikeAdjacentSetCodeLine(nextText) &&
               seen.insert(nextText.lowercased()).inserted {
              selected.append(nextText)
              confSum += next.confidence
              confCount += 1
            }
          }
        }
      }
    }

    let avgConf = confCount > 0 ? confSum / Double(confCount) : 0.0
    return ExtractedCollector(lines: selected, text: selected.joined(separator: "\n"), confidence: avgConf)
  }

  private func combineCollectorLines(
    taskBLines: [DetectedLine],
    taskBImgW: Int,
    taskBImgH: Int,
    taskACollectorLines: [String],
    taskACollectorConfidence: Double
  ) -> ExtractedCollector {
    let sortedB = sortLinesTopThenLeft(taskBLines)
    var matched: [String] = []
    var seen = Set<String>()
    var confSum = 0.0
    var confCount = 0

    func addLine(_ text: String, _ conf: Double) {
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { return }
      if !seen.insert(trimmed.lowercased()).inserted { return }
      matched.append(trimmed)
      confSum += conf
      confCount += 1
    }

    for i in 0..<sortedB.count {
      let line = sortedB[i]
      let text = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty { continue }

      if looksLikeCollectorLine(text) {
        addLine(text, line.confidence)
        if i + 1 < sortedB.count {
          let next = sortedB[i + 1]
          if taskBImgH <= 0 || (next.top - line.top) <= Double(taskBImgH) * 0.25 {
            let nextText = next.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !nextText.isEmpty &&
               !looksLikeCollectorLine(nextText) &&
               looksLikeAdjacentSetCodeLine(nextText) {
              addLine(nextText, next.confidence)
            }
          }
        }
      }
    }

    let taskAConf = taskACollectorConfidence > 0.0 ? taskACollectorConfidence : Self.defaultFallbackConfidence
    for lineText in taskACollectorLines {
      addLine(lineText, taskAConf)
    }

    if !matched.isEmpty {
      let avgConf = confCount > 0 ? confSum / Double(confCount) : Self.defaultFallbackConfidence
      return ExtractedCollector(lines: matched, text: matched.joined(separator: "\n"), confidence: avgConf)
    }

    let nonCopyrightB = sortedB.filter {
      !isCopyrightOnlyLine($0.text) && (taskBImgW <= 0 || $0.text.trimmingCharacters(in: .whitespacesAndNewlines).count <= 48)
    }
    if nonCopyrightB.isEmpty {
      return ExtractedCollector(lines: [], text: "", confidence: 0.0)
    }

    let lowerHalf = taskBImgH > 0
      ? nonCopyrightB.filter { $0.top >= Double(taskBImgH) * 0.45 }
      : nonCopyrightB
    let pool = !lowerHalf.isEmpty ? lowerHalf : Array(nonCopyrightB.suffix(1))
    let tail = Array(pool.suffix(2))
    let fallbackLines = tail.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    let avgConf = tail.reduce(0.0) { $0 + $1.confidence } / Double(tail.count)
    return ExtractedCollector(lines: fallbackLines, text: fallbackLines.joined(separator: "\n"), confidence: avgConf)
  }

  private func mergeCandidateLists(_ primary: [String], _ secondary: [String]) -> [String] {
    var merged: [String] = []
    var seen = Set<String>()
    for item in primary {
      if merged.count >= Self.maxCandidateLines { break }
      if seen.insert(item.lowercased()).inserted { merged.append(item) }
    }
    for item in secondary {
      if merged.count >= Self.maxCandidateLines { break }
      if seen.insert(item.lowercased()).inserted { merged.append(item) }
    }
    return merged
  }

  private func createInvertedSubCGImage(
    from source: CroppedGrayscale,
    widthRatio: Double,
    heightRatio: Double,
    enhanceContrast: Bool
  ) -> (image: CGImage, width: Int, height: Int)? {
    let subW = min(max(8, Int((Double(source.width) * widthRatio).rounded())), source.width)
    let subH = min(max(8, Int((Double(source.height) * heightRatio).rounded())), source.height)
    let total = subW * subH

    var inverted = [Int](repeating: 0, count: total)
    var histogram = [Int](repeating: 0, count: 256)
    for y in 0..<subH {
      let srcRow = y * source.width
      let dstRow = y * subW
      for x in 0..<subW {
        let inv = 255 - Int(source.pixels[srcRow + x])
        inverted[dstRow + x] = inv
        histogram[inv] += 1
      }
    }

    let pLowTarget = Int(Double(total) * 0.04)
    let pHighTarget = Int(Double(total) * 0.96)
    var lowCut = 0
    var highCut = 255
    var foundLow = false
    var acc = 0
    for i in 0..<256 {
      acc += histogram[i]
      if !foundLow && acc >= pLowTarget {
        lowCut = i
        foundLow = true
      }
      if acc >= pHighTarget {
        highCut = i
        break
      }
    }

    let span = max(1, highCut - lowCut)
    let shouldStretch = enhanceContrast && span >= 16 && span < 245

    var outPixels = [UInt8](repeating: 0, count: total)
    for i in 0..<total {
      let v = shouldStretch
        ? min(max(((inverted[i] - lowCut) * 255) / span, 0), 255)
        : inverted[i]
      outPixels[i] = UInt8(v)
    }

    let data = Data(outPixels) as CFData
    guard let provider = CGDataProvider(data: data),
          let cgImage = CGImage(
            width: subW,
            height: subH,
            bitsPerComponent: 8,
            bitsPerPixel: 8,
            bytesPerRow: subW,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGBitmapInfo(rawValue: 0),
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
          ) else {
      return nil
    }
    return (cgImage, subW, subH)
  }

  // ---------------------------------------------------------------------------
  // Stage 0 Full-Frame Y-Plane Stats & Grayscale Cropping
  // ---------------------------------------------------------------------------

  private func computeYPlaneStats(
    uprightWidth: Int,
    uprightHeight: Int,
    statsRect: CGRect,
    sampleLuma: (Int, Int) -> Int
  ) -> YStats {
    let x0 = min(max(Int(Double(statsRect.origin.x) * Double(uprightWidth)), 0), uprightWidth - 1)
    let y0 = min(max(Int(Double(statsRect.origin.y) * Double(uprightHeight)), 0), uprightHeight - 1)
    let roiW = min(max(8, Int(Double(statsRect.size.width) * Double(uprightWidth))), uprightWidth - x0)
    let roiH = min(max(8, Int(Double(statsRect.size.height) * Double(uprightHeight))), uprightHeight - y0)

    // 1. Dense area-averaged 8x8 full-frame cells -> z-scored exposure-immune signature + meanLuma + glare
    let gridSize = 8
    var rawCells = [Double](repeating: 0.0, count: gridSize * gridSize)
    var totalLuma = 0.0
    var saturatedSamples = 0
    var samples = 0

    for gy in 0..<gridSize {
      let cellY0 = y0 + (gy * roiH) / gridSize
      let cellY1 = y0 + ((gy + 1) * roiH) / gridSize
      let stepY = max(1, (cellY1 - cellY0) / 6)

      for gx in 0..<gridSize {
        let cellX0 = x0 + (gx * roiW) / gridSize
        let cellX1 = x0 + ((gx + 1) * roiW) / gridSize
        let stepX = max(1, (cellX1 - cellX0) / 6)

        var cellSum = 0.0
        var cellCount = 0
        var py = cellY0
        while py < cellY1 {
          var px = cellX0
          while px < cellX1 {
            let luma = sampleLuma(px, py)
            cellSum += Double(luma)
            cellCount += 1
            totalLuma += Double(luma)
            if luma >= Self.glareLumaThreshold {
              saturatedSamples += 1
            }
            samples += 1
            px += stepX
          }
          py += stepY
        }

        rawCells[gy * gridSize + gx] = cellCount > 0 ? cellSum / Double(cellCount) : 0.0
      }
    }

    var cellMean = 0.0
    for v in rawCells { cellMean += v }
    cellMean /= Double(rawCells.count)

    var cellVar = 0.0
    for v in rawCells {
      let d = v - cellMean
      cellVar += d * d
    }
    let cellStd = sqrt(cellVar / Double(rawCells.count))

    var signature = [Double](repeating: 0.0, count: rawCells.count)
    if cellStd >= Self.zScoreMinStd {
      for i in 0..<rawCells.count {
        signature[i] = (rawCells[i] - cellMean) / cellStd
      }
    }

    // 2. 4x4 tile 4-neighbor Laplacian variance -> mean of top 3 tiles (top quartile).
    //    Ensures a sharp off-center or partial card passes even if 75% of the frame is blank white.
    let tileGrid = 4
    var tileVars = [Double](repeating: 0.0, count: tileGrid * tileGrid)
    let tileSamplesPerAxis = 8

    for ty in 0..<tileGrid {
      let tileY0 = y0 + (ty * roiH) / tileGrid
      let tileY1 = y0 + ((ty + 1) * roiH) / tileGrid
      let stepY = max(2, (tileY1 - tileY0) / tileSamplesPerAxis)

      for tx in 0..<tileGrid {
        let tileX0 = x0 + (tx * roiW) / tileGrid
        let tileX1 = x0 + ((tx + 1) * roiW) / tileGrid
        let stepX = max(2, (tileX1 - tileX0) / tileSamplesPerAxis)

        var lapSum = 0.0
        var lapSqSum = 0.0
        var lapCount = 0

        var py = max(1, tileY0 + stepY / 2)
        let maxPy = min(uprightHeight - 2, tileY1 - 1)
        while py <= maxPy {
          var px = max(1, tileX0 + stepX / 2)
          let maxPx = min(uprightWidth - 2, tileX1 - 1)
          while px <= maxPx {
            let c = sampleLuma(px, py)
            let l = sampleLuma(px - 1, py)
            let r = sampleLuma(px + 1, py)
            let u = sampleLuma(px, py - 1)
            let d = sampleLuma(px, py + 1)
            let lap = Double(4 * c - l - r - u - d)
            lapSum += lap
            lapSqSum += lap * lap
            lapCount += 1
            px += stepX
          }
          py += stepY
        }

        if lapCount > 0 {
          let meanLap = lapSum / Double(lapCount)
          tileVars[ty * tileGrid + tx] = max(0.0, (lapSqSum / Double(lapCount)) - (meanLap * meanLap))
        }
      }
    }

    tileVars.sort()
    let sharpness = (tileVars[13] + tileVars[14] + tileVars[15]) / 3.0
    let meanLuma = samples > 0 ? totalLuma / Double(samples) : 0.0
    let glareRatio = samples > 0 ? Double(saturatedSamples) / Double(samples) : 0.0

    return YStats(
      meanLuma: meanLuma,
      sharpness: sharpness,
      glareRatio: glareRatio,
      lumaSignature: signature
    )
  }

  /// Computes a tight card-relative bottom-left collector crop when a valid MTG card rectangle
  /// was detected on a light background (e.g. white card-slinger chute), falling back seamlessly
  /// to the wide `lowerCollectorOcrRect` on dark playmats or invalid bounds.
  private func resolveCollectorRoi(
    cardRect: CGRect?,
    uprightWidth: Int,
    uprightHeight: Int
  ) -> CGRect {
    guard let rect = cardRect else {
      return Self.lowerCollectorOcrRect
    }
    let rectX = Double(rect.origin.x)
    let rectY = Double(rect.origin.y)
    let rectW = Double(rect.size.width)
    let rectH = Double(rect.size.height)
    guard rectW >= 0.25, rectH >= 0.22 else {
      return Self.lowerCollectorOcrRect
    }
    let physAspect = (rectW * Double(uprightWidth)) / max(1.0, rectH * Double(uprightHeight))
    guard physAspect >= 0.55, physAspect <= 0.88 else {
      return Self.lowerCollectorOcrRect
    }
    let left = max(0.0, rectX - rectW * 0.02)
    let right = min(1.0, rectX + rectW * 0.65)
    let top = max(0.0, rectY + rectH * 0.80)
    let bottom = min(1.0, rectY + rectH * 1.02)
    let w = right - left
    let h = bottom - top
    guard w >= 0.05, h >= 0.03 else {
      return Self.lowerCollectorOcrRect
    }
    return CGRect(x: left, y: top, width: w, height: h)
  }

  private func cropUprightGrayscale(
    uprightWidth: Int,
    uprightHeight: Int,
    roi: CGRect,
    maxTargetWidth: Int,
    enhanceContrast: Bool,
    forceInvert: Bool,
    upscaleIfNarrow: Bool,
    bandRows: Int = 1,
    bandCols: Int = 1,
    sampleLuma: (Int, Int) -> Int
  ) -> CroppedGrayscale? {
    let x0 = min(max(Int((Double(roi.origin.x) * Double(uprightWidth)).rounded()), 0), uprightWidth - 1)
    let y0 = min(max(Int((Double(roi.origin.y) * Double(uprightHeight)).rounded()), 0), uprightHeight - 1)
    let cropW = min(max(1, Int((Double(roi.size.width) * Double(uprightWidth)).rounded())), uprightWidth - x0)
    let cropH = min(max(1, Int((Double(roi.size.height) * Double(uprightHeight)).rounded())), uprightHeight - y0)

    guard cropW >= 8, cropH >= 8 else {
      return nil
    }

    let scale: Double = {
      if cropW > maxTargetWidth {
        return Double(maxTargetWidth) / Double(cropW)
      }
      if upscaleIfNarrow && cropW < maxTargetWidth {
        return min(3.0, Double(maxTargetWidth) / Double(cropW))
      }
      return 1.0
    }()

    let outW = max(8, Int((Double(cropW) * scale).rounded()))
    let outH = max(8, Int((Double(cropH) * scale).rounded()))

    let total = outW * outH
    var oriented = [Int](repeating: 0, count: total)
    let useBilinear = scale > 1.01
    let maxUx = x0 + cropW - 1
    let maxUy = y0 + cropH - 1

    for dy in 0..<outH {
      let rowOffset = dy * outW
      if useBilinear {
        let srcYf = Double(y0) + ((Double(dy) + 0.5) * Double(cropH) / Double(outH)) - 0.5
        let uy0 = min(max(Int(floor(srcYf)), y0), maxUy)
        let uy1 = min(maxUy, uy0 + 1)
        let fy = clamp(srcYf - Double(uy0), 0.0, 1.0)
        let iy0 = 1.0 - fy

        for dx in 0..<outW {
          let srcXf = Double(x0) + ((Double(dx) + 0.5) * Double(cropW) / Double(outW)) - 0.5
          let ux0 = min(max(Int(floor(srcXf)), x0), maxUx)
          let ux1 = min(maxUx, ux0 + 1)
          let fx = clamp(srcXf - Double(ux0), 0.0, 1.0)
          let ix0 = 1.0 - fx

          let v00 = Double(sampleLuma(ux0, uy0))
          let v10 = Double(sampleLuma(ux1, uy0))
          let v01 = Double(sampleLuma(ux0, uy1))
          let v11 = Double(sampleLuma(ux1, uy1))

          let top = v00 * ix0 + v10 * fx
          let bot = v01 * ix0 + v11 * fx
          let raw = min(max(Int((top * iy0 + bot * fy).rounded()), 0), 255)
          oriented[rowOffset + dx] = forceInvert ? (255 - raw) : raw
        }
      } else {
        let uy = y0 + ((dy * cropH) / outH)
        for dx in 0..<outW {
          let ux = x0 + ((dx * cropW) / outW)
          let raw = min(max(sampleLuma(ux, uy), 0), 255)
          oriented[rowOffset + dx] = forceInvert ? (255 - raw) : raw
        }
      }
    }

    var pixels = [UInt8](repeating: 0, count: total)
    if !enhanceContrast {
      for i in 0..<total {
        pixels[i] = UInt8(oriented[i])
      }
    } else {
      let rows = max(1, min(bandRows, outH / 8))
      let cols = max(1, min(bandCols, outW / 8))
      let lowPct = forceInvert ? 0.01 : 0.04
      let highPct = 0.96

      var tileLows = [Double](repeating: 0.0, count: rows * cols)
      var tileHighs = [Double](repeating: 255.0, count: rows * cols)
      var tileHist = [Int](repeating: 0, count: 256)

      for by in 0..<rows {
        let ry0 = (by * outH) / rows
        let ry1 = ((by + 1) * outH) / rows
        for bx in 0..<cols {
          let rx0 = (bx * outW) / cols
          let rx1 = ((bx + 1) * outW) / cols
          for hIdx in 0..<256 { tileHist[hIdx] = 0 }
          var count = 0
          for y in ry0..<ry1 {
            let rowOff = y * outW
            for x in rx0..<rx1 {
              tileHist[oriented[rowOff + x]] += 1
              count += 1
            }
          }

          var lowCut = 0
          var highCut = 255
          if count > 0 {
            let pLowTarget = max(1, Int(Double(count) * lowPct))
            let pHighTarget = max(pLowTarget, Int(Double(count) * highPct))
            var foundLow = false
            var acc = 0
            for i in 0..<256 {
              acc += tileHist[i]
              if !foundLow && acc >= pLowTarget {
                lowCut = i
                foundLow = true
              }
              if acc >= pHighTarget {
                highCut = i
                break
              }
            }
          }

          let span = highCut - lowCut
          let idx = by * cols + bx
          if span >= 18 && span < 245 {
            tileLows[idx] = Double(lowCut)
            tileHighs[idx] = Double(highCut)
          } else {
            tileLows[idx] = 0.0
            tileHighs[idx] = 255.0
          }
        }
      }

      let bandH = Double(outH) / Double(rows)
      let bandW = Double(outW) / Double(cols)
      for dy in 0..<outH {
        let fyCoord = ((Double(dy) + 0.5) / bandH) - 0.5
        let by0 = min(max(Int(floor(fyCoord)), 0), rows - 1)
        let by1 = min(rows - 1, by0 + 1)
        let wy = clamp(fyCoord - Double(by0), 0.0, 1.0)
        let iwy = 1.0 - wy
        let rowOff = dy * outW

        for dx in 0..<outW {
          let fxCoord = ((Double(dx) + 0.5) / bandW) - 0.5
          let bx0 = min(max(Int(floor(fxCoord)), 0), cols - 1)
          let bx1 = min(cols - 1, bx0 + 1)
          let wx = clamp(fxCoord - Double(bx0), 0.0, 1.0)
          let iwx = 1.0 - wx

          let i00 = by0 * cols + bx0
          let i10 = by0 * cols + bx1
          let i01 = by1 * cols + bx0
          let i11 = by1 * cols + bx1

          let localLow =
            (tileLows[i00] * iwx + tileLows[i10] * wx) * iwy +
            (tileLows[i01] * iwx + tileLows[i11] * wx) * wy
          let localHigh =
            (tileHighs[i00] * iwx + tileHighs[i10] * wx) * iwy +
            (tileHighs[i01] * iwx + tileHighs[i11] * wx) * wy

          let localSpan = max(16.0, localHigh - localLow)
          let v = min(
            max(Int((((Double(oriented[rowOff + dx]) - localLow) * 255.0) / localSpan).rounded()), 0),
            255
          )
          pixels[rowOff + dx] = UInt8(v)
        }
      }
    }

    let data = Data(pixels) as CFData
    guard let provider = CGDataProvider(data: data),
          let cgImage = CGImage(
            width: outW,
            height: outH,
            bitsPerComponent: 8,
            bitsPerPixel: 8,
            bytesPerRow: outW,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGBitmapInfo(rawValue: 0),
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
          ) else {
      return nil
    }
    return CroppedGrayscale(image: cgImage, pixels: pixels, width: outW, height: outH)
  }

  private func readDouble(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Double) -> Double {
    return (dict?[key] as? NSNumber)?.doubleValue ?? fallback
  }

  private func readBool(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Bool) -> Bool {
    return (dict?[key] as? NSNumber)?.boolValue ?? fallback
  }

  private func parseDoubleCsv(_ dict: [AnyHashable: Any]?, _ key: String) -> [Double]? {
    guard let raw = dict?[key] as? String, !raw.isEmpty else {
      return nil
    }
    var out: [Double] = []
    out.reserveCapacity(64)
    for part in raw.split(separator: ",") {
      let trimmed = part.trimmingCharacters(in: .whitespaces)
      if let val = Double(trimmed), val.isFinite {
        out.append(val)
      }
    }
    return out.isEmpty ? nil : out
  }

  private func readDoubleArray(_ dict: [AnyHashable: Any]?, _ key: String) -> [Double]? {
    guard let raw = dict?[key] as? [Any], !raw.isEmpty else {
      return nil
    }
    var out: [Double] = []
    out.reserveCapacity(raw.count)
    for item in raw {
      if let num = item as? NSNumber {
        let val = num.doubleValue
        if val.isFinite {
          out.append(val)
        }
      }
    }
    return out.isEmpty ? nil : out
  }

  private func signaturesDiffer(_ a: [Double]?, _ b: [Double]?) -> Bool {
    if a == nil && b == nil { return false }
    guard let lhs = a, let rhs = b, lhs.count == rhs.count else {
      return true
    }
    for i in 0..<lhs.count {
      if abs(lhs[i] - rhs[i]) > 1e-4 {
        return true
      }
    }
    return false
  }

  private func computeSignatureDelta(_ a: [Double]?, _ b: [Double]?) -> Double {
    guard let lhs = a, let rhs = b else {
      return 0.0
    }
    let len = min(lhs.count, rhs.count)
    guard len > 0 else {
      return 0.0
    }

    var meanA = 0.0
    var meanB = 0.0
    var l1Sum = 0.0
    for i in 0..<len {
      let va = lhs[i]
      let vb = rhs[i]
      meanA += va
      meanB += vb
      l1Sum += abs(vb - va)
    }
    meanA /= Double(len)
    meanB /= Double(len)

    var varA = 0.0
    var varB = 0.0
    var cov = 0.0
    for i in 0..<len {
      let da = lhs[i] - meanA
      let db = rhs[i] - meanB
      varA += da * da
      varB += db * db
      cov += da * db
    }
    varA /= Double(len)
    varB /= Double(len)
    cov /= Double(len)

    if varA > 1e-4 && varB > 1e-4 {
      let corr = clamp(cov / sqrt(varA * varB), -1.0, 1.0)
      return clamp(1.0 - corr, 0.0, 1.0)
    }
    return min(1.0, l1Sum / Double(len))
  }

  private func clamp(_ value: Double, _ minVal: Double, _ maxVal: Double) -> Double {
    return min(max(value, minVal), maxVal)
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
