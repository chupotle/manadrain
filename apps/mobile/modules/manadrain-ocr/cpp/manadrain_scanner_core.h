#pragma once

#include <cstdint>
#include <cstddef>
#include <vector>

namespace manadrain {

static constexpr int CANONICAL_CARD_W = 252;
static constexpr int CANONICAL_CARD_H = 352;
static constexpr int CANONICAL_UV_W = CANONICAL_CARD_W / 2;
static constexpr int CANONICAL_UV_H = CANONICAL_CARD_H / 2;

static constexpr int TIER_A_MAX_DIST = 38;
static constexpr int TIER_A_MIN_MARGIN = 16;
static constexpr int TIER_B_MAX_DIST = 46;
static constexpr int TIER_B_MIN_MARGIN = 10;
static constexpr int MONO_MAX_DIST = 16;
static constexpr int MONO_MIN_MARGIN = 7;
static constexpr int SAME_ORACLE_MIN_MARGIN = 10;
static constexpr float GLARE_LUMA_THRESHOLD = 245.0f;
static constexpr float GLARE_DOWNGRADE_RATIO = 0.08f;

struct ComputedHash256 {
  uint64_t h0;
  uint64_t h1;
  uint64_t h2;
  uint64_t h3;
  bool isMonochrome;
};

struct Point2f {
  float x;
  float y;
};

struct CardQuad {
  Point2f tl;
  Point2f tr;
  Point2f br;
  Point2f bl;
  bool isLandscape;
  float score;
};

struct HashSearchResult {
  bool matched;
  int32_t id;
  int32_t oracleRowId;
  int32_t bestDist;
  int32_t secondDiffOracleDist;
  int32_t secondSameOracleDist; // -1 if no other printing of same oracle
  int32_t margin;
  bool printingAmbiguous;
  bool glareDowngraded;
  int8_t tier; // 0 = reject, 1 = tier_b, 2 = tier_a
  int32_t candidatesChecked;
};

struct CanonicalCardBuffer {
  uint8_t y[CANONICAL_CARD_W * CANONICAL_CARD_H];
  uint8_t u[CANONICAL_UV_W * CANONICAL_UV_H];
  uint8_t v[CANONICAL_UV_W * CANONICAL_UV_H];
  float artGlareRatio;
};

/**
 * Bit-for-bit identical to `computeArtHash256FromYCbCr` in `packages/core/src/matching/artHash.ts`.
 */
ComputedHash256 computeHashWordsFromYCbCr(
    const float* y32x32,
    const float* y9x8,
    const float* cb8x8,
    const float* cr8x8);

/**
 * Bit-for-bit identical to `computeSetSymbolHash64` in `packages/core/src/matching/setSymbolHash.ts`.
 */
uint64_t computeSetSymbolHash64(const float* luma16x16);

/**
 * Solves the 3x3 homography matrix H mapping canonical card coordinates
 * (0..CANONICAL_CARD_W-1, 0..CANONICAL_CARD_H-1) -> source quad corners (tl, tr, br, bl).
 * Returns false if the quad is degenerate.
 */
bool solveHomography4Pt(const CardQuad& quad, double outH[9]);

/**
 * Warps a planar upright Y/U/V frame into a canonical 252x352 card buffer using
 * bilinear interpolation and computes the specular glare fraction inside the art box.
 */
bool warpCardHomographyYuv(
    const uint8_t* srcY, int srcW, int srcH,
    const uint8_t* srcU, const uint8_t* srcV, int uvW, int uvH,
    const CardQuad& quad,
    CanonicalCardBuffer& outBuf);

/**
 * Computes the canonical 256-bit YCbCr hash directly from a rectified 252x352 card buffer
 * using exact full-cell box averaging with glare-pixel exclusion (`Y >= 245`).
 * `isArtCrop = false` -> full card (3% inset); `isArtCrop = true` -> standard art box.
 */
ComputedHash256 computeHashFromCanonicalCard(
    const CanonicalCardBuffer& buf,
    bool isArtCrop,
    int rotationDegrees = 0);

/**
 * Builds a compact single-pass stitched grayscale NV21-compatible luma buffer
 * stacking the rectified Title band (normal polarity) above the 2x-upscaled inverted
 * Collector strip (`480 x 144` bytes) for 1-call ML Kit / Apple Vision OCR.
 */
void buildStitchedTitleCollectorStrip(
    const CanonicalCardBuffer& buf,
    uint8_t* outLuma480x144);

/**
 * Detects up to `maxQuads` (default 9) non-overlapping card quads on an upright
 * downsampled luma pyramid (`pyrW x pyrH`, e.g. `90 x 160`) for binder/table mode.
 */
std::vector<CardQuad> detectMultipleCardQuads(
    const uint8_t* pyrY,
    int pyrW,
    int pyrH,
    int maxQuads = 9);

/**
 * High-performance 64-byte aligned Progressive Multi-Index Hash (MIH) + SIMD Hamming index.
 * Supports exact search in ~15-120 us over 100k+ printings with zero steady-state allocations.
 */
class ScannerHashIndex {
 public:
  ScannerHashIndex() = default;

  void build(
      const uint64_t* h0,
      const uint64_t* h1,
      const uint64_t* h2,
      const uint64_t* h3,
      const int32_t* ids,
      const int32_t* oracleRowIds,
      int32_t count);

  int32_t size() const { return count_; }

  /** Progressive 16x16-bit MIH query (r=0 -> r=1 -> r=2; monochrome uses 8 luma chunks). */
  HashSearchResult queryMih(
      const ComputedHash256& query,
      float glareRatio = 0.0f) const;

  /** NEON/portable SIMD brute-force exact scan (also serves as parity oracle). */
  HashSearchResult querySimdBruteForce(
      const ComputedHash256& query,
      float glareRatio = 0.0f) const;

 private:
  int32_t count_ = 0;
  std::vector<uint64_t> h0_;
  std::vector<uint64_t> h1_;
  std::vector<uint64_t> h2_;
  std::vector<uint64_t> h3_;
  std::vector<int32_t> ids_;
  std::vector<int32_t> oracleRowIds_;

  // 16 chunks of 16-bit CSR bucket tables
  std::vector<int32_t> bucketOffsets_[16];
  std::vector<int32_t> bucketEntries_[16];

  mutable std::vector<int32_t> visitedStamp_;
  mutable int32_t currentStamp_ = 0;

  int32_t nextStamp() const;
  HashSearchResult finalizeResult(
      int32_t bestIdx,
      int32_t bestOracle,
      int32_t bestDist,
      int32_t secondDiffOracleDist,
      int32_t secondSameOracleDist,
      bool isMonochrome,
      float glareRatio,
      int32_t checked) const;
};

}  // namespace manadrain
