/**
 * Shared runtime service container accessed by Zustand stores.
 * Kept separate from `appContext.ts` to guarantee zero circular imports.
 */

import type { ScryfallLiveClient } from '@manadrain/core';
import type { CatalogQueries } from '../db/catalogQueries';
import type { DatabaseManager } from '../db/databaseManager';
import type { UserRepository } from '../db/userRepository';
import type { AudioHapticsService } from '../services/audioHaptics';
import type { CatalogSyncService } from '../services/catalogSync';
import type { WatchlistRamCache } from '../services/ramCache';
import type { WatchlistSyncService } from '../services/watchlistSync';

export interface AppServices {
  dbManager: DatabaseManager;
  userRepo: UserRepository;
  catalogQueries: CatalogQueries;
  ramCache: WatchlistRamCache;
  catalogSync: CatalogSyncService;
  watchlistSync: WatchlistSyncService;
  audioHaptics: AudioHapticsService;
  scryfallClient: ScryfallLiveClient;
}

let currentServices: AppServices | null = null;

export function setAppServices(services: AppServices | null): void {
  currentServices = services;
}

export function hasAppServices(): boolean {
  return currentServices !== null;
}

export function getAppServices(): AppServices {
  if (!currentServices) {
    throw new Error(
      'AppServices not initialized. Call initializeAppContext() before using ManaDrain stores.',
    );
  }
  return currentServices;
}
