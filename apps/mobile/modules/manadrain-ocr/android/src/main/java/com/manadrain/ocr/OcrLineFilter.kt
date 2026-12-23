package com.manadrain.ocr

import com.google.android.gms.tasks.Task
import com.google.mlkit.vision.text.Text
import kotlin.math.abs

internal data class DetectedLine(
  val text: String,
  val left: Double,
  val top: Double,
  val right: Double,
  val bottom: Double,
  val confidence: Double
)

internal data class ExtractedTitle(
  val titleText: String,
  val titleConfidence: Double,
  val candidateLines: List<String>
)

internal data class ExtractedCollector(
  val lines: List<String>,
  val text: String,
  val confidence: Double
)

/**
 * Pure OCR text-line extraction, cleaning, and title/collector-strip heuristics.
 * Mirrors `apps/mobile/src/camera/ocrLineExtractor.ts`.
 */
internal object OcrLineFilter {
  private const val MAX_CANDIDATE_LINES = 8
  private const val DEFAULT_FALLBACK_CONFIDENCE = 0.95

    private val KNOWN_LANG_PATTERN =
      "(?:EN|JP|JA|DE|FR|IT|ES|SP|PT|KO|KR|RU|CS|CT|ZHS|ZHT|PH)"

    private val COLLECTOR_SET_LANG_RE = Regex(
      "(?:^|[\\s·•\\-|,])([A-Z0-9]{3,5})\\s*[·•\\-|.,:]\\s*$KNOWN_LANG_PATTERN(?=$|[\\s·•\\-|,])",
      RegexOption.IGNORE_CASE
    )
    private val COLLECTOR_SPACE_SET_LANG_RE = Regex(
      "^[A-Z0-9]{3,4}\\s+$KNOWN_LANG_PATTERN(?=$|\\s)"
    )
    private val COLLECTOR_RARITY_NUM_RE = Regex(
      "(?:^|[\\s·•\\-|])([CURMPLSBT])\\s+([O0-9]{2,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_FUSED_RARITY_NUM_RE = Regex(
      "(?:^|[\\s·•\\-|])([CURMPLSBT])([O0]\\d{2,3}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_LEADING_RARITY_NUM_RE = Regex(
      "^([CURMPLSBT])\\s+(\\d{1,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_FRACTION_RE = Regex(
      "(?:^|[\\s·•\\-|])[O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?\\s*/\\s*\\d{2,4}(?=$|[\\s·•\\-|])"
    )
    private val COLLECTOR_PADDED_NUM_RE = Regex(
      "(?:^|[\\s·•\\-|])0\\d{2,3}[a-zA-Z]{0,2}[★☆*]?(?=$|[\\s·•\\-|])"
    )
    private val STANDALONE_TYPE_LINE_RE = Regex(
      "^(?:(?:legendary|basic|snow|token|kindred|tribal|world|ongoing)\\s+)*(?:artifact|battle|creature|enchantment|instant|land|planeswalker|sorcery)(?:\\s*[—–\\-]\\s*.*)?$",
      RegexOption.IGNORE_CASE
    )
    private val PURE_MANA_COST_LINE_RE = Regex(
      "^(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}[WUBRGXCO@©®]{0,6}|X[0-9]{0,2}[WUBRGXC]{0,5}|[WUBRGXC]{1,2}|[0-9]+)(?:\\s+(?:\\{[0-9WUBRGXCSPTQE/\\s]+\\}|[0-9]{1,2}|[WUBRGXC]{1,3}|[O@©®•●○]))*$"
    )
    private val LEADING_FRAME_JUNK_RE = Regex("^[\\s|\\[\\]_=—–~•·*]+")
    private val TRAILING_FRAME_JUNK_RE = Regex("[\\s|\\[\\]_=—–~•·*]+$")
    private val TRAILING_BRACES_RE = Regex("(?:\\s*\\{[0-9WUBRGXCSPTQE/\\s]+\\})+\\s*$", RegexOption.IGNORE_CASE)
    private val TRAILING_GLYPHS_RE = Regex(
      "[\\s|]*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+(?:\\s*[\\u2460-\\u2473\\u24EA\\u25CF\\u25CB\\u25CE\\u25C9\\u2022\\u00A9\\u00AE\\u2122\\u2600-\\u26FF\\u2700-\\u27BF]+)*\\s*$"
    )
    private val TRAILING_PARENS_RE = Regex(
      "(?:\\s*\\((?:[0-9]{1,2}|[WUBRGXC]{1,3}|[0-9]/[WUBRG]|[WUBRG]/[WUBRG]|[WUBRG]/P)\\))+\\s*$"
    )
    private val TRAILING_MANA_RE = Regex(
      "(?:\\s{2,}|\\s+\\|\\s*|\\s+)(?:(?:[0-9]{1,2}[WUBRGXCO@©®]{0,6}|[WUBRGXC]{1,6}|X[0-9]{0,2}[WUBRGXC]{0,5})(?:\\s+(?:[0-9]{1,2}|[WUBRGXC]{1,4}|[O@©®•]))*)\\s*$"
    )
    private val TRAILING_WORD_GUARD_RE = Regex("^(?:and|of|the|in|to)$", RegexOption.IGNORE_CASE)
    private val MULTI_SPACE_O_RE = Regex("\\s{2,}O\\s*$")
    private val SET_CODE_TOKEN_RE = Regex("^[A-Z0-9]{3,5}$")
    private val SET_CODE_ADJACENT_RE = Regex("^[A-Z0-9]{3,4}$")
    private val COLLECTOR_NUM_SHAPE_RE = Regex("^0\\d+[A-Z]$|^\\d{3,4}[A-Z]$")
    private val FOUR_DIGIT_RE = Regex("^\\d{4}$")

    private val SET_CODE_STOPWORDS = setOf(
      "THE", "AND", "FOR", "NOT", "INC", "LLC", "WIZ", "ILL", "ART", "TM",
      "OF", "BY", "CO", "WOTC", "MTG", "NEW", "ALL", "YES", "NO", "YOU",
      "ARE", "WAS", "HAS", "HAD", "CAN", "MAY", "ITS", "ONE", "TWO", "END"
    )

  // ---------------------------------------------------------------------------
  // Bounding-Box Line Extraction (mirrors `ocrLineExtractor.ts`)
  // ---------------------------------------------------------------------------

  fun extractDetectedLines(task: Task<Text>?, imgW: Int, imgH: Int): List<DetectedLine> {
    if (task == null || !task.isSuccessful) {
      return emptyList()
    }
    return try {
      val result = task.result ?: return emptyList()
      val out = ArrayList<DetectedLine>()
      for (block in result.textBlocks) {
        val blockBox = block.boundingBox
        for (line in block.lines) {
          val text = line.text.trim()
          if (text.isEmpty()) continue
          val box = line.boundingBox ?: blockBox
          val left = (box?.left ?: 0).toDouble()
          val top = (box?.top ?: 0).toDouble()
          val right = (box?.right ?: imgW).toDouble()
          val bottom = (box?.bottom ?: imgH).toDouble()
          val rawConf = line.confidence
          val conf = if (rawConf > 0f) rawConf.toDouble().coerceIn(0.0, 1.0) else DEFAULT_FALLBACK_CONFIDENCE
          out.add(DetectedLine(text, left, top, right, bottom, conf))
        }
      }
      out
    } catch (_: Throwable) {
      emptyList()
    }
  }

  private fun sortLinesTopThenLeft(lines: List<DetectedLine>): List<DetectedLine> {
    return lines
      .filter { it.text.isNotBlank() }
      .sortedWith(compareBy<DetectedLine>({ it.top }, { it.left }))
  }

  private fun countLetters(text: String): Int {
    var count = 0
    for (ch in text) {
      if (ch.isLetter()) count += 1
    }
    return count
  }

  private fun countAsciiLetters(text: String): Int {
    var count = 0
    for (ch in text) {
      if ((ch in 'A'..'Z') || (ch in 'a'..'z')) count += 1
    }
    return count
  }

  fun hasPlausibleTitleLine(candidateLines: List<String>): Boolean {
    return candidateLines.any { countAsciiLetters(it) >= 3 }
  }

  private fun countAlnum(text: String): Int {
    var count = 0
    for (ch in text) {
      if (ch.isLetterOrDigit()) count += 1
    }
    return count
  }

  private fun isLikelyCopyrightYear(raw: String): Boolean {
    if (!FOUR_DIGIT_RE.matches(raw)) return false
    val n = raw.toIntOrNull() ?: return false
    return n in 1993..2035
  }

  private fun isPlausibleSetCodeToken(token: String): Boolean {
    val upper = token.uppercase()
    if (upper.length !in 3..5) return false
    if (!SET_CODE_TOKEN_RE.matches(upper)) return false
    if (!upper.any { it in 'A'..'Z' }) return false
    if (COLLECTOR_NUM_SHAPE_RE.matches(upper)) return false
    return !SET_CODE_STOPWORDS.contains(upper)
  }

  private fun cleanCandidateTitleLine(raw: String): String {
    var text = raw.trim()
      .replace(LEADING_FRAME_JUNK_RE, "")
      .replace(TRAILING_FRAME_JUNK_RE, "")
      .trim()
    if (text.isEmpty()) return ""

    val afterBraces = text.replace(TRAILING_BRACES_RE, "").trim()
    if (countLetters(afterBraces) >= 2) {
      text = afterBraces
    }

    val afterGlyphs = text.replace(TRAILING_GLYPHS_RE, "").trim()
    if (countLetters(afterGlyphs) >= 2) {
      text = afterGlyphs
    }

    val afterParens = text.replace(TRAILING_PARENS_RE, "").trim()
    if (countLetters(afterParens) >= 2) {
      text = afterParens
    }

    for (i in 0 until 3) {
      val match = TRAILING_MANA_RE.find(text) ?: break
      val candidatePrefix = text.substring(0, match.range.first).trim()
      val strippedSegment = match.value.trim()

      if (countLetters(candidatePrefix) < 2) break

      val lastWord = candidatePrefix.split(Regex("\\s+")).lastOrNull() ?: ""
      if (TRAILING_WORD_GUARD_RE.matches(lastWord)) break

      if (strippedSegment == "O" && !MULTI_SPACE_O_RE.containsMatchIn(text)) break

      text = candidatePrefix
    }

    return text.trim()
  }

  private fun isPureManaCostLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return true
    if (countLetters(trimmed) < 2) return true
    return PURE_MANA_COST_LINE_RE.matches(trimmed)
  }

  private fun looksLikeCollectorLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return false

    val setLangMatch = COLLECTOR_SET_LANG_RE.find(trimmed)
    if (setLangMatch != null && isPlausibleSetCodeToken(setLangMatch.groupValues[1])) {
      return true
    }

    if (COLLECTOR_SPACE_SET_LANG_RE.containsMatchIn(trimmed)) {
      val firstTok = trimmed.split(Regex("\\s+")).firstOrNull() ?: ""
      if (isPlausibleSetCodeToken(firstTok)) {
        return true
      }
    }

    val rarityNumMatch = COLLECTOR_RARITY_NUM_RE.find(trimmed) ?: COLLECTOR_FUSED_RARITY_NUM_RE.find(trimmed)
    if (rarityNumMatch != null) {
      val num = rarityNumMatch.groupValues[2]
      if (num.any { it.isDigit() } && (!isLikelyCopyrightYear(num) || num.startsWith("0"))) {
        return true
      }
    }

    val leadingRarityMatch = COLLECTOR_LEADING_RARITY_NUM_RE.find(trimmed)
    if (leadingRarityMatch != null) {
      val num = leadingRarityMatch.groupValues[2]
      if (!isLikelyCopyrightYear(num) || num.startsWith("0")) {
        return true
      }
    }

    if (COLLECTOR_FRACTION_RE.containsMatchIn(trimmed)) {
      return true
    }

    if (COLLECTOR_PADDED_NUM_RE.containsMatchIn(trimmed)) {
      return true
    }

    return false
  }

  private fun isBoilerplateLine(raw: String): Boolean {
    val lower = raw.lowercase()
    return lower.contains("wizards of the coast") ||
      lower.contains("illustrated by") ||
      lower.contains("illus.") ||
      lower.contains("™ & ©") ||
      lower.contains("tm & ©") ||
      lower.contains("© 199") ||
      lower.contains("© 20")
  }

  private fun isCopyrightOnlyLine(raw: String): Boolean {
    return isBoilerplateLine(raw) && !looksLikeCollectorLine(raw)
  }

  private fun looksLikeAdjacentSetCodeLine(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || isBoilerplateLine(trimmed)) return false
    val firstTok = trimmed.split(Regex("[\\s·•\\-|.,:]+")).firstOrNull() ?: ""
    return SET_CODE_ADJACENT_RE.matches(firstTok) && isPlausibleSetCodeToken(firstTok)
  }

  fun extractTitleFromLines(
    lines: List<DetectedLine>,
    imgW: Int,
    imgH: Int
  ): ExtractedTitle {
    if (imgW <= 0 || imgH <= 0 || lines.isEmpty()) {
      return ExtractedTitle("", 0.0, emptyList())
    }

    val sorted = sortLinesTopThenLeft(lines)
    val strong = ArrayList<Pair<String, Double>>(MAX_CANDIDATE_LINES)
    val short = ArrayList<Pair<String, Double>>(2)
    val seen = HashSet<String>()

    for (line in sorted) {
      val raw = line.text.trim()
      if (raw.isEmpty()) continue
      if (isBoilerplateLine(raw) || looksLikeCollectorLine(raw) || isPureManaCostLine(raw)) {
        continue
      }

      val cleaned = cleanCandidateTitleLine(raw)
      if (cleaned.isEmpty() || countLetters(cleaned) < 2) continue
      if (STANDALONE_TYPE_LINE_RE.matches(cleaned)) continue
      if (cleaned.length > 56 || cleaned.contains(". ")) continue

      val key = cleaned.lowercase()
      if (!seen.add(key)) continue

      if (cleaned.length >= 3 && countAlnum(cleaned) >= 3) {
        strong.add(Pair(cleaned, line.confidence))
        if (strong.size >= MAX_CANDIDATE_LINES) break
      } else if (short.size < 2) {
        short.add(Pair(cleaned, line.confidence))
      }
    }

    val ordered = if (strong.isNotEmpty()) strong else short
    if (ordered.isEmpty()) {
      return ExtractedTitle("", 0.0, emptyList())
    }

    return ExtractedTitle(
      titleText = ordered[0].first,
      titleConfidence = ordered[0].second,
      candidateLines = ordered.take(MAX_CANDIDATE_LINES).map { it.first }
    )
  }

  fun extractTaskACollectorLines(
    lines: List<DetectedLine>,
    imgW: Int,
    imgH: Int
  ): ExtractedCollector {
    if (imgW <= 0 || imgH <= 0 || lines.isEmpty()) {
      return ExtractedCollector(emptyList(), "", 0.0)
    }

    val sorted = sortLinesTopThenLeft(lines)
    val selected = ArrayList<String>()
    val seen = HashSet<String>()
    var confSum = 0.0
    var confCount = 0

    for (i in sorted.indices) {
      val line = sorted[i]
      val text = line.text.trim()
      if (text.isEmpty()) continue

      if (looksLikeCollectorLine(text)) {
        if (seen.add(text.lowercase())) {
          selected.add(text)
          confSum += line.confidence
          confCount += 1
        }
        val next = sorted.getOrNull(i + 1)
        if (next != null && (next.top - line.top) <= imgH * 0.10) {
          val nextText = next.text.trim()
          if (
            nextText.isNotEmpty() &&
            !looksLikeCollectorLine(nextText) &&
            looksLikeAdjacentSetCodeLine(nextText) &&
            seen.add(nextText.lowercase())
          ) {
            selected.add(nextText)
            confSum += next.confidence
            confCount += 1
          }
        }
      }
    }

    val avgConf = if (confCount > 0) confSum / confCount else 0.0
    return ExtractedCollector(selected, selected.joinToString("\n"), avgConf)
  }

  fun combineCollectorLines(
    taskBLines: List<DetectedLine>,
    taskBImgW: Int,
    taskBImgH: Int,
    taskACollectorLines: List<String>,
    taskACollectorConfidence: Double
  ): ExtractedCollector {
    val sortedB = sortLinesTopThenLeft(taskBLines)
    val matched = ArrayList<String>()
    val seen = HashSet<String>()
    var confSum = 0.0
    var confCount = 0

    fun addLine(text: String, conf: Double) {
      val trimmed = text.trim()
      if (trimmed.isEmpty()) return
      if (!seen.add(trimmed.lowercase())) return
      matched.add(trimmed)
      confSum += conf
      confCount += 1
    }

    for (i in sortedB.indices) {
      val line = sortedB[i]
      val text = line.text.trim()
      if (text.isEmpty()) continue

      if (looksLikeCollectorLine(text)) {
        addLine(text, line.confidence)
        val next = sortedB.getOrNull(i + 1)
        if (next != null && (taskBImgH <= 0 || (next.top - line.top) <= taskBImgH * 0.25)) {
          val nextText = next.text.trim()
          if (
            nextText.isNotEmpty() &&
            !looksLikeCollectorLine(nextText) &&
            looksLikeAdjacentSetCodeLine(nextText)
          ) {
            addLine(nextText, next.confidence)
          }
        }
      }
    }

    val taskAConf = if (taskACollectorConfidence > 0.0) taskACollectorConfidence else DEFAULT_FALLBACK_CONFIDENCE
    for (lineText in taskACollectorLines) {
      addLine(lineText, taskAConf)
    }

    if (matched.isNotEmpty()) {
      val avgConf = if (confCount > 0) confSum / confCount else DEFAULT_FALLBACK_CONFIDENCE
      return ExtractedCollector(matched, matched.joinToString("\n"), avgConf)
    }

    val nonCopyrightB = sortedB.filter {
      !isCopyrightOnlyLine(it.text) && (taskBImgW <= 0 || it.text.trim().length <= 48)
    }
    if (nonCopyrightB.isEmpty()) {
      return ExtractedCollector(emptyList(), "", 0.0)
    }

    val lowerHalf = if (taskBImgH > 0) {
      nonCopyrightB.filter { it.top >= taskBImgH * 0.45 }
    } else {
      nonCopyrightB
    }
    val pool = if (lowerHalf.isNotEmpty()) lowerHalf else nonCopyrightB.takeLast(1)
    val tail = pool.takeLast(2)
    val fallbackLines = tail.map { it.text.trim() }
    val avgConf = tail.sumOf { it.confidence } / tail.size.toDouble()
    return ExtractedCollector(fallbackLines, fallbackLines.joinToString("\n"), avgConf)
  }

  fun mergeCandidateLists(primary: List<String>, secondary: List<String>): List<String> {
    val merged = ArrayList<String>(MAX_CANDIDATE_LINES)
    val seen = HashSet<String>()
    for (item in primary) {
      if (merged.size >= MAX_CANDIDATE_LINES) break
      if (seen.add(item.lowercase())) merged.add(item)
    }
    for (item in secondary) {
      if (merged.size >= MAX_CANDIDATE_LINES) break
      if (seen.add(item.lowercase())) merged.add(item)
    }
    return merged
  }
}
