/**
 * Compact in-memory character trigram inverted index over oracle card names.
 *
 * Pure TypeScript with zero runtime dependencies.
 *
 * Why this exists alongside SQLite FTS5:
 * - FTS5 prefix queries fail completely when OCR corrupts the *first character*
 *   of every word (e.g. `"8ol Rmg"` or `"ightning Boit"`).
 * - Over ~30,000 MTG oracle card names, a 3-char trigram inverted index uses
 *   ~1.5 MB RAM and resolves top-K typo-tolerant candidates in < 0.3 ms without
 *   touching SQLite.
 */

import { normalizeOcrTitle, normalizeTitleForMatch } from './ocrNormalizer.js';

export interface TrigramCardEntry {
  oracleId: string;
  nameNorm: string;
  frontNameNorm?: string | null;
  edhrecRank?: number | null;
}

export interface TrigramHit {
  oracleId: string;
  score: number;
  overlapCount: number;
  edhrecRank: number | null;
}

interface InternalCardMeta {
  oracleId: string;
  primaryNorm: string;
  trigramCount: number;
  edhrecRank: number | null;
}

function extractUniqueTrigrams(norm: string): string[] {
  if (!norm) return [];
  const padded = ` ${norm} `;
  if (padded.length < 3) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i <= padded.length - 3; i += 1) {
    const tri = padded.slice(i, i + 3);
    if (!seen.has(tri)) {
      seen.add(tri);
      out.push(tri);
    }
  }
  return out;
}

/**
 * In-memory character trigram index for sub-millisecond typo-tolerant title recall.
 */
export class InMemoryTrigramIndex {
  private readonly cards: InternalCardMeta[] = [];
  private readonly postings = new Map<string, number[]>();

  constructor(entries?: Iterable<TrigramCardEntry>) {
    if (entries) {
      this.addAll(entries);
    }
  }

  get size(): number {
    return this.cards.length;
  }

  addAll(entries: Iterable<TrigramCardEntry>): void {
    for (const entry of entries) {
      this.add(entry);
    }
  }

  add(entry: TrigramCardEntry): void {
    const primaryNorm = normalizeTitleForMatch(entry.nameNorm);
    if (!primaryNorm) return;

    const frontNorm = entry.frontNameNorm ? normalizeTitleForMatch(entry.frontNameNorm) : '';
    const primaryTrigrams = extractUniqueTrigrams(primaryNorm);
    const frontTrigrams =
      frontNorm && frontNorm !== primaryNorm ? extractUniqueTrigrams(frontNorm) : [];

    const allTrigrams = new Set<string>(primaryTrigrams);
    for (const tri of frontTrigrams) {
      allTrigrams.add(tri);
    }
    if (allTrigrams.size === 0) return;

    const cardIdx = this.cards.length;
    this.cards.push({
      oracleId: entry.oracleId,
      primaryNorm,
      trigramCount: primaryTrigrams.length,
      edhrecRank: entry.edhrecRank ?? null,
    });

    for (const tri of allTrigrams) {
      let bucket = this.postings.get(tri);
      if (!bucket) {
        bucket = [];
        this.postings.set(tri, bucket);
      }
      bucket.push(cardIdx);
    }
  }

  /**
   * Queries top-K candidate `oracleId`s ranked by trigram Dice overlap + length
   * proximity + `edhrecRank` tie-breaker.
   */
  query(rawTitle: string, limit = 15, minOverlapRatio = 0.25): TrigramHit[] {
    if (this.cards.length === 0 || limit <= 0) {
      return [];
    }

    const norm = normalizeOcrTitle(rawTitle);
    if (norm.length < 2) {
      return [];
    }

    const queryTrigrams = extractUniqueTrigrams(norm);
    if (queryTrigrams.length === 0) {
      return [];
    }

    const hitCounts = new Map<number, number>();
    for (let i = 0; i < queryTrigrams.length; i += 1) {
      const bucket = this.postings.get(queryTrigrams[i]!);
      if (!bucket) continue;
      for (let j = 0; j < bucket.length; j += 1) {
        const cardIdx = bucket[j]!;
        hitCounts.set(cardIdx, (hitCounts.get(cardIdx) ?? 0) + 1);
      }
    }

    if (hitCounts.size === 0) {
      return [];
    }

    const minHits = Math.max(1, Math.floor(queryTrigrams.length * minOverlapRatio));
    const qLen = norm.length;
    const qTriCount = queryTrigrams.length;
    const bestByOracle = new Map<string, TrigramHit>();

    for (const [cardIdx, overlap] of hitCounts) {
      if (overlap < minHits) continue;
      const meta = this.cards[cardIdx]!;
      const dice = (2 * overlap) / (qTriCount + meta.trigramCount);
      const lenRatio = Math.min(qLen, meta.primaryNorm.length) / Math.max(qLen, meta.primaryNorm.length);
      const score = Math.round((dice * 0.8 + lenRatio * 0.2) * 10000) / 10000;
      const prev = bestByOracle.get(meta.oracleId);
      if (!prev || score > prev.score || (score === prev.score && overlap > prev.overlapCount)) {
        bestByOracle.set(meta.oracleId, {
          oracleId: meta.oracleId,
          score,
          overlapCount: overlap,
          edhrecRank: meta.edhrecRank,
        });
      }
    }

    const scored = Array.from(bestByOracle.values());
    scored.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
      const rA = a.edhrecRank ?? Number.POSITIVE_INFINITY;
      const rB = b.edhrecRank ?? Number.POSITIVE_INFINITY;
      if (rA !== rB) return rA - rB;
      return a.oracleId.localeCompare(b.oracleId);
    });

    return scored.slice(0, limit);
  }
}
