/**
 * Canonical 256-bit YCbCr Multi-Channel Perceptual Art-Hash (`ART_HASH_VERSION = 1`).
 *
 * Pure-TypeScript, zero-runtime-dependency reference implementation shared by
 * `@manadrain/catalog-builder` (offline Scryfall `art_crop` indexing) and verified
 * bit-for-bit via golden test vectors against native Kotlin (Android) and Swift (iOS).
 *
 * Layout (32 bytes = 4 x little-endian uint64):
 * - Bytes  0..7  (`h0`): 64-bit Y-plane 2D DCT-II pHash (32x32 -> top-left 9x9 AC coeffs).
 * - Bytes  8..15 (`h1`): 64-bit Y-plane 9x8 horizontal dHash (`Y[r,c] > Y[r,c+1]`).
 * - Bytes 16..23 (`h2`): 64-bit Cb-plane 8x8 mean-centered aHash (`Cb[i] > mean(Cb)`).
 * - Bytes 24..31 (`h3`): 64-bit Cr-plane 8x8 mean-centered aHash (`Cr[i] > mean(Cr)`).
 *
 * Bit packing within each 64-bit word `w` (`0..3`):
 * - Bit index `b` (`0..63`, LSB-first) is stored at byte `w * 8 + (b >>> 3)` with mask `1 << (b & 7)`.
 * - Reading bytes `w * 8 .. w * 8 + 7` as a little-endian uint64 puts bit `b` at `(word >>> b) & 1`.
 */

export const ART_HASH_VERSION = 1;
export const ART_HASH_BYTE_LENGTH = 32;
export const ART_HASH_BIT_LENGTH = 256;
export const ART_HASH_DEFAULT_INSET_RATIO = 0.02;
export const FULL_CARD_HASH_VERSION = 1;
export const FULL_CARD_HASH_INSET_RATIO = 0.03;

// Canonical acceptance thresholds (computed against best match with a DIFFERENT oracle_row_id)
/** Tier A: 1-frame instant commit (<5 ms) max 256-bit Hamming distance. */
export const ART_HASH_TIER_A_MAX_DIST = 38;
/** Tier A: 1-frame instant commit minimum margin to best different-oracle candidate. */
export const ART_HASH_TIER_A_MIN_MARGIN = 16;

/** Tier B: 2-frame voter confirmation (~33 ms) max 256-bit Hamming distance. */
export const ART_HASH_TIER_B_MAX_DIST = 46;
/** Tier B: 2-frame voter confirmation minimum margin to best different-oracle candidate. */
export const ART_HASH_TIER_B_MIN_MARGIN = 10;

/** Monochrome guard: if `std(Cb) < 3.0 && std(Cr) < 3.0`, evaluate luma-only 128-bit (`h0 + h1`). */
export const ART_HASH_MONO_STD_THRESHOLD = 3.0;
/** Monochrome 128-bit luma-only max Hamming distance. */
export const ART_HASH_MONO_MAX_DIST = 16;
/** Monochrome 128-bit luma-only minimum margin to best different-oracle candidate. */
export const ART_HASH_MONO_MIN_MARGIN = 7;

/** Minimum margin to runner-up printing of the SAME oracle card before treating a full-card hit as printing-unambiguous. */
export const ART_HASH_SAME_ORACLE_MIN_MARGIN = 10;

/** Specular glare fraction (> 8% of art box) that downgrades a Tier A hit to Tier B. */
export const ART_HASH_GLARE_DOWNGRADE_RATIO = 0.08;

export type ArtHashMatchTier = 'tier_a' | 'tier_b' | 'reject';
export type ArtHashMatchMode = 'full_256' | 'mono_128';

export interface ArtHashChromaStats {
  cbMean: number;
  crMean: number;
  cbStd: number;
  crStd: number;
  isMonochrome: boolean;
}

export interface ArtHashClassificationInput {
  bestDist: number;
  secondDiffOracleDist: number;
  isMonochrome?: boolean;
  /** Optional runner-up distance among OTHER printings of the SAME oracle card. */
  secondSameOracleDist?: number | null;
  /** Optional specular glare ratio (0..1) inside the art box. */
  glareRatio?: number;
}

export interface ArtHashMatchDecision {
  accepted: boolean;
  tier: ArtHashMatchTier;
  mode: ArtHashMatchMode;
  bestDist: number;
  margin: number;
  /** True when another printing of the same oracle card is within `ART_HASH_SAME_ORACLE_MIN_MARGIN` bits. */
  printingAmbiguous?: boolean;
  /** True when specular glare > 8% downgraded a Tier A hit to Tier B. */
  glareDowngraded?: boolean;
}

const DCT_SIZE = 32;
const DCT_LOW = 9;
const INV_SQRT2 = Math.SQRT1_2;

/**
 * Precomputed IEEE-754 float64 cosine basis for separable 32-point DCT-II (frequencies `0..8`).
 * `DCT_COS[k * 32 + n] = cos(((2 * n + 1) * k * PI) / 64)`.
 */
const DCT_COS = new Float64Array(DCT_LOW * DCT_SIZE);
for (let k = 0; k < DCT_LOW; k += 1) {
  const factor = (k * Math.PI) / (2 * DCT_SIZE);
  for (let n = 0; n < DCT_SIZE; n += 1) {
    DCT_COS[k * DCT_SIZE + n] = Math.cos((2 * n + 1) * factor);
  }
}

/** 256-entry byte popcount lookup table for fast Hamming distance. */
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

function setHashBit(out: Uint8Array, wordIndex: number, bitIndex: number): void {
  out[wordIndex * 8 + (bitIndex >>> 3)]! |= 1 << (bitIndex & 7);
}

/**
 * Computes population mean and standard deviation for the 8x8 Cb and Cr grids,
 * plus the monochrome guard flag (`cbStd < 3.0 && crStd < 3.0`).
 */
export function computeArtHashChromaStats(
  cb8x8: ArrayLike<number>,
  cr8x8: ArrayLike<number>,
): ArtHashChromaStats {
  if (cb8x8.length !== 64) {
    throw new RangeError(`Expected cb8x8 length 64, got ${cb8x8.length}`);
  }
  if (cr8x8.length !== 64) {
    throw new RangeError(`Expected cr8x8 length 64, got ${cr8x8.length}`);
  }

  let cbSum = 0;
  let crSum = 0;
  for (let i = 0; i < 64; i += 1) {
    cbSum += cb8x8[i]!;
    crSum += cr8x8[i]!;
  }
  const cbMean = cbSum / 64;
  const crMean = crSum / 64;

  let cbVarSum = 0;
  let crVarSum = 0;
  for (let i = 0; i < 64; i += 1) {
    const dCb = cb8x8[i]! - cbMean;
    const dCr = cr8x8[i]! - crMean;
    cbVarSum += dCb * dCb;
    crVarSum += dCr * dCr;
  }
  const cbStd = Math.sqrt(cbVarSum / 64);
  const crStd = Math.sqrt(crVarSum / 64);

  return {
    cbMean,
    crMean,
    cbStd,
    crStd,
    isMonochrome: cbStd < ART_HASH_MONO_STD_THRESHOLD && crStd < ART_HASH_MONO_STD_THRESHOLD,
  };
}

/**
 * Computes the canonical 32-byte (256-bit) YCbCr perceptual art hash from pre-downsampled
 * Y, Cb, Cr planes.
 *
 * Exact deterministic bit ordering (must match native Kotlin and Swift bit-for-bit):
 *
 * 1. `h0` (bytes `0..7`, 64-bit 2D DCT-II pHash on `y32x32`):
 *    - Row pass: for `r = 0..31`, `v = 0..8`:
 *      `tmp[r * 9 + v] = alpha(v) * sum_{c=0..31} y32x32[r * 32 + c] * cos(((2*c + 1) * v * PI) / 64)`
 *    - Col pass: for `u = 0..8`, `v = 0..8`:
 *      `dct[u * 9 + v] = alpha(u) * sum_{r=0..31} tmp[r * 9 + v] * cos(((2*r + 1) * u * PI) / 64)`
 *      where `alpha(0) = 1 / sqrt(2)` and `alpha(k) = 1` for `k > 0`.
 *    - Extract 64 AC coefficients in deterministic order:
 *      - Indices `0..62`: `(u, v)` in row-major order for `u = 0..7`, `v = 0..7`, skipping DC `(0, 0)`.
 *        (i.e. `(0,1), (0,2), ..., (0,7), (1,0), ..., (7,7)`)
 *      - Index `63`: `(u = 0, v = 8)`.
 *    - Compute `median = (sorted[31] + sorted[32]) * 0.5` over the 64 ascending-sorted AC values.
 *    - Bit `i` (`0..63`) = `ac[i] > median ? 1 : 0`.
 *
 * 2. `h1` (bytes `8..15`, 64-bit horizontal dHash on `y9x8`):
 *    - For `r = 0..7`, `c = 0..7`, bit index `i = r * 8 + c`:
 *      `y9x8[r * 9 + c] > y9x8[r * 9 + c + 1] ? 1 : 0`.
 *
 * 3. `h2` (bytes `16..23`, 64-bit mean-centered aHash on `cb8x8`):
 *    - `meanCb = sum(cb8x8) / 64`.
 *    - For `i = 0..63`: `cb8x8[i] > meanCb ? 1 : 0`.
 *
 * 4. `h3` (bytes `24..31`, 64-bit mean-centered aHash on `cr8x8`):
 *    - `meanCr = sum(cr8x8) / 64`.
 *    - For `i = 0..63`: `cr8x8[i] > meanCr ? 1 : 0`.
 */
export function computeArtHash256FromYCbCr(
  y32x32: Float32Array,
  y9x8: Float32Array,
  cb8x8: Float32Array,
  cr8x8: Float32Array,
): Uint8Array {
  if (y32x32.length !== 1024) {
    throw new RangeError(`Expected y32x32 length 1024, got ${y32x32.length}`);
  }
  if (y9x8.length !== 72) {
    throw new RangeError(`Expected y9x8 length 72, got ${y9x8.length}`);
  }
  if (cb8x8.length !== 64) {
    throw new RangeError(`Expected cb8x8 length 64, got ${cb8x8.length}`);
  }
  if (cr8x8.length !== 64) {
    throw new RangeError(`Expected cr8x8 length 64, got ${cr8x8.length}`);
  }

  const out = new Uint8Array(ART_HASH_BYTE_LENGTH);

  // --- h0: Separable 32x32 -> 9x9 2D DCT-II on Y ---
  const tmp = new Float64Array(DCT_SIZE * DCT_LOW);
  for (let r = 0; r < DCT_SIZE; r += 1) {
    const rowOff = r * DCT_SIZE;
    const tmpOff = r * DCT_LOW;
    for (let v = 0; v < DCT_LOW; v += 1) {
      const cosOff = v * DCT_SIZE;
      let sum = 0;
      for (let c = 0; c < DCT_SIZE; c += 1) {
        sum += y32x32[rowOff + c]! * DCT_COS[cosOff + c]!;
      }
      tmp[tmpOff + v] = v === 0 ? sum * INV_SQRT2 : sum;
    }
  }

  const ac = new Float64Array(64);
  let acIdx = 0;
  for (let u = 0; u < 8; u += 1) {
    const cosOff = u * DCT_SIZE;
    const alphaU = u === 0 ? INV_SQRT2 : 1.0;
    for (let v = 0; v < 8; v += 1) {
      if (u === 0 && v === 0) {
        continue;
      }
      let sum = 0;
      for (let r = 0; r < DCT_SIZE; r += 1) {
        sum += tmp[r * DCT_LOW + v]! * DCT_COS[cosOff + r]!;
      }
      ac[acIdx] = sum * alphaU;
      acIdx += 1;
    }
  }
  // 64th coefficient (index 63): (u = 0, v = 8)
  {
    let sum = 0;
    for (let r = 0; r < DCT_SIZE; r += 1) {
      sum += tmp[r * DCT_LOW + 8]! * DCT_COS[r]!;
    }
    ac[63] = sum * INV_SQRT2;
  }

  const sorted = Float64Array.from(ac);
  sorted.sort();
  const median = (sorted[31]! + sorted[32]!) * 0.5;
  for (let i = 0; i < 64; i += 1) {
    if (ac[i]! > median) {
      setHashBit(out, 0, i);
    }
  }

  // --- h1: 9x8 Y horizontal dHash ---
  for (let r = 0; r < 8; r += 1) {
    const rowOff = r * 9;
    const bitRowOff = r * 8;
    for (let c = 0; c < 8; c += 1) {
      if (y9x8[rowOff + c]! > y9x8[rowOff + c + 1]!) {
        setHashBit(out, 1, bitRowOff + c);
      }
    }
  }

  // --- h2: 8x8 Cb mean-centered aHash ---
  let cbSum = 0;
  for (let i = 0; i < 64; i += 1) {
    cbSum += cb8x8[i]!;
  }
  const cbMean = cbSum / 64;
  for (let i = 0; i < 64; i += 1) {
    if (cb8x8[i]! > cbMean) {
      setHashBit(out, 2, i);
    }
  }

  // --- h3: 8x8 Cr mean-centered aHash ---
  let crSum = 0;
  for (let i = 0; i < 64; i += 1) {
    crSum += cr8x8[i]!;
  }
  const crMean = crSum / 64;
  for (let i = 0; i < 64; i += 1) {
    if (cr8x8[i]! > crMean) {
      setHashBit(out, 3, i);
    }
  }

  return out;
}

/**
 * Downsamples an RGBA buffer (with an optional inner safety inset on all 4 sides)
 * into the four BT.601 YCbCr grids (`y32x32`, `y9x8`, `cb8x8`, `cr8x8`) using exact
 * integer-bounded box averaging.
 */
export function extractYCbCrGridsFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  insetRatio = ART_HASH_DEFAULT_INSET_RATIO,
): {
  y32x32: Float32Array;
  y9x8: Float32Array;
  cb8x8: Float32Array;
  cr8x8: Float32Array;
} {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid image dimensions: ${width}x${height}`);
  }
  const expectedBytes = width * height * 4;
  if (rgba.length < expectedBytes) {
    throw new RangeError(`Expected at least ${expectedBytes} RGBA bytes, got ${rgba.length}`);
  }
  if (!Number.isFinite(insetRatio) || insetRatio < 0 || insetRatio >= 0.5) {
    throw new RangeError(`Invalid insetRatio: ${insetRatio} (expected [0, 0.5))`);
  }

  const insetX = Math.floor(width * insetRatio);
  const insetY = Math.floor(height * insetRatio);
  const cropX0 = insetX;
  const cropY0 = insetY;
  const cropW = Math.max(1, width - 2 * insetX);
  const cropH = Math.max(1, height - 2 * insetY);
  const cropXMax = cropX0 + cropW;
  const cropYMax = cropY0 + cropH;

  const y32x32 = new Float32Array(32 * 32);
  const y9x8 = new Float32Array(9 * 8);
  const cb8x8 = new Float32Array(8 * 8);
  const cr8x8 = new Float32Array(8 * 8);

  // Box-average Y into 32x32
  for (let dr = 0; dr < 32; dr += 1) {
    const y0 = cropY0 + Math.floor((dr * cropH) / 32);
    const y1 = Math.min(cropYMax, Math.max(y0 + 1, cropY0 + Math.floor(((dr + 1) * cropH) / 32)));
    for (let dc = 0; dc < 32; dc += 1) {
      const x0 = cropX0 + Math.floor((dc * cropW) / 32);
      const x1 = Math.min(cropXMax, Math.max(x0 + 1, cropX0 + Math.floor(((dc + 1) * cropW) / 32)));
      let ySum = 0;
      let count = 0;
      for (let py = y0; py < y1; py += 1) {
        let p = (py * width + x0) * 4;
        for (let px = x0; px < x1; px += 1) {
          ySum += 0.299 * rgba[p]! + 0.587 * rgba[p + 1]! + 0.114 * rgba[p + 2]!;
          p += 4;
          count += 1;
        }
      }
      y32x32[dr * 32 + dc] = ySum / count;
    }
  }

  // Box-average Y into 9x8 (8 rows x 9 cols)
  for (let dr = 0; dr < 8; dr += 1) {
    const y0 = cropY0 + Math.floor((dr * cropH) / 8);
    const y1 = Math.min(cropYMax, Math.max(y0 + 1, cropY0 + Math.floor(((dr + 1) * cropH) / 8)));
    for (let dc = 0; dc < 9; dc += 1) {
      const x0 = cropX0 + Math.floor((dc * cropW) / 9);
      const x1 = Math.min(cropXMax, Math.max(x0 + 1, cropX0 + Math.floor(((dc + 1) * cropW) / 9)));
      let ySum = 0;
      let count = 0;
      for (let py = y0; py < y1; py += 1) {
        let p = (py * width + x0) * 4;
        for (let px = x0; px < x1; px += 1) {
          ySum += 0.299 * rgba[p]! + 0.587 * rgba[p + 1]! + 0.114 * rgba[p + 2]!;
          p += 4;
          count += 1;
        }
      }
      y9x8[dr * 9 + dc] = ySum / count;
    }
  }

  // Box-average Cb and Cr into 8x8
  for (let dr = 0; dr < 8; dr += 1) {
    const y0 = cropY0 + Math.floor((dr * cropH) / 8);
    const y1 = Math.min(cropYMax, Math.max(y0 + 1, cropY0 + Math.floor(((dr + 1) * cropH) / 8)));
    for (let dc = 0; dc < 8; dc += 1) {
      const x0 = cropX0 + Math.floor((dc * cropW) / 8);
      const x1 = Math.min(cropXMax, Math.max(x0 + 1, cropX0 + Math.floor(((dc + 1) * cropW) / 8)));
      let cbSum = 0;
      let crSum = 0;
      let count = 0;
      for (let py = y0; py < y1; py += 1) {
        let p = (py * width + x0) * 4;
        for (let px = x0; px < x1; px += 1) {
          const r = rgba[p]!;
          const g = rgba[p + 1]!;
          const b = rgba[p + 2]!;
          cbSum += 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          crSum += 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
          p += 4;
          count += 1;
        }
      }
      const idx = dr * 8 + dc;
      cb8x8[idx] = cbSum / count;
      cr8x8[idx] = crSum / count;
    }
  }

  return { y32x32, y9x8, cb8x8, cr8x8 };
}

/**
 * Computes the canonical 32-byte (256-bit) YCbCr perceptual art hash directly from an
 * RGBA pixel buffer. Applies a 2% inner safety inset on all 4 sides by default, converts
 * RGB -> BT.601 YCbCr, box-averages to `32x32` Y, `9x8` Y, `8x8` Cb, `8x8` Cr, and
 * delegates to `computeArtHash256FromYCbCr`.
 */
export function computeArtHash256FromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  insetRatio = ART_HASH_DEFAULT_INSET_RATIO,
): Uint8Array {
  const { y32x32, y9x8, cb8x8, cr8x8 } = extractYCbCrGridsFromRgba(
    rgba,
    width,
    height,
    insetRatio,
  );
  return computeArtHash256FromYCbCr(y32x32, y9x8, cb8x8, cr8x8);
}

/**
 * Computes the 256-bit Hamming distance across all 32 bytes (`h0 + h1 + h2 + h3`).
 */
export function hammingDistance256(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== ART_HASH_BYTE_LENGTH || b.length !== ART_HASH_BYTE_LENGTH) {
    throw new RangeError(
      `Expected 32-byte art hashes, got lengths ${a.length} and ${b.length}`,
    );
  }
  let dist = 0;
  for (let i = 0; i < ART_HASH_BYTE_LENGTH; i += 1) {
    dist += POPCNT_BYTE[a[i]! ^ b[i]!]!;
  }
  return dist;
}

/**
 * Computes the 128-bit luma-only Hamming distance across bytes `0..15` (`h0 + h1`),
 * used when the monochrome guard (`std(Cb) < 3.0 && std(Cr) < 3.0`) triggers.
 */
export function hammingDistance128Luma(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== ART_HASH_BYTE_LENGTH || b.length !== ART_HASH_BYTE_LENGTH) {
    throw new RangeError(
      `Expected 32-byte art hashes, got lengths ${a.length} and ${b.length}`,
    );
  }
  let dist = 0;
  for (let i = 0; i < 16; i += 1) {
    dist += POPCNT_BYTE[a[i]! ^ b[i]!]!;
  }
  return dist;
}

/**
 * Classifies a nearest-neighbor art-hash match against the canonical Tier A / Tier B /
 * Monochrome thresholds. `secondDiffOracleDist` MUST be the best Hamming distance among
 * entries with a DIFFERENT `oracle_row_id` so shared-oracle art variants never cancel out.
 */
export function classifyArtHashMatch(input: ArtHashClassificationInput): ArtHashMatchDecision {
  const {
    bestDist,
    secondDiffOracleDist,
    isMonochrome = false,
    secondSameOracleDist = null,
    glareRatio,
  } = input;
  const margin = secondDiffOracleDist - bestDist;
  const hasGlareInput = glareRatio !== undefined;
  const glareDowngraded = hasGlareInput && glareRatio > ART_HASH_GLARE_DOWNGRADE_RATIO;
  const hasSameOracleInput = secondSameOracleDist !== null;
  const printingAmbiguous =
    hasSameOracleInput &&
    secondSameOracleDist - bestDist < ART_HASH_SAME_ORACLE_MIN_MARGIN;

  const extras: Partial<Pick<ArtHashMatchDecision, 'printingAmbiguous' | 'glareDowngraded'>> = {};
  if (hasSameOracleInput) extras.printingAmbiguous = printingAmbiguous;
  if (hasGlareInput) extras.glareDowngraded = glareDowngraded;

  if (isMonochrome) {
    if (bestDist <= ART_HASH_MONO_MAX_DIST && margin >= ART_HASH_MONO_MIN_MARGIN) {
      return {
        accepted: true,
        tier: 'tier_b',
        mode: 'mono_128',
        bestDist,
        margin,
        ...extras,
      };
    }
    return {
      accepted: false,
      tier: 'reject',
      mode: 'mono_128',
      bestDist,
      margin,
      ...extras,
    };
  }

  if (bestDist <= ART_HASH_TIER_A_MAX_DIST && margin >= ART_HASH_TIER_A_MIN_MARGIN) {
    return {
      accepted: true,
      tier: glareDowngraded ? 'tier_b' : 'tier_a',
      mode: 'full_256',
      bestDist,
      margin,
      ...extras,
    };
  }

  if (bestDist <= ART_HASH_TIER_B_MAX_DIST && margin >= ART_HASH_TIER_B_MIN_MARGIN) {
    return {
      accepted: true,
      tier: 'tier_b',
      mode: 'full_256',
      bestDist,
      margin,
      ...extras,
    };
  }

  return {
    accepted: false,
    tier: 'reject',
    mode: 'full_256',
    bestDist,
    margin,
    ...extras,
  };
}

/** Formats a 32-byte art hash as a 64-character lowercase hex string. */
export function artHashToHex(hash: Uint8Array): string {
  if (hash.length !== ART_HASH_BYTE_LENGTH) {
    throw new RangeError(`Expected 32-byte art hash, got ${hash.length}`);
  }
  let hex = '';
  for (let i = 0; i < ART_HASH_BYTE_LENGTH; i += 1) {
    hex += hash[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Parses a 64-character hex string into a 32-byte `Uint8Array` art hash. */
export function artHashFromHex(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new RangeError(`Expected 64-char hex string, got "${hex}"`);
  }
  const out = new Uint8Array(ART_HASH_BYTE_LENGTH);
  for (let i = 0; i < ART_HASH_BYTE_LENGTH; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Progressive 16x16-bit Multi-Index Hashing (MIH) Reference Table
// ---------------------------------------------------------------------------

export interface MihArtHashEntry {
  id: number;
  oracleRowId: number;
  hash: Uint8Array;
}

export interface MihQueryResult {
  matched: boolean;
  id: number;
  oracleRowId: number;
  bestDist: number;
  secondDiffOracleDist: number;
  secondSameOracleDist: number | null;
  margin: number;
  printingAmbiguous: boolean;
  tier: ArtHashMatchTier;
  candidatesChecked: number;
}

/**
 * Pure-TS reference implementation of ManaDrain's 16x16-bit Progressive Multi-Index
 * Hash (MIH) table, mirroring the C++17 / Kotlin / Swift native search kernels.
 *
 * - Splits each 256-bit hash into 16 chunks of 16 bits (65,536 CSR buckets per chunk).
 * - By the pigeonhole principle, any match within `d <= 47` bits differs by at most
 *   `floor(47/16) = 2` bits in at least one chunk.
 * - Uses progressive radius probing (`r = 0`, then `r = 1`, expanding to `r = 2`
 *   only when no Tier A hit is found) and restricts monochrome 128-bit queries to
 *   the 8 luma chunks (`0..7`).
 */
export class MultiIndexArtHashTable {
  readonly count: number;
  private readonly flatHashes: Uint8Array;
  private readonly ids: Int32Array;
  private readonly oracleRowIds: Int32Array;
  private readonly bucketOffsets: Int32Array[];
  private readonly bucketEntries: Int32Array[];
  private readonly visitedStamp: Int32Array;
  private currentStamp = 0;

  constructor(entries: readonly MihArtHashEntry[]) {
    this.count = entries.length;
    this.flatHashes = new Uint8Array(this.count * ART_HASH_BYTE_LENGTH);
    this.ids = new Int32Array(this.count);
    this.oracleRowIds = new Int32Array(this.count);
    this.visitedStamp = new Int32Array(this.count);

    const chunkCounts: Int32Array[] = Array.from({ length: 16 }, () => new Int32Array(65536));
    for (let i = 0; i < this.count; i += 1) {
      const e = entries[i]!;
      this.ids[i] = e.id;
      this.oracleRowIds[i] = e.oracleRowId;
      this.flatHashes.set(e.hash, i * ART_HASH_BYTE_LENGTH);
      for (let c = 0; c < 16; c += 1) {
        const key = e.hash[c * 2]! | (e.hash[c * 2 + 1]! << 8);
        chunkCounts[c]![key] = (chunkCounts[c]![key] ?? 0) + 1;
      }
    }

    this.bucketOffsets = new Array<Int32Array>(16);
    this.bucketEntries = new Array<Int32Array>(16);

    for (let c = 0; c < 16; c += 1) {
      const counts = chunkCounts[c]!;
      const offsets = new Int32Array(65537);
      let sum = 0;
      for (let k = 0; k < 65536; k += 1) {
        offsets[k] = sum;
        sum += counts[k]!;
      }
      offsets[65536] = sum;

      const cursor = offsets.slice(0, 65536);
      const flat = new Int32Array(this.count);
      for (let i = 0; i < this.count; i += 1) {
        const base = i * ART_HASH_BYTE_LENGTH + c * 2;
        const key = this.flatHashes[base]! | (this.flatHashes[base + 1]! << 8);
        flat[cursor[key]!] = i;
        cursor[key] = cursor[key]! + 1;
      }

      this.bucketOffsets[c] = offsets;
      this.bucketEntries[c] = flat;
    }
  }

  private nextStamp(): number {
    this.currentStamp += 1;
    if (this.currentStamp >= 0x7ffffff0) {
      this.visitedStamp.fill(0);
      this.currentStamp = 1;
    }
    return this.currentStamp;
  }

  private hammingAt(query: Uint8Array, idx: number, isMonochrome: boolean): number {
    const base = idx * ART_HASH_BYTE_LENGTH;
    const len = isMonochrome ? 16 : 32;
    let dist = 0;
    for (let i = 0; i < len; i += 1) {
      dist += POPCNT_BYTE[query[i]! ^ this.flatHashes[base + i]!]!;
    }
    return dist;
  }

  /** Brute-force exact scan (serves as the reference oracle for parity tests). */
  queryBruteForce(query: Uint8Array, isMonochrome = false, glareRatio = 0): MihQueryResult {
    const maxBits = isMonochrome ? 128 : 256;
    let bestDist = maxBits + 1;
    let bestIdx = -1;
    let bestOracle = -1;
    let secondDiffOracleDist = maxBits + 1;
    let secondSameOracleDist = maxBits + 1;

    for (let i = 0; i < this.count; i += 1) {
      const d = this.hammingAt(query, i, isMonochrome);
      const oracle = this.oracleRowIds[i]!;
      if (d < bestDist) {
        if (bestIdx >= 0) {
          if (oracle !== bestOracle) {
            secondDiffOracleDist = Math.min(secondDiffOracleDist, bestDist);
            // Reset same-oracle runner-up when best oracle changes (re-scanned below if needed)
            secondSameOracleDist = maxBits + 1;
          } else {
            secondSameOracleDist = bestDist;
          }
        }
        bestDist = d;
        bestIdx = i;
        bestOracle = oracle;
      } else if (oracle !== bestOracle) {
        if (d < secondDiffOracleDist) secondDiffOracleDist = d;
      } else if (i !== bestIdx && d < secondSameOracleDist) {
        secondSameOracleDist = d;
      }
    }

    if (bestIdx >= 0) {
      // Exact pass over same-oracle entries if bestOracle changed mid-scan
      secondSameOracleDist = maxBits + 1;
      for (let i = 0; i < this.count; i += 1) {
        if (i !== bestIdx && this.oracleRowIds[i] === bestOracle) {
          const d = this.hammingAt(query, i, isMonochrome);
          if (d < secondSameOracleDist) secondSameOracleDist = d;
        }
      }
    }

    return this.buildResult(
      bestIdx,
      bestOracle,
      bestDist,
      secondDiffOracleDist,
      secondSameOracleDist,
      isMonochrome,
      glareRatio,
      this.count,
    );
  }

  /**
   * Progressive Multi-Index Hashing search (`r = 0`, `r = 1`, then `r = 2` if needed).
   * Guaranteed exact for `bestDist <= 47` (256-bit) and `bestDist <= 23` (128-bit mono).
   */
  queryMih(query: Uint8Array, isMonochrome = false, glareRatio = 0): MihQueryResult {
    const maxBits = isMonochrome ? 128 : 256;
    const chunkCount = isMonochrome ? 8 : 16;
    const stamp = this.nextStamp();

    let bestDist = maxBits + 1;
    let bestIdx = -1;
    let bestOracle = -1;
    let secondDiffOracleDist = maxBits + 1;
    let secondSameOracleDist = maxBits + 1;
    let checked = 0;

    const evalBucket = (chunk: number, key: number) => {
      const offsets = this.bucketOffsets[chunk]!;
      const entries = this.bucketEntries[chunk]!;
      const start = offsets[key]!;
      const end = offsets[key + 1]!;
      for (let p = start; p < end; p += 1) {
        const idx = entries[p]!;
        if (this.visitedStamp[idx] === stamp) continue;
        this.visitedStamp[idx] = stamp;
        checked += 1;

        const d = this.hammingAt(query, idx, isMonochrome);
        const oracle = this.oracleRowIds[idx]!;
        if (d < bestDist) {
          if (bestIdx >= 0) {
            if (oracle !== bestOracle) {
              secondDiffOracleDist = Math.min(secondDiffOracleDist, bestDist);
              secondSameOracleDist = maxBits + 1;
            } else {
              secondSameOracleDist = bestDist;
            }
          }
          bestDist = d;
          bestIdx = idx;
          bestOracle = oracle;
        } else if (oracle !== bestOracle) {
          if (d < secondDiffOracleDist) secondDiffOracleDist = d;
        } else if (idx !== bestIdx && d < secondSameOracleDist) {
          secondSameOracleDist = d;
        }
      }
    };

    const keys = new Int32Array(chunkCount);
    for (let c = 0; c < chunkCount; c += 1) {
      keys[c] = query[c * 2]! | (query[c * 2 + 1]! << 8);
    }

    // Radius 0
    for (let c = 0; c < chunkCount; c += 1) {
      evalBucket(c, keys[c]!);
    }

    // Radius 1 (covers all matches with d <= 31 in 256-bit or d <= 15 in 128-bit)
    for (let c = 0; c < chunkCount; c += 1) {
      const k = keys[c]!;
      for (let b = 0; b < 16; b += 1) {
        evalBucket(c, k ^ (1 << b));
      }
    }

    // Pigeonhole lower bound: after Radius 1, EVERY unvisited 256-bit hash has d >= 32.
    const r1LowerBound = Math.min(secondDiffOracleDist, 32);
    const canStopAfterR1 =
      !isMonochrome &&
      bestIdx >= 0 &&
      bestDist <= 15 &&
      r1LowerBound - bestDist >= ART_HASH_TIER_A_MIN_MARGIN;

    if (!canStopAfterR1) {
      // Radius 2 (covers all matches with d <= 47 in 256-bit or d <= 23 in 128-bit)
      for (let c = 0; c < chunkCount; c += 1) {
        const k = keys[c]!;
        for (let b1 = 0; b1 < 16; b1 += 1) {
          const k1 = k ^ (1 << b1);
          for (let b2 = b1 + 1; b2 < 16; b2 += 1) {
            evalBucket(c, k1 ^ (1 << b2));
          }
        }
      }
    }

    return this.buildResult(
      bestIdx,
      bestOracle,
      bestDist,
      secondDiffOracleDist,
      secondSameOracleDist,
      isMonochrome,
      glareRatio,
      checked,
    );
  }

  private buildResult(
    bestIdx: number,
    bestOracle: number,
    bestDist: number,
    secondDiffOracleDist: number,
    secondSameOracleDist: number,
    isMonochrome: boolean,
    glareRatio: number,
    candidatesChecked: number,
  ): MihQueryResult {
    const maxBits = isMonochrome ? 128 : 256;
    if (bestIdx < 0) {
      return {
        matched: false,
        id: 0,
        oracleRowId: 0,
        bestDist: maxBits,
        secondDiffOracleDist: maxBits,
        secondSameOracleDist: null,
        margin: 0,
        printingAmbiguous: false,
        tier: 'reject',
        candidatesChecked,
      };
    }

    const effSecondDiff = secondDiffOracleDist > maxBits ? maxBits : secondDiffOracleDist;
    const effSecondSame = secondSameOracleDist > maxBits ? null : secondSameOracleDist;
    const decision = classifyArtHashMatch({
      bestDist,
      secondDiffOracleDist: effSecondDiff,
      isMonochrome,
      secondSameOracleDist: effSecondSame,
      glareRatio,
    });

    return {
      matched: decision.accepted,
      id: this.ids[bestIdx]!,
      oracleRowId: bestOracle,
      bestDist,
      secondDiffOracleDist: effSecondDiff,
      secondSameOracleDist: effSecondSame,
      margin: decision.margin,
      printingAmbiguous: Boolean(decision.printingAmbiguous),
      tier: decision.tier,
      candidatesChecked,
    };
  }
}
