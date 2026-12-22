/**
 * settingsStore — Persisted user preferences, pricing marketplace/metric,
 * built-in & custom flagging presets, scanner toggles, and catalog status.
 */

import {
  BULK_BOX_SIFTER_PRESET,
  BUILTIN_FLAG_PRESETS,
  DEFAULT_FLAG_PRESET_ID,
  type FlagPreset,
  type PriceMetric,
  type PricingProvider,
} from '@manadrain/core';
import { create } from 'zustand';
import type { CatalogSyncResult, CatalogSyncStage } from '../services/catalogSync';
import { getAppServices, hasAppServices } from './serviceRegistry';

export interface SettingsState {
  hydrated: boolean;
  pricingProvider: PricingProvider;
  priceMetric: PriceMetric;
  activePresetId: string;
  presets: FlagPreset[];
  quickMode: boolean;
  soundEnabled: boolean;
  hapticsEnabled: boolean;
  excludeBulkFromTotal: boolean;
  bulkCutoffCents: number;
  catalogVersion: number;
  catalogAttached: boolean;
  catalogSyncStage: CatalogSyncStage | 'idle';
  catalogSyncError: string | null;
  lastCatalogSyncedAt: string | null;

  hydrate: () => void;
  getActivePreset: () => FlagPreset;
  setPricingProvider: (provider: PricingProvider) => void;
  setPriceMetric: (metric: PriceMetric) => void;
  setActivePreset: (presetId: string) => void;
  saveCustomPreset: (preset: FlagPreset) => FlagPreset;
  deleteCustomPreset: (presetId: string) => boolean;
  setQuickMode: (enabled: boolean) => void;
  setSoundEnabled: (enabled: boolean) => void;
  setHapticsEnabled: (enabled: boolean) => void;
  setExcludeBulkFromTotal: (enabled: boolean) => void;
  setBulkCutoffCents: (cents: number) => void;
  syncCatalog: (
    manifestUrl: string,
    options?: { force?: boolean },
  ) => Promise<CatalogSyncResult>;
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

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === 'true' || value === '1';
}

function parseIntOr(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const INITIAL_DATA = {
  hydrated: false,
  pricingProvider: 'tcgplayer' as PricingProvider,
  priceMetric: 'market' as PriceMetric,
  activePresetId: DEFAULT_FLAG_PRESET_ID,
  presets: [...BUILTIN_FLAG_PRESETS],
  quickMode: true,
  soundEnabled: true,
  hapticsEnabled: true,
  excludeBulkFromTotal: false,
  bulkCutoffCents: 100,
  catalogVersion: 0,
  catalogAttached: false,
  catalogSyncStage: 'idle' as CatalogSyncStage | 'idle',
  catalogSyncError: null as string | null,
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

    const rawProvider = raw.pricing_provider as PricingProvider | undefined;
    const pricingProvider =
      rawProvider && VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'tcgplayer';

    const rawMetric = raw.price_metric as PriceMetric | undefined;
    const priceMetric =
      rawMetric && VALID_METRICS.has(rawMetric) ? rawMetric : 'market';

    const activePresetId = raw.active_preset_id || DEFAULT_FLAG_PRESET_ID;
    const catalogVersion =
      catalogState.version ?? parseIntOr(raw.catalog_version, 0);

    set({
      hydrated: true,
      pricingProvider,
      priceMetric,
      activePresetId,
      presets: presets.length > 0 ? presets : [...BUILTIN_FLAG_PRESETS],
      quickMode: parseBool(raw.quick_mode, true),
      soundEnabled: parseBool(raw.sound_enabled, true),
      hapticsEnabled: parseBool(raw.haptics_enabled, true),
      excludeBulkFromTotal: parseBool(raw.exclude_bulk_from_total, false),
      bulkCutoffCents: Math.max(0, parseIntOr(raw.bulk_cutoff_cents, 100)),
      catalogVersion,
      catalogAttached: catalogState.attached,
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
    const { catalogSync, dbManager, userRepo } = getAppServices();
    set({ catalogSyncStage: 'checking', catalogSyncError: null });

    const result = await catalogSync.syncIfNeeded(manifestUrl, {
      force: options?.force,
      onStageChange: (stage) => set({ catalogSyncStage: stage }),
    });

    const catalogState = dbManager.getCatalogState();
    if (result.status === 'updated') {
      const now = new Date().toISOString();
      userRepo.setSetting('catalog_synced_at', now);
      set({
        catalogVersion: result.version,
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
        lastCatalogSyncedAt: now,
      });
    } else if (result.status === 'up_to_date') {
      set({
        catalogVersion: result.version,
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: null,
      });
    } else if (result.status === 'incompatible_schema') {
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: `Catalog schema v${result.remoteSchemaVersion} requires app update (supports v${result.expectedSchemaVersion})`,
      });
    } else {
      set({
        catalogAttached: catalogState.attached,
        catalogSyncStage: 'idle',
        catalogSyncError: result.message,
      });
    }

    return result;
  },

  refreshCatalogStatus: () => {
    if (!hasAppServices()) {
      return;
    }
    const { dbManager } = getAppServices();
    const state = dbManager.getCatalogState();
    set({
      catalogAttached: state.attached,
      catalogVersion: state.version ?? get().catalogVersion,
    });
  },

  reset: () => set({ ...INITIAL_DATA }),
}));
