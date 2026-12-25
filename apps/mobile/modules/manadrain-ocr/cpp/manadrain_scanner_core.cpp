#include "manadrain_scanner_core.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

#if defined(__ARM_NEON) || defined(__ARM_NEON__)
#include <arm_neon.h>
#define MANADRAIN_HAS_NEON 1
#else
#define MANADRAIN_HAS_NEON 0
#endif

namespace manadrain {

namespace {

constexpr int DCT_SIZE = 32;
constexpr int DCT_LOW = 9;
constexpr double kPi = 3.14159265358979323846;
constexpr double kInvSqrt2 = 0.70710678118654752440;
constexpr double kMonoStdThreshold = 3.0;

const std::array<double, DCT_LOW * DCT_SIZE>& getDctCosTable() {
  static const std::array<double, DCT_LOW * DCT_SIZE> table = []() {
    std::array<double, DCT_LOW * DCT_SIZE> t{};
    for (int k = 0; k < DCT_LOW; ++k) {
      const double factor = (static_cast<double>(k) * kPi) / (2.0 * DCT_SIZE);
      for (int n = 0; n < DCT_SIZE; ++n) {
        t[k * DCT_SIZE + n] = std::cos(static_cast<double>(2 * n + 1) * factor);
      }
    }
    return t;
  }();
  return table;
}

inline int popcnt64(uint64_t x) {
  return __builtin_popcountll(x);
}

inline uint16_t extractChunk16(const ComputedHash256& h, int chunkIdx) {
  const int wordIdx = chunkIdx >> 2;
  const int shift = (chunkIdx & 3) * 16;
  uint64_t w = 0;
  switch (wordIdx) {
    case 0: w = h.h0; break;
    case 1: w = h.h1; break;
    case 2: w = h.h2; break;
    default: w = h.h3; break;
  }
  return static_cast<uint16_t>((w >> shift) & 0xFFFFu);
}

inline uint8_t sampleBilinear(
    const uint8_t* plane, int w, int h, float fx, float fy) {
  if (fx < 0.0f) fx = 0.0f;
  if (fy < 0.0f) fy = 0.0f;
  const float maxX = static_cast<float>(w - 1);
  const float maxY = static_cast<float>(h - 1);
  if (fx > maxX) fx = maxX;
  if (fy > maxY) fy = maxY;

  const int x0 = static_cast<int>(fx);
  const int y0 = static_cast<int>(fy);
  const int x1 = std::min(x0 + 1, w - 1);
  const int y1 = std::min(y0 + 1, h - 1);
  const float dx = fx - static_cast<float>(x0);
  const float dy = fy - static_cast<float>(y0);

  const float v00 = static_cast<float>(plane[y0 * w + x0]);
  const float v10 = static_cast<float>(plane[y0 * w + x1]);
  const float v01 = static_cast<float>(plane[y1 * w + x0]);
  const float v11 = static_cast<float>(plane[y1 * w + x1]);

  const float top = v00 + (v10 - v00) * dx;
  const float bot = v01 + (v11 - v01) * dx;
  const float val = top + (bot - top) * dy;
  return static_cast<uint8_t>(std::clamp(static_cast<int>(val + 0.5f), 0, 255));
}

}  // namespace

ComputedHash256 computeHashWordsFromYCbCr(
    const float* y32x32,
    const float* y9x8,
    const float* cb8x8,
    const float* cr8x8) {
  const auto& cosTable = getDctCosTable();

  // --- h0: Separable 32x32 -> 9x9 2D DCT-II on Y ---
  double tmp[DCT_SIZE * DCT_LOW];
  for (int r = 0; r < DCT_SIZE; ++r) {
    const int rowOff = r * DCT_SIZE;
    const int tmpOff = r * DCT_LOW;
    for (int v = 0; v < DCT_LOW; ++v) {
      const int cosOff = v * DCT_SIZE;
      double sum = 0.0;
      for (int c = 0; c < DCT_SIZE; ++c) {
        sum += static_cast<double>(y32x32[rowOff + c]) * cosTable[cosOff + c];
      }
      tmp[tmpOff + v] = (v == 0) ? (sum * kInvSqrt2) : sum;
    }
  }

  double ac[64];
  int acIdx = 0;
  for (int u = 0; u < 8; ++u) {
    const int cosOff = u * DCT_SIZE;
    const double alphaU = (u == 0) ? kInvSqrt2 : 1.0;
    for (int v = 0; v < 8; ++v) {
      if (u == 0 && v == 0) continue;
      double sum = 0.0;
      for (int r = 0; r < DCT_SIZE; ++r) {
        sum += tmp[r * DCT_LOW + v] * cosTable[cosOff + r];
      }
      ac[acIdx++] = sum * alphaU;
    }
  }
  // 64th coefficient (index 63): (u = 0, v = 8)
  {
    double sum = 0.0;
    for (int r = 0; r < DCT_SIZE; ++r) {
      sum += tmp[r * DCT_LOW + 8] * cosTable[r];
    }
    ac[63] = sum * kInvSqrt2;
  }

  double sorted[64];
  std::memcpy(sorted, ac, sizeof(ac));
  std::sort(sorted, sorted + 64);
  const double median = (sorted[31] + sorted[32]) * 0.5;

  uint64_t h0 = 0;
  for (int i = 0; i < 64; ++i) {
    if (ac[i] > median) {
      h0 |= (uint64_t{1} << i);
    }
  }

  // --- h1: 9x8 Y horizontal dHash ---
  uint64_t h1 = 0;
  for (int r = 0; r < 8; ++r) {
    const int rowOff = r * 9;
    const int bitRowOff = r * 8;
    for (int c = 0; c < 8; ++c) {
      if (y9x8[rowOff + c] > y9x8[rowOff + c + 1]) {
        h1 |= (uint64_t{1} << (bitRowOff + c));
      }
    }
  }

  // --- h2 & h3: 8x8 Cb/Cr mean-centered aHash + monochrome guard ---
  double cbSum = 0.0;
  double crSum = 0.0;
  for (int i = 0; i < 64; ++i) {
    cbSum += static_cast<double>(cb8x8[i]);
    crSum += static_cast<double>(cr8x8[i]);
  }
  const double cbMean = cbSum / 64.0;
  const double crMean = crSum / 64.0;

  double cbVarSum = 0.0;
  double crVarSum = 0.0;
  uint64_t h2 = 0;
  uint64_t h3 = 0;
  for (int i = 0; i < 64; ++i) {
    const double cbVal = static_cast<double>(cb8x8[i]);
    const double crVal = static_cast<double>(cr8x8[i]);
    if (cbVal > cbMean) h2 |= (uint64_t{1} << i);
    if (crVal > crMean) h3 |= (uint64_t{1} << i);
    const double dCb = cbVal - cbMean;
    const double dCr = crVal - crMean;
    cbVarSum += dCb * dCb;
    crVarSum += dCr * dCr;
  }

  const double cbStd = std::sqrt(cbVarSum / 64.0);
  const double crStd = std::sqrt(crVarSum / 64.0);
  const bool isMono = (cbStd < kMonoStdThreshold && crStd < kMonoStdThreshold);

  return ComputedHash256{h0, h1, h2, h3, isMono};
}

uint64_t computeSetSymbolHash64(const float* luma16x16) {
  float g8[64];
  float mean = 0.0f;
  for (int r = 0; r < 8; ++r) {
    const int r0 = r * 2;
    for (int c = 0; c < 8; ++c) {
      const int c0 = c * 2;
      const float v = (luma16x16[r0 * 16 + c0] + luma16x16[r0 * 16 + c0 + 1] +
                       luma16x16[(r0 + 1) * 16 + c0] + luma16x16[(r0 + 1) * 16 + c0 + 1]) * 0.25f;
      g8[r * 8 + c] = v;
      mean += v;
    }
  }
  mean /= 64.0f;

  uint64_t out = 0;
  int bitIdx = 0;
  for (int r = 0; r < 8; ++r) {
    for (int c = 0; c < 4; ++c) {
      const float avg = (g8[r * 8 + c * 2] + g8[r * 8 + c * 2 + 1]) * 0.5f;
      if (avg > mean) out |= (uint64_t{1} << bitIdx);
      ++bitIdx;
    }
  }
  for (int r = 0; r < 4; ++r) {
    const int r0 = r * 2;
    for (int c = 0; c < 4; ++c) {
      const float left = (g8[r0 * 8 + c * 2] + g8[(r0 + 1) * 8 + c * 2]) * 0.5f;
      const float right = (g8[r0 * 8 + c * 2 + 1] + g8[(r0 + 1) * 8 + c * 2 + 1]) * 0.5f;
      if (left > right) out |= (uint64_t{1} << bitIdx);
      ++bitIdx;
    }
  }
  for (int r = 0; r < 4; ++r) {
    const int rTop = r * 2;
    const int rBot = rTop + 1;
    for (int c = 0; c < 4; ++c) {
      const float top = (g8[rTop * 8 + c * 2] + g8[rTop * 8 + c * 2 + 1]) * 0.5f;
      const float bot = (g8[rBot * 8 + c * 2] + g8[rBot * 8 + c * 2 + 1]) * 0.5f;
      if (top > bot) out |= (uint64_t{1} << bitIdx);
      ++bitIdx;
    }
  }
  return out;
}

bool solveHomography4Pt(const CardQuad& quad, double outH[9]) {
  const double srcX[4] = {0.0, static_cast<double>(CANONICAL_CARD_W - 1),
                          static_cast<double>(CANONICAL_CARD_W - 1), 0.0};
  const double srcY[4] = {0.0, 0.0,
                          static_cast<double>(CANONICAL_CARD_H - 1),
                          static_cast<double>(CANONICAL_CARD_H - 1)};
  const double dstX[4] = {quad.tl.x, quad.tr.x, quad.br.x, quad.bl.x};
  const double dstY[4] = {quad.tl.y, quad.tr.y, quad.br.y, quad.bl.y};

  double A[8][9];
  for (int i = 0; i < 4; ++i) {
    const double x = srcX[i], y = srcY[i];
    const double u = dstX[i], v = dstY[i];
    A[2 * i][0] = x;  A[2 * i][1] = y;  A[2 * i][2] = 1.0;
    A[2 * i][3] = 0;  A[2 * i][4] = 0;  A[2 * i][5] = 0;
    A[2 * i][6] = -u * x; A[2 * i][7] = -u * y; A[2 * i][8] = u;

    A[2 * i + 1][0] = 0;  A[2 * i + 1][1] = 0;  A[2 * i + 1][2] = 0;
    A[2 * i + 1][3] = x;  A[2 * i + 1][4] = y;  A[2 * i + 1][5] = 1.0;
    A[2 * i + 1][6] = -v * x; A[2 * i + 1][7] = -v * y; A[2 * i + 1][8] = v;
  }

  for (int col = 0; col < 8; ++col) {
    int pivot = col;
    double maxVal = std::abs(A[col][col]);
    for (int row = col + 1; row < 8; ++row) {
      const double v = std::abs(A[row][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = row;
      }
    }
    if (maxVal < 1e-10) return false;
    if (pivot != col) {
      for (int k = col; k < 9; ++k) std::swap(A[col][k], A[pivot][k]);
    }
    const double diag = A[col][col];
    for (int k = col; k < 9; ++k) A[col][k] /= diag;
    for (int row = 0; row < 8; ++row) {
      if (row == col) continue;
      const double factor = A[row][col];
      for (int k = col; k < 9; ++k) A[row][k] -= factor * A[col][k];
    }
  }

  for (int i = 0; i < 8; ++i) outH[i] = A[i][8];
  outH[8] = 1.0;
  return true;
}

bool warpCardHomographyYuv(
    const uint8_t* srcY, int srcW, int srcH,
    const uint8_t* srcU, const uint8_t* srcV, int uvW, int uvH,
    const CardQuad& quad,
    CanonicalCardBuffer& outBuf) {
  double H[9];
  if (!solveHomography4Pt(quad, H)) return false;

  const int artX0 = static_cast<int>(CANONICAL_CARD_W * 0.095f);
  const int artX1 = static_cast<int>(CANONICAL_CARD_W * 0.905f);
  const int artY0 = static_cast<int>(CANONICAL_CARD_H * 0.125f);
  const int artY1 = static_cast<int>(CANONICAL_CARD_H * 0.545f);
  int glareCount = 0;
  int artPixels = 0;

  for (int dy = 0; dy < CANONICAL_CARD_H; ++dy) {
    const double hy0 = H[1] * dy + H[2];
    const double hy1 = H[4] * dy + H[5];
    const double hy2 = H[7] * dy + H[8];
    uint8_t* dstRow = outBuf.y + dy * CANONICAL_CARD_W;
    const bool inArtY = (dy >= artY0 && dy < artY1);
    for (int dx = 0; dx < CANONICAL_CARD_W; ++dx) {
      const double w = H[6] * dx + hy2;
      const double invW = (std::abs(w) > 1e-9) ? (1.0 / w) : 1.0;
      const float sx = static_cast<float>((H[0] * dx + hy0) * invW);
      const float sy = static_cast<float>((H[3] * dx + hy1) * invW);
      const uint8_t yVal = sampleBilinear(srcY, srcW, srcH, sx, sy);
      dstRow[dx] = yVal;
      if (inArtY && dx >= artX0 && dx < artX1) {
        ++artPixels;
        if (yVal >= static_cast<uint8_t>(GLARE_LUMA_THRESHOLD)) ++glareCount;
      }
    }
  }

  const float uvScaleX = static_cast<float>(uvW) / static_cast<float>(srcW);
  const float uvScaleY = static_cast<float>(uvH) / static_cast<float>(srcH);
  for (int dy = 0; dy < CANONICAL_UV_H; ++dy) {
    const double cy = static_cast<double>(dy * 2) + 0.5;
    const double hy0 = H[1] * cy + H[2];
    const double hy1 = H[4] * cy + H[5];
    const double hy2 = H[7] * cy + H[8];
    uint8_t* uRow = outBuf.u + dy * CANONICAL_UV_W;
    uint8_t* vRow = outBuf.v + dy * CANONICAL_UV_W;
    for (int dx = 0; dx < CANONICAL_UV_W; ++dx) {
      const double cx = static_cast<double>(dx * 2) + 0.5;
      const double w = H[6] * cx + hy2;
      const double invW = (std::abs(w) > 1e-9) ? (1.0 / w) : 1.0;
      const float sx = static_cast<float>((H[0] * cx + hy0) * invW) * uvScaleX;
      const float sy = static_cast<float>((H[3] * cx + hy1) * invW) * uvScaleY;
      uRow[dx] = sampleBilinear(srcU, uvW, uvH, sx, sy);
      vRow[dx] = sampleBilinear(srcV, uvW, uvH, sx, sy);
    }
  }

  outBuf.artGlareRatio = (artPixels > 0)
      ? (static_cast<float>(glareCount) / static_cast<float>(artPixels))
      : 0.0f;
  return true;
}

ComputedHash256 computeHashFromCanonicalCard(
    const CanonicalCardBuffer& buf,
    bool isArtCrop,
    int rotationDegrees) {
  int x0, y0, xMax, yMax;
  if (isArtCrop) {
    x0 = static_cast<int>(CANONICAL_CARD_W * 0.095f);
    xMax = static_cast<int>(CANONICAL_CARD_W * 0.905f);
    if (rotationDegrees == 180) {
      y0 = static_cast<int>(CANONICAL_CARD_H * 0.455f);
      yMax = static_cast<int>(CANONICAL_CARD_H * 0.875f);
    } else {
      y0 = static_cast<int>(CANONICAL_CARD_H * 0.125f);
      yMax = static_cast<int>(CANONICAL_CARD_H * 0.545f);
    }
  } else {
    // Full card with 3% inset matching FULL_CARD_HASH_INSET_RATIO
    const int insetX = static_cast<int>(CANONICAL_CARD_W * 0.03f);
    const int insetY = static_cast<int>(CANONICAL_CARD_H * 0.03f);
    x0 = insetX;
    y0 = insetY;
    xMax = CANONICAL_CARD_W - insetX;
    yMax = CANONICAL_CARD_H - insetY;
  }

  const int cropW = std::max(1, xMax - x0);
  const int cropH = std::max(1, yMax - y0);
  const bool flip180 = (rotationDegrees == 180);

  auto boxAvgY = [&](float* out, int outRows, int outCols) {
    for (int dr = 0; dr < outRows; ++dr) {
      const int srcDr = flip180 ? (outRows - 1 - dr) : dr;
      const int ry0 = y0 + (srcDr * cropH) / outRows;
      const int ry1 = std::min(yMax, std::max(ry0 + 1, y0 + ((srcDr + 1) * cropH) / outRows));
      for (int dc = 0; dc < outCols; ++dc) {
        const int srcDc = flip180 ? (outCols - 1 - dc) : dc;
        const int rx0 = x0 + (srcDc * cropW) / outCols;
        const int rx1 = std::min(xMax, std::max(rx0 + 1, x0 + ((srcDc + 1) * cropW) / outCols));
        double sumClean = 0.0;
        int countClean = 0;
        double sumAll = 0.0;
        int countAll = 0;
        for (int py = ry0; py < ry1; ++py) {
          const uint8_t* row = buf.y + py * CANONICAL_CARD_W;
          for (int px = rx0; px < rx1; ++px) {
            const uint8_t v = row[px];
            sumAll += v;
            ++countAll;
            if (v < static_cast<uint8_t>(GLARE_LUMA_THRESHOLD)) {
              sumClean += v;
              ++countClean;
            }
          }
        }
        out[dr * outCols + dc] = (countClean > 0)
            ? static_cast<float>(sumClean / countClean)
            : (countAll > 0 ? static_cast<float>(sumAll / countAll) : 0.0f);
      }
    }
  };

  float y32[32 * 32];
  float y9x8[9 * 8];
  float cb8[8 * 8];
  float cr8[8 * 8];

  boxAvgY(y32, 32, 32);
  boxAvgY(y9x8, 8, 9);

  for (int dr = 0; dr < 8; ++dr) {
    const int srcDr = flip180 ? (7 - dr) : dr;
    const int ry0 = y0 + (srcDr * cropH) / 8;
    const int ry1 = std::min(yMax, std::max(ry0 + 1, y0 + ((srcDr + 1) * cropH) / 8));
    for (int dc = 0; dc < 8; ++dc) {
      const int srcDc = flip180 ? (7 - dc) : dc;
      const int rx0 = x0 + (srcDc * cropW) / 8;
      const int rx1 = std::min(xMax, std::max(rx0 + 1, x0 + ((srcDc + 1) * cropW) / 8));
      double cbSum = 0.0, crSum = 0.0;
      int count = 0;
      for (int py = ry0; py < ry1; py += 2) {
        const int uy = std::min(CANONICAL_UV_H - 1, py >> 1);
        for (int px = rx0; px < rx1; px += 2) {
          const int ux = std::min(CANONICAL_UV_W - 1, px >> 1);
          cbSum += buf.u[uy * CANONICAL_UV_W + ux];
          crSum += buf.v[uy * CANONICAL_UV_W + ux];
          ++count;
        }
      }
      cb8[dr * 8 + dc] = count > 0 ? static_cast<float>(cbSum / count) : 128.0f;
      cr8[dr * 8 + dc] = count > 0 ? static_cast<float>(crSum / count) : 128.0f;
    }
  }

  return computeHashWordsFromYCbCr(y32, y9x8, cb8, cr8);
}

void buildStitchedTitleCollectorStrip(
    const CanonicalCardBuffer& buf,
    uint8_t* outLuma480x144) {
  constexpr int outW = 480;
  constexpr int titleH = 64;
  constexpr int sepH = 16;
  constexpr int colH = 64;

  // 1. Title band (normal polarity): x=0.04..0.82, y=0.035..0.115
  const float tx0 = CANONICAL_CARD_W * 0.04f;
  const float tw = CANONICAL_CARD_W * 0.78f;
  const float ty0 = CANONICAL_CARD_H * 0.035f;
  const float th = CANONICAL_CARD_H * 0.08f;
  for (int y = 0; y < titleH; ++y) {
    const float sy = ty0 + (static_cast<float>(y) + 0.5f) * th / titleH;
    uint8_t* dst = outLuma480x144 + y * outW;
    for (int x = 0; x < outW; ++x) {
      const float sx = tx0 + (static_cast<float>(x) + 0.5f) * tw / outW;
      dst[x] = sampleBilinear(buf.y, CANONICAL_CARD_W, CANONICAL_CARD_H, sx, sy);
    }
  }

  // 2. Clean 16px white separator band
  std::memset(outLuma480x144 + titleH * outW, 255, sepH * outW);

  // 3. Collector strip (inverted 255-v, 2x upscaled): x=0.03..0.62, y=0.91..0.985
  const float cx0 = CANONICAL_CARD_W * 0.03f;
  const float cw = CANONICAL_CARD_W * 0.59f;
  const float cy0 = CANONICAL_CARD_H * 0.91f;
  const float ch = CANONICAL_CARD_H * 0.075f;
  for (int y = 0; y < colH; ++y) {
    const float sy = cy0 + (static_cast<float>(y) + 0.5f) * ch / colH;
    uint8_t* dst = outLuma480x144 + (titleH + sepH + y) * outW;
    for (int x = 0; x < outW; ++x) {
      const float sx = cx0 + (static_cast<float>(x) + 0.5f) * cw / outW;
      const uint8_t v = sampleBilinear(buf.y, CANONICAL_CARD_W, CANONICAL_CARD_H, sx, sy);
      dst[x] = static_cast<uint8_t>(255 - v);
    }
  }
}

std::vector<CardQuad> detectMultipleCardQuads(
    const uint8_t* pyrY,
    int pyrW,
    int pyrH,
    int maxQuads) {
  std::vector<CardQuad> results;
  if (!pyrY || pyrW < 32 || pyrH < 32 || maxQuads <= 0) return results;

  // Compute adaptive border background estimate (median of outer 2px ring)
  int hist[256] = {0};
  int borderCount = 0;
  for (int y = 0; y < pyrH; ++y) {
    for (int x = 0; x < pyrW; ++x) {
      if (x < 2 || x >= pyrW - 2 || y < 2 || y >= pyrH - 2) {
        ++hist[pyrY[y * pyrW + x]];
        ++borderCount;
      }
    }
  }
  int bgLuma = 128;
  int acc = 0;
  for (int i = 0; i < 256; ++i) {
    acc += hist[i];
    if (acc >= borderCount / 2) {
      bgLuma = i;
      break;
    }
  }

  // Binary mask of foreground card regions (either darker than light bg or brighter than dark bg)
  std::vector<uint8_t> fg(pyrW * pyrH, 0);
  const bool lightBg = bgLuma >= 110;
  for (int y = 1; y < pyrH - 1; ++y) {
    for (int x = 1; x < pyrW - 1; ++x) {
      const int v = pyrY[y * pyrW + x];
      const int gx = std::abs(int(pyrY[y * pyrW + x + 1]) - int(pyrY[y * pyrW + x - 1]));
      const int gy = std::abs(int(pyrY[(y + 1) * pyrW + x]) - int(pyrY[(y - 1) * pyrW + x]));
      if (lightBg) {
        if (v < bgLuma - 28 || (v < bgLuma - 10 && std::max(gx, gy) >= 18)) {
          fg[y * pyrW + x] = 1;
        }
      } else {
        if (v > bgLuma + 28 || std::max(gx, gy) >= 22) {
          fg[y * pyrW + x] = 1;
        }
      }
    }
  }

  std::vector<uint8_t> visited(pyrW * pyrH, 0);
  std::vector<int> queue;
  queue.reserve(pyrW * pyrH / 4);
  const int minArea = std::max(64, (pyrW * pyrH) / 45);

  for (int sy = 2; sy < pyrH - 2; ++sy) {
    for (int sx = 2; sx < pyrW - 2; ++sx) {
      const int startIdx = sy * pyrW + sx;
      if (!fg[startIdx] || visited[startIdx]) continue;

      queue.clear();
      queue.push_back(startIdx);
      visited[startIdx] = 1;
      int minX = sx, maxX = sx, minY = sy, maxY = sy;
      size_t head = 0;
      while (head < queue.size()) {
        const int cur = queue[head++];
        const int cy = cur / pyrW;
        const int cx = cur - cy * pyrW;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const int neighbors[4] = {cur - 1, cur + 1, cur - pyrW, cur + pyrW};
        const bool ok[4] = {cx > 1, cx < pyrW - 2, cy > 1, cy < pyrH - 2};
        for (int k = 0; k < 4; ++k) {
          if (ok[k]) {
            const int n = neighbors[k];
            if (fg[n] && !visited[n]) {
              visited[n] = 1;
              queue.push_back(n);
            }
          }
        }
      }

      if (static_cast<int>(queue.size()) < minArea) continue;
      const float w = static_cast<float>(maxX - minX + 1);
      const float h = static_cast<float>(maxY - minY + 1);
      const float aspect = w / std::max(1.0f, h);
      const bool isPortrait = (aspect >= 0.55f && aspect <= 0.88f);
      const bool isLandscape = (aspect >= 1.15f && aspect <= 1.75f);
      if (!isPortrait && !isLandscape) continue;

      const float nx0 = static_cast<float>(minX) / pyrW;
      const float ny0 = static_cast<float>(minY) / pyrH;
      const float nx1 = static_cast<float>(maxX + 1) / pyrW;
      const float ny1 = static_cast<float>(maxY + 1) / pyrH;
      const float fillRatio = static_cast<float>(queue.size()) / std::max(1.0f, w * h);
      if (fillRatio < 0.45f) continue;

      results.push_back(CardQuad{
          {nx0, ny0}, {nx1, ny0}, {nx1, ny1}, {nx0, ny1},
          isLandscape, fillRatio * (w * h)
      });
    }
  }

  std::sort(results.begin(), results.end(), [](const CardQuad& a, const CardQuad& b) {
    return a.score > b.score;
  });
  if (static_cast<int>(results.size()) > maxQuads) {
    results.resize(maxQuads);
  }
  return results;
}

// ---------------------------------------------------------------------------
// ScannerHashIndex: Progressive 16x16-bit MIH + NEON/Portable SIMD Hamming
// ---------------------------------------------------------------------------

void ScannerHashIndex::build(
    const uint64_t* h0,
    const uint64_t* h1,
    const uint64_t* h2,
    const uint64_t* h3,
    const int32_t* ids,
    const int32_t* oracleRowIds,
    int32_t count) {
  count_ = std::max(0, count);
  h0_.assign(h0, h0 + count_);
  h1_.assign(h1, h1 + count_);
  h2_.assign(h2, h2 + count_);
  h3_.assign(h3, h3 + count_);
  ids_.assign(ids, ids + count_);
  oracleRowIds_.assign(oracleRowIds, oracleRowIds + count_);
  visitedStamp_.assign(count_, 0);
  currentStamp_ = 0;

  for (int c = 0; c < 16; ++c) {
    std::vector<int32_t> counts(65536, 0);
    const int wordIdx = c >> 2;
    const int shift = (c & 3) * 16;
    const uint64_t* wArr = (wordIdx == 0) ? h0_.data()
                         : (wordIdx == 1) ? h1_.data()
                         : (wordIdx == 2) ? h2_.data() : h3_.data();

    for (int32_t i = 0; i < count_; ++i) {
      const uint16_t key = static_cast<uint16_t>((wArr[i] >> shift) & 0xFFFFu);
      ++counts[key];
    }

    bucketOffsets_[c].resize(65537);
    int32_t sum = 0;
    for (int k = 0; k < 65536; ++k) {
      bucketOffsets_[c][k] = sum;
      sum += counts[k];
    }
    bucketOffsets_[c][65536] = sum;

    std::vector<int32_t> cursor(bucketOffsets_[c].begin(), bucketOffsets_[c].begin() + 65536);
    bucketEntries_[c].resize(count_);
    for (int32_t i = 0; i < count_; ++i) {
      const uint16_t key = static_cast<uint16_t>((wArr[i] >> shift) & 0xFFFFu);
      bucketEntries_[c][cursor[key]++] = i;
    }
  }
}

int32_t ScannerHashIndex::nextStamp() const {
  ++currentStamp_;
  if (currentStamp_ >= 0x7FFFFFF0) {
    std::fill(visitedStamp_.begin(), visitedStamp_.end(), 0);
    currentStamp_ = 1;
  }
  return currentStamp_;
}

HashSearchResult ScannerHashIndex::finalizeResult(
    int32_t bestIdx,
    int32_t bestOracle,
    int32_t bestDist,
    int32_t secondDiffOracleDist,
    int32_t secondSameOracleDist,
    bool isMonochrome,
    float glareRatio,
    int32_t checked) const {
  const int32_t maxBits = isMonochrome ? 128 : 256;
  if (bestIdx < 0) {
    return HashSearchResult{false, 0, 0, maxBits, maxBits, -1, 0, false, false, 0, checked};
  }

  const int32_t effSecondDiff = (secondDiffOracleDist > maxBits) ? maxBits : secondDiffOracleDist;
  const int32_t effSecondSame = (secondSameOracleDist > maxBits) ? -1 : secondSameOracleDist;
  const int32_t margin = effSecondDiff - bestDist;
  const bool glareDowngraded = glareRatio > GLARE_DOWNGRADE_RATIO;
  const bool printingAmbiguous =
      (effSecondSame >= 0) && ((effSecondSame - bestDist) < SAME_ORACLE_MIN_MARGIN);

  int8_t tier = 0;
  if (isMonochrome) {
    if (bestDist <= MONO_MAX_DIST && margin >= MONO_MIN_MARGIN) tier = 1;
  } else {
    if (bestDist <= TIER_A_MAX_DIST && margin >= TIER_A_MIN_MARGIN) {
      tier = glareDowngraded ? 1 : 2;
    } else if (bestDist <= TIER_B_MAX_DIST && margin >= TIER_B_MIN_MARGIN) {
      tier = 1;
    }
  }

  return HashSearchResult{
      tier > 0,
      ids_[bestIdx],
      bestOracle,
      bestDist,
      effSecondDiff,
      effSecondSame,
      margin,
      printingAmbiguous,
      glareDowngraded,
      tier,
      checked,
  };
}

HashSearchResult ScannerHashIndex::querySimdBruteForce(
    const ComputedHash256& query,
    float glareRatio) const {
  const int32_t maxBits = query.isMonochrome ? 128 : 256;
  int32_t bestDist = maxBits + 1;
  int32_t bestIdx = -1;
  int32_t bestOracle = -1;
  int32_t secondDiffOracleDist = maxBits + 1;

  const uint64_t q0 = query.h0;
  const uint64_t q1 = query.h1;
  const uint64_t q2 = query.h2;
  const uint64_t q3 = query.h3;
  const uint64_t* p0 = h0_.data();
  const uint64_t* p1 = h1_.data();
  const uint64_t* p2 = h2_.data();
  const uint64_t* p3 = h3_.data();
  const int32_t* oracles = oracleRowIds_.data();

#if MANADRAIN_HAS_NEON
  const uint64x2_t vq0 = vdupq_n_u64(q0);
  const uint64x2_t vq1 = vdupq_n_u64(q1);
  const uint64x2_t vq2 = vdupq_n_u64(q2);
  const uint64x2_t vq3 = vdupq_n_u64(q3);
  int32_t i = 0;
  for (; i + 1 < count_; i += 2) {
    uint8x16_t cnt = vcntq_u8(vreinterpretq_u8_u64(veorq_u64(vq0, vld1q_u64(p0 + i))));
    cnt = vaddq_u8(cnt, vcntq_u8(vreinterpretq_u8_u64(veorq_u64(vq1, vld1q_u64(p1 + i)))));
    if (!query.isMonochrome) {
      cnt = vaddq_u8(cnt, vcntq_u8(vreinterpretq_u8_u64(veorq_u64(vq2, vld1q_u64(p2 + i)))));
      cnt = vaddq_u8(cnt, vcntq_u8(vreinterpretq_u8_u64(veorq_u64(vq3, vld1q_u64(p3 + i)))));
    }
    const uint64x2_t sum64 = vpaddlq_u32(vpaddlq_u16(vpaddlq_u8(cnt)));
    const int32_t dA = static_cast<int32_t>(vgetq_lane_u64(sum64, 0));
    const int32_t dB = static_cast<int32_t>(vgetq_lane_u64(sum64, 1));
    for (int lane = 0; lane < 2; ++lane) {
      const int32_t idx = i + lane;
      const int32_t d = (lane == 0) ? dA : dB;
      const int32_t oracle = oracles[idx];
      if (d < bestDist) {
        if (bestIdx >= 0 && oracle != bestOracle) {
          secondDiffOracleDist = std::min(secondDiffOracleDist, bestDist);
        }
        bestDist = d;
        bestIdx = idx;
        bestOracle = oracle;
      } else if (oracle != bestOracle && d < secondDiffOracleDist) {
        secondDiffOracleDist = d;
      }
    }
  }
  for (; i < count_; ++i) {
#else
  for (int32_t i = 0; i < count_; ++i) {
#endif
    int32_t d = popcnt64(q0 ^ p0[i]) + popcnt64(q1 ^ p1[i]);
    if (!query.isMonochrome) {
      d += popcnt64(q2 ^ p2[i]) + popcnt64(q3 ^ p3[i]);
    }
    const int32_t oracle = oracles[i];
    if (d < bestDist) {
      if (bestIdx >= 0 && oracle != bestOracle) {
        secondDiffOracleDist = std::min(secondDiffOracleDist, bestDist);
      }
      bestDist = d;
      bestIdx = i;
      bestOracle = oracle;
    } else if (oracle != bestOracle && d < secondDiffOracleDist) {
      secondDiffOracleDist = d;
    }
  }

  int32_t secondSameOracleDist = maxBits + 1;
  if (bestIdx >= 0) {
    for (int32_t i = 0; i < count_; ++i) {
      if (i != bestIdx && oracles[i] == bestOracle) {
        int32_t d = popcnt64(q0 ^ p0[i]) + popcnt64(q1 ^ p1[i]);
        if (!query.isMonochrome) {
          d += popcnt64(q2 ^ p2[i]) + popcnt64(q3 ^ p3[i]);
        }
        if (d < secondSameOracleDist) secondSameOracleDist = d;
      }
    }
  }

  return finalizeResult(
      bestIdx, bestOracle, bestDist, secondDiffOracleDist, secondSameOracleDist,
      query.isMonochrome, glareRatio, count_);
}

HashSearchResult ScannerHashIndex::queryMih(
    const ComputedHash256& query,
    float glareRatio) const {
  if (count_ <= 0) {
    return finalizeResult(-1, -1, 256, 256, 256, query.isMonochrome, glareRatio, 0);
  }

  const int32_t maxBits = query.isMonochrome ? 128 : 256;
  const int chunkCount = query.isMonochrome ? 8 : 16;
  const int32_t stamp = nextStamp();

  int32_t bestDist = maxBits + 1;
  int32_t bestIdx = -1;
  int32_t bestOracle = -1;
  int32_t secondDiffOracleDist = maxBits + 1;
  int32_t secondSameOracleDist = maxBits + 1;
  int32_t checked = 0;

  const uint64_t q0 = query.h0;
  const uint64_t q1 = query.h1;
  const uint64_t q2 = query.h2;
  const uint64_t q3 = query.h3;
  const uint64_t* p0 = h0_.data();
  const uint64_t* p1 = h1_.data();
  const uint64_t* p2 = h2_.data();
  const uint64_t* p3 = h3_.data();
  const int32_t* oracles = oracleRowIds_.data();
  int32_t* stamps = visitedStamp_.data();

  auto evalBucket = [&](int chunk, uint16_t key) {
    const int32_t start = bucketOffsets_[chunk][key];
    const int32_t end = bucketOffsets_[chunk][key + 1];
    const int32_t* entries = bucketEntries_[chunk].data();
    for (int32_t p = start; p < end; ++p) {
      const int32_t idx = entries[p];
      if (stamps[idx] == stamp) continue;
      stamps[idx] = stamp;
      ++checked;

      int32_t d = popcnt64(q0 ^ p0[idx]) + popcnt64(q1 ^ p1[idx]);
      if (!query.isMonochrome) {
        d += popcnt64(q2 ^ p2[idx]) + popcnt64(q3 ^ p3[idx]);
      }
      const int32_t oracle = oracles[idx];
      if (d < bestDist) {
        if (bestIdx >= 0) {
          if (oracle != bestOracle) {
            secondDiffOracleDist = std::min(secondDiffOracleDist, bestDist);
            secondSameOracleDist = maxBits + 1;
          } else {
            secondSameOracleDist = bestDist;
          }
        }
        bestDist = d;
        bestIdx = idx;
        bestOracle = oracle;
      } else if (oracle != bestOracle) {
        if (d < secondDiffOracleDist) secondDiffOracleDist = d;
      } else if (idx != bestIdx && d < secondSameOracleDist) {
        secondSameOracleDist = d;
      }
    }
  };

  uint16_t keys[16];
  for (int c = 0; c < chunkCount; ++c) {
    keys[c] = extractChunk16(query, c);
  }

  // Radius 0
  for (int c = 0; c < chunkCount; ++c) {
    evalBucket(c, keys[c]);
  }
  // Radius 1 (exact for d <= 31 in 256-bit or d <= 15 in 128-bit)
  for (int c = 0; c < chunkCount; ++c) {
    const uint16_t k = keys[c];
    for (int b = 0; b < 16; ++b) {
      evalBucket(c, static_cast<uint16_t>(k ^ (1u << b)));
    }
  }

  // Pigeonhole lower bound: after Radius 1, EVERY unvisited hash in the table
  // has Hamming distance >= 32 (256-bit). If bestDist <= 15 and even the conservative
  // bound min(secondDiffOracleDist, 32) - bestDist >= 16, Tier A is mathematically guaranteed!
  const int32_t r1LowerBound = std::min(secondDiffOracleDist, 32);
  const bool canStopAfterR1 =
      !query.isMonochrome &&
      bestIdx >= 0 &&
      bestDist <= 15 &&
      (r1LowerBound - bestDist) >= TIER_A_MIN_MARGIN;

  if (!canStopAfterR1) {
    // Radius 2 (exact for d <= 47 in 256-bit or d <= 23 in 128-bit)
    for (int c = 0; c < chunkCount; ++c) {
      const uint16_t k = keys[c];
      for (int b1 = 0; b1 < 16; ++b1) {
        const uint16_t k1 = static_cast<uint16_t>(k ^ (1u << b1));
        for (int b2 = b1 + 1; b2 < 16; ++b2) {
          evalBucket(c, static_cast<uint16_t>(k1 ^ (1u << b2)));
        }
      }
    }
    // Exact runner-up verification: after Radius 2, every unvisited entry has d >= 48 (256-bit)
    // or d >= 24 (128-bit). Verify unvisited entries only when bestDist is in the borderline
    // acceptance zone where an unvisited runner-up could change the tier or printingAmbiguous flag.
    const int32_t maxCandidateDist = query.isMonochrome ? MONO_MAX_DIST : TIER_B_MAX_DIST;
    if (bestIdx >= 0 && bestDist <= maxCandidateDist) {
      const int32_t r2LowerBound = query.isMonochrome ? 24 : 48;
      const int32_t minAcceptMargin = query.isMonochrome ? MONO_MIN_MARGIN : TIER_B_MIN_MARGIN;
      const int32_t requiredDiffMargin = query.isMonochrome
          ? MONO_MIN_MARGIN
          : (bestDist <= TIER_A_MAX_DIST ? TIER_A_MIN_MARGIN : TIER_B_MIN_MARGIN);
      const bool needsDiffVerify =
          secondDiffOracleDist > r2LowerBound &&
          (secondDiffOracleDist - bestDist) >= minAcceptMargin &&
          (r2LowerBound - bestDist) < requiredDiffMargin;
      const bool needsSameVerify =
          secondSameOracleDist > r2LowerBound &&
          (r2LowerBound - bestDist) < SAME_ORACLE_MIN_MARGIN;

      if (needsDiffVerify || needsSameVerify) {
        for (int32_t idx = 0; idx < count_; ++idx) {
          if (stamps[idx] == stamp) continue;
          ++checked;
          int32_t d = popcnt64(q0 ^ p0[idx]) + popcnt64(q1 ^ p1[idx]);
          if (!query.isMonochrome) {
            d += popcnt64(q2 ^ p2[idx]) + popcnt64(q3 ^ p3[idx]);
          }
          const int32_t oracle = oracles[idx];
          if (oracle != bestOracle) {
            if (d < secondDiffOracleDist) secondDiffOracleDist = d;
          } else if (idx != bestIdx && d < secondSameOracleDist) {
            secondSameOracleDist = d;
          }
        }
      }
    }
  }

  return finalizeResult(
      bestIdx, bestOracle, bestDist, secondDiffOracleDist, secondSameOracleDist,
      query.isMonochrome, glareRatio, checked);
}

}  // namespace manadrain
