/**
 * appContext — Bootstraps `DatabaseManager`, `UserRepository`, `CatalogQueries`,
 * `WatchlistRamCache`, `CatalogSyncService`, `WatchlistSyncService`,
 * `AudioHapticsService`, and hydrates all Zustand stores cleanly.
 *
 * Works identically on mobile (defaulting to `expo-sqlite` + `expo-file-system`)
 * and in Linux Vitest tests (injecting `BetterSqliteTestDriver` + temp directories).
 */

import {
  ScryfallLiveClient,
  type FetchLike,
  type ScryfallLiveClientOptions,
} from '@manadrain/core';
import { CatalogQueries } from '../db/catalogQueries';
import { DatabaseManager, type FileRemover } from '../db/databaseManager';
import { openExpoSqliteDriver, type SqlDriver } from '../db/driver';
import { UserRepository } from '../db/userRepository';
import {
  AudioHapticsService,
  getDefaultAudioCueSources,
  type AudioHapticsServiceOptions,
} from '../services/audioHaptics';
import {
  CatalogSyncService,
  toFileUri,
  type CatalogSyncDependencies,
} from '../services/catalogSync';
import { WatchlistRamCache } from '../services/ramCache';
import { WatchlistSyncService } from '../services/watchlistSync';
import { useCollectionStore } from './collectionStore';
import { useScanSessionStore } from './scanSessionStore';
import {
  getAppServices,
  hasAppServices,
  setAppServices,
  type AppServices,
} from './serviceRegistry';
import { useSettingsStore } from './settingsStore';
import { useWatchlistStore } from './watchlistStore';

export interface InitializeAppContextOptions {
  /** Custom `SqlDriver` (defaults to `openExpoSqliteDriver('user.db')`). */
  driver?: SqlDriver;
  /** Optional initial read-only catalog file path to attach on boot. */
  initialCatalogPath?: string | null;
  /** Optional initial catalog version (inferred from `catalog_meta` when omitted). */
  initialCatalogVersion?: number | null;
  /** Directory where versioned `catalog-v{N}.db` files are stored. */
  catalogDirectory?: string;
  /** File deleter used when unlinking superseded catalog versions. */
  removeFile?: FileRemover;
  /** Custom clock for deterministic tests. */
  nowIso?: () => string;
  nowMs?: () => number;
  /** Optional overrides for `CatalogSyncService` (download, sha256, fs, quick_check). */
  catalogSyncOverrides?: Partial<
    Omit<CatalogSyncDependencies, 'dbManager' | 'userRepo' | 'catalogDirectory'>
  >;
  /** Optional injectable fetch for EDHREC `WatchlistSyncService`. */
  edhrecFetchFn?: FetchLike;
  /** Optional injectable fetch for Live `ScryfallLiveClient`. */
  scryfallFetchFn?: FetchLike;
  /** Optional additional options for `ScryfallLiveClient` (e.g. `sleepFn` in tests). */
  scryfallClientOptions?: Omit<ScryfallLiveClientOptions, 'fetchFn' | 'nowMs'>;
  /** Optional audio/haptics backend overrides. */
  audioHapticsOptions?: AudioHapticsServiceOptions;
}

function resolveDefaultCatalogDirectory(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    const base = FileSystem.documentDirectory ?? '';
    return `${base.replace(/\/+$/, '')}/catalog`;
  } catch {
    return '/tmp/manadrain-catalog';
  }
}

function ensureCatalogDirectoryAsync(dirPath: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    if (typeof FileSystem.makeDirectoryAsync === 'function') {
      void FileSystem.makeDirectoryAsync(toFileUri(dirPath), { intermediates: true }).catch(
        () => undefined,
      );
    }
  } catch {
    // Ignore on non-Expo platforms
  }
}

function resolveDefaultRemoveFile(): FileRemover {
  return async (filePath: string) => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
      await FileSystem.deleteAsync(toFileUri(filePath), { idempotent: true });
    } catch {
      // Ignore on non-Expo platforms
    }
  };
}

/**
 * Initializes the full ManaDrain data/sync/state graph and hydrates all Zustand stores.
 */
export function initializeAppContext(
  options: InitializeAppContextOptions = {},
): AppServices {
  const driver = options.driver ?? openExpoSqliteDriver('user.db');
  const removeFile = options.removeFile ?? resolveDefaultRemoveFile();
  const catalogDirectory = options.catalogDirectory ?? resolveDefaultCatalogDirectory();
  if (!options.catalogDirectory) {
    ensureCatalogDirectoryAsync(catalogDirectory);
  }

  const dbManager = new DatabaseManager({
    driver,
    initialCatalogPath: options.initialCatalogPath ?? null,
    initialCatalogVersion: options.initialCatalogVersion ?? null,
    removeFile,
    nowIso: options.nowIso,
  });
  dbManager.initialize();

  const userRepo = new UserRepository(dbManager, options.nowIso);
  const catalogQueries = new CatalogQueries(dbManager, userRepo);
  const ramCache = new WatchlistRamCache();

  // If no explicit catalog was supplied, attempt to re-attach previously persisted catalog_file_path
  if (!dbManager.hasCatalog()) {
    const savedPath = userRepo.getSetting('catalog_file_path');
    const savedVersionRaw = userRepo.getSetting('catalog_version');
    const savedVersion = savedVersionRaw ? Number.parseInt(savedVersionRaw, 10) : 0;
    if (savedPath && Number.isFinite(savedVersion) && savedVersion > 0) {
      try {
        dbManager.attachCatalog(savedPath, savedVersion);
      } catch {
        // File no longer exists or failed quick_check; user can re-download catalog
      }
    }
  }

  const catalogSync = new CatalogSyncService({
    dbManager,
    userRepo,
    catalogDirectory,
    ...options.catalogSyncOverrides,
  });

  const watchlistSync = new WatchlistSyncService({
    userRepo,
    catalogQueries,
    ramCache,
    fetchFn: options.edhrecFetchFn,
    nowMs: options.nowMs,
  });

  const audioHaptics = new AudioHapticsService({
    ...options.audioHapticsOptions,
    sources: options.audioHapticsOptions?.sources ?? getDefaultAudioCueSources(),
  });

  const scryfallClient = new ScryfallLiveClient({
    ...options.scryfallClientOptions,
    fetchFn: options.scryfallFetchFn,
    nowMs: options.nowMs,
  });

  const services: AppServices = {
    dbManager,
    userRepo,
    catalogQueries,
    ramCache,
    catalogSync,
    watchlistSync,
    audioHaptics,
    scryfallClient,
  };

  setAppServices(services);

  // Hydrate all Zustand stores
  useSettingsStore.getState().hydrate();
  useWatchlistStore.getState().hydrate();
  useCollectionStore.getState().hydrate();
  useScanSessionStore.getState().reset();

  return services;
}

/**
 * Tears down services, closes SQLite cleanly, and resets all Zustand stores.
 */
export function resetAppContext(): void {
  if (hasAppServices()) {
    const services = getAppServices();
    services.audioHaptics.dispose();
    services.scryfallClient.clearCache();
    services.ramCache.clear();
    services.dbManager.close();
  }
  setAppServices(null);
  useSettingsStore.getState().reset();
  useWatchlistStore.getState().reset();
  useCollectionStore.getState().reset();
  useScanSessionStore.getState().reset();
}

export { getAppServices, hasAppServices, type AppServices };
