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
 * (~2.5:3.5 MTG card aspect ratio centered above the bottom HUD/quick-action pill).
 */
export const DEFAULT_CARD_GUIDE_RECT: NormalizedCardRect = {
  x: 0.14,
  y: 0.17,
  width: 0.72,
  height: 0.56,
};

/** Default native dual-crop strip bounds relative to the card guide height. */
export const DEFAULT_OCR_ROI_BANDS = {
  titleYStart: 0.06,
  titleYEnd: 0.16,
  bottomYStart: 0.88,
  bottomYEnd: 0.98,
} as const;

export interface NativeOcrCallOptions {
  cardRect?: NormalizedCardRect;
  titleYStart?: number;
  titleYEnd?: number;
  bottomYStart?: number;
  bottomYEnd?: number;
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
  latchedSignature?: readonly number[] | null;
  wakeOcrDelta?: number;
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
  timestampMs?: number;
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

  return {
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
}

/**
 * Invokes the native `"scanCardRois"` plugin inside a VisionCamera Frame Processor worklet.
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
  const rect = options.cardRect ?? DEFAULT_CARD_GUIDE_RECT;
  const callArgs: Record<
    string,
    string | number | boolean | undefined | number[] | Record<string, number>
  > = {
    cardRect: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    },
    titleYStart: options.titleYStart ?? DEFAULT_OCR_ROI_BANDS.titleYStart,
    titleYEnd: options.titleYEnd ?? DEFAULT_OCR_ROI_BANDS.titleYEnd,
    bottomYStart: options.bottomYStart ?? DEFAULT_OCR_ROI_BANDS.bottomYStart,
    bottomYEnd: options.bottomYEnd ?? DEFAULT_OCR_ROI_BANDS.bottomYEnd,
    minSharpness: options.minSharpness ?? 18.0,
    maxGlareRatio: options.maxGlareRatio ?? 0.18,
    minMeanLuma: options.minMeanLuma ?? 12.0,
    maxMotionDelta: options.maxMotionDelta ?? 0.11,
    runOcr: options.runOcr ?? true,
    skipOcrIfGated: options.skipOcrIfGated ?? true,
    enhanceContrast: options.enhanceContrast ?? true,
    recognitionLevel: options.recognitionLevel ?? 'fast',
    ocrTimeoutMs: options.ocrTimeoutMs ?? 220,
    isLatched: Boolean(options.isLatched),
    wakeOcrDelta: options.wakeOcrDelta ?? 0.14,
  };

  // Copy into a plain JS array so react-native-worklets-core SharedValue C++ Proxy
  // HostObjects are never handed directly to VisionCamera's JSI->JNI/ObjC converter.
  const rawLatchedSig = options.latchedSignature;
  if (rawLatchedSig && rawLatchedSig.length > 0) {
    const plainSig: number[] = [];
    for (let i = 0; i < rawLatchedSig.length; i++) {
      const n = Number(rawLatchedSig[i]);
      plainSig.push(Number.isFinite(n) ? n : 0);
    }
    callArgs.latchedSignature = plainSig;
  }

  const raw = plugin.call(frame, callArgs);
  return coerceNativeOcrResult(raw, Date.now());
}
