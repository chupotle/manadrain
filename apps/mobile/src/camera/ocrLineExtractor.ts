/**
 * Pure-TS full-frame OCR bounding-box line extractor.
 *
 * Mirrors the exact native line-selection rules implemented in:
 * - `ManadrainOcrFrameProcessorPlugin.kt` (Android ML Kit `Text.TextBlock` / `Text.Line`)
 * - `ManadrainOcrFrameProcessorPlugin.swift` (iOS Apple Vision `VNRecognizedTextObservation`)
 *
 * Supports centered, off-center, bottom-half, and partially-in-frame cards by:
 * 1. Extracting up to 8 plausible `candidateLines` across the ENTIRE upright frame
 *    sorted top-to-bottom (`top ASC`, `left ASC`) with NO vertical/horizontal clipping,
 *    while filtering out copyright/artist boilerplate, collector strips, pure mana/number
 *    noise, and standalone MTG type lines.
 * 2. Setting `titleText` to the first strong candidate line (`candidateLines[0]`).
 * 3. Combining collector-matching lines from Task B (inverted lower/full frame) and
 *    Task A (full frame) so white-on-black and black-on-white collector strips are
 *    both captured without rules/flavor text polluting `parseCollectorStrip`.
 */

export interface OcrDetectedLine {
  text: string;
  /** Left X coordinate in cropped image pixels (0 = left edge). */
  left: number;
  /** Top Y coordinate in cropped image pixels (0 = top edge). */
  top: number;
  /** Right X coordinate in cropped image pixels. */
  right: number;
  /** Bottom Y coordinate in cropped image pixels. */
  bottom: number;
  /** Optional recognition confidence in [0, 1]. */
  confidence?: number;
}

export interface ExtractedTitleResult {
  titleText: string;
  titleConfidence: number;
  candidateLines: string[];
}

export interface ExtractedCardText {
  titleText: string;
  titleConfidence: number;
  candidateLines: string[];
  collectorLines: string[];
  collectorText: string;
  collectorConfidence: number;
}

export const MAX_CANDIDATE_LINES = 8;

const DEFAULT_FALLBACK_CONFIDENCE = 0.95;

const KNOWN_LANG_PATTERN =
  '(?:EN|JP|JA|DE|FR|IT|ES|SP|PT|KO|KR|RU|CS|CT|ZHS|ZHT|PH)';

const COLLECTOR_SET_LANG_RE = new RegExp(
  `(?:^|[\\s·•\\-|,])([A-Z0-9]{3,5})\\s*[·•\\-|.,:]\\s*${KNOWN_LANG_PATTERN}(?=$|[\\s·•\\-|,])`,
  'i',
);

const COLLECTOR_SPACE_SET_LANG_RE = new RegExp(
  `^[A-Z0-9]{3,4}\\s+${KNOWN_LANG_PATTERN}(?=$|\\s)`,
);

const COLLECTOR_RARITY_NUM_RE =
  /(?:^|[\s·•\-|])([CURMPLSBT])\s+([O0-9]{2,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\s·•\-|])/;

const COLLECTOR_LEADING_RARITY_NUM_RE =
  /^([CURMPLSBT])\s+(\d{1,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\s·•\-|])/;

/** Classic M15 fraction requires 2–4 digit set size so P/T like `1/1`, `2/2`, `4/4` never match. */
const COLLECTOR_FRACTION_RE =
  /(?:^|[\s·•\-|])[O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?\s*\/\s*\d{2,4}(?=$|[\s·•\-|])/;

const COLLECTOR_PADDED_NUM_RE =
  /(?:^|[\s·•\-|])0\d{2,3}[a-zA-Z]{0,2}[★☆*]?(?=$|[\s·•\-|])/;

const STANDALONE_TYPE_LINE_RE =
  /^(?:(?:legendary|basic|snow|token|kindred|tribal|world|ongoing)\s+)*(?:artifact|battle|creature|enchantment|instant|land|planeswalker|sorcery)(?:\s*[—–\-]\s*.*)?$/i;

const PURE_MANA_COST_LINE_RE =
  /^(?:\{[0-9WUBRGXCSPTQE/\s]+\}|[0-9]{1,2}[WUBRGXCO@©®]{0,6}|X[0-9]{0,2}[WUBRGXC]{0,5}|[WUBRGXC]{1,2}|[0-9]+)(?:\s+(?:\{[0-9WUBRGXCSPTQE/\s]+\}|[0-9]{1,2}|[WUBRGXC]{1,3}|[O@©®•●○]))*$/;

const SET_CODE_STOPWORDS = new Set([
  'THE',
  'AND',
  'FOR',
  'NOT',
  'INC',
  'LLC',
  'WIZ',
  'ILL',
  'ART',
  'TM',
  'OF',
  'BY',
  'CO',
  'WOTC',
  'MTG',
  'NEW',
  'ALL',
  'YES',
  'NO',
  'YOU',
  'ARE',
  'WAS',
  'HAS',
  'HAD',
  'CAN',
  'MAY',
  'ITS',
  'ONE',
  'TWO',
  'END',
]);

function countLetters(text: string): number {
  const matches = text.match(/\p{L}/gu);
  return matches ? matches.length : 0;
}

function countAlnum(text: string): number {
  const matches = text.match(/[\p{L}\p{N}]/gu);
  return matches ? matches.length : 0;
}

function isLikelyCopyrightYear(raw: string): boolean {
  if (!/^\d{4}$/.test(raw)) return false;
  const n = Number(raw);
  return n >= 1993 && n <= 2035;
}

function isPlausibleSetCodeToken(token: string): boolean {
  const upper = token.toUpperCase();
  if (upper.length < 3 || upper.length > 5) return false;
  if (!/^[A-Z0-9]+$/.test(upper)) return false;
  if (!/[A-Z]/.test(upper)) return false;
  if (/^0\d+[A-Z]$|^\d{3,4}[A-Z]$/.test(upper)) return false;
  return !SET_CODE_STOPWORDS.has(upper);
}

/**
 * Strips leading/trailing frame artifacts and trailing merged mana-cost tokens
 * from a candidate OCR title line (e.g. `"Slice from the Shadows X"` -> `"Slice from the Shadows"`).
 */
export function cleanCandidateTitleLine(raw: string): string {
  let text = raw
    .trim()
    .replace(/^[\s|[\]_=—–~•·*]+/, '')
    .replace(/[\s|[\]_=—–~•·*]+$/, '')
    .trim();

  if (!text) return '';

  // 1. Trailing brace-formatted mana symbols: `{2}{U}`, `{X}`
  const afterBraces = text.replace(/(?:\s*\{[0-9WUBRGXCSPTQE/\s]+\})+\s*$/i, '').trim();
  if (countLetters(afterBraces) >= 2) {
    text = afterBraces;
  }

  // 2. Trailing circled numerals / icon artifacts
  const afterGlyphs = text
    .replace(
      /[\s|]*[\u2460-\u2473\u24EA\u25CF\u25CB\u25CE\u25C9\u2022\u00A9\u00AE\u2122\u2600-\u26FF\u2700-\u27BF]+(?:\s*[\u2460-\u2473\u24EA\u25CF\u25CB\u25CE\u25C9\u2022\u00A9\u00AE\u2122\u2600-\u26FF\u2700-\u27BF]+)*\s*$/g,
      '',
    )
    .trim();
  if (countLetters(afterGlyphs) >= 2) {
    text = afterGlyphs;
  }

  // 3. Trailing parenthesized mana costs: `(2)(U)`, `(1)`
  const afterParens = text
    .replace(
      /(?:\s*\((?:[0-9]{1,2}|[WUBRGXC]{1,3}|[0-9]\/[WUBRG]|[WUBRG]\/[WUBRG]|[WUBRG]\/P)\))+\s*$/g,
      '',
    )
    .trim();
  if (countLetters(afterParens) >= 2) {
    text = afterParens;
  }

  // 4. Trailing space-separated uppercase mana tokens (`X`, `1BG`, `2UU`, `1RW`, `1R`, `X @`)
  const trailingManaRe =
    /(?:\s{2,}|\s+\|\s*|\s+)(?:(?:[0-9]{1,2}[WUBRGXCO@©®]{0,6}|[WUBRGXC]{1,6}|X[0-9]{0,2}[WUBRGXC]{0,5})(?:\s+(?:[0-9]{1,2}|[WUBRGXC]{1,4}|[O@©®•]))*)\s*$/;

  for (let i = 0; i < 3; i++) {
    const match = trailingManaRe.exec(text);
    if (!match) break;

    const candidatePrefix = text.slice(0, match.index).trim();
    const strippedSegment = match[0].trim();

    if (countLetters(candidatePrefix) < 2) {
      break;
    }

    const lastWord = candidatePrefix.split(/\s+/).pop() ?? '';
    if (/^(?:and|of|the|in|to)$/i.test(lastWord)) {
      break;
    }

    if (strippedSegment === 'O' && !/\s{2,}O\s*$/.test(text)) {
      break;
    }

    text = candidatePrefix;
  }

  return text.trim();
}

/**
 * Returns true if a line looks like a pure MTG mana-cost / icon / P-T fragment
 * (e.g. `"X"`, `"200"`, `"1BG"`, `"2UU"`, `"3/3"`).
 */
export function isPureManaCostLine(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (countLetters(trimmed) < 2) return true;
  return PURE_MANA_COST_LINE_RE.test(trimmed);
}

/**
 * Returns true if a recognized line looks like part of an MTG bottom-left collector strip
 * (e.g. `C 0103`, `MKM · EN`, `R 0184 SOS·EN`, `U 0156 TLE·EN`, `183/249 MKM`).
 */
export function looksLikeCollectorLine(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;

  const setLangMatch = COLLECTOR_SET_LANG_RE.exec(trimmed);
  if (setLangMatch && isPlausibleSetCodeToken(setLangMatch[1]!)) {
    return true;
  }

  if (COLLECTOR_SPACE_SET_LANG_RE.test(trimmed)) {
    const firstTok = trimmed.split(/\s+/)[0] ?? '';
    if (isPlausibleSetCodeToken(firstTok)) {
      return true;
    }
  }

  const rarityNumMatch = COLLECTOR_RARITY_NUM_RE.exec(trimmed);
  if (rarityNumMatch) {
    const num = rarityNumMatch[2]!;
    if (/\d/.test(num) && (!isLikelyCopyrightYear(num) || num.startsWith('0'))) {
      return true;
    }
  }

  const leadingRarityMatch = COLLECTOR_LEADING_RARITY_NUM_RE.exec(trimmed);
  if (leadingRarityMatch) {
    const num = leadingRarityMatch[2]!;
    if (!isLikelyCopyrightYear(num) || num.startsWith('0')) {
      return true;
    }
  }

  if (COLLECTOR_FRACTION_RE.test(trimmed)) {
    return true;
  }

  if (COLLECTOR_PADDED_NUM_RE.test(trimmed)) {
    return true;
  }

  return false;
}

function looksLikeAdjacentSetCodeLine(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || isBoilerplateLine(trimmed)) return false;
  const firstTok = trimmed.split(/[\s·•\-|.,:]+/)[0] ?? '';
  return /^[A-Z0-9]{3,4}$/.test(firstTok) && isPlausibleSetCodeToken(firstTok);
}

function isBoilerplateLine(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (
    lower.includes('wizards of the coast') ||
    lower.includes('illustrated by') ||
    lower.includes('illus.') ||
    lower.includes('™ & ©') ||
    lower.includes('tm & ©') ||
    lower.includes('© 199') ||
    lower.includes('© 20')
  ) {
    return true;
  }
  return false;
}

function isCopyrightOnlyLine(raw: string): boolean {
  return isBoilerplateLine(raw) && !looksLikeCollectorLine(raw);
}

function sortLinesTopThenLeft(lines: readonly OcrDetectedLine[]): OcrDetectedLine[] {
  return lines
    .filter((l) => l.text.trim().length > 0)
    .sort((a, b) => {
      if (a.top !== b.top) return a.top - b.top;
      return a.left - b.left;
    });
}

function resolveLineConfidence(line: OcrDetectedLine): number {
  const c = line.confidence;
  if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
    return Math.max(0, Math.min(1, c));
  }
  return DEFAULT_FALLBACK_CONFIDENCE;
}

/**
 * Extracts ordered plausible title candidate lines across the ENTIRE frame (`top ASC`, `left ASC`)
 * with NO vertical or horizontal cutoff — supporting centered, off-center, bottom-half, and
 * partially-in-frame cards.
 *
 * Returns `titleText` (topmost strong line, preferring `>= 3` chars over 2-char fragments) and
 * up to `MAX_CANDIDATE_LINES` (8) deduplicated `candidateLines`.
 */
export function extractTitleFromLines(
  lines: readonly OcrDetectedLine[],
  imgW: number,
  imgH: number,
  maxCandidates: number = MAX_CANDIDATE_LINES,
): ExtractedTitleResult {
  if (imgW <= 0 || imgH <= 0 || lines.length === 0) {
    return { titleText: '', titleConfidence: 0, candidateLines: [] };
  }

  const sorted = sortLinesTopThenLeft(lines);
  const strongCandidates: Array<{ text: string; confidence: number }> = [];
  const shortCandidates: Array<{ text: string; confidence: number }> = [];
  const seen = new Set<string>();

  for (const line of sorted) {
    const raw = line.text.trim();
    if (!raw) continue;

    // Skip boilerplate, collector strips, and pure mana/number fragments anywhere in frame
    if (isBoilerplateLine(raw) || looksLikeCollectorLine(raw) || isPureManaCostLine(raw)) {
      continue;
    }

    const cleaned = cleanCandidateTitleLine(raw);
    if (!cleaned || countLetters(cleaned) < 2) {
      continue;
    }

    // Skip standalone MTG type lines (`Instant`, `Sorcery`, `Enchantment`, `Creature — ...`)
    if (STANDALONE_TYPE_LINE_RE.test(cleaned)) {
      continue;
    }

    // Skip obvious long rules-text paragraphs (> 56 chars or multi-sentence lines)
    if (cleaned.length > 56 || cleaned.includes('. ')) {
      continue;
    }

    const key = cleaned.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const conf = resolveLineConfidence(line);
    if (cleaned.length >= 3 && countAlnum(cleaned) >= 3) {
      strongCandidates.push({ text: cleaned, confidence: conf });
      if (strongCandidates.length >= maxCandidates) {
        break;
      }
    } else if (shortCandidates.length < 2) {
      shortCandidates.push({ text: cleaned, confidence: conf });
    }
  }

  const ordered =
    strongCandidates.length > 0 ? strongCandidates : shortCandidates;

  if (ordered.length === 0) {
    return { titleText: '', titleConfidence: 0, candidateLines: [] };
  }

  return {
    titleText: ordered[0]!.text,
    titleConfidence: ordered[0]!.confidence,
    candidateLines: ordered.slice(0, maxCandidates).map((c) => c.text),
  };
}

/**
 * Extracts collector lines anywhere in Task A (full upright frame) — no tight bounding-box
 * assumption so off-center or top-shifted cards still contribute their collector lines.
 */
export function extractTaskACollectorLines(
  lines: readonly OcrDetectedLine[],
  imgW: number,
  imgH: number,
): { lines: string[]; confidence: number } {
  if (imgW <= 0 || imgH <= 0 || lines.length === 0) {
    return { lines: [], confidence: 0 };
  }

  const sorted = sortLinesTopThenLeft(lines);
  const selected: string[] = [];
  const seen = new Set<string>();
  let confSum = 0;
  let confCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const line = sorted[i]!;
    const text = line.text.trim();
    if (!text) continue;

    if (looksLikeCollectorLine(text)) {
      const key = text.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        selected.push(text);
        confSum += resolveLineConfidence(line);
        confCount += 1;
      }

      // Include immediately following uppercase set-code line if dot/lang was blurred
      const next = sorted[i + 1];
      if (next && next.top - line.top <= imgH * 0.1) {
        const nextText = next.text.trim();
        const nextKey = nextText.toLowerCase();
        if (
          nextText &&
          !seen.has(nextKey) &&
          !looksLikeCollectorLine(nextText) &&
          looksLikeAdjacentSetCodeLine(nextText)
        ) {
          seen.add(nextKey);
          selected.push(nextText);
          confSum += resolveLineConfidence(next);
          confCount += 1;
        }
      }
    }
  }

  return {
    lines: selected,
    confidence: confCount > 0 ? confSum / confCount : 0,
  };
}

/**
 * Combines Task B (inverted lower/full frame collector crop) lines with Task A collector lines,
 * strongly preferring collector-pattern lines so rules/flavor text never pollutes `parseCollectorStrip`.
 */
export function combineCollectorLines(
  taskBLines: readonly OcrDetectedLine[],
  taskBImgW: number,
  taskBImgH: number,
  taskACollectorLines: readonly string[] = [],
  taskACollectorConfidence = 0,
): { collectorLines: string[]; collectorText: string; collectorConfidence: number } {
  const sortedB = sortLinesTopThenLeft(taskBLines);
  const matched: string[] = [];
  const seen = new Set<string>();
  let confSum = 0;
  let confCount = 0;

  const addLine = (text: string, conf: number) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    matched.push(trimmed);
    confSum += conf;
    confCount += 1;
  };

  for (let i = 0; i < sortedB.length; i++) {
    const line = sortedB[i]!;
    const text = line.text.trim();
    if (!text) continue;

    if (looksLikeCollectorLine(text)) {
      addLine(text, resolveLineConfidence(line));

      // Include immediately adjacent uppercase set-code line right below a collector number
      const next = sortedB[i + 1];
      if (next && (taskBImgH <= 0 || next.top - line.top <= taskBImgH * 0.25)) {
        const nextText = next.text.trim();
        if (
          nextText &&
          !looksLikeCollectorLine(nextText) &&
          looksLikeAdjacentSetCodeLine(nextText)
        ) {
          addLine(nextText, resolveLineConfidence(next));
        }
      }
    }
  }

  // Merge any additional collector-matching lines from Task A
  for (const lineText of taskACollectorLines) {
    addLine(
      lineText,
      taskACollectorConfidence > 0 ? taskACollectorConfidence : DEFAULT_FALLBACK_CONFIDENCE,
    );
  }

  if (matched.length > 0) {
    return {
      collectorLines: matched,
      collectorText: matched.join('\n'),
      collectorConfidence: confCount > 0 ? confSum / confCount : DEFAULT_FALLBACK_CONFIDENCE,
    };
  }

  // Fallback: take up to the bottom-most 2 non-copyright lines from Task B
  const nonCopyrightB = sortedB.filter(
    (l) => !isCopyrightOnlyLine(l.text) && (taskBImgW <= 0 || l.text.trim().length <= 48),
  );
  if (nonCopyrightB.length === 0) {
    return { collectorLines: [], collectorText: '', collectorConfidence: 0 };
  }

  const lowerHalf =
    taskBImgH > 0
      ? nonCopyrightB.filter((l) => l.top >= taskBImgH * 0.45)
      : nonCopyrightB;
  const pool = lowerHalf.length > 0 ? lowerHalf : nonCopyrightB.slice(-1);
  const tail = pool.slice(-2);
  const fallbackLines = tail.map((l) => l.text.trim());
  const avgConf =
    tail.reduce((acc, l) => acc + resolveLineConfidence(l), 0) / tail.length;

  return {
    collectorLines: fallbackLines,
    collectorText: fallbackLines.join('\n'),
    collectorConfidence: avgConf,
  };
}

/**
 * Full-frame line-box extractor combining Task A (full-frame normal polarity) lines
 * and optional Task B (inverted lower-frame collector) lines.
 */
export function extractTitleAndCollectorFromLines(
  lines: readonly OcrDetectedLine[],
  imgW: number,
  imgH: number,
  taskBLines?: readonly OcrDetectedLine[],
  taskBImgW?: number,
  taskBImgH?: number,
): ExtractedCardText {
  const titleRes = extractTitleFromLines(lines, imgW, imgH);
  const taskACollector = extractTaskACollectorLines(lines, imgW, imgH);

  const combined =
    taskBLines && taskBLines.length > 0
      ? combineCollectorLines(
          taskBLines,
          taskBImgW ?? imgW,
          taskBImgH ?? Math.round(imgH * 0.55),
          taskACollector.lines,
          taskACollector.confidence,
        )
      : {
          collectorLines: taskACollector.lines,
          collectorText: taskACollector.lines.join('\n'),
          collectorConfidence: taskACollector.confidence,
        };

  return {
    titleText: titleRes.titleText,
    titleConfidence: titleRes.titleConfidence,
    candidateLines: titleRes.candidateLines,
    collectorLines: combined.collectorLines,
    collectorText: combined.collectorText,
    collectorConfidence: combined.collectorConfidence,
  };
}
