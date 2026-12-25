#include "manadrain_scanner_core.h"

#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

using namespace manadrain;

static std::string toHex256(const ComputedHash256& h) {
  uint8_t bytes[32];
  auto writeLe = [&](int off, uint64_t w) {
    for (int i = 0; i < 8; ++i) bytes[off + i] = static_cast<uint8_t>((w >> (i * 8)) & 0xFFu);
  };
  writeLe(0, h.h0);
  writeLe(8, h.h1);
  writeLe(16, h.h2);
  writeLe(24, h.h3);
  char buf[65];
  for (int i = 0; i < 32; ++i) std::snprintf(buf + i * 2, 3, "%02x", bytes[i]);
  buf[64] = '\0';
  return std::string(buf);
}

static uint64_t nextRand(uint64_t& s) {
  s ^= s << 13;
  s ^= s >> 7;
  s ^= s << 17;
  return s;
}

int main() {
  // 1. Golden Vector 1 parity check (0-bit-diff against packages/core/test/artHash.test.ts!)
  float y32[32 * 32];
  for (int r = 0; r < 32; ++r) {
    for (int c = 0; c < 32; ++c) {
      y32[r * 32 + c] = static_cast<float>((r * 7 + c * 5 + ((r ^ c) & 3) * 19) % 256);
    }
  }
  float y9x8[9 * 8];
  for (int r = 0; r < 8; ++r) {
    for (int c = 0; c < 9; ++c) {
      y9x8[r * 9 + c] = static_cast<float>((r * 23 + c * 31) % 256);
    }
  }
  float cb8[64];
  float cr8[64];
  for (int r = 0; r < 8; ++r) {
    for (int c = 0; c < 8; ++c) {
      cb8[r * 8 + c] = static_cast<float>(100 + r * 7 - c * 4);
      cr8[r * 8 + c] = static_cast<float>(140 - r * 5 + c * 6);
    }
  }
  const ComputedHash256 gv1 = computeHashWordsFromYCbCr(y32, y9x8, cb8, cr8);
  const std::string hex1 = toHex256(gv1);
  assert(!gv1.isMonochrome);
  assert(hex1 == "99542e296c5770770080404020100808000001071f7ffffffefcf8f0f0e0c080");
  std::printf("[C++ Core] Golden Vector 1 0-bit-diff VERIFIED: %s\n", hex1.c_str());

  // 2. Progressive MIH vs SIMD Brute-Force Parity + Latency Benchmark over 100,000 printings
  constexpr int32_t N = 100000;
  std::vector<uint64_t> h0(N), h1(N), h2(N), h3(N);
  std::vector<int32_t> ids(N), oracles(N);
  uint64_t rng = 0xDEADBEEFCAFEBABEULL;
  for (int32_t i = 0; i < N; ++i) {
    h0[i] = nextRand(rng);
    h1[i] = nextRand(rng);
    h2[i] = nextRand(rng);
    h3[i] = nextRand(rng);
    ids[i] = i + 1;
    oracles[i] = i + 1;
  }
  // Add a shared-art reprint of oracle 42 differing by 4 bits
  h0[N - 1] = h0[41] ^ 0x000000000000000FULL;
  h1[N - 1] = h1[41];
  h2[N - 1] = h2[41];
  h3[N - 1] = h3[41];
  oracles[N - 1] = 42;

  ScannerHashIndex index;
  auto tBuild0 = std::chrono::steady_clock::now();
  index.build(h0.data(), h1.data(), h2.data(), h3.data(), ids.data(), oracles.data(), N);
  auto tBuild1 = std::chrono::steady_clock::now();
  double buildMs = std::chrono::duration<double, std::milli>(tBuild1 - tBuild0).count();

  // Query 1: Tier A unique hit (10 bits flipped)
  ComputedHash256 q1{h0[50000] ^ 0x15ULL, h1[50000] ^ 0x2AULL, h2[50000] ^ 0x05ULL, h3[50000] ^ 0x03ULL, false};
  auto tBf0 = std::chrono::steady_clock::now();
  HashSearchResult bf1 = index.querySimdBruteForce(q1);
  auto tBf1 = std::chrono::steady_clock::now();
  HashSearchResult mih1 = index.queryMih(q1);
  auto tMih1 = std::chrono::steady_clock::now();

  assert(mih1.matched && bf1.matched);
  assert(mih1.id == bf1.id && mih1.bestDist == bf1.bestDist && !mih1.printingAmbiguous);

  // Query 2: Shared-art tie on oracle 42 -> must flag printingAmbiguous!
  ComputedHash256 qShared{h0[41] ^ 0x03ULL, h1[41], h2[41], h3[41], false};
  HashSearchResult mihShared = index.queryMih(qShared);
  assert(mihShared.matched && mihShared.oracleRowId == 42 && mihShared.printingAmbiguous);

  // Query 3: 4-pt homography warp + glare mask + stitched OCR strip smoke test
  std::vector<uint8_t> srcY(360 * 640, 220);
  std::vector<uint8_t> srcU(180 * 320, 128);
  std::vector<uint8_t> srcV(180 * 320, 128);
  for (int y = 100; y < 500; ++y) {
    for (int x = 50; x < 310; ++x) {
      srcY[y * 360 + x] = static_cast<uint8_t>((x + y) % 200);
    }
  }
  CardQuad quad{{50, 100}, {310, 105}, {305, 498}, {54, 495}, false, 1.0f};
  CanonicalCardBuffer cardBuf{};
  assert(warpCardHomographyYuv(srcY.data(), 360, 640, srcU.data(), srcV.data(), 180, 320, quad, cardBuf));
  ComputedHash256 warpedHash = computeHashFromCanonicalCard(cardBuf, false, 0);
  assert(warpedHash.h0 != 0 || warpedHash.h1 != 0);
  uint8_t stitched[480 * 144];
  buildStitchedTitleCollectorStrip(cardBuf, stitched);
  assert(stitched[64 * 480] == 255); // separator band

  // Query 4: Multi-card binder quad detection (2 distinct dark cards on light bg)
  std::vector<uint8_t> pyr(90 * 160, 230);
  for (int y = 10; y < 70; ++y) for (int x = 5; x < 45; ++x) pyr[y * 90 + x] = 40;
  for (int y = 10; y < 70; ++y) for (int x = 50; x < 86; ++x) pyr[y * 90 + x] = 45;
  auto quads = detectMultipleCardQuads(pyr.data(), 90, 160, 9);
  assert(quads.size() == 2);

  // Query 5: MIH Radius-2 unvisited runner-up regression (bestDist=42, runner-up at d=48 with 3 bits in every 16-bit chunk)
  // Without exact runner-up verification, Radius-2 never visits the d=48 runner-up and falsely inflates margin >= 10!
  {
    const uint64_t mask3PerChunk = 0x0007000700070007ULL; // 3 bits in each 16-bit chunk => 12 bits per u64, 48 total
    const uint64_t mask2InChunk0_3 = 0x0003000300030003ULL; // 2 bits in each chunk => 8 bits per u64
    const uint64_t mask2InLow2_3InHigh2 = 0x0007000700030003ULL; // 10 bits in u64
    // Build a dedicated query whose nearest entry is at d=42 (8+10+12+12) and runner-up is at d=48 (12+12+12+12)
    ComputedHash256 qBorderline{0xAAAABBBBCCCCDDDDULL, 0x1111222233334444ULL, 0x5555666677778888ULL, 0x9999AAAABBBBCCCCULL, false};
    std::vector<uint64_t> bh0 = {
        qBorderline.h0 ^ mask2InChunk0_3,
        qBorderline.h0 ^ mask3PerChunk,
    };
    std::vector<uint64_t> bh1 = {
        qBorderline.h1 ^ mask2InLow2_3InHigh2,
        qBorderline.h1 ^ mask3PerChunk,
    };
    std::vector<uint64_t> bh2 = {
        qBorderline.h2 ^ mask3PerChunk,
        qBorderline.h2 ^ mask3PerChunk,
    };
    std::vector<uint64_t> bh3 = {
        qBorderline.h3 ^ mask3PerChunk,
        qBorderline.h3 ^ mask3PerChunk,
    };
    std::vector<int32_t> bids = {1, 2};
    std::vector<int32_t> boracles = {101, 202};
    ScannerHashIndex bIndex;
    bIndex.build(bh0.data(), bh1.data(), bh2.data(), bh3.data(), bids.data(), boracles.data(), 2);
    HashSearchResult bBf = bIndex.querySimdBruteForce(qBorderline);
    HashSearchResult bMih = bIndex.queryMih(qBorderline);
    assert(bBf.bestDist == 42 && bBf.secondDiffOracleDist == 48 && bBf.margin == 6 && !bBf.matched);
    assert(bMih.bestDist == 42 && bMih.secondDiffOracleDist == 48 && bMih.margin == 6 && !bMih.matched);
  }

  double bfUs = std::chrono::duration<double, std::micro>(tBf1 - tBf0).count();
  double mihUs = std::chrono::duration<double, std::micro>(tMih1 - tBf1).count();
  std::printf("[C++ Core] 100k index build: %.1f ms | BruteForce: %.1f us | MIH: %.1f us (checked %d/%d) | ALL TESTS PASSED\n",
              buildMs, bfUs, mihUs, mih1.candidatesChecked, N);
  return 0;
}
