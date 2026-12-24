/**
 * OCR-aware bounded Levenshtein distance, character trigram similarity,
 * and fuzzy card title candidate ranking.
 *
 * Pure TypeScript with zero native dependencies.
 */

import type { OcrMatchCandidate, OracleCard } from '../types/index.js';
import { normalizeOcrTitle, normalizeTitleForMatch } from './ocrNormalizer.js';

// ---------------------------------------------------------------------------
// 1. OCR-Aware Bounded Levenshtein + Character Trigram Similarity
// ---------------------------------------------------------------------------

/**
 * Symmetric low-cost substitution pairs for common visual OCR confusions.
 * Value is the substitution cost (standard substitution is 1.0).
 */
const OCR_CONFUSION_COSTS: ReadonlyMap<string, number> = new Map<string, number>([
  ['il', 0.25],
  ['li', 0.25],
  ['it', 0.45],
  ['ti', 0.45],
  ['lt', 0.45],
  ['tl', 0.45],
  ['ce', 0.45],
  ['ec', 0.45],
  ['co', 0.45],
  ['oc', 0.45],
  ['eo', 0.5],
  ['oe', 0.5],
  ['oq', 0.4],
  ['qo', 0.4],
  ['uv', 0.45],
  ['vu', 0.45],
  ['hn', 0.5],
  ['nh', 0.5],
  ['nr', 0.5],
  ['rn', 0.5],
  ['mn', 0.5],
  ['nm', 0.5],
  ['fp', 0.5],
  ['pf', 0.5],
  ['ft', 0.5],
  ['tf', 0.5],
  ['vy', 0.5],
  ['yv', 0.5],
  ['sz', 0.45],
  ['zs', 0.45],
  ['bd', 0.5],
  ['db', 0.5],
  ['gq', 0.45],
  ['qg', 0.45],
]);

function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  return OCR_CONFUSION_COSTS.get(a + b) ?? 1;
}

/**
 * Computes bounded OCR-weighted Levenshtein distance between two already-normalized
 * strings using O(n) memory. Returns `maxDist + 1` if distance exceeds `maxDist`.
 */
export function boundedOcrLevenshtein(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n <= maxDist ? n : maxDist + 1;
  if (n === 0) return m <= maxDist ? m : maxDist + 1;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;

  const INF = maxDist + 1;
  let prev = new Float64Array(n + 1);
  let curr = new Float64Array(n + 1);

  for (let j = 0; j <= n; j++) {
    prev[j] = j <= maxDist ? j : INF;
  }

  for (let i = 1; i <= m; i++) {
    curr.fill(INF);
    const jStart = Math.max(1, i - maxDist);
    const jEnd = Math.min(n, i + maxDist);

    if (i <= maxDist) {
      curr[0] = i;
    }

    let rowMin = curr[0]!;
    const chA = a[i - 1]!;

    for (let j = jStart; j <= jEnd; j++) {
      const chB = b[j - 1]!;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + substitutionCost(chA, chB);
      let best = del < ins ? del : ins;
      if (sub < best) best = sub;

      // Also allow single-step Damerau transposition of adjacent characters
      if (i > 1 && j > 1 && chA === b[j - 2] && a[i - 2] === chB) {
        // Not tracking prevPrev to keep O(n) minimal; standard 1-edit sub/del/ins handles most cases.
      }

      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }

    if (rowMin > maxDist) {
      return INF;
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n]! <= maxDist ? prev[n]! : INF;
}

/**
 * Computes character trigram multiset (Dice) similarity in [0, 1] between two
 * normalized strings, padded with leading/trailing spaces so edge tokens contribute.
 */
export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const padA = ` ${a} `;
  const padB = ` ${b} `;

  if (padA.length < 3 || padB.length < 3) {
    return a === b ? 1 : 0;
  }

  const countsA = new Map<string, number>();
  let totalA = 0;
  for (let i = 0; i <= padA.length - 3; i++) {
    const tri = padA.slice(i, i + 3);
    countsA.set(tri, (countsA.get(tri) ?? 0) + 1);
    totalA++;
  }

  let intersection = 0;
  let totalB = 0;
  for (let i = 0; i <= padB.length - 3; i++) {
    const tri = padB.slice(i, i + 3);
    totalB++;
    const available = countsA.get(tri);
    if (available && available > 0) {
      intersection++;
      countsA.set(tri, available - 1);
    }
  }

  return (2 * intersection) / (totalA + totalB);
}

/**
 * Computes blended OCR-tolerant title similarity in `[0, 1]`.
 *
 * Combines bounded OCR-weighted Levenshtein similarity with character trigram
 * Dice similarity. Exact normalized matches always return `1.0`.
 */
export function computeTitleSimilarity(a: string, b: string): number {
  const normA = normalizeOcrTitle(a);
  const normB = normalizeOcrTitle(b);

  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const maxLen = Math.max(normA.length, normB.length);
  const maxDist = Math.max(2, Math.ceil(maxLen * 0.5));
  const dist = boundedOcrLevenshtein(normA, normB, maxDist);
  const levSim = dist > maxDist ? 0 : Math.max(0, 1 - dist / maxLen);
  const triSim = trigramSimilarity(normA, normB);

  // Short titles (<= 5 chars like `Opt`, `Hex`, `Vex`) suffer disproportionate trigram drop on 1 typo
  const levWeight = maxLen <= 5 ? 0.8 : 0.65;
  let blended = levWeight * levSim + (1 - levWeight) * triSim;

  // Distinctive multi-token overlap boost: when OCR corrupts a leading/trailing token next to
  // a frame icon or punctuation (e.g. `"N QUENCH YAI"` for `"It'll Quench Ya!"`), boost the
  // score into 2-frame consensus range (`>= 0.78`, capped `< 0.88` so it never single-frame
  // false-commits) iff a distinctive 5+ char token matches verbatim AND >= 60% of tokens align.
  if (blended >= 0.55 && blended < 0.86) {
    const tokensA = normA.split(' ').filter((t) => t.length > 0);
    const tokensB = normB.split(' ').filter((t) => t.length > 0);
    if (
      tokensA.length >= 2 &&
      tokensB.length >= 2 &&
      Math.abs(tokensA.length - tokensB.length) <= 1
    ) {
      const usedB = new Array<boolean>(tokensB.length).fill(false);
      let hasDistinctiveExact = false;
      let alignedTokens = 0;

      for (const ta of tokensA) {
        let bestIdx = -1;
        let bestSim = 0;
        for (let j = 0; j < tokensB.length; j++) {
          if (usedB[j]) continue;
          const tb = tokensB[j]!;
          if (ta === tb) {
            bestIdx = j;
            bestSim = 1;
            break;
          }
          const tMax = Math.max(ta.length, tb.length);
          const tDist = boundedOcrLevenshtein(ta, tb, 1);
          if (tDist <= 1) {
            const tSim = 1 - tDist / tMax;
            if (tSim > bestSim) {
              bestSim = tSim;
              bestIdx = j;
            }
          }
        }
        if (bestIdx >= 0 && bestSim >= 0.65) {
          usedB[bestIdx] = true;
          alignedTokens += 1;
          if (bestSim === 1 && ta.length >= 5) {
            hasDistinctiveExact = true;
          }
        }
      }

      const maxTokens = Math.max(tokensA.length, tokensB.length);
      if (hasDistinctiveExact && alignedTokens >= 2 && alignedTokens / maxTokens >= 0.6) {
        blended = Math.min(0.86, blended + 0.18);
      }
    }
  }

  return Math.max(0, Math.min(1, Math.round(blended * 10000) / 10000));
}

// ---------------------------------------------------------------------------
// 2. Title Candidate Ranking
// ---------------------------------------------------------------------------

const MATCH_KIND_PRIORITY: Record<OcrMatchCandidate['matchKind'], number> = {
  exact: 3,
  prefix: 2,
  fuzzy: 1,
};

/**
 * Ranks candidate `OracleCard` records against a raw OCR title string.
 *
 * - Exact `nameNorm`, normalized `name`, or normalized `frontName` (DFC/Adventure) -> score `1.0` (`'exact'`)
 * - Fuzzy/prefix matches evaluated against both full name and front face name
 * - Filters out candidates below `minScore` (default `0.78`)
 * - Deterministic sort: `score DESC` -> `matchKind` (`exact` > `prefix` > `fuzzy`) -> `edhrecRank ASC NULLS LAST` -> `name ASC`
 */
export function rankTitleCandidates(
  ocrTitle: string,
  candidates: readonly OracleCard[],
  minScore = 0.78,
): OcrMatchCandidate[] {
  const normQuery = normalizeOcrTitle(ocrTitle);
  if (!normQuery || candidates.length === 0) {
    return [];
  }

  const ranked: OcrMatchCandidate[] = [];

  for (const card of candidates) {
    const dbNorm = card.nameNorm.trim().toLowerCase();
    const fullNorm = normalizeTitleForMatch(card.name);
    const frontNorm = card.frontName ? normalizeTitleForMatch(card.frontName) : '';

    let score = 0;
    let matchKind: OcrMatchCandidate['matchKind'] = 'fuzzy';
    let matchedAlias: string | undefined;

    if (
      normQuery === dbNorm ||
      normQuery === fullNorm ||
      (frontNorm.length > 0 && normQuery === frontNorm)
    ) {
      score = 1;
      matchKind = 'exact';
    } else {
      const fullScore = computeTitleSimilarity(normQuery, fullNorm);
      const frontScore =
        frontNorm && frontNorm !== fullNorm
          ? computeTitleSimilarity(normQuery, frontNorm)
          : 0;
      const dbScore =
        dbNorm && dbNorm !== fullNorm && dbNorm !== frontNorm
          ? computeTitleSimilarity(normQuery, dbNorm)
          : 0;

      score = Math.max(fullScore, frontScore, dbScore);

      if (
        normQuery.length >= 3 &&
        (fullNorm.startsWith(normQuery) ||
          (frontNorm.length > 0 && frontNorm.startsWith(normQuery)))
      ) {
        matchKind = 'prefix';
      }

      if (card.aliasNames && card.aliasNames.length > 0) {
        for (const alias of card.aliasNames) {
          const aliasNorm = normalizeTitleForMatch(alias);
          if (!aliasNorm) continue;

          if (normQuery === aliasNorm) {
            score = 1;
            matchKind = 'exact';
            matchedAlias = alias;
            break;
          }

          const aliasScore = computeTitleSimilarity(normQuery, aliasNorm);
          if (aliasScore > score + 1e-6) {
            score = aliasScore;
            matchedAlias = alias;
            matchKind =
              normQuery.length >= 3 && aliasNorm.startsWith(normQuery) ? 'prefix' : 'fuzzy';
          } else if (
            Math.abs(aliasScore - score) <= 1e-6 &&
            matchKind === 'fuzzy' &&
            normQuery.length >= 3 &&
            aliasNorm.startsWith(normQuery)
          ) {
            matchKind = 'prefix';
            matchedAlias = alias;
          }
        }
      }
    }

    if (score >= minScore) {
      ranked.push({
        oracleId: card.oracleId,
        name: card.name,
        frontName: card.frontName,
        nameNorm: card.nameNorm,
        canonicalScryfallId: card.canonicalScryfallId,
        edhrecRank: card.edhrecRank,
        score,
        matchKind,
        ...(matchedAlias ? { matchedAlias } : {}),
      });
    }
  }

  ranked.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;

    const kindDiff = MATCH_KIND_PRIORITY[b.matchKind] - MATCH_KIND_PRIORITY[a.matchKind];
    if (kindDiff !== 0) return kindDiff;

    const rankA = a.edhrecRank ?? Number.POSITIVE_INFINITY;
    const rankB = b.edhrecRank ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA - rankB;

    return a.name.localeCompare(b.name);
  });

  return ranked;
}
