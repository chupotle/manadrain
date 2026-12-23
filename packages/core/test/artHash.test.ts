import { describe, expect, it } from 'vitest';
import {
  ART_HASH_BIT_LENGTH,
  ART_HASH_BYTE_LENGTH,
  ART_HASH_MONO_MAX_DIST,
  ART_HASH_MONO_MIN_MARGIN,
  ART_HASH_MONO_STD_THRESHOLD,
  ART_HASH_TIER_A_MAX_DIST,
  ART_HASH_TIER_A_MIN_MARGIN,
  ART_HASH_TIER_B_MAX_DIST,
  ART_HASH_TIER_B_MIN_MARGIN,
  ART_HASH_VERSION,
  CATALOG_DDL_STATEMENTS,
  FULL_CARD_HASH_INSET_RATIO,
  FULL_CARD_HASH_VERSION,
  artHashFromHex,
  artHashToHex,
  classifyArtHashMatch,
  computeArtHash256FromRgba,
  computeArtHash256FromYCbCr,
  computeArtHashChromaStats,
  extractYCbCrGridsFromRgba,
  hammingDistance128Luma,
  hammingDistance256,
} from '../src/index.js';

/**
 * Deterministic golden test vectors shared with native Android (Kotlin) and iOS (Swift)
 * Wave B test suites. Native implementations MUST match these exact 64-char hex strings
 * with 0-bit Hamming difference.
 */
export const GOLDEN_VECTOR_1_YCBCR_HEX =
  '99542e296c5770770080404020100808000001071f7ffffffefcf8f0f0e0c080';
export const GOLDEN_VECTOR_2_RGBA_COLOR_HEX =
  'd0555b6c2912cf1fb8bddcf861679b3cdcecc043838f9d7ef0f070311f1f1f2f';
export const GOLDEN_VECTOR_3_RGBA_MONO_HEX =
  '245a5b5a5ada4ada404040404040404000000000000000000000000000000000';

function makeVector1YCbCr() {
  const y32x32 = new Float32Array(1024);
  for (let r = 0; r < 32; r += 1) {
    for (let c = 0; c < 32; c += 1) {
      y32x32[r * 32 + c] = (r * 7 + c * 5 + ((r ^ c) & 3) * 19) % 256;
    }
  }
  const y9x8 = new Float32Array(72);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 9; c += 1) {
      y9x8[r * 9 + c] = (r * 23 + c * 31) % 256;
    }
  }
  const cb8x8 = new Float32Array(64);
  const cr8x8 = new Float32Array(64);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      cb8x8[r * 8 + c] = 100 + r * 7 - c * 4;
      cr8x8[r * 8 + c] = 140 - r * 5 + c * 6;
    }
  }
  return { y32x32, y9x8, cb8x8, cr8x8 };
}

function makeVector2RgbaColor64x48(): Uint8Array {
  const rgba = new Uint8Array(64 * 48 * 4);
  for (let y = 0; y < 48; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const p = (y * 64 + x) * 4;
      rgba[p] = (x * 4 + y * 3) & 0xff;
      rgba[p + 1] = ((63 - x) * 3 + y * 5) & 0xff;
      rgba[p + 2] = ((x ^ y) * 7) & 0xff;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function makeVector3RgbaMono64x48(): Uint8Array {
  const rgba = new Uint8Array(64 * 48 * 4);
  for (let y = 0; y < 48; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const p = (y * 64 + x) * 4;
      const v = (x * 3 + ((y >> 2) & 1) * 90 + 20) & 0xff;
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = v;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

describe('Perceptual 256-bit YCbCr Art-Hash (@manadrain/core)', () => {
  it('exports canonical version, dimensions, and threshold constants', () => {
    expect(ART_HASH_VERSION).toBe(1);
    expect(ART_HASH_BYTE_LENGTH).toBe(32);
    expect(ART_HASH_BIT_LENGTH).toBe(256);
    expect(ART_HASH_TIER_A_MAX_DIST).toBe(38);
    expect(ART_HASH_TIER_A_MIN_MARGIN).toBe(16);
    expect(ART_HASH_TIER_B_MAX_DIST).toBe(46);
    expect(ART_HASH_TIER_B_MIN_MARGIN).toBe(10);
    expect(ART_HASH_MONO_STD_THRESHOLD).toBe(3.0);
    expect(ART_HASH_MONO_MAX_DIST).toBe(16);
    expect(ART_HASH_MONO_MIN_MARGIN).toBe(7);
  });

  it('matches Golden Vector 1 (synthetic YCbCr planes) bit-for-bit', () => {
    const { y32x32, y9x8, cb8x8, cr8x8 } = makeVector1YCbCr();
    const hash = computeArtHash256FromYCbCr(y32x32, y9x8, cb8x8, cr8x8);
    expect(hash).toHaveLength(32);
    expect(artHashToHex(hash)).toBe(GOLDEN_VECTOR_1_YCBCR_HEX);
    expect(hammingDistance256(hash, artHashFromHex(GOLDEN_VECTOR_1_YCBCR_HEX))).toBe(0);
  });

  it('matches Golden Vector 2 (64x48 color RGBA with 2% inset) bit-for-bit', () => {
    const rgba = makeVector2RgbaColor64x48();
    const hash = computeArtHash256FromRgba(rgba, 64, 48, 0.02);
    expect(hash).toHaveLength(32);
    expect(artHashToHex(hash)).toBe(GOLDEN_VECTOR_2_RGBA_COLOR_HEX);

    const grids = extractYCbCrGridsFromRgba(rgba, 64, 48, 0.02);
    const chroma = computeArtHashChromaStats(grids.cb8x8, grids.cr8x8);
    expect(chroma.isMonochrome).toBe(false);
    expect(chroma.cbStd).toBeGreaterThan(ART_HASH_MONO_STD_THRESHOLD);
    expect(chroma.crStd).toBeGreaterThan(ART_HASH_MONO_STD_THRESHOLD);
  });

  it('matches Golden Vector 3 (64x48 monochrome RGBA) and triggers monochrome guard', () => {
    const rgba = makeVector3RgbaMono64x48();
    const hash = computeArtHash256FromRgba(rgba, 64, 48, 0.02);
    expect(artHashToHex(hash)).toBe(GOLDEN_VECTOR_3_RGBA_MONO_HEX);

    const grids = extractYCbCrGridsFromRgba(rgba, 64, 48, 0.02);
    const chroma = computeArtHashChromaStats(grids.cb8x8, grids.cr8x8);
    expect(chroma.isMonochrome).toBe(true);
    expect(chroma.cbStd).toBeLessThan(0.01);
    expect(chroma.crStd).toBeLessThan(0.01);
  });

  it('is invariant to additive brightness offset and chroma white-balance shift', () => {
    const { y32x32, y9x8, cb8x8, cr8x8 } = makeVector1YCbCr();
    const base = computeArtHash256FromYCbCr(y32x32, y9x8, cb8x8, cr8x8);

    // Shift Y by +35, scale Y by 1.25 (linear contrast/exposure change), shift Cb by -18, Cr by +22
    const y32Shifted = y32x32.map((v) => v * 1.25 + 35);
    const y9x8Shifted = y9x8.map((v) => v * 1.25 + 35);
    const cbShifted = cb8x8.map((v) => v - 18);
    const crShifted = cr8x8.map((v) => v + 22);

    const shifted = computeArtHash256FromYCbCr(y32Shifted, y9x8Shifted, cbShifted, crShifted);
    expect(hammingDistance256(base, shifted)).toBe(0);
  });

  it('produces large Hamming separation between distinct images', () => {
    const hColor = computeArtHash256FromRgba(makeVector2RgbaColor64x48(), 64, 48);
    const hMono = computeArtHash256FromRgba(makeVector3RgbaMono64x48(), 64, 48);
    expect(hammingDistance256(hColor, hMono)).toBeGreaterThan(60);
    expect(hammingDistance128Luma(hColor, hMono)).toBeGreaterThan(25);
  });

  it('computes exact 256-bit and 128-bit luma-only Hamming distances', () => {
    const a = new Uint8Array(32);
    const b = new Uint8Array(32);
    // Flip 3 bits in luma region (bytes 0..15) and 5 bits in chroma region (bytes 16..31)
    b[0] = 0b0000_0111; // 3 bits
    b[16] = 0b0001_1111; // 5 bits
    expect(hammingDistance128Luma(a, b)).toBe(3);
    expect(hammingDistance256(a, b)).toBe(8);
  });

  it('classifies Tier A, Tier B, Reject, and Monochrome matches according to canonical thresholds', () => {
    expect(
      classifyArtHashMatch({ bestDist: 38, secondDiffOracleDist: 54 }),
    ).toEqual({
      accepted: true,
      tier: 'tier_a',
      mode: 'full_256',
      bestDist: 38,
      margin: 16,
    });

    // Margin 15 fails Tier A (needs >=16) but passes Tier B (dist <=46, margin >=10)
    expect(
      classifyArtHashMatch({ bestDist: 38, secondDiffOracleDist: 53 }),
    ).toEqual({
      accepted: true,
      tier: 'tier_b',
      mode: 'full_256',
      bestDist: 38,
      margin: 15,
    });

    // Dist 46 with margin 10 passes Tier B
    expect(
      classifyArtHashMatch({ bestDist: 46, secondDiffOracleDist: 56 }),
    ).toEqual({
      accepted: true,
      tier: 'tier_b',
      mode: 'full_256',
      bestDist: 46,
      margin: 10,
    });

    // Dist 47 or margin 9 rejects -> OCR fallback
    expect(
      classifyArtHashMatch({ bestDist: 47, secondDiffOracleDist: 90 }).accepted,
    ).toBe(false);
    expect(
      classifyArtHashMatch({ bestDist: 20, secondDiffOracleDist: 29 }).accepted,
    ).toBe(false);

    // Monochrome mode: 128-bit luma-only thresholds (dist <= 16 && margin >= 7)
    expect(
      classifyArtHashMatch({ bestDist: 16, secondDiffOracleDist: 23, isMonochrome: true }),
    ).toEqual({
      accepted: true,
      tier: 'tier_b',
      mode: 'mono_128',
      bestDist: 16,
      margin: 7,
    });
    expect(
      classifyArtHashMatch({ bestDist: 17, secondDiffOracleDist: 40, isMonochrome: true }).accepted,
    ).toBe(false);
    expect(
      classifyArtHashMatch({ bestDist: 10, secondDiffOracleDist: 16, isMonochrome: true }).accepted,
    ).toBe(false);
  });

  it('rejects invalid input sizes cleanly', () => {
    expect(() =>
      computeArtHash256FromYCbCr(
        new Float32Array(10),
        new Float32Array(72),
        new Float32Array(64),
        new Float32Array(64),
      ),
    ).toThrow(RangeError);
    expect(() => hammingDistance256(new Uint8Array(16), new Uint8Array(32))).toThrow(RangeError);
    expect(() => artHashFromHex('deadbeef')).toThrow(RangeError);
  });

  it('exports full-card hash constants, strips 3% outer border variance, and defines full_card_hashes DDL', () => {
    expect(FULL_CARD_HASH_VERSION).toBe(1);
    expect(FULL_CARD_HASH_INSET_RATIO).toBe(0.03);

    const hasFullCardDdl = CATALOG_DDL_STATEMENTS.some(
      (sql) =>
        sql.includes('CREATE TABLE IF NOT EXISTS full_card_hashes') &&
        sql.includes('printing_row_id INTEGER PRIMARY KEY') &&
        sql.includes('oracle_row_id INTEGER NOT NULL') &&
        sql.includes('hash BLOB NOT NULL'),
    );
    expect(hasFullCardDdl).toBe(true);

    // Two 100x100 images identical inside the 3% inset but with completely different 2px outer borders
    const w = 100;
    const h = 100;
    const imgA = new Uint8Array(w * h * 4);
    const imgB = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = (y * w + x) * 4;
        const isOuterBorder = x < 3 || x >= w - 3 || y < 3 || y >= h - 3;
        imgA[p] = isOuterBorder ? 0 : (x * 2 + y) & 0xff;
        imgA[p + 1] = isOuterBorder ? 0 : (x + y * 2) & 0xff;
        imgA[p + 2] = isOuterBorder ? 0 : ((x ^ y) * 3) & 0xff;
        imgA[p + 3] = 255;

        imgB[p] = isOuterBorder ? 255 : imgA[p]!;
        imgB[p + 1] = isOuterBorder ? 255 : imgA[p + 1]!;
        imgB[p + 2] = isOuterBorder ? 255 : imgA[p + 2]!;
        imgB[p + 3] = 255;
      }
    }

    const hashA = computeArtHash256FromRgba(imgA, w, h, FULL_CARD_HASH_INSET_RATIO);
    const hashB = computeArtHash256FromRgba(imgB, w, h, FULL_CARD_HASH_INSET_RATIO);
    expect(hammingDistance256(hashA, hashB)).toBe(0);
  });
});
