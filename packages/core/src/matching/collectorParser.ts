/**
 * Parser for Magic: The Gathering bottom-left collector strips captured by OCR.
 *
 * Supports:
 * - Post-2023 layouts: `R 0183 MKM · EN`, `M 0042 · DSK · EN`, `R 0183\nMKM · EN`
 * - Classic M15–2022 fraction layouts: `183/249 MKM`, `183/249 C`, `007p/249`, `183/249 R\nMKM · EN`
 * - Promo layouts: `P 0110★ LTR`, `P 0110★ LTR · EN`
 * - Alphanumeric set codes: `2X2`, `40K`, `MH3`, `M21`, `30A`, `PLST`
 */

import type { CardRarity, ParsedCollectorStrip } from '../types/index.js';
import { normalizeCollectorNumber } from './ocrNormalizer.js';

export type ParsedStripRarity = CardRarity | 'promo' | 'land' | 'token';

export interface CollectorStripResult extends ParsedCollectorStrip {
  /** Human-readable rarity mapped from `rarityCode` when present. */
  rarity: ParsedStripRarity | null;
  /** Parser confidence in [0, 1] reflecting structural completeness of the parsed strip. */
  confidence: number;
}

const RARITY_CODE_MAP: Record<string, ParsedStripRarity> = {
  C: 'common',
  U: 'uncommon',
  R: 'rare',
  M: 'mythic',
  S: 'special',
  B: 'bonus',
  P: 'promo',
  L: 'land',
  T: 'token',
};

const KNOWN_LANGUAGE_CODES = new Set([
  'EN',
  'JP',
  'JA',
  'DE',
  'FR',
  'IT',
  'ES',
  'SP',
  'PT',
  'KO',
  'KR',
  'RU',
  'CS',
  'CT',
  'ZHS',
  'ZHT',
  'PH',
]);

/** Common boilerplate/English words that can appear in copyright or artist lines. */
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
  ...KNOWN_LANGUAGE_CODES,
]);

function isPlausibleSetCode(token: string): boolean {
  const upper = token.toUpperCase();
  if (upper.length < 3 || upper.length > 5) return false;
  if (!/^[A-Z0-9]+$/.test(upper)) return false;
  // Must contain at least one letter (reject pure numbers like years `2024`)
  if (!/[A-Z]/.test(upper)) return false;
  // Reject collector numbers like `007P` or `183A` while allowing real set codes like `40K`, `30A`, `10E`
  if (/^0\d+[A-Z]$|^\d{3,4}[A-Z]$/.test(upper)) return false;
  if (SET_CODE_STOPWORDS.has(upper)) return false;
  return true;
}

function fixCollectorOcrDigits(raw: string): string {
  // Fix OCR mistaking leading `O` for `0` in numeric collector numbers like `O183` -> `0183`
  if (/^[O0-9]{2,4}[a-zA-Z]{0,2}[★☆*]?$/.test(raw) && /\d/.test(raw)) {
    return raw.replace(/^O+/g, (zeros) => '0'.repeat(zeros.length));
  }
  return raw;
}

function isLikelyCopyrightYear(numStr: string): boolean {
  if (!/^\d{4}$/.test(numStr)) return false;
  const n = Number(numStr);
  return n >= 1993 && n <= 2035;
}

/**
 * Parses an OCR bottom-strip string from a Magic card into structured
 * set code, collector number, normalized collector number, rarity, language,
 * and parser confidence.
 *
 * Returns `null` if neither a collector number nor a set code can be extracted.
 */
export function parseCollectorStrip(bottomText: string): CollectorStripResult | null {
  if (!bottomText || !bottomText.trim()) {
    return null;
  }

  // Strip copyright boilerplate so years (`2024`) and words (`Wizards`) never pollute parsing
  const cleaned = bottomText
    .replace(/(?:™|tm)?\s*&?\s*©.*$/gim, ' ')
    .replace(/wizards\s+of\s+the\s+coast.*$/gim, ' ')
    .replace(/illustrated\s+by.*$/gim, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return null;
  }

  let setCode: string | null = null;
  let collectorNumber: string | null = null;
  let collectorNorm: string | null = null;
  let rarityCode: string | null = null;
  let language: string | null = null;

  let hasFraction = false;
  let hasPaddedCollector = false;
  let hasDelimitedSetLang = false;

  // -------------------------------------------------------------------------
  // 1. Extract Set Code + Language pair (strongest anchor: `MKM · EN`, `DSK • EN`, `MKM - EN`)
  // -------------------------------------------------------------------------
  const setLangRegex =
    /(?:^|[\s·•\-|,])([A-Z0-9]{3,5})\s*[·•\-|.,:]\s*(EN|JP|JA|DE|FR|IT|ES|SP|PT|KO|KR|RU|CS|CT|ZHS|ZHT|PH)(?=$|[\s·•\-|,])/i;
  const setLangMatch = setLangRegex.exec(cleaned);
  if (setLangMatch) {
    const candidateSet = setLangMatch[1]!.toUpperCase();
    const candidateLang = setLangMatch[2]!.toUpperCase();
    if (isPlausibleSetCode(candidateSet) && KNOWN_LANGUAGE_CODES.has(candidateLang)) {
      setCode = candidateSet.toLowerCase();
      language = candidateLang.toLowerCase();
      hasDelimitedSetLang = true;
    }
  }

  // -------------------------------------------------------------------------
  // 2. Extract Collector Number + Rarity
  // -------------------------------------------------------------------------

  // 2a. Classic M15 fraction format: `183/249`, `007p/249`, `183/249 C`, `110★/281 P`
  const fractionRegex =
    /(?:^|[\s·•\-|])([O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?)\s*\/\s*(\d{1,4})(?:\s+([CURMPLSBT])(?=$|[\s·•\-|]))?/;
  const fractionMatch = fractionRegex.exec(cleaned);

  if (fractionMatch) {
    const rawNum = fixCollectorOcrDigits(fractionMatch[1]!);
    const norm = normalizeCollectorNumber(rawNum);
    if (norm) {
      collectorNumber = rawNum;
      collectorNorm = norm;
      hasFraction = true;
      if (/^0\d/.test(rawNum)) {
        hasPaddedCollector = true;
      }
    }
    if (fractionMatch[3]) {
      rarityCode = fractionMatch[3].toUpperCase();
    }
  }

  // 2b. Post-2023 & Promo format: `R 0183 MKM · EN`, `M 0042 · DSK · EN`, `P 0110★ LTR`,
  //     plus fused OCR kerning like `M0324` (leading `0` avoids colliding with set codes like `M21`).
  if (!collectorNorm) {
    const modernRegex =
      /(?:^|[\s·•\-|])([CURMPLSBT])\s+([O0-9]{1,4}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\s·•\-|])/;
    const fusedModernRegex =
      /(?:^|[\s·•\-|])([CURMPLSBT])([O0]\d{2,3}[a-zA-Z]{0,2}[★☆*]?)(?=$|[\s·•\-|])/;
    const modernMatch = modernRegex.exec(cleaned) ?? fusedModernRegex.exec(cleaned);
    if (modernMatch) {
      const rCode = modernMatch[1]!.toUpperCase();
      const rawNum = fixCollectorOcrDigits(modernMatch[2]!);
      if (/\d/.test(rawNum) && (!isLikelyCopyrightYear(rawNum) || /^0/.test(rawNum))) {
        const norm = normalizeCollectorNumber(rawNum);
        if (norm) {
          rarityCode = rCode;
          collectorNumber = rawNum;
          collectorNorm = norm;
          if (/^0\d{2,}/.test(rawNum)) {
            hasPaddedCollector = true;
          }
        }
      }
    }
  }

  // 2c. Standalone collector number fallback (e.g. `0183 MKM · EN` when rarity letter was occluded,
  //     or `0110★ LTR` without rarity prefix)
  if (!collectorNorm) {
    const standaloneRegex =
      /(?:^|[\s·•\-|])(0\d{2,3}[a-zA-Z]{0,2}[★☆*]?|\d{1,4}(?:[a-zA-Z]{1,2}[★☆*]?|[★☆*]))(?=$|[\s·•\-|])/;
    const standaloneMatch = standaloneRegex.exec(cleaned);
    if (standaloneMatch) {
      const rawNum = fixCollectorOcrDigits(standaloneMatch[1]!);
      if (!isLikelyCopyrightYear(rawNum)) {
        const norm = normalizeCollectorNumber(rawNum);
        if (norm) {
          collectorNumber = rawNum;
          collectorNorm = norm;
          if (/^0\d{2,}/.test(rawNum)) {
            hasPaddedCollector = true;
          }
        }
      }
    }
  }

  // 2d. If we already have a setCode+language pair, also allow a plain 1–4 digit collector number
  if (!collectorNorm && setCode) {
    const plainNumRegex = /(?:^|[\s·•\-|])(\d{1,4})(?=$|[\s·•\-|])/g;
    for (let m = plainNumRegex.exec(cleaned); m !== null; m = plainNumRegex.exec(cleaned)) {
      const rawNum = m[1]!;
      if (isLikelyCopyrightYear(rawNum)) continue;
      const norm = normalizeCollectorNumber(rawNum);
      if (norm) {
        collectorNumber = rawNum;
        collectorNorm = norm;
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Fallback Set Code & Language extraction (when dot separator was absent)
  // -------------------------------------------------------------------------
  if (!setCode) {
    // Tokenize on spaces and common delimiters
    const tokens = cleaned
      .split(/[\s·•\-|,]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      // Skip the collector number token itself
      if (collectorNumber && tok.startsWith(collectorNumber)) continue;
      if (tok.includes('/')) continue;

      // Prefer uppercase 3–4 char tokens matching Scryfall set code shape
      if (/^[A-Z0-9]{3,4}$/.test(tok) && isPlausibleSetCode(tok)) {
        setCode = tok.toLowerCase();

        // Check if next token is a language code (e.g. `MKM EN`)
        const nextTok = tokens[i + 1];
        if (!language && nextTok && KNOWN_LANGUAGE_CODES.has(nextTok.toUpperCase()) && /^[A-Z]{2,3}$/.test(nextTok)) {
          language = nextTok.toLowerCase();
        }
        break;
      }
    }
  }

  // Check for rarity code if not yet found (e.g. `183/249 MKM R` or `R 183/249 MKM`)
  if (!rarityCode && collectorNorm) {
    const leadingRarity = /^([CURMPLSBT])\s+\d/.exec(cleaned);
    if (leadingRarity) {
      rarityCode = leadingRarity[1]!.toUpperCase();
    }
  }

  // Reject if we extracted neither collector number nor set code
  if (!collectorNorm && !setCode) {
    return null;
  }

  // -------------------------------------------------------------------------
  // 4. Compute parser confidence in [0, 1]
  // -------------------------------------------------------------------------
  let confidence = 0;
  if (setCode && collectorNorm) {
    confidence = 0.82;
    if (rarityCode) confidence += 0.07;
    if (language) confidence += hasDelimitedSetLang ? 0.08 : 0.05;
    if (hasFraction || hasPaddedCollector) confidence += 0.03;
  } else if (collectorNorm) {
    confidence = hasFraction ? 0.58 : 0.45;
    if (rarityCode) confidence += 0.08;
    if (language) confidence += 0.05;
  } else if (setCode) {
    confidence = hasDelimitedSetLang ? 0.55 : 0.4;
    if (rarityCode) confidence += 0.05;
  }

  confidence = Math.min(1, Math.round(confidence * 1000) / 1000);

  return {
    setCode,
    collectorNumber,
    collectorNorm,
    language,
    rarityCode,
    rarity: rarityCode ? (RARITY_CODE_MAP[rarityCode] ?? null) : null,
    confidence,
    rawText: bottomText,
  };
}

const SET_CODE_OCR_CONFUSION_PAIRS = new Set([
  '0o', 'o0',
  '1i', 'i1',
  '1l', 'l1',
  '5s', 's5',
  '8b', 'b8',
  '2z', 'z2',
  '6g', 'g6',
  'mn', 'nm',
  'cg', 'gc',
  'uv', 'vu',
  'rk', 'kr',
  'ef', 'fe',
  'co', 'oc',
  'dq', 'qd',
  'od', 'do',
]);

function setCodeOcrDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let dist = 0;
  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i]!;
    const cb = b[i]!;
    if (ca === cb) continue;
    dist += SET_CODE_OCR_CONFUSION_PAIRS.has(ca + cb) ? 0.5 : 1;
    if (dist > 1) return Number.POSITIVE_INFINITY;
  }
  return dist;
}

/**
 * Validates and recovers a noisy OCR `setCode` strictly against the known
 * set codes of a matched oracle card (or all valid catalog set codes).
 *
 * - Exact match in `oracleSetCodes` returns immediately.
 * - Otherwise, if exactly ONE set code in `oracleSetCodes` is within 1 OCR edit
 *   (or uniquely closest via an OCR confusion pair like `MKN` -> `MKM`, `0NE` -> `ONE`),
 *   recovers it deterministically with zero false positives.
 */
export function recoverSetCodeForOracle(
  rawSetCode: string | null | undefined,
  oracleSetCodes: readonly string[],
  allValidSetCodes?: ReadonlySet<string> | null,
): string | null {
  const norm = (rawSetCode ?? '').trim().toLowerCase();
  if (!norm) return null;

  const uniqueOracleSets = Array.from(
    new Set(oracleSetCodes.map((s) => s.trim().toLowerCase()).filter(Boolean)),
  );
  if (uniqueOracleSets.includes(norm)) {
    return norm;
  }

  // If rawSetCode is already a valid catalog set code for another card and doesn't
  // belong to this oracle card, only recover via a strict 0.5-cost OCR confusion pair
  // (e.g. `0ne` -> `one`, `mkn` -> `mkm`).
  const isKnownOtherSet = allValidSetCodes ? allValidSetCodes.has(norm) : false;
  const maxAllowedDist = isKnownOtherSet ? 0.5 : 1.0;

  let bestSet: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let tied = false;

  for (const candidate of uniqueOracleSets) {
    const d = setCodeOcrDistance(norm, candidate);
    if (d <= maxAllowedDist) {
      if (d < bestDist - 1e-6) {
        bestDist = d;
        bestSet = candidate;
        tied = false;
      } else if (Math.abs(d - bestDist) <= 1e-6) {
        tied = true;
      }
    }
  }

  return bestSet && !tied ? bestSet : null;
}
