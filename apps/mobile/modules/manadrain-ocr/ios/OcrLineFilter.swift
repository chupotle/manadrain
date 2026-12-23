import Foundation
import Vision

// MARK: - OCR Line Filtering & Heuristics

extension ManadrainOcrFrameProcessorPlugin {
  private static let maxCandidateLines = 8
  private static let defaultFallbackConfidence = 0.95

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

  // ---------------------------------------------------------------------------
  // Bounding-Box Line Extraction (mirrors `ocrLineExtractor.ts`)
  // ---------------------------------------------------------------------------

  internal func makeTextRequest(
    level: VNRequestTextRecognitionLevel
  ) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = level
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["en-US"]
    return request
  }

  internal func extractDetectedLines(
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

  internal func hasPlausibleTitleLine(_ candidateLines: [String]) -> Bool {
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

  internal func extractTitleFromLines(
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

  internal func extractTaskACollectorLines(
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

  internal func combineCollectorLines(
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

  internal func mergeCandidateLists(_ primary: [String], _ secondary: [String]) -> [String] {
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
}
