/**
 * Typed wrapper around ManaDrain's thin native VisionCamera v4 dual-ROI OCR
 * Frame Processor Plugin (`"scanCardRois"`).
 *
 * Gracefully returns `null` when the native module is unavailable (e.g. Node/Vitest,
 * simulator without native build, or Expo Go).
 */

import type { Frame, FrameProcessorPlugin } from 'react-native-vision-camera';

export const MANADRAIN_OCR_PLUGIN_NAME = 'scanCardRois';

export interface NormalizedCardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Default portrait card guide rectangle in normalized [0, 1] viewport coordinates
 * sized to match real phone framing cleanly above the bottom quick-action pill.
 */
export const DEFAULT_CARD_GUIDE_RECT: NormalizedCardRect = {
  x: 0.08,
  y: 0.14,
  width: 0.84,
  height: 0.66,
};

/** Full-frame region used for Stage 0 sharpness (4x4 top-quartile tiles), luma, glare, and 8x8 signature. */
export const FULL_FRAME_STATS_RECT: NormalizedCardRect = {
  x: 0.05,
  y: 0.05,
  width: 0.9,
  height: 0.9,
};

/** Fast upper-half title-first OCR crop (`y: 0.04..0.52`, downscaled to max 480px width). */
export const FAST_TITLE_OCR_REGION: NormalizedCardRect = {
  x: 0.0,
  y: 0.04,
  width: 1.0,
  height: 0.48,
};

/** Lower-half smart fallback OCR crop (`y: 0.48..1.0`) used only if fast title pass finds 0 lines. */
export const LOWER_FALLBACK_OCR_REGION: NormalizedCardRect = {
  x: 0.0,
  y: 0.48,
  width: 1.0,
  height: 0.52,
};

/** Full upright frame OCR crop (normal polarity) capturing cards anywhere in frame. */
export const FULL_CARD_OCR_REGION: NormalizedCardRect = {
  x: 0.0,
  y: 0.0,
  width: 1.0,
  height: 1.0,
};

/** Sharper high-res bottom-left dark-inverted collector OCR crop (Task B, always inverted + 2x upscale). */
export const COLLECTOR_OCR_REGION: NormalizedCardRect = {
  x: 0.0,
  y: 0.55,
  width: 0.85,
  height: 0.45,
};

/** Async dark-borderless title fallback crop (inverted) when fast title pass finds no candidate lines. */
export const DARK_TITLE_FALLBACK_REGION: NormalizedCardRect = {
  x: 0.0,
  y: 0.0,
  width: 1.0,
  height: 0.6,
};

/** Legacy relative ROI strip parameters retained for native call compatibility. */
export const DEFAULT_OCR_ROI_BANDS = {
  titleYStart: 0.02,
  titleYEnd: 0.15,
  titleXStart: 0.03,
  titleXEnd: 0.8,
  bottomYStart: 0.85,
  bottomYEnd: 0.97,
  bottomXStart: 0.02,
  bottomXEnd: 0.65,
} as const;

export interface NativeOcrCallOptions {
  cardRect?: NormalizedCardRect;
  titleYStart?: number;
  titleYEnd?: number;
  titleXStart?: number;
  titleXEnd?: number;
  bottomYStart?: number;
  bottomYEnd?: number;
  bottomXStart?: number;
  bottomXEnd?: number;
  minSharpness?: number;
  maxGlareRatio?: number;
  minMeanLuma?: number;
  maxMotionDelta?: number;
  runOcr?: boolean;
  skipOcrIfGated?: boolean;
  enhanceContrast?: boolean;
  recognitionLevel?: 'fast' | 'accurate';
  ocrTimeoutMs?: number;
  isLatched?: boolean;
  /**
   * Compact comma-separated luma signature serialized on the JS thread and stored
   * in a primitive `ISharedValue<string>` so the VisionCamera worklet thread never
   * touches a `react-native-worklets-core` `JsiArrayWrapper` (which can SIGABRT
   * with `FORTIFY: pthread_mutex_lock called on a destroyed mutex` under concurrent reassignment).
   */
  latchedSignatureCsv?: string;
  /**
   * @deprecated Legacy/unit-test fallback only. Worklets MUST pass primitive
   * `latchedSignatureCsv` instead of an array SharedValue.
   */
  latchedSignature?: readonly number[] | null;
  wakeOcrDelta?: number;
  /** Keep native OCR awake briefly while latched to refine a canonical_fallback commit via collector strip. */
  pendingRefine?: boolean;
  /** Keep native OCR awake while MultiFrameVoter is mid-vote or refining so Frame 2 always arrives. */
  forceWakeOcr?: boolean;
  /** Comma-separated active Set Lock codes (primitive string — worklet safe). */
  setLockCodesCsv?: string;
  /** Enable multi-card simultaneous quad detection (binder/table mode). */
  multiCardMode?: boolean;
}

export type NativeArtHashMatchKind = 'full_card' | 'art_crop' | 'neural_embedding';
export type NativeCardBoundsSource = 'light_bg' | 'edge_quad' | 'homography_quad' | 'guide';

export interface NativeArtHashMatch {
  artId: number;
  oracleRowId: number;
  distance: number;
  margin: number;
  tier: 'A' | 'B';
  orientation: 0 | 90 | 180 | 270;
  hashDurationMs: number;
  matchKind?: NativeArtHashMatchKind;
  printingRowId?: number;
  /** Runner-up Hamming distance among OTHER printings of the SAME oracle card. */
  sameOracleMargin?: number;
  /** True when another printing of the same oracle card is within 10 bits (needs collector/symbol confirmation). */
  printingAmbiguous?: boolean;
  /** Specular glare fraction (0..1) inside the art box on the rectified card. */
  artGlareRatio?: number;
}

export interface NativeArtHashDebug {
  loadedCount: number;
  fullCount?: number;
  usedBounds: boolean;
  boundsSource?: NativeCardBoundsSource;
  bestDist: number;
  margin: number;
  rect?: NormalizedCardRect;
  /** Per-stage native profiling spans (ms). */
  pyramidMs?: number;
  boundsMs?: number;
  rectifyMs?: number;
  hashMs?: number;
  searchMs?: number;
  glareRatio?: number;
}

export interface NativeOcrFrameResult {
  titleText: string;
  bottomText: string;
  titleConfidence: number;
  bottomConfidence: number;
  meanLuma: number;
  sharpness: number;
  glareRatio: number;
  lumaSignature: number[];
  ocrSkipped: boolean;
  nativeMs: number;
  /** End-to-end wall-clock ms spent in the background native ML Kit / Apple Vision OCR pass. */
  ocrDurationMs?: number;
  timestampMs?: number;
  /** Top-to-bottom plausible title candidate lines across the upright frame (up to 8). */
  candidateLines?: string[];
  /** Tight card rectangle detected on a light background or edge quad, when available. */
  detectedCardRect?: NormalizedCardRect;
  /** Multiple card rectangles detected in binder/table multi-card mode. */
  multiCardRects?: NormalizedCardRect[];
  /** Multiple visual matches detected simultaneously in binder/table multi-card mode. */
  multiCardMatches?: NativeArtHashMatch[];
  /** True when delivered asynchronously from a completed background ML Kit / Vision pass. */
  asyncResult?: boolean;
  /** Native Stage 0.5 sub-ms 256-bit YCbCr perceptual art-hash match, when hit. */
  artMatch?: NativeArtHashMatch;
  /** Lightweight Art-Hash diagnostic telemetry when Stage 0.5 ran and fell back to OCR. */
  artHashDebug?: NativeArtHashDebug;
}

let cachedPlugin: FrameProcessorPlugin | null | undefined;

interface VisionCameraProxyLike {
  initFrameProcessorPlugin?: (
    name: string,
    options: Record<string, unknown>,
  ) => FrameProcessorPlugin | undefined;
}

function resolveVisionCameraProxy(): VisionCameraProxyLike | null {
  try {
    // Dynamic require keeps pure-TS Vitest tests runnable in Node without RN native bindings
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-vision-camera') as {
      VisionCameraProxy?: VisionCameraProxyLike;
    };
    return mod?.VisionCameraProxy ?? null;
  } catch {
    return null;
  }
}

/**
 * Lazily initializes and caches the `"scanCardRois"` native VisionCamera plugin.
 * Returns `null` when running outside a native dev build.
 */
export function getNativeOcrPlugin(
  initOptions: { recognitionLevel?: 'fast' | 'accurate' } = {},
): FrameProcessorPlugin | null {
  if (cachedPlugin !== undefined) {
    return cachedPlugin;
  }
  const proxy = resolveVisionCameraProxy();
  if (!proxy?.initFrameProcessorPlugin) {
    cachedPlugin = null;
    return null;
  }
  try {
    const instance = proxy.initFrameProcessorPlugin(MANADRAIN_OCR_PLUGIN_NAME, {
      recognitionLevel: initOptions.recognitionLevel ?? 'fast',
    });
    cachedPlugin = instance ?? null;
  } catch {
    cachedPlugin = null;
  }
  return cachedPlugin;
}

/** Resets cached plugin reference (useful for tests). */
export function resetNativeOcrPluginCache(): void {
  cachedPlugin = undefined;
}

/**
 * Safely coerces the untyped dictionary returned from JSI/native Kotlin/Swift
 * into a strongly-typed `NativeOcrFrameResult`.
 */
export function coerceNativeOcrResult(
  raw: unknown,
  timestampMs?: number,
): NativeOcrFrameResult | null {
  'worklet';
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const dict = raw as Record<string, unknown>;
  const rawSig = dict.lumaSignature;
  const lumaSignature: number[] = [];
  if (Array.isArray(rawSig)) {
    for (let i = 0; i < rawSig.length; i++) {
      const n = Number(rawSig[i]);
      lumaSignature.push(Number.isFinite(n) ? n : 0);
    }
  }

  const result: NativeOcrFrameResult = {
    titleText: typeof dict.titleText === 'string' ? dict.titleText : '',
    bottomText: typeof dict.bottomText === 'string' ? dict.bottomText : '',
    titleConfidence:
      typeof dict.titleConfidence === 'number' && Number.isFinite(dict.titleConfidence)
        ? dict.titleConfidence
        : 0,
    bottomConfidence:
      typeof dict.bottomConfidence === 'number' && Number.isFinite(dict.bottomConfidence)
        ? dict.bottomConfidence
        : 0,
    meanLuma:
      typeof dict.meanLuma === 'number' && Number.isFinite(dict.meanLuma)
        ? dict.meanLuma
        : 0,
    sharpness:
      typeof dict.sharpness === 'number' && Number.isFinite(dict.sharpness)
        ? dict.sharpness
        : 0,
    glareRatio:
      typeof dict.glareRatio === 'number' && Number.isFinite(dict.glareRatio)
        ? dict.glareRatio
        : 0,
    lumaSignature,
    ocrSkipped: Boolean(dict.ocrSkipped),
    nativeMs:
      typeof dict.nativeMs === 'number' && Number.isFinite(dict.nativeMs)
        ? dict.nativeMs
        : 0,
    timestampMs,
  };

  const rawCandidateLines = dict.candidateLines;
  if (Array.isArray(rawCandidateLines) && rawCandidateLines.length > 0) {
    const candidateLines: string[] = [];
    for (let i = 0; i < rawCandidateLines.length; i++) {
      const item = rawCandidateLines[i];
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          candidateLines.push(trimmed);
        }
      }
    }
    if (candidateLines.length > 0) {
      result.candidateLines = candidateLines;
    }
  }

  const rawRect = dict.detectedCardRect;
  if (rawRect && typeof rawRect === 'object') {
    const r = rawRect as Record<string, unknown>;
    const x = Number(r.x);
    const y = Number(r.y);
    const width = Number(r.width);
    const height = Number(r.height);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    ) {
      result.detectedCardRect = { x, y, width, height };
    }
  }

  if (dict.asyncResult === true) {
    result.asyncResult = true;
  }

  if (
    typeof dict.ocrDurationMs === 'number' &&
    Number.isFinite(dict.ocrDurationMs) &&
    dict.ocrDurationMs > 0
  ) {
    result.ocrDurationMs = dict.ocrDurationMs;
  }

  const rawArt = dict.artMatch;
  if (rawArt && typeof rawArt === 'object') {
    const a = rawArt as Record<string, unknown>;
    const artId = Number(a.artId);
    const oracleRowId = Number(a.oracleRowId);
    const distance = Number(a.distance);
    const margin = Number(a.margin);
    const tier = a.tier === 'A' ? 'A' : a.tier === 'B' ? 'B' : null;
    const rawOri = Number(a.orientation);
    const orientation: 0 | 90 | 180 | 270 =
      rawOri === 90 ? 90 : rawOri === 180 ? 180 : rawOri === 270 ? 270 : 0;
    const hashDurationMs = Number(a.hashDurationMs);
    const matchKind: NativeArtHashMatchKind | undefined =
      a.matchKind === 'full_card'
        ? 'full_card'
        : a.matchKind === 'art_crop'
          ? 'art_crop'
          : a.matchKind === 'neural_embedding'
            ? 'neural_embedding'
            : undefined;
    const printingRowId = Number(a.printingRowId);
    const hasValidId =
      ((matchKind === 'full_card' || matchKind === 'neural_embedding') &&
        Number.isFinite(printingRowId) &&
        printingRowId > 0) ||
      (Number.isFinite(artId) && artId > 0);
    if (
      hasValidId &&
      Number.isFinite(oracleRowId) &&
      Number.isFinite(distance) &&
      Number.isFinite(margin) &&
      tier !== null
    ) {
      const coercedMatch: NativeArtHashMatch = {
        artId: Number.isFinite(artId) && artId > 0 ? Math.trunc(artId) : 0,
        oracleRowId: Math.trunc(oracleRowId),
        distance: Math.trunc(distance),
        margin: Math.trunc(margin),
        tier,
        orientation,
        hashDurationMs: Number.isFinite(hashDurationMs) && hashDurationMs >= 0 ? hashDurationMs : 0,
      };
      if (matchKind !== undefined) {
        coercedMatch.matchKind = matchKind;
      }
      if (Number.isFinite(printingRowId) && printingRowId > 0) {
        coercedMatch.printingRowId = Math.trunc(printingRowId);
      }
      const sameOracleMargin = Number(a.sameOracleMargin);
      if (a.sameOracleMargin !== undefined && Number.isFinite(sameOracleMargin)) {
        coercedMatch.sameOracleMargin = Math.trunc(sameOracleMargin);
      }
      if (a.printingAmbiguous === true) {
        coercedMatch.printingAmbiguous = true;
      }
      const artGlareRatio = Number(a.artGlareRatio);
      if (a.artGlareRatio !== undefined && Number.isFinite(artGlareRatio) && artGlareRatio >= 0) {
        coercedMatch.artGlareRatio = artGlareRatio;
      }
      result.artMatch = coercedMatch;
    }
  }

  const rawArtDebug = dict.artHashDebug;
  if (rawArtDebug && typeof rawArtDebug === 'object') {
    const d = rawArtDebug as Record<string, unknown>;
    const loadedCount = Number(d.loadedCount);
    const bestDist = Number(d.bestDist);
    const margin = Number(d.margin);
    if (
      Number.isFinite(loadedCount) &&
      Number.isFinite(bestDist) &&
      Number.isFinite(margin)
    ) {
      const debugInfo: NativeArtHashDebug = {
        loadedCount: Math.trunc(loadedCount),
        usedBounds: Boolean(d.usedBounds),
        bestDist: Math.trunc(bestDist),
        margin: Math.trunc(margin),
      };
      const fullCount = Number(d.fullCount);
      if (d.fullCount !== undefined && Number.isFinite(fullCount) && fullCount >= 0) {
        debugInfo.fullCount = Math.trunc(fullCount);
      }
      if (
        d.boundsSource === 'light_bg' ||
        d.boundsSource === 'edge_quad' ||
        d.boundsSource === 'homography_quad' ||
        d.boundsSource === 'guide'
      ) {
        debugInfo.boundsSource = d.boundsSource;
      }
      const pyramidMs = Number(d.pyramidMs);
      if (d.pyramidMs !== undefined && Number.isFinite(pyramidMs) && pyramidMs >= 0) {
        debugInfo.pyramidMs = Math.round(pyramidMs * 100) / 100;
      }
      const boundsMs = Number(d.boundsMs);
      if (d.boundsMs !== undefined && Number.isFinite(boundsMs) && boundsMs >= 0) {
        debugInfo.boundsMs = Math.round(boundsMs * 100) / 100;
      }
      const rectifyMs = Number(d.rectifyMs);
      if (d.rectifyMs !== undefined && Number.isFinite(rectifyMs) && rectifyMs >= 0) {
        debugInfo.rectifyMs = Math.round(rectifyMs * 100) / 100;
      }
      const hashMs = Number(d.hashMs);
      if (d.hashMs !== undefined && Number.isFinite(hashMs) && hashMs >= 0) {
        debugInfo.hashMs = Math.round(hashMs * 100) / 100;
      }
      const searchMs = Number(d.searchMs);
      if (d.searchMs !== undefined && Number.isFinite(searchMs) && searchMs >= 0) {
        debugInfo.searchMs = Math.round(searchMs * 100) / 100;
      }
      const glareRatio = Number(d.glareRatio);
      if (d.glareRatio !== undefined && Number.isFinite(glareRatio) && glareRatio >= 0) {
        debugInfo.glareRatio = Math.round(glareRatio * 1000) / 1000;
      }
      const rawDebugRect = d.rect;
      if (rawDebugRect && typeof rawDebugRect === 'object') {
        const dr = rawDebugRect as Record<string, unknown>;
        const rx = Number(dr.x);
        const ry = Number(dr.y);
        const rw = Number(dr.width);
        const rh = Number(dr.height);
        if (
          Number.isFinite(rx) &&
          Number.isFinite(ry) &&
          Number.isFinite(rw) &&
          Number.isFinite(rh) &&
          rw > 0 &&
          rh > 0
        ) {
          debugInfo.rect = {
            x: Math.round(rx * 1000) / 1000,
            y: Math.round(ry * 1000) / 1000,
            width: Math.round(rw * 1000) / 1000,
            height: Math.round(rh * 1000) / 1000,
          };
        }
      }
      result.artHashDebug = debugInfo;
    }
  }

  return result;
}

/**
 * Serializes a numeric luma signature into a compact comma-separated string so it
 * can be stored in a primitive `ISharedValue<string>` without creating a
 * `react-native-worklets-core` `JsiArrayWrapper`.
 */
export function serializeLumaSignatureCsv(
  signature: readonly number[] | null | undefined,
): string {
  'worklet';
  if (!signature || signature.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (let i = 0; i < signature.length; i++) {
    const n = Number(signature[i]);
    parts.push((Number.isFinite(n) ? n : 0).toFixed(4));
  }
  return parts.join(',');
}

/**
 * Parses a comma-separated luma signature string back into a finite number array.
 */
export function parseLumaSignatureCsv(csv: string | null | undefined): number[] {
  if (!csv || typeof csv !== 'string') {
    return [];
  }
  const tokens = csv.split(',');
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const trimmed = tokens[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const n = Number(trimmed);
    if (Number.isFinite(n)) {
      out.push(n);
    }
  }
  return out;
}

/**
 * Invokes the native `"scanCardRois"` plugin inside a VisionCamera Frame Processor worklet.
 * Passes only actively-consumed primitive parameters to minimize per-frame JSI marshaling overhead.
 */
export function callNativeScanCardRois(
  plugin: FrameProcessorPlugin | null,
  frame: Frame,
  options: NativeOcrCallOptions = {},
): NativeOcrFrameResult | null {
  'worklet';
  if (!plugin) {
    return null;
  }
  const callArgs: Record<
    string,
    string | number | boolean | undefined
  > = {
    minSharpness: options.minSharpness ?? 10.0,
    maxGlareRatio: options.maxGlareRatio ?? 0.45,
    minMeanLuma: options.minMeanLuma ?? 12.0,
    maxMotionDelta: options.maxMotionDelta ?? 0.11,
    runOcr: options.runOcr ?? true,
    skipOcrIfGated: options.skipOcrIfGated ?? true,
    enhanceContrast: options.enhanceContrast ?? true,
    recognitionLevel: options.recognitionLevel ?? 'fast',
    isLatched: Boolean(options.isLatched),
    wakeOcrDelta: options.wakeOcrDelta ?? 0.07,
    pendingRefine: Boolean(options.pendingRefine),
    forceWakeOcr: Boolean(options.forceWakeOcr),
  };

  if (typeof options.setLockCodesCsv === 'string' && options.setLockCodesCsv.length > 0) {
    callArgs.setLockCodesCsv = options.setLockCodesCsv;
  }
  if (options.multiCardMode === true) {
    callArgs.multiCardMode = true;
  }

  // Pass primitive CSV string directly to native Kotlin/Swift — zero array iteration
  // or JsiArrayWrapper access on the VisionCamera worklet thread.
  const rawLatchedSigCsv = options.latchedSignatureCsv;
  if (typeof rawLatchedSigCsv === 'string' && rawLatchedSigCsv.length > 0) {
    callArgs.latchedSignatureCsv = rawLatchedSigCsv;
  } else {
    // Legacy/unit-test fallback only (worklets always pass `latchedSignatureCsv`).
    const rawLatchedSig = options.latchedSignature;
    if (rawLatchedSig && rawLatchedSig.length > 0) {
      const csv = serializeLumaSignatureCsv(rawLatchedSig);
      if (csv.length > 0) {
        callArgs.latchedSignatureCsv = csv;
      }
    }
  }

  try {
    const raw = plugin.call(frame, callArgs);
    return coerceNativeOcrResult(raw, Date.now());
  } catch {
    return null;
  }
}
