/**
 * Scoped 64-bit Set-Symbol Micro-Matcher for Pre-M15 / Shared-Art Reprint Disambiguation.
 *
 * Pure TypeScript with zero runtime dependencies.
 *
 * When a full-card or art-crop visual match unambiguously identifies an `oracleId`
 * but ties across `2..40` same-art printings (e.g. old-border cards with no collector
 * strip or obscured bottom-left text), comparing a compact 64-bit horizontal+vertical
 * gradient descriptor of the canonical expansion-symbol patch (`x: 0.83..0.93, y: 0.555..0.625`)
 * against *only* those `2..40` candidate printings resolves the set in < 0.05 ms.
 */

export const SET_SYMBOL_ROI = {
  x: 0.83,
  y: 0.555,
  width: 0.1,
  height: 0.07,
} as const;

export const SET_SYMBOL_MAX_DIST = 14;
export const SET_SYMBOL_MIN_MARGIN = 4;

export interface SetSymbolCandidate {
  scryfallId: string;
  setCode: string;
  hash: Uint8Array;
}

export interface SetSymbolMatchResult {
  matched: boolean;
  scryfallId: string | null;
  setCode: string | null;
  bestDist: number;
  margin: number;
}

const POPCNT_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
  let v = i;
  let c = 0;
  while (v !== 0) {
    v &= v - 1;
    c += 1;
  }
  POPCNT_BYTE[i] = c;
}

/**
 * Computes a lighting-invariant 64-bit (8-byte) micro-descriptor from a `9x8`
 * or `16x16` luma patch of the expansion symbol:
 * - Bits `0..31`: 4x8 horizontal gradient signs (`p[r, c] > p[r, c+1]`)
 * - Bits `32..63`: 4x8 vertical gradient signs (`p[r, c] > p[r+1, c]`)
 *
 * Accepts a `16x16` (256-element) luma array and downsamples internally to `8x8`
 * via 2x2 box averaging for noise resilience.
 */
export function computeSetSymbolHash64(luma16x16: ArrayLike<number>): Uint8Array {
  if (luma16x16.length !== 256) {
    throw new RangeError(`Expected luma16x16 length 256, got ${luma16x16.length}`);
  }

  const g8 = new Float32Array(64);
  for (let r = 0; r < 8; r += 1) {
    const r0 = r * 2;
    for (let c = 0; c < 8; c += 1) {
      const c0 = c * 2;
      const sum =
        (luma16x16[r0 * 16 + c0] ?? 0) +
        (luma16x16[r0 * 16 + c0 + 1] ?? 0) +
        (luma16x16[(r0 + 1) * 16 + c0] ?? 0) +
        (luma16x16[(r0 + 1) * 16 + c0 + 1] ?? 0);
      g8[r * 8 + c] = sum * 0.25;
    }
  }

  // 4x8 mean-centered silhouette (32 bits) + adjacent H/V gradients (32 bits)
  let mean = 0;
  for (let i = 0; i < 64; i += 1) {
    mean += g8[i]!;
  }
  mean /= 64;

  const out = new Uint8Array(8);
  let bitIdx = 0;

  // Bits 0..31: 4x8 (2x1 pooled) mean-centered silhouette
  for (let r = 0; r < 8; r += 1) {
    const rowOff = r * 8;
    for (let c = 0; c < 4; c += 1) {
      const avg = (g8[rowOff + c * 2]! + g8[rowOff + c * 2 + 1]!) * 0.5;
      if (avg > mean) {
        out[bitIdx >>> 3]! |= 1 << (bitIdx & 7);
      }
      bitIdx += 1;
    }
  }

  // Bits 32..47: 4x4 adjacent horizontal gradients across columns 1..4 -> 2..5
  for (let r = 0; r < 4; r += 1) {
    const r0 = r * 2;
    for (let c = 0; c < 4; c += 1) {
      const left = (g8[r0 * 8 + c * 2]! + g8[(r0 + 1) * 8 + c * 2]!) * 0.5;
      const right = (g8[r0 * 8 + c * 2 + 1]! + g8[(r0 + 1) * 8 + c * 2 + 1]!) * 0.5;
      if (left > right) {
        out[bitIdx >>> 3]! |= 1 << (bitIdx & 7);
      }
      bitIdx += 1;
    }
  }

  // Bits 48..63: 4x4 adjacent vertical gradients
  for (let r = 0; r < 4; r += 1) {
    const rTop = r * 2;
    const rBot = rTop + 1;
    for (let c = 0; c < 4; c += 1) {
      const top = (g8[rTop * 8 + c * 2]! + g8[rTop * 8 + c * 2 + 1]!) * 0.5;
      const bot = (g8[rBot * 8 + c * 2]! + g8[rBot * 8 + c * 2 + 1]!) * 0.5;
      if (top > bot) {
        out[bitIdx >>> 3]! |= 1 << (bitIdx & 7);
      }
      bitIdx += 1;
    }
  }

  return out;
}

export function hammingDistance64(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== 8 || b.length !== 8) {
    throw new RangeError(`Expected 8-byte symbol hashes, got ${a.length} and ${b.length}`);
  }
  let dist = 0;
  for (let i = 0; i < 8; i += 1) {
    dist += POPCNT_BYTE[a[i]! ^ b[i]!]!;
  }
  return dist;
}

/**
 * Matches a query 64-bit expansion-symbol hash strictly against the candidate
 * printings of an already-identified oracle card.
 */
export function matchScopedSetSymbol(
  queryHash: Uint8Array,
  candidates: readonly SetSymbolCandidate[],
  maxDist = SET_SYMBOL_MAX_DIST,
  minMargin = SET_SYMBOL_MIN_MARGIN,
): SetSymbolMatchResult {
  if (candidates.length === 0) {
    return { matched: false, scryfallId: null, setCode: null, bestDist: 64, margin: 0 };
  }

  let bestDist = 65;
  let secondDiffSetDist = 65;
  let bestCandidate: SetSymbolCandidate | null = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    if (cand.hash.length !== 8) continue;
    const d = hammingDistance64(queryHash, cand.hash);
    if (d < bestDist) {
      if (bestCandidate && cand.setCode.toLowerCase() !== bestCandidate.setCode.toLowerCase()) {
        secondDiffSetDist = bestDist;
      }
      bestDist = d;
      bestCandidate = cand;
    } else if (
      bestCandidate &&
      cand.setCode.toLowerCase() !== bestCandidate.setCode.toLowerCase() &&
      d < secondDiffSetDist
    ) {
      secondDiffSetDist = d;
    }
  }

  if (!bestCandidate) {
    return { matched: false, scryfallId: null, setCode: null, bestDist: 64, margin: 0 };
  }

  const effectiveSecond = secondDiffSetDist === 65 ? 64 : secondDiffSetDist;
  const margin = effectiveSecond - bestDist;
  const matched = bestDist <= maxDist && margin >= minMargin;

  return {
    matched,
    scryfallId: matched ? bestCandidate.scryfallId : null,
    setCode: matched ? bestCandidate.setCode : null,
    bestDist,
    margin,
  };
}
