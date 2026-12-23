import CoreGraphics
import Foundation

// MARK: - Card Bounds Detection

extension ArtHashIndex {
  private static let cardAspectMin = 0.58
  private static let cardAspectMax = 0.86
  private static let landscapeAspectMin = 1.16
  private static let landscapeAspectMax = 1.72
  private static let boundsGridSize = 64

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

  /// Unified `< 0.35 ms` 64x64 card bounds detector:
  /// 1. Tries fast light-background dual-strip chute BFS (`source = "light_bg"`).
  /// 2. Falls back to background-agnostic Sobel/gradient edge-quad detection (`source = "edge_quad"`).
  /// Both accept portrait (`[0.58, 0.86]`) and landscape/sideways (`[1.16, 1.72]`) aspects.
  func detectCardBounds(
    uprightWidth: Int,
    uprightHeight: Int,
    sampleLuma: (Int, Int) -> Int
  ) -> DetectedCardBounds? {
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

    if let lightBg = detectCardBoundsOnLightBgFromGrid(
      grid: grid,
      lrHist: lrHist,
      lrCount: lrCount,
      tbHist: tbHist,
      tbCount: tbCount,
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight
    ) {
      return lightBg
    }

    return detectCardBoundsByEdgesFromGrid(
      grid: grid,
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight
    )
  }

  /// Fast `< 0.25 ms` 64x64 light-background card bounds detector (portrait only for legacy callers).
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

    guard let detected = detectCardBoundsOnLightBgFromGrid(
      grid: grid,
      lrHist: lrHist,
      lrCount: lrCount,
      tbHist: tbHist,
      tbCount: tbCount,
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight
    ), !detected.isLandscape else {
      return nil
    }
    return detected.rect
  }

  private func detectCardBoundsOnLightBgFromGrid(
    grid: [Int],
    lrHist: [Int],
    lrCount: Int,
    tbHist: [Int],
    tbCount: Int,
    uprightWidth: Int,
    uprightHeight: Int
  ) -> DetectedCardBounds? {
    let g = Self.boundsGridSize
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
    let isPortrait = physAspect >= Self.cardAspectMin && physAspect <= Self.cardAspectMax
    let isLandscape = physAspect >= Self.landscapeAspectMin && physAspect <= Self.landscapeAspectMax
    guard isPortrait || isLandscape else { return nil }

    let clampedX = min(max(x, 0.0), 0.9)
    let clampedY = min(max(y, 0.0), 0.9)
    let clampedW = min(max(width, 0.25), 1.0 - clampedX)
    let clampedH = min(max(height, 0.22), 1.0 - clampedY)
    return DetectedCardBounds(
      rect: CGRect(x: clampedX, y: clampedY, width: clampedW, height: clampedH),
      isLandscape: isLandscape,
      source: "light_bg"
    )
  }

  /// Background-agnostic `< 0.35 ms` card edge-quad detector on the 64x64 Y grid.
  func detectCardBoundsByEdges(
    uprightWidth: Int,
    uprightHeight: Int,
    sampleLuma: (Int, Int) -> Int
  ) -> DetectedCardBounds? {
    guard uprightWidth >= 64 && uprightHeight >= 64 else { return nil }
    let g = Self.boundsGridSize
    var grid = [Int](repeating: 0, count: g * g)
    for gy in 0..<g {
      let uy = min(max(Int(((Double(gy) + 0.5) * Double(uprightHeight)) / Double(g)), 0), uprightHeight - 1)
      let rowOffset = gy * g
      for gx in 0..<g {
        let ux = min(max(Int(((Double(gx) + 0.5) * Double(uprightWidth)) / Double(g)), 0), uprightWidth - 1)
        grid[rowOffset + gx] = min(max(sampleLuma(ux, uy), 0), 255)
      }
    }
    return detectCardBoundsByEdgesFromGrid(
      grid: grid,
      uprightWidth: uprightWidth,
      uprightHeight: uprightHeight
    )
  }

  private func detectCardBoundsByEdgesFromGrid(
    grid: [Int],
    uprightWidth: Int,
    uprightHeight: Int
  ) -> DetectedCardBounds? {
    let g = Self.boundsGridSize
    var gxGrad = [Int](repeating: 0, count: g * g)
    var gyGrad = [Int](repeating: 0, count: g * g)
    var colEnergy = [Int](repeating: 0, count: g)
    var rowEnergy = [Int](repeating: 0, count: g)

    var totalGradSum: Int64 = 0
    var totalGradCount = 0

    for y in 1..<(g - 1) {
      let rowOff = y * g
      for x in 1..<(g - 1) {
        let idx = rowOff + x
        let hx = abs(grid[idx + 1] - grid[idx - 1])
        let vy = abs(grid[idx + g] - grid[idx - g])
        gxGrad[idx] = hx
        gyGrad[idx] = vy
        if y >= 4 && y < g - 4 && x >= 4 && x < g - 4 {
          totalGradSum += Int64(hx + vy)
          totalGradCount += 2
        }
        if y >= 6 && y < g - 6 {
          colEnergy[x] += hx
        }
        if x >= 6 && x < g - 6 {
          rowEnergy[y] += vy
        }
      }
    }

    let noiseFloor = totalGradCount > 0 ? Double(totalGradSum) / Double(totalGradCount) : 0.0

    func topKIndices(_ energy: [Int], start: Int, endInclusive: Int, k: Int) -> [Int] {
      var bestIdx = [Int](repeating: -1, count: k)
      var bestVal = [Int](repeating: -1, count: k)
      for i in start...endInclusive {
        let v = energy[i]
        if v <= 0 { continue }
        var pos = -1
        for j in 0..<k {
          if v > bestVal[j] {
            pos = j
            break
          }
        }
        if pos >= 0 {
          if k - 1 > pos {
            for j in stride(from: k - 1, through: pos + 1, by: -1) {
              bestVal[j] = bestVal[j - 1]
              bestIdx[j] = bestIdx[j - 1]
            }
          }
          bestVal[pos] = v
          bestIdx[pos] = i
        }
      }
      return bestIdx
    }

    let leftCandidates = topKIndices(colEnergy, start: 2, endInclusive: 28, k: 5)
    let rightCandidates = topKIndices(colEnergy, start: 35, endInclusive: g - 3, k: 5)
    let topCandidates = topKIndices(rowEnergy, start: 2, endInclusive: 28, k: 5)
    let bottomCandidates = topKIndices(rowEnergy, start: 35, endInclusive: g - 3, k: 5)

    let minSideThreshold = max(14.0, noiseFloor * 1.35)
    let minMeanThreshold = max(20.0, noiseFloor * 1.65)

    var bestScore = -1.0
    var bestL = -1
    var bestR = -1
    var bestT = -1
    var bestB = -1
    var bestIsLandscape = false

    for l in leftCandidates where l >= 0 {
      for r in rightCandidates where r >= 0 {
        let wCells = r - l
        if wCells < 16 || wCells > g - 4 { continue }
        let normW = Double(wCells) / Double(g)
        for t in topCandidates where t >= 0 {
          for b in bottomCandidates where b >= 0 {
            let hCells = b - t
            if hCells < 14 || hCells > g - 4 { continue }
            let normH = Double(hCells) / Double(g)
            let physAspect =
              (normW * Double(uprightWidth)) / max(1.0, normH * Double(uprightHeight))
            let isPortrait = physAspect >= Self.cardAspectMin && physAspect <= Self.cardAspectMax
            let isLandscape = physAspect >= Self.landscapeAspectMin && physAspect <= Self.landscapeAspectMax
            if !isPortrait && !isLandscape { continue }

            var leftSum = 0
            var rightSum = 0
            for y in t...b {
              let rowOff = y * g
              leftSum += gxGrad[rowOff + l]
              rightSum += gxGrad[rowOff + r]
            }
            let leftMean = Double(leftSum) / Double(hCells + 1)
            let rightMean = Double(rightSum) / Double(hCells + 1)

            var topSum = 0
            var bottomSum = 0
            let topOff = t * g
            let botOff = b * g
            for x in l...r {
              topSum += gyGrad[topOff + x]
              bottomSum += gyGrad[botOff + x]
            }
            let topMean = Double(topSum) / Double(wCells + 1)
            let bottomMean = Double(bottomSum) / Double(wCells + 1)

            let minSide = min(min(leftMean, rightMean), min(topMean, bottomMean))
            if minSide < minSideThreshold { continue }
            let perimMean = (leftMean + rightMean + topMean + bottomMean) * 0.25
            if perimMean < minMeanThreshold { continue }

            let cx = Double(l + r) * 0.5 / Double(g)
            let cy = Double(t + b) * 0.5 / Double(g)
            let centerDist = abs(cx - 0.5) + abs(cy - 0.5)
            let targetAspect = isLandscape ? 1.40 : 0.714
            let aspectErr = abs(physAspect - targetAspect) / targetAspect
            let score = (perimMean * 0.65 + minSide * 0.35) * (1.0 - centerDist * 0.25) * (1.0 - aspectErr * 0.2)

            if score > bestScore {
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

    guard bestScore > 0.0, bestL >= 0, bestR > bestL, bestT >= 0, bestB > bestT else {
      return nil
    }

    let x = min(max(Double(bestL) / Double(g), 0.0), 0.9)
    let y = min(max(Double(bestT) / Double(g), 0.0), 0.9)
    let width = min(max(Double(bestR - bestL) / Double(g), 0.25), 1.0 - x)
    let height = min(max(Double(bestB - bestT) / Double(g), 0.22), 1.0 - y)
    return DetectedCardBounds(
      rect: CGRect(x: x, y: y, width: width, height: height),
      isLandscape: bestIsLandscape,
      source: "edge_quad"
    )
  }
}
