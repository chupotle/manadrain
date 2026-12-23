/**
 * Multi-frame temporal consensus voter for mitigating foil glare and OCR jitter.
 *
 * Pure TypeScript with zero native dependencies.
 */

import type {
  OcrFrameInput,
  OcrMatchCandidate,
  OracleCard,
} from '../types/index.js';
import { type CollectorStripResult, parseCollectorStrip } from './collectorParser.js';
import { normalizeOcrTitle } from './ocrNormalizer.js';
import { rankTitleCandidates } from './titleMatcher.js';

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
