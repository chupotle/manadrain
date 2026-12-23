import CoreGraphics
import CoreVideo
import Foundation

// MARK: - Y-Plane Stats, Signatures & Grayscale Cropping

extension ManadrainOcrFrameProcessorPlugin {
  private static let zScoreMinStd = 2.0
  private static let glareLumaThreshold = 250
  internal static let lowerCollectorOcrRect = CGRect(x: 0.0, y: 0.55, width: 0.85, height: 0.45)

  internal func createInvertedSubCGImage(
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

  internal func computeYPlaneStats(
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
  internal func resolveCollectorRoi(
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

  internal func cropUprightGrayscale(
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

  internal func readDouble(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Double) -> Double {
    return (dict?[key] as? NSNumber)?.doubleValue ?? fallback
  }

  internal func readBool(_ dict: [AnyHashable: Any]?, _ key: String, _ fallback: Bool) -> Bool {
    return (dict?[key] as? NSNumber)?.boolValue ?? fallback
  }

  internal func parseDoubleCsv(_ dict: [AnyHashable: Any]?, _ key: String) -> [Double]? {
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

  internal func readDoubleArray(_ dict: [AnyHashable: Any]?, _ key: String) -> [Double]? {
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

  internal func signaturesDiffer(_ a: [Double]?, _ b: [Double]?) -> Bool {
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

  internal func computeSignatureDelta(_ a: [Double]?, _ b: [Double]?) -> Double {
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

  internal func clamp(_ value: Double, _ minVal: Double, _ maxVal: Double) -> Double {
    return min(max(value, minVal), maxVal)
  }
}
