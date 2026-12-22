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
/// Stage 0 (`<0.5 ms` Y-plane):
/// - Detects card bounds on light backgrounds (e.g. white 3D-printed chute) via a 64x64 strided
///   luma/edge scan, falling back cleanly to `arguments["cardRect"]` on dark playmats.
/// - Computes `meanLuma`, `sharpness` (4-neighbor Laplacian variance), and an exposure-immune
///   z-scored 8x8 `lumaSignature` inside the 8%-inset interior of the detected card, evaluated
///   with `1 - Pearson` correlation distance.
/// - Measures `glareRatio` strictly across the Title + Bottom Collector ROI strips so glossy
///   foil center-art glare never rejects frames with readable text strips.
/// - Tracks native motion and `sawMotionSinceLatch` for zero-tap stack scanning.
///
/// Stage 1 (100% non-blocking async Apple Vision):
/// - Crops compact upright grayscale `CGImage` strips with automatic dark-strip inversion
///   (`255 - v` when median luma < 110), soft contrast stretch, and up to 2x bilinear upscale
///   on narrow bottom collector crops (`cropW < 360`, capped at 480 px).
/// - Dispatches `VNRecognizeTextRequest` on `DispatchQueue.global(qos: .userInitiated)` without
///   retaining `CVPixelBuffer` across threads; returns immediately in `<2 ms`.
@objc(ManadrainOcrFrameProcessorPlugin)
public class ManadrainOcrFrameProcessorPlugin: FrameProcessorPlugin {

  private static let latchMotionSpikeThreshold = 0.055
  private static let latchSettledMotionThreshold = 0.045
  private static let cardInteriorInset = 0.08
  private static let boundsGridSize = 64
  private static let darkStripInvertPivot = 110
  private static let narrowCollectorUpscaleCutoff = 360
  private static let zScoreMinStd = 2.0

  private struct YStats {
    let meanLuma: Double
    let sharpness: Double
    let glareRatio: Double
    let lumaSignature: [Double]
  }

  private struct CompletedOcrPayload {
    let titleText: String
    let bottomText: String
    let titleConfidence: Double
    let bottomConfidence: Double
    let stats: YStats
    let detectedCardRect: CGRect?
  }

  private let defaultRecognitionLevel: VNRequestTextRecognitionLevel
  private let stateLock = NSLock()
  private var ocrInFlight: Bool = false
  private var completedOcr: CompletedOcrPayload? = nil

  private var prevLumaSignature: [Double]?
  private var prevIsLatched: Bool = false
  private var prevLatchedSignature: [Double]?
  private var sawMotionSinceLatch: Bool = false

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
        stats: ready.stats,
        detectedCardRect: ready.detectedCardRect,
        ocrSkipped: false,
        asyncResult: true,
        startTime: startTime
      )
    }

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(frame.buffer) else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }

    let cardRect = parseRect(
      arguments?["cardRect"] as? [AnyHashable: Any],
      defaultX: 0.14,
      defaultY: 0.17,
      defaultW: 0.72,
      defaultH: 0.56
    )

    let titleYStart = clamp(readDouble(arguments, "titleYStart", 0.02), 0.0, 0.45)
    let titleYEnd = clamp(readDouble(arguments, "titleYEnd", 0.15), titleYStart + 0.02, 0.50)
    let titleXStart = clamp(readDouble(arguments, "titleXStart", 0.03), 0.0, 0.50)
    let titleXEnd = clamp(readDouble(arguments, "titleXEnd", 0.80), titleXStart + 0.20, 1.0)
    let bottomYStart = clamp(readDouble(arguments, "bottomYStart", 0.85), 0.55, 0.96)
    let bottomYEnd = clamp(readDouble(arguments, "bottomYEnd", 0.97), bottomYStart + 0.02, 1.0)
    let bottomXStart = clamp(readDouble(arguments, "bottomXStart", 0.02), 0.0, 0.50)
    let bottomXEnd = clamp(readDouble(arguments, "bottomXEnd", 0.65), bottomXStart + 0.20, 1.0)

    let minSharpness = readDouble(arguments, "minSharpness", 18.0)
    let maxGlareRatio = readDouble(arguments, "maxGlareRatio", 0.18)
    let minMeanLuma = readDouble(arguments, "minMeanLuma", 12.0)
    let maxMotionDelta = readDouble(arguments, "maxMotionDelta", 0.11)
    let runOcr = readBool(arguments, "runOcr", true)
    let skipOcrIfGated = readBool(arguments, "skipOcrIfGated", true)
    let enhanceContrast = readBool(arguments, "enhanceContrast", true)
    let isLatched = readBool(arguments, "isLatched", false)
    let wakeOcrDelta = readDouble(arguments, "wakeOcrDelta", 0.07)
    let latchedSignature = readDoubleArray(arguments, "latchedSignature")

    let levelParam = (arguments?["recognitionLevel"] as? String)?.lowercased()
    let recognitionLevel: VNRequestTextRecognitionLevel = {
      if levelParam == "accurate" { return .accurate }
      if levelParam == "fast" { return .fast }
      return self.defaultRecognitionLevel
    }()

    let orientation = frame.orientation

    // Lock pixelBuffer once for Stage 0 analysis AND (if eligible) tiny dual-strip CGImage crops
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let isPlanar = CVPixelBufferIsPlanar(pixelBuffer)
    let srcWidth = isPlanar ? CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) : CVPixelBufferGetWidth(pixelBuffer)
    let srcHeight = isPlanar ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) : CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = isPlanar
      ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      : CVPixelBufferGetBytesPerRow(pixelBuffer)

    guard
      srcWidth > 8,
      srcHeight > 8,
      let baseAddress = isPlanar
        ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)
        : CVPixelBufferGetBaseAddress(pixelBuffer)
    else {
      return emptyResult(startTime: startTime, ocrSkipped: true)
    }

    let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
    let bytesPerPixel = isPlanar ? 1 : 4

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
        return Int(bytes[offset])
      }
      let b = Int(bytes[offset])
      let g = Int(bytes[offset + 1])
      let r = Int(bytes[offset + 2])
      return (29 * b + 150 * g + 77 * r) >> 8
    }

    // 2. Stage 0: Light-bg card-bounds detection + 8%-inset z-scored interior stats + ROI-scoped glare
    let detectedCardRect = detectCardBoundsOnLightBg(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      sampleLuma: sampleUprightLuma
    )
    let effectiveCardRect = detectedCardRect ?? cardRect
    let statsRect = insetRect(effectiveCardRect, insetFraction: Self.cardInteriorInset)

    let titleRect = CGRect(
      x: effectiveCardRect.origin.x + effectiveCardRect.size.width * titleXStart,
      y: effectiveCardRect.origin.y + effectiveCardRect.size.height * titleYStart,
      width: effectiveCardRect.size.width * (titleXEnd - titleXStart),
      height: effectiveCardRect.size.height * (titleYEnd - titleYStart)
    )
    let bottomRect = CGRect(
      x: effectiveCardRect.origin.x + effectiveCardRect.size.width * bottomXStart,
      y: effectiveCardRect.origin.y + effectiveCardRect.size.height * bottomYStart,
      width: effectiveCardRect.size.width * (bottomXEnd - bottomXStart),
      height: effectiveCardRect.size.height * (bottomYEnd - bottomYStart)
    )

    let stats = computeYPlaneStats(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      statsRect: statsRect,
      titleRect: titleRect,
      bottomRect: bottomRect,
      sampleLuma: sampleUprightLuma
    )

    // Exposure-immune frame-to-frame motion delta (`1 - Pearson`) inside the card interior
    let motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if !stats.lumaSignature.isEmpty {
      prevLumaSignature = stats.lumaSignature
    }

    // Track zero-tap stack-scanning wake state (`sawMotionSinceLatch`)
    let latchedChanged =
      (isLatched != prevIsLatched) ||
      (isLatched && signaturesDiffer(prevLatchedSignature, latchedSignature))
    if !isLatched || latchedChanged {
      sawMotionSinceLatch = false
    }
    prevIsLatched = isLatched
    prevLatchedSignature = (isLatched && latchedSignature != nil) ? latchedSignature : nil

    if isLatched && motionDelta >= Self.latchMotionSpikeThreshold {
      sawMotionSinceLatch = true
    }

    let wakeFromMotionSettled =
      isLatched && sawMotionSinceLatch && motionDelta < Self.latchSettledMotionThreshold
    let wakeFromSigDelta: Bool = {
      guard isLatched, let latched = latchedSignature, !latched.isEmpty, !stats.lumaSignature.isEmpty else {
        return false
      }
      return computeSignatureDelta(latched, stats.lumaSignature) >= wakeOcrDelta
    }()

    let latchedIdle = isLatched && !wakeFromMotionSettled && !wakeFromSigDelta

    let gatesPass =
      !skipOcrIfGated || (
        motionDelta <= maxMotionDelta &&
        stats.meanLuma >= minMeanLuma &&
        stats.sharpness >= minSharpness &&
        stats.glareRatio <= maxGlareRatio
      )

    // 3. Crop compact preprocessed grayscale strips & dispatch Apple Vision asynchronously
    if runOcr && !latchedIdle && gatesPass {
      var acquiredFlight = false
      stateLock.lock()
      if !ocrInFlight {
        ocrInFlight = true
        acquiredFlight = true
      }
      stateLock.unlock()

      if acquiredFlight {
        sawMotionSinceLatch = false

        let titleImage = cropUprightGrayscaleCGImage(
          uprightWidth: uprightWidth,
          uprightHeight: uprightHeight,
          roi: titleRect,
          maxTargetWidth: 480,
          enhanceContrast: enhanceContrast,
          invertIfDark: true,
          upscaleIfNarrow: false,
          sampleLuma: sampleUprightLuma
        )
        let bottomImage = cropUprightGrayscaleCGImage(
          uprightWidth: uprightWidth,
          uprightHeight: uprightHeight,
          roi: bottomRect,
          maxTargetWidth: 480,
          enhanceContrast: enhanceContrast,
          invertIfDark: true,
          upscaleIfNarrow: true,
          sampleLuma: sampleUprightLuma
        )

        if titleImage == nil && bottomImage == nil {
          stateLock.lock()
          ocrInFlight = false
          stateLock.unlock()
        } else {
          let capturedStats = stats
          let capturedRect = detectedCardRect

          DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            defer {
              self.stateLock.lock()
              self.ocrInFlight = false
              self.stateLock.unlock()
            }

            var titleOut: (text: String, confidence: Double) = ("", 0.0)
            var bottomOut: (text: String, confidence: Double) = ("", 0.0)

            if let tImg = titleImage {
              let req = self.makeTextRequest(level: recognitionLevel)
              let handler = VNImageRequestHandler(cgImage: tImg, orientation: .up, options: [:])
              if (try? handler.perform([req])) != nil {
                titleOut = self.extractText(from: req)
              }
            }

            if let bImg = bottomImage {
              let req = self.makeTextRequest(level: recognitionLevel)
              let handler = VNImageRequestHandler(cgImage: bImg, orientation: .up, options: [:])
              if (try? handler.perform([req])) != nil {
                bottomOut = self.extractText(from: req)
              }
            }

            let payload = CompletedOcrPayload(
              titleText: titleOut.text,
              bottomText: bottomOut.text,
              titleConfidence: titleOut.confidence,
              bottomConfidence: bottomOut.confidence,
              stats: capturedStats,
              detectedCardRect: capturedRect
            )

            self.stateLock.lock()
            self.completedOcr = payload
            self.stateLock.unlock()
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
      stats: stats,
      detectedCardRect: detectedCardRect,
      ocrSkipped: true,
      asyncResult: false,
      startTime: startTime
    )
  }

  private func makeTextRequest(
    level: VNRequestTextRecognitionLevel
  ) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = level
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["en-US"]
    return request
  }

  private func extractText(from request: VNRecognizeTextRequest) -> (text: String, confidence: Double) {
    guard let observations = request.results, !observations.isEmpty else {
      return ("", 0.0)
    }

    var lines: [String] = []
    var confSum = 0.0
    var confCount = 0

    for obs in observations {
      guard let candidate = obs.topCandidates(1).first else { continue }
      let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        lines.append(trimmed)
        confSum += Double(candidate.confidence)
        confCount += 1
      }
    }

    let avgConf = confCount > 0 ? clamp(confSum / Double(confCount), 0.0, 1.0) : 0.0
    return (lines.joined(separator: "\n"), avgConf)
  }

  private func sampleStripGlareRatio(
    uprightWidth: Int,
    uprightHeight: Int,
    titleRect: CGRect,
    bottomRect: CGRect,
    sampleLuma: (Int, Int) -> Int
  ) -> Double {
    var saturated = 0
    var total = 0

    func scanStrip(_ rect: CGRect) {
      let x0 = min(max(Int((Double(rect.origin.x) * Double(uprightWidth)).rounded()), 0), uprightWidth - 1)
      let y0 = min(max(Int((Double(rect.origin.y) * Double(uprightHeight)).rounded()), 0), uprightHeight - 1)
      let w = min(max(4, Int((Double(rect.size.width) * Double(uprightWidth)).rounded())), uprightWidth - x0)
      let h = min(max(4, Int((Double(rect.size.height) * Double(uprightHeight)).rounded())), uprightHeight - y0)
      let cols = 16
      let rows = 4
      for ry in 0..<rows {
        let uy = y0 + ((ry * 2 + 1) * h) / (rows * 2)
        for rx in 0..<cols {
          let ux = x0 + ((rx * 2 + 1) * w) / (cols * 2)
          if sampleLuma(ux, uy) >= 248 {
            saturated += 1
          }
          total += 1
        }
      }
    }

    scanStrip(titleRect)
    scanStrip(bottomRect)
    return total > 0 ? Double(saturated) / Double(total) : 0.0
  }

  private func computeYPlaneStats(
    uprightWidth: Int,
    uprightHeight: Int,
    statsRect: CGRect,
    titleRect: CGRect,
    bottomRect: CGRect,
    sampleLuma: (Int, Int) -> Int
  ) -> YStats {
    let x0 = min(max(Int(Double(statsRect.origin.x) * Double(uprightWidth)), 0), uprightWidth - 1)
    let y0 = min(max(Int(Double(statsRect.origin.y) * Double(uprightHeight)), 0), uprightHeight - 1)
    let roiW = min(max(8, Int(Double(statsRect.size.width) * Double(uprightWidth))), uprightWidth - x0)
    let roiH = min(max(8, Int(Double(statsRect.size.height) * Double(uprightHeight))), uprightHeight - y0)

    // 1. Dense area-averaged 8x8 interior cells -> z-scored exposure-immune signature
    let gridSize = 8
    var rawCells = [Double](repeating: 0.0, count: gridSize * gridSize)
    var totalLuma = 0.0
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
            let luma = Double(sampleLuma(px, py))
            cellSum += luma
            cellCount += 1
            totalLuma += luma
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

    // 2. Fast strided 4-neighbor Laplacian variance across card interior (sharpness proxy)
    let stepX = max(2, roiW / 32)
    let stepY = max(2, roiH / 32)
    var lapSum = 0.0
    var lapSqSum = 0.0
    var lapCount = 0

    var py = y0 + stepY
    while py < y0 + roiH - stepY {
      var px = x0 + stepX
      while px < x0 + roiW - stepX {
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

    let meanLuma = samples > 0 ? totalLuma / Double(samples) : 0.0
    // 3. ROI-scoped glare strictly across Title + Bottom Collector strips
    let glareRatio = sampleStripGlareRatio(
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight,
      titleRect: titleRect,
      bottomRect: bottomRect,
      sampleLuma: sampleLuma
    )
    let sharpness: Double = {
      guard lapCount > 0 else { return 0.0 }
      let meanLap = lapSum / Double(lapCount)
      return max(0.0, (lapSqSum / Double(lapCount)) - (meanLap * meanLap))
    }()

    return YStats(
      meanLuma: meanLuma,
      sharpness: sharpness,
      glareRatio: glareRatio,
      lumaSignature: signature
    )
  }

  /// Crops a compact upright 8-bit grayscale `CGImage` for a single ROI with:
  /// - Optional 2x bilinear upscale for narrow bottom collector strips (`cropW < 360`, capped at 480 px)
  /// - Automatic dark-strip inversion (`255 - v` when median luma < 110)
  /// - Soft 4th–96th percentile contrast stretch (no hard Otsu binarization).
  private func cropUprightGrayscaleCGImage(
    uprightWidth: Int,
    uprightHeight: Int,
    roi: CGRect,
    maxTargetWidth: Int,
    enhanceContrast: Bool,
    invertIfDark: Bool,
    upscaleIfNarrow: Bool,
    sampleLuma: (Int, Int) -> Int
  ) -> CGImage? {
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
      if upscaleIfNarrow && cropW < Self.narrowCollectorUpscaleCutoff {
        return min(2.0, Double(maxTargetWidth) / Double(cropW))
      }
      return 1.0
    }()

    let outW = max(8, Int((Double(cropW) * scale).rounded()))
    let outH = max(8, Int((Double(cropH) * scale).rounded()))

    var lumaValues = [Int](repeating: 0, count: outW * outH)
    var histogram = [Int](repeating: 0, count: 256)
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
          let v = min(max(Int((top * iy0 + bot * fy).rounded()), 0), 255)
          lumaValues[rowOffset + dx] = v
          histogram[v] += 1
        }
      } else {
        let uy = y0 + ((dy * cropH) / outH)
        for dx in 0..<outW {
          let ux = x0 + ((dx * cropW) / outW)
          let v = min(max(sampleLuma(ux, uy), 0), 255)
          lumaValues[rowOffset + dx] = v
          histogram[v] += 1
        }
      }
    }

    let total = lumaValues.count
    let pLowTarget = Int(Double(total) * 0.04)
    let pMedianTarget = total / 2
    let pHighTarget = Int(Double(total) * 0.96)

    var lowCut = 0
    var medianLuma = 128
    var highCut = 255
    var foundLow = false
    var foundMedian = false
    var acc = 0
    for i in 0..<256 {
      acc += histogram[i]
      if !foundLow && acc >= pLowTarget {
        lowCut = i
        foundLow = true
      }
      if !foundMedian && acc >= pMedianTarget {
        medianLuma = i
        foundMedian = true
      }
      if acc >= pHighTarget {
        highCut = i
        break
      }
    }

    let shouldInvert = invertIfDark && medianLuma < Self.darkStripInvertPivot
    let stretchLow = shouldInvert ? (255 - highCut) : lowCut
    let stretchHigh = shouldInvert ? (255 - lowCut) : highCut
    let span = max(1, stretchHigh - stretchLow)
    let shouldStretch = enhanceContrast && span >= 16 && span < 245

    var pixels = [UInt8](repeating: 0, count: total)
    for i in 0..<total {
      let oriented = shouldInvert ? (255 - lumaValues[i]) : lumaValues[i]
      let v: Int
      if shouldStretch {
        v = min(max(((oriented - stretchLow) * 255) / span, 0), 255)
      } else {
        v = oriented
      }
      pixels[i] = UInt8(v)
    }

    let data = Data(pixels) as CFData
    guard let provider = CGDataProvider(data: data) else {
      return nil
    }
    return CGImage(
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
    )
  }

  private func detectCardBoundsOnLightBg(
    uprightWidth: Int,
    uprightHeight: Int,
    sampleLuma: (Int, Int) -> Int
  ) -> CGRect? {
    guard uprightWidth >= 64, uprightHeight >= 64 else {
      return nil
    }

    let g = Self.boundsGridSize
    var grid = [Int](repeating: 0, count: g * g)
    var borderHist = [Int](repeating: 0, count: 256)
    var borderCount = 0
    var centerSum = 0
    var centerCount = 0

    for gy in 0..<g {
      let uy = min(max(Int(((Double(gy) + 0.5) * Double(uprightHeight)) / Double(g)), 0), uprightHeight - 1)
      let rowOffset = gy * g
      let isBorderRow = gy < 3 || gy >= g - 3
      let isCenterRow = gy >= 20 && gy <= 43

      for gx in 0..<g {
        let ux = min(max(Int(((Double(gx) + 0.5) * Double(uprightWidth)) / Double(g)), 0), uprightWidth - 1)
        let luma = sampleLuma(ux, uy)
        grid[rowOffset + gx] = luma

        if isBorderRow || gx < 3 || gx >= g - 3 {
          borderHist[min(max(luma, 0), 255)] += 1
          borderCount += 1
        }
        if isCenterRow && gx >= 20 && gx <= 43 {
          centerSum += luma
          centerCount += 1
        }
      }
    }

    guard borderCount > 0, centerCount > 0 else {
      return nil
    }

    let p75Target = (borderCount * 3) / 4
    var acc = 0
    var bgLuma = 0
    for i in 0..<256 {
      acc += borderHist[i]
      if acc >= p75Target {
        bgLuma = i
        break
      }
    }

    let centerLuma = Double(centerSum) / Double(centerCount)
    guard bgLuma >= 120, (Double(bgLuma) - centerLuma) >= 18.0 else {
      return nil
    }

    let darkCutoff = bgLuma - 28
    let edgeLumaCutoff = bgLuma - 8
    var isCard = [Bool](repeating: false, count: g * g)

    for gy in 1..<(g - 1) {
      let rowOffset = gy * g
      for gx in 1..<(g - 1) {
        let idx = rowOffset + gx
        let c = grid[idx]
        if c < darkCutoff {
          isCard[idx] = true
        } else if c < edgeLumaCutoff {
          let l = grid[idx - 1]
          let r = grid[idx + 1]
          let u = grid[idx - g]
          let d = grid[idx + g]
          let maxGrad = max(max(abs(c - l), abs(c - r)), max(abs(c - u), abs(c - d)))
          if maxGrad >= 18 {
            isCard[idx] = true
          }
        }
      }
    }

    // Pass 1: initial row span across inner columns [2..61]
    var rowActive = [Bool](repeating: false, count: g)
    for gy in 1..<(g - 1) {
      let rowOffset = gy * g
      var count = 0
      for gx in 2..<(g - 2) {
        if isCard[rowOffset + gx] { count += 1 }
      }
      rowActive[gy] = count >= 15
    }
    guard let initialRowSpan = findLongestSpan(rowActive) else {
      return nil
    }
    var topRow = initialRowSpan.0
    var bottomRow = initialRowSpan.1
    let initialRowCount = bottomRow - topRow + 1
    guard initialRowCount >= 16 else {
      return nil
    }

    // Pass 2: column span within [topRow..bottomRow]
    let colThreshold = max(4, Int(Double(initialRowCount) * 0.25))
    var colActive = [Bool](repeating: false, count: g)
    for gx in 1..<(g - 1) {
      var count = 0
      for gy in topRow...bottomRow {
        if isCard[gy * g + gx] { count += 1 }
      }
      colActive[gx] = count >= colThreshold
    }
    guard let colSpan = findLongestSpan(colActive) else {
      return nil
    }
    let leftCol = colSpan.0
    let rightCol = colSpan.1
    let colCount = rightCol - leftCol + 1
    guard colCount >= 14 else {
      return nil
    }

    // Pass 3: refine [topRow..bottomRow] within [leftCol..rightCol]
    let refinedRowThreshold = max(4, Int(Double(colCount) * 0.25))
    var refinedRowActive = [Bool](repeating: false, count: g)
    for gy in 1..<(g - 1) {
      let rowOffset = gy * g
      var count = 0
      for gx in leftCol...rightCol {
        if isCard[rowOffset + gx] { count += 1 }
      }
      refinedRowActive[gy] = count >= refinedRowThreshold
    }
    if let refinedSpan = findLongestSpan(refinedRowActive),
       (refinedSpan.1 - refinedSpan.0 + 1) >= 16 {
      topRow = refinedSpan.0
      bottomRow = refinedSpan.1
    }

    let x = Double(leftCol) / Double(g)
    let y = Double(topRow) / Double(g)
    let width = Double(rightCol - leftCol + 1) / Double(g)
    let height = Double(bottomRow - topRow + 1) / Double(g)

    guard width >= 0.30, width <= 0.95, height >= 0.35, height <= 0.92 else {
      return nil
    }

    let physAspect = (width * Double(uprightWidth)) / max(1.0, height * Double(uprightHeight))
    guard physAspect >= 0.45, physAspect <= 1.15 else {
      return nil
    }

    let clampedX = clamp(x, 0.0, 0.70)
    let clampedY = clamp(y, 0.0, 0.65)
    let clampedW = clamp(width, 0.30, max(0.30, 1.0 - clampedX))
    let clampedH = clamp(height, 0.35, max(0.35, 1.0 - clampedY))
    return CGRect(x: clampedX, y: clampedY, width: clampedW, height: clampedH)
  }

  private func findLongestSpan(_ active: [Bool]) -> (Int, Int)? {
    let n = active.count
    var bridged = active
    if n >= 3 {
      for i in 1..<(n - 1) {
        if !bridged[i] && active[i - 1] && active[i + 1] {
          bridged[i] = true
        }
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

  private func insetRect(_ rect: CGRect, insetFraction: Double) -> CGRect {
    let clampedInset = clamp(insetFraction, 0.0, 0.25)
    let insetX = Double(rect.size.width) * clampedInset
    let insetY = Double(rect.size.height) * clampedInset
    let newX = clamp(Double(rect.origin.x) + insetX, 0.0, 0.90)
    let newY = clamp(Double(rect.origin.y) + insetY, 0.0, 0.90)
    let newW = clamp(Double(rect.size.width) * (1.0 - 2.0 * clampedInset), 0.08, max(0.08, 1.0 - newX))
    let newH = clamp(Double(rect.size.height) * (1.0 - 2.0 * clampedInset), 0.08, max(0.08, 1.0 - newY))
    return CGRect(x: newX, y: newY, width: newW, height: newH)
  }

  private func parseRect(
    _ raw: [AnyHashable: Any]?,
    defaultX: Double,
    defaultY: Double,
    defaultW: Double,
    defaultH: Double
  ) -> CGRect {
    let x = clamp((raw?["x"] as? NSNumber)?.doubleValue ?? defaultX, 0.0, 0.9)
    let y = clamp((raw?["y"] as? NSNumber)?.doubleValue ?? defaultY, 0.0, 0.9)
    let w = clamp((raw?["width"] as? NSNumber)?.doubleValue ?? defaultW, 0.1, max(0.1, 1.0 - x))
    let h = clamp((raw?["height"] as? NSNumber)?.doubleValue ?? defaultH, 0.1, max(0.1, 1.0 - y))
    return CGRect(x: x, y: y, width: w, height: h)
  }

  private func readDouble(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Double) -> Double {
    return (dict?[key] as? NSNumber)?.doubleValue ?? fallback
  }

  private func readBool(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Bool) -> Bool {
    return (dict?[key] as? NSNumber)?.boolValue ?? fallback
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

  /// Exposure-immune perceptual distance in `[0, 1]`:
  /// - Uses `clamp(1 - Pearson(a, b), 0, 1)` when both signatures have real spatial variance.
  /// - Falls back cleanly to clamped L1 mean-abs diff when either signature is near-constant.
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
    stats: YStats,
    detectedCardRect: CGRect?,
    ocrSkipped: Bool,
    asyncResult: Bool,
    startTime: CFAbsoluteTime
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
    if let rect = detectedCardRect {
      dict["detectedCardRect"] = [
        "x": Double(rect.origin.x),
        "y": Double(rect.origin.y),
        "width": Double(rect.size.width),
        "height": Double(rect.size.height),
      ]
    }
    if asyncResult {
      dict["asyncResult"] = true
    }
    return dict
  }

  private func emptyResult(startTime: CFAbsoluteTime, ocrSkipped: Bool) -> [String: Any] {
    return buildResult(
      titleText: "",
      bottomText: "",
      titleConfidence: 0.0,
      bottomConfidence: 0.0,
      stats: YStats(meanLuma: 0, sharpness: 0, glareRatio: 0, lumaSignature: []),
      detectedCardRect: nil,
      ocrSkipped: ocrSkipped,
      asyncResult: false,
      startTime: startTime
    )
  }
}
