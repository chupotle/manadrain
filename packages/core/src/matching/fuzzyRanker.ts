/**
 * Fuzzy title ranking, multi-frame temporal voting (foil/glare mitigation),
 * and printing disambiguation / Set Lock selection.
 *
 * Pure TypeScript with zero native dependencies.
 */

import type {
  OcrFrameInput,
  OcrMatchCandidate,
  OracleCard,
  Printing,
  ResolvedScanMatch,
} from '../types/index.js';
import { type CollectorStripResult, parseCollectorStrip } from './collectorParser.js';
import {
  normalizeCollectorNumber,
  normalizeOcrTitle,
  normalizeTitleForMatch,
} from './ocrNormalizer.js';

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

// ---------------------------------------------------------------------------
// 3. Multi-Frame Temporal Voter (Foil & Glare Mitigation)
// ---------------------------------------------------------------------------

export interface MultiFrameVoterOptions {
  /** Quick Mode commits immediately on frame 1 when confidence >= fastCommitThreshold and collector matches or title is exact/clear-margin. Default: true. */
  quickMode?: boolean;
  /** Minimum confidence for frame-1 fast commit in Quick Mode. Default: 0.92. */
  fastCommitThreshold?: number;
  /** Minimum score margin over #2 candidate for non-exact title-only frame-1 fast commit. Default: 0.12. */
  fastCommitMargin?: number;
  /** Maximum frames to aggregate in one voting window. Default: 3. */
  maxFrames?: number;
  /** Maximum elapsed voting window in milliseconds. Default: 250. */
  windowMs?: number;
  /** Minimum title similarity score to accept a frame candidate. Default: 0.78. */
  minScore?: number;
  /** Minimum agreeing frame votes for early consensus commit. Default: 2. */
  consensusVotes?: number;
}

export interface MultiFrameVoteDecision {
  status: 'pending' | 'committed' | 'rejected';
  reason:
    | 'fast_commit'
    | 'consensus'
    | 'window_timeout'
    | 'max_frames'
    | 'awaiting_frames'
    | 'no_match';
  framesSeen: number;
  winner: OcrMatchCandidate | null;
  parsedCollector: CollectorStripResult | null;
  confidence: number;
  voteCount: number;
}

interface InternalFrameRecord {
  timestampMs: number;
  topCandidate: OcrMatchCandidate | null;
  effectiveConfidence: number;
  parsedCollector: CollectorStripResult | null;
}

/**
 * Aggregates 1–3 OCR frame reads over ~250ms to mitigate foil glare and sleeve reflections.
 *
 * - In Quick Mode, immediately commits frame 1 if effective title confidence `>= 0.92`
 *   AND either a valid collector strip (`setCode` + `collectorNorm` or high-confidence strip)
 *   is parsed, OR the title is an exact full-name match (`len >= 4`, `conf >= 0.90`), OR
 *   the top candidate has `score >= 0.92` with a clear margin (`>= 0.12`) over candidate #2.
 * - Otherwise collects up to `maxFrames` (default 3) frames or until `windowMs` (default 250ms),
 *   committing once consensus (`consensusVotes` matching `oracleId`) is reached or choosing
 *   the highest-weighted candidate when the window closes.
 */
export class MultiFrameVoter {
  private readonly quickMode: boolean;
  private readonly fastCommitThreshold: number;
  private readonly fastCommitMargin: number;
  private readonly maxFrames: number;
  private windowMs: number;
  private readonly baseWindowMs: number;
  private readonly minScore: number;
  private readonly consensusVotes: number;

  private frames: InternalFrameRecord[] = [];
  private firstTimestampMs: number | null = null;
  private emaOcrDurationMs: number | null = null;

  constructor(options: MultiFrameVoterOptions = {}) {
    this.quickMode = options.quickMode ?? true;
    this.fastCommitThreshold = options.fastCommitThreshold ?? 0.92;
    this.fastCommitMargin = options.fastCommitMargin ?? 0.12;
    this.maxFrames = Math.max(1, options.maxFrames ?? 3);
    this.baseWindowMs = Math.max(1, options.windowMs ?? 250);
    this.windowMs = this.baseWindowMs;
    this.minScore = options.minScore ?? 0.78;
    this.consensusVotes = Math.max(1, Math.min(options.consensusVotes ?? 2, this.maxFrames));
  }

  /**
   * Adapts the voting window from observed native OCR pass latency so slower
   * devices (120–250 ms OCR) still receive >= 2 frames before timeout.
   */
  observeOcrDurationMs(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    this.emaOcrDurationMs =
      this.emaOcrDurationMs === null
        ? durationMs
        : this.emaOcrDurationMs * 0.7 + durationMs * 0.3;
    this.windowMs = Math.max(
      this.baseWindowMs,
      Math.min(900, Math.round(this.emaOcrDurationMs * 2.4)),
    );
  }

  /** Current effective voting window in milliseconds. */
  get effectiveWindowMs(): number {
    return this.windowMs;
  }

  /** Resets voter state for the next card scan. */
  reset(): void {
    this.frames = [];
    this.firstTimestampMs = null;
  }

  /** Number of frames currently buffered in the active window. */
  get frameCount(): number {
    return this.frames.length;
  }

  /**
   * Feeds a new OCR frame and candidate list into the temporal voter and returns
   * the current decision (`pending`, `committed`, or `rejected`).
   */
  addFrame(frame: OcrFrameInput, candidates: readonly OracleCard[]): MultiFrameVoteDecision {
    const ranked = rankTitleCandidates(frame.titleText, candidates, this.minScore);
    const topCandidate = ranked[0] ?? null;
    const secondCandidate = ranked[1] ?? null;
    const parsedCollector = frame.bottomStripText
      ? parseCollectorStrip(frame.bottomStripText)
      : null;

    const timestampMs = frame.timestampMs ?? (this.firstTimestampMs ?? 0) + this.frames.length * 80;
    if (this.firstTimestampMs === null) {
      this.firstTimestampMs = timestampMs;
    }

    // Effective confidence combines title match score with native OCR confidence if provided
    let effectiveConfidence = 0;
    if (topCandidate) {
      effectiveConfidence =
        frame.titleConfidence !== undefined
          ? Math.min(topCandidate.score, Math.max(0, Math.min(1, frame.titleConfidence)))
          : topCandidate.score;
    }

    this.frames.push({
      timestampMs,
      topCandidate,
      effectiveConfidence,
      parsedCollector,
    });

    const framesSeen = this.frames.length;

    // 1. Frame-1 Quick Mode Fast Commit
    const hasCollectorMatch =
      parsedCollector !== null &&
      parsedCollector.collectorNorm !== null &&
      (parsedCollector.setCode !== null || parsedCollector.confidence >= 0.85) &&
      (frame.bottomConfidence === undefined || frame.bottomConfidence >= 0.7);

    const hasExactTitleFastCommit =
      topCandidate !== null &&
      topCandidate.matchKind === 'exact' &&
      topCandidate.score >= 0.99 &&
      topCandidate.nameNorm.length >= 4 &&
      effectiveConfidence >= 0.9;

    const secondScore = secondCandidate?.score ?? 0;
    const hasClearMarginFastCommit =
      topCandidate !== null &&
      topCandidate.nameNorm.length >= 4 &&
      topCandidate.score >= this.fastCommitThreshold &&
      effectiveConfidence >= this.fastCommitThreshold &&
      (topCandidate.matchKind === 'exact' ||
        topCandidate.score - secondScore >= this.fastCommitMargin);

    if (
      this.quickMode &&
      framesSeen === 1 &&
      topCandidate !== null &&
      ((effectiveConfidence >= this.fastCommitThreshold && hasCollectorMatch) ||
        hasExactTitleFastCommit ||
        hasClearMarginFastCommit)
    ) {
      return {
        status: 'committed',
        reason: 'fast_commit',
        framesSeen,
        winner: topCandidate,
        parsedCollector,
        confidence: Math.round(effectiveConfidence * 10000) / 10000,
        voteCount: 1,
      };
    }

    // 2. Tally votes across all frames seen so far
    const tally = this.computeTally();
    const bestCollector = this.selectBestCollector();
    const elapsedMs = timestampMs - this.firstTimestampMs;

    // Early consensus commit once `consensusVotes` frames agree on the same oracleId
    if (tally && tally.voteCount >= this.consensusVotes) {
      return {
        status: 'committed',
        reason: 'consensus',
        framesSeen,
        winner: tally.bestCandidate,
        parsedCollector: bestCollector,
        confidence: tally.avgConfidence,
        voteCount: tally.voteCount,
      };
    }

    // Window expired or maxFrames reached -> finalize decision.
    // Safety guard: never commit on a single low-confidence (< 0.92) vote after timeout!
    const hitMaxFrames = framesSeen >= this.maxFrames;
    const hitTimeout = elapsedMs >= this.windowMs;

    if (hitMaxFrames || hitTimeout) {
      const hasSufficientEvidence =
        tally !== null &&
        (tally.voteCount >= this.consensusVotes ||
          tally.avgConfidence >= this.fastCommitThreshold);

      if (!tally || !hasSufficientEvidence) {
        return {
          status: 'rejected',
          reason: 'no_match',
          framesSeen,
          winner: null,
          parsedCollector: bestCollector,
          confidence: 0,
          voteCount: 0,
        };
      }

      return {
        status: 'committed',
        reason: hitMaxFrames ? 'max_frames' : 'window_timeout',
        framesSeen,
        winner: tally.bestCandidate,
        parsedCollector: bestCollector,
        confidence: tally.avgConfidence,
        voteCount: tally.voteCount,
      };
    }

    // Still collecting frames within the voting window
    return {
      status: 'pending',
      reason: 'awaiting_frames',
      framesSeen,
      winner: tally?.bestCandidate ?? null,
      parsedCollector: bestCollector,
      confidence: tally?.avgConfidence ?? 0,
      voteCount: tally?.voteCount ?? 0,
    };
  }

  private computeTally(): {
    bestCandidate: OcrMatchCandidate;
    voteCount: number;
    weightedSum: number;
    avgConfidence: number;
  } | null {
    const groups = new Map<
      string,
      {
        bestCandidate: OcrMatchCandidate;
        bestScore: number;
        voteCount: number;
        weightedSum: number;
      }
    >();

    for (const rec of this.frames) {
      if (!rec.topCandidate) continue;
      const key = rec.topCandidate.oracleId;
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          bestCandidate: rec.topCandidate,
          bestScore: rec.effectiveConfidence,
          voteCount: 1,
          weightedSum: rec.effectiveConfidence,
        });
      } else {
        existing.voteCount += 1;
        existing.weightedSum += rec.effectiveConfidence;
        if (rec.effectiveConfidence > existing.bestScore) {
          existing.bestScore = rec.effectiveConfidence;
          existing.bestCandidate = rec.topCandidate;
        }
      }
    }

    if (groups.size === 0) return null;

    let winner: {
      bestCandidate: OcrMatchCandidate;
      bestScore: number;
      voteCount: number;
      weightedSum: number;
    } | null = null;

    for (const group of groups.values()) {
      if (!winner) {
        winner = group;
        continue;
      }
      if (group.voteCount > winner.voteCount) {
        winner = group;
      } else if (group.voteCount === winner.voteCount && group.weightedSum > winner.weightedSum) {
        winner = group;
      }
    }

    if (!winner) return null;
    return {
      bestCandidate: winner.bestCandidate,
      voteCount: winner.voteCount,
      weightedSum: winner.weightedSum,
      avgConfidence: Math.round((winner.weightedSum / winner.voteCount) * 10000) / 10000,
    };
  }

  private selectBestCollector(): CollectorStripResult | null {
    const counts = new Map<string, { votes: number; best: CollectorStripResult }>();

    for (const rec of this.frames) {
      const parsed = rec.parsedCollector;
      if (!parsed) continue;
      const key = `${parsed.setCode ?? ''}|${parsed.collectorNorm ?? ''}`;
      const existing = counts.get(key);
      if (!existing) {
        counts.set(key, { votes: 1, best: parsed });
      } else {
        existing.votes += 1;
        if (parsed.confidence > existing.best.confidence) {
          existing.best = parsed;
        }
      }
    }

    let bestEntry: { votes: number; best: CollectorStripResult } | null = null;
    for (const entry of counts.values()) {
      if (!bestEntry) {
        bestEntry = entry;
        continue;
      }
      // Prefer strips that have BOTH setCode and collectorNorm
      const entryComplete = entry.best.setCode !== null && entry.best.collectorNorm !== null;
      const bestComplete = bestEntry.best.setCode !== null && bestEntry.best.collectorNorm !== null;
      if (entryComplete !== bestComplete) {
        if (entryComplete) bestEntry = entry;
        continue;
      }
      if (
        entry.votes > bestEntry.votes ||
        (entry.votes === bestEntry.votes && entry.best.confidence > bestEntry.best.confidence)
      ) {
        bestEntry = entry;
      }
    }

    return bestEntry?.best ?? null;
  }
}

// ---------------------------------------------------------------------------
// 4. Printing Selection & Set Lock Disambiguation
// ---------------------------------------------------------------------------

export interface SelectPrintingOptions {
  setCode?: string | null;
  collectorNorm?: string | null;
  setLockCodes?: readonly string[] | null;
  canonicalScryfallId?: string | null;
  /** When true (default), falls back to canonical or most-recent printing instead of flagging disambiguation. */
  quickMode?: boolean;
  /**
   * Optional map of `scryfallId -> marketCents` for the active pricing provider.
   * Used only on Step 5 ambiguous fallback (`canonical_fallback`) so ambiguous scans
   * default to the cheapest regular retail printing instead of an expensive older or collector variant.
   */
  priceCentsByScryfallId?: Readonly<Record<string, number | null | undefined>>;
}

export interface SelectPrintingResult {
  printing: Printing | null;
  matchSource: ResolvedScanMatch['matchSource'];
  needsDisambiguation: boolean;
  candidatePrintings: Printing[];
}

/**
 * Special frame effects that indicate collector-booster / alt-art / promo treatments
 * rather than standard regular base-set printings.
 */
const SPECIAL_FRAME_EFFECTS = new Set([
  'extendedart',
  'showcase',
  'etched',
  'inverted',
  'shatteredglass',
  'fullart',
  'textless',
]);

/**
 * Special collector / Secret Lair / Masterpiece / Alpha-Beta / World-Championship
 * sets that should never beat normal retail printings on ambiguous fallback.
 */
const SPECIAL_COLLECTOR_SET_CODES = new Set([
  'sld',
  'slc',
  'slu',
  'spg',
  'mps',
  'mp2',
  'exp',
  '30a',
  'ced',
  'cei',
  'ptc',
  'lea',
  'leb',
  'plst',
]);

function isSpecialCollectorSetCode(setCode: string | null | undefined): boolean {
  const code = (setCode ?? '').trim().toLowerCase();
  if (!code) return false;
  if (SPECIAL_COLLECTOR_SET_CODES.has(code)) return true;
  if (/^p[a-z0-9]{3}$/.test(code)) return true;
  if (/^wc\d{2}$/.test(code)) return true;
  return false;
}

/**
 * Minimal printing fields required to deterministically rank standard regular
 * printings ahead of expensive promo / serialized / borderless / extended-art variants.
 * Shared by both `@manadrain/core` (`selectPrinting`) and `@manadrain/catalog-builder`
 * (`isBetterCanonical`).
 */
export interface PrintingPreferenceInput {
  scryfallId: string;
  setCode?: string | null;
  collectorNumber?: string | null;
  collectorNorm?: string | null;
  releasedAt: string;
  finishesMask: number;
  borderColor?: string | null;
  frameEffects?: readonly string[] | null;
  promoTypes?: readonly string[] | null;
}

function extractNumericCollectorNumber(
  printing: Pick<PrintingPreferenceInput, 'collectorNumber' | 'collectorNorm'>,
): number {
  const raw = (printing.collectorNorm || printing.collectorNumber || '').trim();
  const match = raw.match(/\d+/);
  if (!match) return Number.POSITIVE_INFINITY;
  const parsed = Number.parseInt(match[0], 10);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Scores how "standard / regular" a printing is (higher is strictly preferred as a default):
 * 0. Normal retail sets strongly beat Secret Lair / Masterpiece / Special Guests / Alpha-Beta /
 *    prerelease promo sets (`sld`, `spg`, `mps`, `exp`, `lea`, `leb`, `pXXX`, `wcXX`, etc.).
 * 1. Non-promo (`promoTypes.length === 0`) strongly beats promo (`prerelease`, `serialized`,
 *    `textured`, `boosterfun`, `promopack`, `judgegift`, `buyabox`, etc.); `serialized` ranks lowest.
 * 2. Regular black border (`borderColor === 'black'`) beats `borderless` / `gold` / `silver` / `white`.
 * 3. Standard frame (no `extendedart`, `showcase`, `etched`, `inverted`, `shatteredglass`,
 *    `fullart`, `textless` in `frameEffects`) beats special frames.
 * 4. Non-foil capable (`(finishesMask & 1) !== 0`) beats foil-only / etched-only variants.
 */
export function scoreRegularPrintingPreference(printing: PrintingPreferenceInput): number {
  const promoTypes = (printing.promoTypes ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const frameEffects = (printing.frameEffects ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  const borderColor = (printing.borderColor ?? 'black').trim().toLowerCase();

  let score = 0;

  // 0. Penalize Secret Lair, Masterpiece, Special Guests, Alpha/Beta, and prerelease promo sets
  if (isSpecialCollectorSetCode(printing.setCode)) {
    score -= 1500;
  }

  // 1. Non-promo strongly beats promo (weights are strictly lexicographic: 1000 > 400 + 200 + 100)
  if (promoTypes.length === 0) {
    score += 1000;
  } else if (promoTypes.includes('serialized')) {
    score -= 1000;
  }

  // 2. Regular black border beats borderless / gold / silver / white
  if (borderColor === 'black') {
    score += 400;
  }

  // 3. Standard frame beats special frames
  const hasSpecialFrame = frameEffects.some((effect) => SPECIAL_FRAME_EFFECTS.has(effect));
  if (!hasSpecialFrame) {
    score += 200;
  }

  // 4. Non-foil capable beats foil-only / etched-only variants
  if ((printing.finishesMask & 1) !== 0) {
    score += 100;
  }

  return score;
}

/**
 * Deterministic comparator ordering standard regular printings first (`< 0` means `a` beats `b`):
 * 1–4. `scoreRegularPrintingPreference` DESC (non-promo > black border > standard frame > nonfoil)
 * 5.   Within the same set & tier: lowest numeric collector number ASC (`#57` beats `#402`)
 * 6.   Most recent `releasedAt` DESC
 * 7.   Same release date across sets: lowest numeric collector number ASC
 * 8.   Final deterministic tie-breaker: `scryfallId` ASC
 */
export function compareRegularPrintingPreference(
  a: PrintingPreferenceInput,
  b: PrintingPreferenceInput,
): number {
  const scoreDiff = scoreRegularPrintingPreference(b) - scoreRegularPrintingPreference(a);
  if (scoreDiff !== 0) return scoreDiff;

  const setA = (a.setCode ?? '').trim().toLowerCase();
  const setB = (b.setCode ?? '').trim().toLowerCase();
  if (setA && setA === setB) {
    const colDiff = extractNumericCollectorNumber(a) - extractNumericCollectorNumber(b);
    if (colDiff !== 0) return colDiff;
    const normA = (a.collectorNorm || a.collectorNumber || '').toLowerCase();
    const normB = (b.collectorNorm || b.collectorNumber || '').toLowerCase();
    const normDiff = normA.localeCompare(normB);
    if (normDiff !== 0) return normDiff;
  }

  const dateDiff = b.releasedAt.localeCompare(a.releasedAt);
  if (dateDiff !== 0) return dateDiff;

  const colDiff = extractNumericCollectorNumber(a) - extractNumericCollectorNumber(b);
  if (colDiff !== 0) return colDiff;

  return a.scryfallId.localeCompare(b.scryfallId);
}

/**
 * Returns a copy of `printings` ordered by `compareRegularPrintingPreference`.
 */
export function sortPrintingsByRegularPreference<T extends PrintingPreferenceInput>(
  printings: readonly T[],
): T[] {
  return [...printings].sort(compareRegularPrintingPreference);
}

function pickPreferred(
  sortedPrintings: readonly Printing[],
  canonicalScryfallId?: string | null,
  priceCentsByScryfallId?: Readonly<Record<string, number | null | undefined>>,
): Printing | null {
  if (sortedPrintings.length === 0) return null;
  const bestRegular = sortedPrintings[0]!;
  const bestScore = scoreRegularPrintingPreference(bestRegular);

  // On ambiguous fallback with price data, prefer the lowest positive marketCents
  // among printings tied in the highest regular tier so expensive old / chase printings
  // never win by default.
  if (priceCentsByScryfallId) {
    let cheapest: Printing | null = null;
    let cheapestCents = Number.POSITIVE_INFINITY;
    for (const candidate of sortedPrintings) {
      if (scoreRegularPrintingPreference(candidate) < bestScore) {
        break;
      }
      const cents = priceCentsByScryfallId[candidate.scryfallId];
      if (typeof cents === 'number' && Number.isFinite(cents) && cents > 0) {
        if (cents < cheapestCents) {
          cheapestCents = cents;
          cheapest = candidate;
        }
      }
    }
    if (cheapest) {
      return cheapest;
    }
  }

  if (canonicalScryfallId) {
    const canonical = sortedPrintings.find((p) => p.scryfallId === canonicalScryfallId);
    if (canonical) {
      // Never honor a canonical printing that is a special/promo/borderless/foil-only variant
      // when a regular standard printing exists, nor a higher collector-number variant in the same set
      // (so existing catalog snapshots immediately benefit before tomorrow's rebuild).
      const canonicalScore = scoreRegularPrintingPreference(canonical);
      const isHigherCollectorInSameSet =
        canonical.setCode.toLowerCase() === bestRegular.setCode.toLowerCase() &&
        extractNumericCollectorNumber(canonical) > extractNumericCollectorNumber(bestRegular);

      if (canonicalScore >= bestScore && !isHigherCollectorInSameSet) {
        return canonical;
      }
    }
  }

  return bestRegular;
}

/**
 * Selects the best matching `Printing` for a matched `OracleCard`.
 *
 * Resolution cascade:
 * 1. Exact `(setCode, collectorNorm)` match
 * 2. Partial `(setCode)` or `(collectorNorm)` match (combined with Set Lock if active)
 * 3. Active **Set Lock** (`setLockCodes`) filter
 * 4. Single-printing shortcut
 * 5. Fallback: regular standard printing preference (cheapest regular printing when price
 *    data is available, honoring `canonicalScryfallId` only when it is itself a regular
 *    standard printing) in **Quick Mode**, or `needsDisambiguation: true`
 *    (`matchSource: 'ambiguous'`) in **Strict Mode**.
 */
export function selectPrinting(
  printings: readonly Printing[],
  opts: SelectPrintingOptions = {},
): SelectPrintingResult {
  if (printings.length === 0) {
    return {
      printing: null,
      matchSource: 'ambiguous',
      needsDisambiguation: false,
      candidatePrintings: [],
    };
  }

  const quickMode = opts.quickMode ?? true;
  const targetSet = opts.setCode?.trim().toLowerCase() || null;
  const targetCol = opts.collectorNorm ? normalizeCollectorNumber(opts.collectorNorm) || null : null;
  const setLockSet = new Set(
    (opts.setLockCodes ?? []).map((code) => code.trim().toLowerCase()).filter(Boolean),
  );

  // 1. Exact (setCode, collectorNorm) match
  if (targetSet && targetCol) {
    const exact = sortPrintingsByRegularPreference(
      printings.filter(
        (p) =>
          p.setCode.toLowerCase() === targetSet &&
          normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
      ),
    );
    if (exact.length === 1) {
      return {
        printing: exact[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: exact,
      };
    }
    if (exact.length > 1) {
      const picked = pickPreferred(exact, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'exact_printing' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: exact,
      };
    }
  }

  // 2. Partial collector strip matches (setCode only OR collectorNorm only)
  if (targetSet && !targetCol) {
    const bySet = sortPrintingsByRegularPreference(
      printings.filter((p) => p.setCode.toLowerCase() === targetSet),
    );
    if (bySet.length === 1) {
      return {
        printing: bySet[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: bySet,
      };
    }
    if (bySet.length > 1) {
      const picked = pickPreferred(bySet, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'exact_printing' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: bySet,
      };
    }
  }

  if (!targetSet && targetCol) {
    // Prefer intersection with active Set Lock first
    if (setLockSet.size > 0) {
      const lockedByCol = sortPrintingsByRegularPreference(
        printings.filter(
          (p) =>
            setLockSet.has(p.setCode.toLowerCase()) &&
            normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
        ),
      );
      if (lockedByCol.length === 1) {
        return {
          printing: lockedByCol[0]!,
          matchSource: 'set_lock_fallback',
          needsDisambiguation: false,
          candidatePrintings: lockedByCol,
        };
      }
      if (lockedByCol.length > 1) {
        const picked = pickPreferred(lockedByCol, opts.canonicalScryfallId);
        return {
          printing: picked,
          matchSource: quickMode ? 'set_lock_fallback' : 'ambiguous',
          needsDisambiguation: !quickMode,
          candidatePrintings: lockedByCol,
        };
      }
    }

    const byCol = sortPrintingsByRegularPreference(
      printings.filter(
        (p) => normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
      ),
    );
    if (byCol.length === 1) {
      return {
        printing: byCol[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: byCol,
      };
    }
  }

  // 3. Active Set Lock filter
  if (setLockSet.size > 0) {
    const locked = sortPrintingsByRegularPreference(
      printings.filter((p) => setLockSet.has(p.setCode.toLowerCase())),
    );
    if (locked.length === 1) {
      return {
        printing: locked[0]!,
        matchSource: 'set_lock_fallback',
        needsDisambiguation: false,
        candidatePrintings: locked,
      };
    }
    if (locked.length > 1) {
      const picked = pickPreferred(locked, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'set_lock_fallback' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: locked,
      };
    }
  }

  // 4. Single printing shortcut (no ambiguity possible)
  if (printings.length === 1) {
    return {
      printing: printings[0]!,
      matchSource: 'canonical_fallback',
      needsDisambiguation: false,
      candidatePrintings: [printings[0]!],
    };
  }

  // 5. Fallback: regular standard printing preference (cheapest regular printing when prices provided)
  const sortedAll = sortPrintingsByRegularPreference(printings);
  const picked = pickPreferred(
    sortedAll,
    opts.canonicalScryfallId,
    opts.priceCentsByScryfallId,
  );

  if (quickMode) {
    return {
      printing: picked,
      matchSource: 'canonical_fallback',
      needsDisambiguation: false,
      candidatePrintings: sortedAll,
    };
  }

  return {
    printing: picked,
    matchSource: 'ambiguous',
    needsDisambiguation: true,
    candidatePrintings: sortedAll,
  };
}
