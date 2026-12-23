/**
 * Thin JS bridge to load the native 256-bit YCbCr perceptual art-hash index
 * (`ManadrainCatalogIo.loadArtHashIndex`) from the attached SQLite catalog DB.
 *
 * Non-fatal when running in Node/Vitest, Expo Go, or against legacy pre-art-hash
 * catalogs (`0` rows returned).
 */

import { logBreadcrumb } from '../diagnostics/crashLogger';

interface NativeArtHashLoaderModule {
  loadArtHashIndex?: (catalogPath: string) => Promise<number>;
}

function getNativeArtHashModule(): NativeArtHashLoaderModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { ManadrainCatalogIo?: NativeArtHashLoaderModule };
    };
    const mod = rn.NativeModules?.ManadrainCatalogIo;
    return mod && typeof mod.loadArtHashIndex === 'function' ? mod : null;
  } catch {
    return null;
  }
}

/**
 * Loads `art_hashes` from `catalogDbPath` into native RAM on a background thread.
 * Always resolves to the loaded row count (`0` if unavailable or pre-art-hash catalog)
 * and never rejects.
 */
export async function loadNativeArtHashIndex(catalogDbPath: string): Promise<number> {
  const mod = getNativeArtHashModule();
  if (!mod?.loadArtHashIndex || !catalogDbPath) {
    return 0;
  }

  const startMs = Date.now();
  try {
    const count = await mod.loadArtHashIndex(catalogDbPath);
    const loadedCount = typeof count === 'number' && Number.isFinite(count) ? count : 0;
    const elapsedMs = Date.now() - startMs;
    logBreadcrumb('ArtHash', 'Loaded native art-hash index', {
      count: loadedCount,
      elapsedMs,
    });
    return loadedCount;
  } catch (err) {
    const elapsedMs = Date.now() - startMs;
    logBreadcrumb(
      'ArtHash',
      'Failed to load native art-hash index (continuing with OCR-only)',
      {
        elapsedMs,
        error: err instanceof Error ? err.message : String(err),
      },
      'warn',
    );
    return 0;
  }
}
