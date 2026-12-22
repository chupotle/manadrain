/**
 * Pure-TS reference implementation of ManaDrain's fast light-background card-bounds
 * detector (mirrors the native Kotlin & Swift `<0.5 ms` Y-plane algorithms) plus
 * card-rect inset and overlay smoothing helpers.
 */

import type { NormalizedCardRect } from './nativeOcrPlugin';

export const CARD_INTERIOR_INSET_FRACTION = 0.08;
const BOUNDS_GRID_SIZE = 64;

function clamp(value: number, minVal: number, maxVal: number): number {
  return Math.min(Math.max(value, minVal), maxVal);
}

/**
 * Insets a normalized card rectangle uniformly on all four sides (default 8%)
 * so Stage 0 luma/glare statistics evaluate strictly inside the card interior,
 * excluding identical black card borders and bright white chute walls.
 */
export function insetCardRect(
  rect: NormalizedCardRect,
  insetFraction = CARD_INTERIOR_INSET_FRACTION,
): NormalizedCardRect {
  const f = clamp(insetFraction, 0, 0.25);
  const insetX = rect.width * f;
  const insetY = rect.height * f;
  const x = clamp(rect.x + insetX, 0, 0.92);
  const y = clamp(rect.y + insetY, 0, 0.92);
  const width = clamp(rect.width * (1 - 2 * f), 0.08, 1 - x);
  const height = clamp(rect.height * (1 - 2 * f), 0.08, 1 - y);
  return { x, y, width, height };
}

function findLongestSpan(active: readonly boolean[]): [number, number] | null {
  const n = active.length;
  const bridged = active.slice();
  for (let i = 1; i < n - 1; i++) {
    if (!bridged[i] && active[i - 1] && active[i + 1]) {
      bridged[i] = true;
    }
  }

  let bestStart = -1;
  let bestEnd = -1;
  let bestLen = 0;
  const center = (n - 1) / 2;

  let i = 0;
  while (i < n) {
    if (!bridged[i]) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < n && bridged[i]) {
      i += 1;
    }
    const end = i - 1;
    const len = end - start + 1;
    if (len > bestLen) {
      bestStart = start;
      bestEnd = end;
      bestLen = len;
    } else if (len === bestLen && bestStart >= 0) {
      const mid = (start + end) / 2;
      const bestMid = (bestStart + bestEnd) / 2;
      if (Math.abs(mid - center) < Math.abs(bestMid - center)) {
        bestStart = start;
        bestEnd = end;
      }
    }
  }

  return bestStart >= 0 ? [bestStart, bestEnd] : null;
}

/**
 * Detects a portrait MTG card bounding box on a lighter background (e.g. a white
 * 3D-printed card-slinger chute) from an upright 8-bit luma plane.
 *
 * Returns `null` when the background is not clearly lighter than the card (e.g. dark playmat)
 * or when bounds fail MTG card size/aspect sanity checks, allowing callers to fall back
 * cleanly to `DEFAULT_CARD_GUIDE_RECT`.
 */
export function detectCardBoundsOnLightBg(
  uprightWidth: number,
  uprightHeight: number,
  sampleLuma: (ux: number, uy: number) => number,
): NormalizedCardRect | null {
  if (uprightWidth < 64 || uprightHeight < 64) {
    return null;
  }

  const g = BOUNDS_GRID_SIZE;
  const grid = new Int32Array(g * g);
  const borderHist = new Int32Array(256);
  let borderCount = 0;
  let centerSum = 0;
  let centerCount = 0;

  for (let gy = 0; gy < g; gy++) {
    const uy = clamp(Math.floor(((gy + 0.5) * uprightHeight) / g), 0, uprightHeight - 1);
    const rowOffset = gy * g;
    const isBorderRow = gy < 3 || gy >= g - 3;
    const isCenterRow = gy >= 20 && gy <= 43;

    for (let gx = 0; gx < g; gx++) {
      const ux = clamp(Math.floor(((gx + 0.5) * uprightWidth) / g), 0, uprightWidth - 1);
      const luma = clamp(Math.round(sampleLuma(ux, uy)), 0, 255);
      grid[rowOffset + gx] = luma;

      if (isBorderRow || gx < 3 || gx >= g - 3) {
        borderHist[luma] = (borderHist[luma] ?? 0) + 1;
        borderCount += 1;
      }
      if (isCenterRow && gx >= 20 && gx <= 43) {
        centerSum += luma;
        centerCount += 1;
      }
    }
  }

  if (borderCount === 0 || centerCount === 0) {
    return null;
  }

  const p75Target = Math.floor((borderCount * 3) / 4);
  let acc = 0;
  let bgLuma = 0;
  for (let i = 0; i < 256; i++) {
    acc += borderHist[i] ?? 0;
    if (acc >= p75Target) {
      bgLuma = i;
      break;
    }
  }

  const centerLuma = centerSum / centerCount;
  if (bgLuma < 120 || bgLuma - centerLuma < 18) {
    return null;
  }

  const darkCutoff = bgLuma - 28;
  const edgeLumaCutoff = bgLuma - 8;
  const isCard = new Array<boolean>(g * g).fill(false);

  for (let gy = 1; gy < g - 1; gy++) {
    const rowOffset = gy * g;
    for (let gx = 1; gx < g - 1; gx++) {
      const idx = rowOffset + gx;
      const c = grid[idx]!;
      if (c < darkCutoff) {
        isCard[idx] = true;
      } else if (c < edgeLumaCutoff) {
        const l = grid[idx - 1]!;
        const r = grid[idx + 1]!;
        const u = grid[idx - g]!;
        const d = grid[idx + g]!;
        const maxGrad = Math.max(
          Math.abs(c - l),
          Math.abs(c - r),
          Math.abs(c - u),
          Math.abs(c - d),
        );
        if (maxGrad >= 18) {
          isCard[idx] = true;
        }
      }
    }
  }

  // Pass 1: initial row span across inner columns [2..61]
  const rowActive = new Array<boolean>(g).fill(false);
  for (let gy = 1; gy < g - 1; gy++) {
    const rowOffset = gy * g;
    let count = 0;
    for (let gx = 2; gx < g - 2; gx++) {
      if (isCard[rowOffset + gx]) count += 1;
    }
    rowActive[gy] = count >= 15;
  }

  const initialRowSpan = findLongestSpan(rowActive);
  if (!initialRowSpan) return null;
  let [topRow, bottomRow] = initialRowSpan;
  const initialRowCount = bottomRow - topRow + 1;
  if (initialRowCount < 16) return null;

  // Pass 2: column span strictly within [topRow..bottomRow]
  const colThreshold = Math.max(4, Math.floor(initialRowCount * 0.25));
  const colActive = new Array<boolean>(g).fill(false);
  for (let gx = 1; gx < g - 1; gx++) {
    let count = 0;
    for (let gy = topRow; gy <= bottomRow; gy++) {
      if (isCard[gy * g + gx]) count += 1;
    }
    colActive[gx] = count >= colThreshold;
  }

  const colSpan = findLongestSpan(colActive);
  if (!colSpan) return null;
  const [leftCol, rightCol] = colSpan;
  const colCount = rightCol - leftCol + 1;
  if (colCount < 14) return null;

  // Pass 3: refine [topRow..bottomRow] strictly within [leftCol..rightCol]
  const refinedRowThreshold = Math.max(4, Math.floor(colCount * 0.25));
  const refinedRowActive = new Array<boolean>(g).fill(false);
  for (let gy = 1; gy < g - 1; gy++) {
    const rowOffset = gy * g;
    let count = 0;
    for (let gx = leftCol; gx <= rightCol; gx++) {
      if (isCard[rowOffset + gx]) count += 1;
    }
    refinedRowActive[gy] = count >= refinedRowThreshold;
  }
  const refinedSpan = findLongestSpan(refinedRowActive);
  if (refinedSpan && refinedSpan[1] - refinedSpan[0] + 1 >= 16) {
    topRow = refinedSpan[0];
    bottomRow = refinedSpan[1];
  }

  const x = leftCol / g;
  const y = topRow / g;
  const width = (rightCol - leftCol + 1) / g;
  const height = (bottomRow - topRow + 1) / g;

  if (width < 0.3 || width > 0.95 || height < 0.35 || height > 0.92) {
    return null;
  }

  const physAspect = (width * uprightWidth) / Math.max(1, height * uprightHeight);
  if (physAspect < 0.45 || physAspect > 1.15) {
    return null;
  }

  const clampedX = clamp(x, 0, 0.9);
  const clampedY = clamp(y, 0, 0.9);
  const clampedW = clamp(width, 0.3, 1 - clampedX);
  const clampedH = clamp(height, 0.35, 1 - clampedY);
  return {
    x: clampedX,
    y: clampedY,
    width: clampedW,
    height: clampedH,
  };
}

/**
 * Returns `true` when two detected card rectangles differ meaningfully enough
 * to justify updating the React overlay layout (prevents redundant 8fps re-renders).
 */
export function hasCardRectChangedSignificantly(
  prev: NormalizedCardRect | null,
  next: NormalizedCardRect | null,
  epsilon = 0.015,
): boolean {
  if (prev === null && next === null) return false;
  if (prev === null || next === null) return true;
  return (
    Math.abs(prev.x - next.x) >= epsilon ||
    Math.abs(prev.y - next.y) >= epsilon ||
    Math.abs(prev.width - next.width) >= epsilon ||
    Math.abs(prev.height - next.height) >= epsilon
  );
}
