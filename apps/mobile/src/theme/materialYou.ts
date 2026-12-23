/**
 * JS bridge wrapper for Android 12+ (API 31+) Material You dynamic wallpaper
 * tonal palette extraction via `ManadrainDiagnostics.getMaterialYouPalette()`.
 */

import { NativeModules, Platform } from 'react-native';
import type { MaterialYouPaletteResult } from './schemes';

interface NativeMaterialYouBridge {
  getMaterialYouPalette?: () => Promise<MaterialYouPaletteResult | null | undefined>;
}

const UNSUPPORTED_RESULT: MaterialYouPaletteResult = { supported: false };

export async function fetchMaterialYouPalette(): Promise<MaterialYouPaletteResult> {
  if (Platform.OS !== 'android') {
    return UNSUPPORTED_RESULT;
  }
  const bridge = NativeModules?.ManadrainDiagnostics as
    | NativeMaterialYouBridge
    | undefined;
  if (!bridge || typeof bridge.getMaterialYouPalette !== 'function') {
    return UNSUPPORTED_RESULT;
  }
  try {
    const res = await bridge.getMaterialYouPalette();
    if (res && res.supported === true) {
      return res;
    }
    return UNSUPPORTED_RESULT;
  } catch {
    return UNSUPPORTED_RESULT;
  }
}
