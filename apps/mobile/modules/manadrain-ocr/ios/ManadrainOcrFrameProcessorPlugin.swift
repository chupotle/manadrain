import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UIKit
import Vision
import VisionCamera

/// Thin native iOS VisionCamera v4 Frame Processor Plugin (`"scanCardRois"`).
///
/// Stage 0: Computes fast Y-plane `meanLuma`, `sharpness` (4-neighbor Laplacian variance),
/// `glareRatio` (fraction of saturated pixels >= 248), and an 8x8 `lumaSignature` inside
/// the portrait card guide ROI.
///
/// Stage 1: Uses Apple Vision `VNRecognizeTextRequest` with `usesLanguageCorrection = false`
/// (critical for MTG proper nouns and collector strip codes) and native `regionOfInterest`
/// scoped to ONLY the top title strip (~6%-16%) and bottom collector strip (~88%-98%).
@objc(ManadrainOcrFrameProcessorPlugin)
public class ManadrainOcrFrameProcessorPlugin: FrameProcessorPlugin {

  private let defaultRecognitionLevel: VNRequestTextRecognitionLevel
  private var prevLumaSignature: [Double]?

  public override init(proxy: VisionCameraProxyHolder, options: [AnyHashable: Any]! = [:]) {
    let mode = (options?["recognitionLevel"] as? String)?.lowercased() ?? "fast"
    self.defaultRecognitionLevel = mode == "accurate" ? .accurate : .fast
    super.init(proxy: proxy, options: options)
  }

  public override func callback(_ frame: Frame, withArguments arguments: [AnyHashable: Any]?) -> Any? {
    let startTime = CFAbsoluteTimeGetCurrent()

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

    let titleYStart = clamp(readDouble(arguments, "titleYStart", 0.06), 0.0, 0.45)
    let titleYEnd = clamp(readDouble(arguments, "titleYEnd", 0.16), titleYStart + 0.02, 0.50)
    let bottomYStart = clamp(readDouble(arguments, "bottomYStart", 0.88), 0.55, 0.96)
    let bottomYEnd = clamp(readDouble(arguments, "bottomYEnd", 0.98), bottomYStart + 0.02, 1.0)

    let minSharpness = readDouble(arguments, "minSharpness", 18.0)
    let maxGlareRatio = readDouble(arguments, "maxGlareRatio", 0.18)
    let minMeanLuma = readDouble(arguments, "minMeanLuma", 12.0)
    let maxMotionDelta = readDouble(arguments, "maxMotionDelta", 0.11)
    let runOcr = readBool(arguments, "runOcr", true)
    let skipOcrIfGated = readBool(arguments, "skipOcrIfGated", true)
    let isLatched = readBool(arguments, "isLatched", false)
    let wakeOcrDelta = readDouble(arguments, "wakeOcrDelta", 0.14)
    let latchedSignature = readDoubleArray(arguments, "latchedSignature")

    let levelParam = (arguments?["recognitionLevel"] as? String)?.lowercased()
    let recognitionLevel: VNRequestTextRecognitionLevel = {
      if levelParam == "accurate" { return .accurate }
      if levelParam == "fast" { return .fast }
      return self.defaultRecognitionLevel
    }()

    let stats = computeYPlaneStats(pixelBuffer: pixelBuffer, cardRect: cardRect)

    // Native frame-to-frame motion delta (skip Vision OCR immediately when moving fast)
    let motionDelta = computeSignatureDelta(prevLumaSignature, stats.lumaSignature)
    if !stats.lumaSignature.isEmpty {
      prevLumaSignature = stats.lumaSignature
    }

    // Native latched idle fast-skip (<1 ms, zero Vision requests while holding a scanned card)
    let latchedIdle: Bool = {
      guard isLatched, let latched = latchedSignature, !latched.isEmpty, !stats.lumaSignature.isEmpty else {
        return false
      }
      return computeSignatureDelta(latched, stats.lumaSignature) < wakeOcrDelta
    }()

    let gatedOut =
      !runOcr ||
      latchedIdle ||
      (skipOcrIfGated && (
        motionDelta > maxMotionDelta ||
        stats.meanLuma < minMeanLuma ||
        stats.sharpness < minSharpness ||
        stats.glareRatio > maxGlareRatio
      ))

    if gatedOut {
      return buildResult(
        titleText: "",
        bottomText: "",
        titleConfidence: 0.0,
        bottomConfidence: 0.0,
        stats: stats,
        ocrSkipped: true,
        startTime: startTime
      )
    }

    // Vision normalized ROI uses bottom-left origin (y = 0 at bottom, y = 1 at top)
    let titleTop = cardRect.origin.y + cardRect.size.height * titleYStart
    let titleHeight = cardRect.size.height * (titleYEnd - titleYStart)
    let titleVisionRoi = CGRect(
      x: clamp(cardRect.origin.x + cardRect.size.width * 0.04, 0.0, 0.98),
      y: clamp(1.0 - (titleTop + titleHeight), 0.0, 0.98),
      width: clamp(cardRect.size.width * 0.92, 0.02, 1.0),
      height: clamp(titleHeight, 0.02, 1.0)
    )

    let bottomTop = cardRect.origin.y + cardRect.size.height * bottomYStart
    let bottomHeight = cardRect.size.height * (bottomYEnd - bottomYStart)
    let bottomVisionRoi = CGRect(
      x: clamp(cardRect.origin.x + cardRect.size.width * 0.03, 0.0, 0.98),
      y: clamp(1.0 - (bottomTop + bottomHeight), 0.0, 0.98),
      width: clamp(cardRect.size.width * 0.94, 0.02, 1.0),
      height: clamp(bottomHeight, 0.02, 1.0)
    )

    let titleReq = makeTextRequest(roi: titleVisionRoi, level: recognitionLevel)
    let bottomReq = makeTextRequest(roi: bottomVisionRoi, level: recognitionLevel)

    let cgOrientation = mapOrientation(frame.orientation)
    let handler = VNImageRequestHandler(
      cvPixelBuffer: pixelBuffer,
      orientation: cgOrientation,
      options: [:]
    )

    do {
      try handler.perform([titleReq, bottomReq])
    } catch {
      return buildResult(
        titleText: "",
        bottomText: "",
        titleConfidence: 0.0,
        bottomConfidence: 0.0,
        stats: stats,
        ocrSkipped: false,
        startTime: startTime
      )
    }

    let titleOut = extractText(from: titleReq)
    let bottomOut = extractText(from: bottomReq)

    return buildResult(
      titleText: titleOut.text,
      bottomText: bottomOut.text,
      titleConfidence: titleOut.confidence,
      bottomConfidence: bottomOut.confidence,
      stats: stats,
      ocrSkipped: false,
      startTime: startTime
    )
  }

  private func makeTextRequest(
    roi: CGRect,
    level: VNRequestTextRecognitionLevel
  ) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = level
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["en-US"]
    request.regionOfInterest = roi
    request.minimumTextHeight = 0.015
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

  private struct YStats {
    let meanLuma: Double
    let sharpness: Double
    let glareRatio: Double
    let lumaSignature: [Double]
  }

  private func computeYPlaneStats(pixelBuffer: CVPixelBuffer, cardRect: CGRect) -> YStats {
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

    let isPlanar = CVPixelBufferIsPlanar(pixelBuffer)
    let width = isPlanar ? CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) : CVPixelBufferGetWidth(pixelBuffer)
    let height = isPlanar ? CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) : CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = isPlanar
      ? CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      : CVPixelBufferGetBytesPerRow(pixelBuffer)

    guard
      width > 8,
      height > 8,
      let baseAddress = isPlanar
        ? CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)
        : CVPixelBufferGetBaseAddress(pixelBuffer)
    else {
      return YStats(meanLuma: 0, sharpness: 0, glareRatio: 0, lumaSignature: [])
    }

    let bytes = baseAddress.assumingMemoryBound(to: UInt8.self)
    let bytesPerPixel = isPlanar ? 1 : 4

    func sampleLuma(_ x: Int, _ y: Int) -> Int {
      let cx = min(max(x, 0), width - 1)
      let cy = min(max(y, 0), height - 1)
      let offset = cy * bytesPerRow + cx * bytesPerPixel
      if isPlanar {
        return Int(bytes[offset])
      }
      // BGRA luma approximation: 0.114*B + 0.587*G + 0.299*R
      let b = Int(bytes[offset])
      let g = Int(bytes[offset + 1])
      let r = Int(bytes[offset + 2])
      return (29 * b + 150 * g + 77 * r) >> 8
    }

    let x0 = min(max(Int(cardRect.origin.x * Double(width)), 0), width - 1)
    let y0 = min(max(Int(cardRect.origin.y * Double(height)), 0), height - 1)
    let roiW = min(max(8, Int(cardRect.size.width * Double(width))), width - x0)
    let roiH = min(max(8, Int(cardRect.size.height * Double(height))), height - y0)

    let gridSize = 8
    var signature: [Double] = []
    signature.reserveCapacity(gridSize * gridSize)

    var totalLuma = 0.0
    var saturated = 0
    var samples = 0

    for gy in 0..<gridSize {
      let cellY0 = y0 + (gy * roiH) / gridSize
      let cellY1 = y0 + ((gy + 1) * roiH) / gridSize
      let stepY = max(1, (cellY1 - cellY0) / 3)

      for gx in 0..<gridSize {
        let cellX0 = x0 + (gx * roiW) / gridSize
        let cellX1 = x0 + ((gx + 1) * roiW) / gridSize
        let stepX = max(1, (cellX1 - cellX0) / 3)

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
            if luma >= 248 { saturated += 1 }
            samples += 1
            px += stepX
          }
          py += stepY
        }

        signature.append(cellCount > 0 ? cellSum / (Double(cellCount) * 255.0) : 0.0)
      }
    }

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
    let glareRatio = samples > 0 ? Double(saturated) / Double(samples) : 0.0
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

  private func mapOrientation(_ orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
    switch orientation {
    case .up: return .up
    case .down: return .down
    case .left: return .left
    case .right: return .right
    case .upMirrored: return .upMirrored
    case .downMirrored: return .downMirrored
    case .leftMirrored: return .leftMirrored
    case .rightMirrored: return .rightMirrored
    @unknown default: return .up
    }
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
    let w = clamp((raw?["width"] as? NSNumber)?.doubleValue ?? defaultW, 0.1, 1.0 - x)
    let h = clamp((raw?["height"] as? NSNumber)?.doubleValue ?? defaultH, 0.1, 1.0 - y)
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

  private func computeSignatureDelta(_ a: [Double]?, _ b: [Double]?) -> Double {
    guard let lhs = a, let rhs = b else {
      return 0.0
    }
    let len = min(lhs.count, rhs.count)
    guard len > 0 else {
      return 0.0
    }
    var sum = 0.0
    for i in 0..<len {
      sum += abs(rhs[i] - lhs[i])
    }
    return sum / Double(len)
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
    ocrSkipped: Bool,
    startTime: CFAbsoluteTime
  ) -> [String: Any] {
    let nativeMs = (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0
    return [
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
  }

  private func emptyResult(startTime: CFAbsoluteTime, ocrSkipped: BooleanLiteralType) -> [String: Any] {
    return buildResult(
      titleText: "",
      bottomText: "",
      titleConfidence: 0.0,
      bottomConfidence: 0.0,
      stats: YStats(meanLuma: 0, sharpness: 0, glareRatio: 0, lumaSignature: []),
      ocrSkipped: ocrSkipped,
      startTime: startTime
    )
  }
}
