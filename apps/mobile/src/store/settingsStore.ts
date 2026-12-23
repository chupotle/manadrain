/**
 * settingsStore — Persisted user preferences, pricing marketplace/metric,
 * built-in & custom flagging presets, scanner toggles, and catalog sync state.
 */

import {
  BULK_BOX_SIFTER_PRESET,
  BUILTIN_FLAG_PRESETS,
  DEFAULT_FLAG_PRESET_ID,
  type FlagPreset,
  type LookupMode,
  type PriceMetric,
  type PricingProvider,
} from '@manadrain/core';
import { create } from 'zustand';
import { logBreadcrumb, logError } from '../diagnostics';
import {
  DEFAULT_CATALOG_MANIFEST_URL,
  SKIPPED_CATALOG_VERSION_KEY,
  type CatalogSyncResult,
  type CatalogSyncStage,
} from '../services/catalogSync';
import { getAppServices, hasAppServices } from './serviceRegistry';
import type { ThemeMode } from '../theme/schemes';
import { parseSettingBool, parseSettingInt } from '../utils';

export const LOOKUP_MODE_KEY = 'lookup_mode';
export const PREFERRED_CAMERA_ID_KEY = 'preferred_camera_id';
export const THEME_MODE_KEY = 'theme_mode';

/**
 * Returns `true` when card/commander lookups and OCR scans should route through
 * the Live Scryfall API instead of local SQLite — either because the user
 * explicitly selected `Live Online` mode OR as automatic zero-friction fallback
 * whenever `catalog.db` has not finished downloading / was skipped.
 */
export function shouldUseLiveLookup(
  lookupMode: LookupMode,
  hasCatalog: boolean,
): boolean {
  return lookupMode === 'live' || !hasCatalog;
}

/**
 * Returns `true` when RootLayout startup/foreground background sync should
 * automatically check/download the offline catalog snapshot.
 * Explicitly respects `lookupMode === 'live'` so ManaDrain never auto-downloads
 * 31 MB behind the user's back.
 */
export function shouldAutoSyncCatalog(state: {
  lookupMode: LookupMode;
  catalogSyncStage: CatalogSyncStage | 'idle';
  sessionSkippedCatalog: boolean;
}): boolean {
  return (
    state.lookupMode === 'offline' &&
    state.catalogSyncStage === 'idle' &&
    !state.sessionSkippedCatalog
  );
}

export interface SettingsState {
  hydrated: boolean;
  themeMode: ThemeMode;
  lookupMode: LookupMode;
  /** Persisted rear lens selection key (`RearLensOption.key`, e.g. `"0@uw"`, `"0@1x"`, `"0@2x"`, or legacy raw `deviceId`). */
  preferredCameraId: string | null;
  pricingProvider: PricingProvider;
  priceMetric: PriceMetric;
  activePresetId: string;
  presets: FlagPreset[];
  quickMode: boolean;
  soundEnabled: boolean;
  bulkSoundEnabled: boolean;
  hapticsEnabled: boolean;
  excludeBulkFromTotal: boolean;
  bulkCutoffCents: number;
  catalogVersion: number;
  catalogAttached: boolean;
  catalogSyncStage: CatalogSyncStage | 'idle';
  catalogSyncError: string | null;
  catalogDownloadProgress: number | null;
  catalogBytesWritten: number;
  catalogTotalBytes: number;
  catalogSyncMessage: string | null;
  catalogBannerDismissed: boolean;
  catalogSyncManual: boolean;
  sessionSkippedCatalog: boolean;
  skippedCatalogVersion: number | null;
  pendingCatalogVersion: number | null;
  lastCatalogManifestUrl: string | null;
  lastCatalogSyncedAt: string | null;

  hydrate: () => void;
  getActivePreset: () => FlagPreset;
  setThemeMode: (mode: ThemeMode) => void;
  setLookupMode: (mode: LookupMode) => void;
  setPreferredCameraId: (cameraId: string | null) => void;
  setPricingProvider: (provider: PricingProvider) => void;
  setPriceMetric: (metric: PriceMetric) => void;
  setActivePreset: (presetId: string) => void;
  saveCustomPreset: (preset: FlagPreset) => FlagPreset;
  deleteCustomPreset: (presetId: string) => boolean;
  setQuickMode: (enabled: boolean) => void;
  setSoundEnabled: (enabled: boolean) => void;
  setBulkSoundEnabled: (enabled: boolean) => void;
  setHapticsEnabled: (enabled: boolean) => void;
  setExcludeBulkFromTotal: (enabled: boolean) => void;
  setBulkCutoffCents: (cents: number) => void;
  syncCatalog: (
    manifestUrl: string,
    options?: { force?: boolean; manual?: boolean },
  ) => Promise<CatalogSyncResult>;
  skipCatalogUpdate: () => void;
  retryCatalogSync: (manifestUrl?: string) => Promise<CatalogSyncResult>;
  dismissCatalogBanner: () => void;
  refreshCatalogStatus: () => void;
  reset: () => void;
}

const VALID_PROVIDERS = new Set<PricingProvider>([
  'tcgplayer',
  'cardkingdom',
  'cardmarket',
  'manapool',
]);

const VALID_METRICS = new Set<PriceMetric>(['market', 'low', 'buylist']);

const VALID_LOOKUP_MODES = new Set<LookupMode>(['offline', 'live']);

const VALID_THEME_MODES = new Set<ThemeMode>([
  'dark',
  'light',
  'system',
  'material_you',
]);

let activeSyncRunId = 0;

const INITIAL_DATA = {
  hydrated: false,
  themeMode: 'dark' as ThemeMode,
  lookupMode: 'offline' as LookupMode,
  preferredCameraId: null as string | null,
  pricingProvider: 'tcgplayer' as PricingProvider,
  priceMetric: 'market' as PriceMetric,
  activePresetId: DEFAULT_FLAG_PRESET_ID,
  presets: [...BUILTIN_FLAG_PRESETS],
  quickMode: true,
  soundEnabled: true,
  bulkSoundEnabled: true,
  hapticsEnabled: false,
  excludeBulkFromTotal: false,
  bulkCutoffCents: 100,
  catalogVersion: 0,
  catalogAttached: false,
  catalogSyncStage: 'idle' as CatalogSyncStage | 'idle',
  catalogSyncError: null as string | null,
  catalogDownloadProgress: null as number | null,
  catalogBytesWritten: 0,
  catalogTotalBytes: 0,
  catalogSyncMessage: null as string | null,
  catalogBannerDismissed: false,
  catalogSyncManual: false,
  sessionSkippedCatalog: false,
  skippedCatalogVersion: null as number | null,
  pendingCatalogVersion: null as number | null,
  lastCatalogManifestUrl: null as string | null,
  lastCatalogSyncedAt: null as string | null,
};

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...INITIAL_DATA,

  hydrate: () => {
    if (!hasAppServices()) {
      return;
    }
    const { userRepo, dbManager } = getAppServices();
    const raw = userRepo.getAllSettings();
    const presets = userRepo.listFlagPresets();
    const catalogState = dbManager.getCatalogState();

    const rawThemeMode = raw[THEME_MODE_KEY] as ThemeMode | undefined;
    const themeMode: ThemeMode =
      rawThemeMode && VALID_THEME_MODES.has(rawThemeMode)
        ? rawThemeMode
        : 'dark';

    const rawLookupMode = raw[LOOKUP_MODE_KEY] as LookupMode | undefined;
    const lookupMode: LookupMode =
      rawLookupMode && VALID_LOOKUP_MODES.has(rawLookupMode)
        ? rawLookupMode
        : 'offline';

    const preferredCameraId = raw[PREFERRED_CAMERA_ID_KEY]?.trim() || null;

    const rawProvider = raw.pricing_provider as PricingProvider | undefined;
    const pricingProvider =
      rawProvider && VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'tcgplayer';

    const rawMetric = raw.price_metric as PriceMetric | undefined;
    const priceMetric =
      rawMetric && VALID_METRICS.has(rawMetric) ? rawMetric : 'market';

    const activePresetId = raw.active_preset_id || DEFAULT_FLAG_PRESET_ID;
    const catalogVersion =
      catalogState.version ?? parseSettingInt(raw.catalog_version, 0);
    const parsedSkipped = parseSettingInt(raw[SKIPPED_CATALOG_VERSION_KEY], 0);
    const skippedCatalogVersion = parsedSkipped > 0 ? parsedSkipped : null;

    set({
      hydrated: true,
      themeMode,
      lookupMode,
      preferredCameraId,
      pricingProvider,
      priceMetric,
      activePresetId,
      presets: presets.length > 0 ? presets : [...BUILTIN_FLAG_PRESETS],
      quickMode: parseSettingBool(raw.quick_mode, true),
      soundEnabled: parseSettingBool(raw.sound_enabled, true),
      bulkSoundEnabled: parseSettingBool(raw.bulk_sound_enabled, true),
      hapticsEnabled: parseSettingBool(raw.haptics_enabled, false),
      excludeBulkFromTotal: parseSettingBool(raw.exclude_bulk_from_total, false),
      bulkCutoffCents: Math.max(0, parseSettingInt(raw.bulk_cutoff_cents, 100)),
      catalogVersion,
      catalogAttached: catalogState.attached,
      skippedCatalogVersion,
      lastCatalogSyncedAt: raw.catalog_synced_at ?? null,
    });
  },

  getActivePreset: () => {
    const { presets, activePresetId } = get();
    return (
      presets.find((p) => p.id === activePresetId) ??
      presets[0] ??
      BULK_BOX_SIFTER_PRESET
    );
  },

  setThemeMode: (themeMode) => {
    if (!VALID_THEME_MODES.has(themeMode)) {
      return;
    }
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting(THEME_MODE_KEY, themeMode);
    }
    set({ themeMode });
  },

  setLookupMode: (lookupMode) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting(LOOKUP_MODE_KEY, lookupMode);
    }
    set((state) => ({
      lookupMode,
      // When switching back to offline mode, allow catalog sync to proceed
      sessionSkippedCatalog:
        lookupMode === 'offline' ? false : state.sessionSkippedCatalog,
    }));
  },

  setPreferredCameraId: (cameraId) => {
    const normalized = cameraId?.trim() || null;
    if (hasAppServices()) {
      const { userRepo } = getAppServices();
      if (normalized) {
        userRepo.setSetting(PREFERRED_CAMERA_ID_KEY, normalized);
      } else {
        userRepo.deleteSetting(PREFERRED_CAMERA_ID_KEY);
      }
    }
    set({ preferredCameraId: normalized });
  },

  setPricingProvider: (pricingProvider) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('pricing_provider', pricingProvider);
    }
    set({ pricingProvider });
  },

  setPriceMetric: (priceMetric) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('price_metric', priceMetric);
    }
    set({ priceMetric });
  },

  setActivePreset: (activePresetId) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('active_preset_id', activePresetId);
    }
    set({ activePresetId });
  },

  saveCustomPreset: (preset) => {
    if (!hasAppServices()) {
      const next = [...get().presets.filter((p) => p.id !== preset.id), preset];
      set({ presets: next });
      return preset;
    }
    const { userRepo } = getAppServices();
    const saved = userRepo.saveFlagPreset(preset);
    const presets = userRepo.listFlagPresets();
    set({ presets });
    return saved;
  },

  deleteCustomPreset: (presetId) => {
    if (!hasAppServices()) {
      return false;
    }
    const { userRepo } = getAppServices();
    const deleted = userRepo.deleteFlagPreset(presetId);
    if (deleted) {
      const presets = userRepo.listFlagPresets();
      const nextActive =
        get().activePresetId === presetId ? DEFAULT_FLAG_PRESET_ID : get().activePresetId;
      if (nextActive !== get().activePresetId) {
        userRepo.setSetting('active_preset_id', nextActive);
      }
      set({ presets, activePresetId: nextActive });
    }
    return deleted;
  },

  setQuickMode: (quickMode) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('quick_mode', quickMode ? 'true' : 'false');
    }
    set({ quickMode });
  },

  setSoundEnabled: (soundEnabled) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('sound_enabled', soundEnabled ? 'true' : 'false');
    }
    set({ soundEnabled });
  },

  setBulkSoundEnabled: (bulkSoundEnabled) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting(
        'bulk_sound_enabled',
        bulkSoundEnabled ? 'true' : 'false',
      );
    }
    set({ bulkSoundEnabled });
  },

  setHapticsEnabled: (hapticsEnabled) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting(
        'haptics_enabled',
        hapticsEnabled ? 'true' : 'false',
      );
    }
    set({ hapticsEnabled });
  },

  setExcludeBulkFromTotal: (excludeBulkFromTotal) => {
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting(
        'exclude_bulk_from_total',
        excludeBulkFromTotal ? 'true' : 'false',
      );
    }
    set({ excludeBulkFromTotal });
  },

  setBulkCutoffCents: (cents) => {
    const normalized = Math.max(0, Math.round(cents));
    if (hasAppServices()) {
      getAppServices().userRepo.setSetting('bulk_cutoff_cents', String(normalized));
    }
    set({ bulkCutoffCents: normalized });
  },

  syncCatalog: async (manifestUrl, options) => {
    const force = Boolean(options?.force);
    const manual = Boolean(options?.manual ?? options?.force);
    const bypassSkip = force || manual;

    if (!bypassSkip && get().sessionSkippedCatalog) {
      return { status: 'cancelled' };
    }

    const { catalogSync, dbManager, userRepo } = getAppServices();
    activeSyncRunId += 1;
    const runId = activeSyncRunId;

    if (bypassSkip) {
      userRepo.deleteSetting(SKIPPED_CATALOG_VERSION_KEY);
    }

    set({
      catalogSyncStage: 'checking',
      catalogSyncError: null,
      catalogSyncMessage: null,
      catalogDownloadProgress: null,
      catalogBytesWritten: 0,
      catalogTotalBytes: 0,
      catalogBannerDismissed: false,
      catalogSyncManual: manual,
      pendingCatalogVersion: null,
      lastCatalogManifestUrl: manifestUrl,
      ...(bypassSkip ? { sessionSkippedCatalog: false, skippedCatalogVersion: null } : {}),
    });

    logBreadcrumb('CatalogSync', 'Sync started', {
      force,
      manual,
      manifestUrl,
    });

    const result = await catalogSync.syncIfNeeded(manifestUrl, {
      force,
      ignoreSkip: bypassSkip,
      onManifestResolved: (manifest) => {
        if (activeSyncRunId !== runId) {
          return;
        }
        set({
          pendingCatalogVersion: manifest.catalogVersion,
          catalogTotalBytes: Math.max(0, manifest.compressedBytes ?? 0),
        });
      },
      onStageChange: (stage) => {
        if (activeSyncRunId !== runId) {
          return;
        }
        set({ catalogSyncStage: stage });
      },
      onProgress: (p) => {
        if (activeSyncRunId !== runId) {
          return;
        }
        set({
          catalogDownloadProgress: p.progress,
          catalogBytesWritten: p.bytesWritten,
          catalogTotalBytes: p.totalBytesExpected,
        });
      },
    });

    // If a skip or newer sync already superseded this run, don't overwrite state
    if (activeSyncRunId !== runId) {
      return result;
    }

    const catalogState = dbManager.getCatalogState();
    if (result.status === 'updated') {
      const now = new Date().toISOString();
      userRepo.setSetting('catalog_synced_at', now);
      logBreadcrumb('CatalogSync', 'Catalog updated', {
        previousVersion: result.previousVersion,
        version: result.version,
        attached: catalogState.attached,
      });
      set({
        catalogVersion: result.version,
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
        catalogDownloadProgress: 1,
        catalogSyncMessage: `Catalog v${result.version} ready`,
        catalogBannerDismissed: false,
        sessionSkippedCatalog: false,
        skippedCatalogVersion: null,
        pendingCatalogVersion: null,
        lastCatalogSyncedAt: now,
      });
    } else if (result.status === 'up_to_date') {
      logBreadcrumb('CatalogSync', 'Catalog up to date', {
        version: result.version,
        attached: catalogState.attached,
      });
      set({
        catalogVersion: result.version,
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
        catalogDownloadProgress: null,
        catalogBytesWritten: 0,
        catalogTotalBytes: 0,
        pendingCatalogVersion: null,
      });
    } else if (result.status === 'skipped') {
      logBreadcrumb('CatalogSync', 'Catalog update skipped', {
        version: result.version,
      });
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
        catalogDownloadProgress: null,
        catalogBytesWritten: 0,
        catalogTotalBytes: 0,
        skippedCatalogVersion: result.version,
        catalogBannerDismissed: true,
        pendingCatalogVersion: null,
      });
    } else if (result.status === 'cancelled') {
      logBreadcrumb('CatalogSync', 'Catalog sync cancelled');
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
        catalogDownloadProgress: null,
        catalogBytesWritten: 0,
        catalogTotalBytes: 0,
        pendingCatalogVersion: null,
      });
    } else if (result.status === 'incompatible_schema') {
      logBreadcrumb(
        'CatalogSync',
        'Incompatible catalog schema',
        {
          remoteSchemaVersion: result.remoteSchemaVersion,
          expectedSchemaVersion: result.expectedSchemaVersion,
        },
        'warn',
      );
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogDownloadProgress: null,
        catalogBytesWritten: 0,
        catalogTotalBytes: 0,
        pendingCatalogVersion: null,
        catalogSyncError: `Catalog schema v${result.remoteSchemaVersion} requires app update (supports v${result.expectedSchemaVersion})`,
      });
    } else {
      logError('CatalogSync', new Error(result.message), {
        manifestUrl,
        attached: catalogState.attached,
      });
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogDownloadProgress: null,
        catalogBytesWritten: 0,
        catalogTotalBytes: 0,
        pendingCatalogVersion: null,
        catalogSyncError: result.message,
      });
    }

    return result;
  },

  skipCatalogUpdate: () => {
    activeSyncRunId += 1;
    const state = get();
    let hasCatalog = state.catalogAttached;
    let nextSkippedVersion = state.skippedCatalogVersion;
    let nextSessionSkipped = state.sessionSkippedCatalog;

    if (hasAppServices()) {
      const { catalogSync, userRepo, dbManager } = getAppServices();
      catalogSync.cancelActiveSync();
      hasCatalog = dbManager.hasCatalog() || state.catalogAttached;

      if (hasCatalog) {
        if (
          state.pendingCatalogVersion !== null &&
          state.pendingCatalogVersion > state.catalogVersion
        ) {
          userRepo.setSetting(
            SKIPPED_CATALOG_VERSION_KEY,
            String(state.pendingCatalogVersion),
          );
          nextSkippedVersion = state.pendingCatalogVersion;
        } else {
          // Skipped before manifest resolved; suppress auto-check for this session only
          nextSessionSkipped = true;
        }
      } else {
        // First launch (no local catalog yet): session-only skip so next launch can prompt again
        nextSessionSkipped = true;
      }
    } else {
      nextSessionSkipped = true;
    }

    set({
      catalogAttached: hasCatalog,
      catalogSyncStage: 'idle',
      catalogSyncError: null,
      catalogSyncMessage: null,
      catalogDownloadProgress: null,
      catalogBytesWritten: 0,
      catalogTotalBytes: 0,
      catalogBannerDismissed: true,
      sessionSkippedCatalog: nextSessionSkipped,
      skippedCatalogVersion: nextSkippedVersion,
      pendingCatalogVersion: null,
    });
  },

  retryCatalogSync: async (manifestUrl) => {
    const resolvedUrl =
      manifestUrl?.trim() ||
      get().lastCatalogManifestUrl ||
      DEFAULT_CATALOG_MANIFEST_URL;
    return get().syncCatalog(resolvedUrl, { force: false, manual: true });
  },

  dismissCatalogBanner: () => {
    set({
      catalogBannerDismissed: true,
      catalogSyncMessage: null,
      catalogSyncError: null,
    });
  },

  refreshCatalogStatus: () => {
    if (!hasAppServices()) {
      return;
    }
    const { dbManager, userRepo } = getAppServices();
    const state = dbManager.getCatalogState();
    const skippedRaw = userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY);
    const parsedSkipped = skippedRaw ? Number.parseInt(skippedRaw, 10) : 0;
    set({
      catalogAttached: state.attached,
      catalogVersion: state.version ?? get().catalogVersion,
      skippedCatalogVersion:
        Number.isFinite(parsedSkipped) && parsedSkipped > 0 ? parsedSkipped : null,
    });
  },

  reset: () => {
    activeSyncRunId += 1;
    set({ ...INITIAL_DATA });
  },
}));
