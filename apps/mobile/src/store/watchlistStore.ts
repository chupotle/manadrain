/**
 * watchlistStore — Multi-commander watchlist state, solo/pair additions,
 * active session toggles, 24h background EDHREC refresh, and `WatchlistRamCache` sync.
 */

import type { WatchedCommander } from '@manadrain/core';
import { create } from 'zustand';
import type { WatchlistRamCacheStats } from '../services/ramCache';
import type {
  AddWatchlistCommanderInput,
  WatchlistSyncOutcome,
} from '../services/watchlistSync';
import { getAppServices, hasAppServices } from './serviceRegistry';

export interface WatchlistState {
  commanders: WatchedCommander[];
  isSyncing: boolean;
  syncingIds: number[];
  lastError: string | null;
  ramStats: WatchlistRamCacheStats;

  hydrate: () => void;
  addCommander: (input: AddWatchlistCommanderInput) => Promise<WatchlistSyncOutcome>;
  toggleCommanderActive: (commanderId: number, isActive?: boolean) => void;
  removeCommander: (commanderId: number) => void;
  syncCommander: (commanderId: number, force?: boolean) => Promise<WatchlistSyncOutcome>;
  refreshStale: (options?: {
    force?: boolean;
    onlyActive?: boolean;
    throttleMs?: number;
  }) => Promise<WatchlistSyncOutcome[]>;
  reset: () => void;
}

const EMPTY_RAM_STATS: WatchlistRamCacheStats = {
  activeCommanderCount: 0,
  oracleKeyCount: 0,
  slugKeyCount: 0,
  totalHits: 0,
};

const INITIAL_DATA = {
  commanders: [] as WatchedCommander[],
  isSyncing: false,
  syncingIds: [] as number[],
  lastError: null as string | null,
  ramStats: EMPTY_RAM_STATS,
};

export const useWatchlistStore = create<WatchlistState>((set, get) => ({
  ...INITIAL_DATA,

  hydrate: () => {
    if (!hasAppServices()) {
      return;
    }
    const { userRepo, ramCache } = getAppServices();
    const commanders = userRepo.listWatchlistCommanders();
    const ramStats = ramCache.hydrateFromRepository(userRepo);
    set({ commanders, ramStats });
  },

  addCommander: async (input) => {
    const { watchlistSync, userRepo, ramCache } = getAppServices();
    set({ isSyncing: true, lastError: null });
    try {
      const outcome = await watchlistSync.addCommander(input);
      const commanders = userRepo.listWatchlistCommanders();
      const ramStats = ramCache.getStats();
      set({
        commanders,
        ramStats,
        isSyncing: false,
        lastError:
          outcome.status === 'error' || outcome.status === 'not_found'
            ? (outcome.message ?? 'Failed to sync commander')
            : null,
      });
      return outcome;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ isSyncing: false, lastError: message });
      throw err;
    }
  },

  toggleCommanderActive: (commanderId, explicitActive) => {
    const { userRepo, ramCache } = getAppServices();
    const existing = userRepo.getWatchlistCommanderById(commanderId);
    if (!existing) {
      return;
    }
    const nextActive = explicitActive !== undefined ? explicitActive : !existing.isActive;
    userRepo.setWatchlistCommanderActive(commanderId, nextActive);
    const commanders = userRepo.listWatchlistCommanders();
    const ramStats = ramCache.hydrateFromRepository(userRepo);
    set({ commanders, ramStats });
  },

  removeCommander: (commanderId) => {
    const { userRepo, ramCache } = getAppServices();
    userRepo.deleteWatchlistCommander(commanderId);
    const commanders = userRepo.listWatchlistCommanders();
    const ramStats = ramCache.hydrateFromRepository(userRepo);
    set({ commanders, ramStats });
  },

  syncCommander: async (commanderId, force = true) => {
    const { watchlistSync, userRepo, ramCache } = getAppServices();
    set((state) => ({
      isSyncing: true,
      syncingIds: state.syncingIds.includes(commanderId)
        ? state.syncingIds
        : [...state.syncingIds, commanderId],
      lastError: null,
    }));

    try {
      const outcome = await watchlistSync.syncCommander(commanderId, { force });
      const commanders = userRepo.listWatchlistCommanders();
      const ramStats = ramCache.getStats();
      set((state) => {
        const remaining = state.syncingIds.filter((id) => id !== commanderId);
        return {
          commanders,
          ramStats,
          syncingIds: remaining,
          isSyncing: remaining.length > 0,
          lastError:
            outcome.status === 'error' || outcome.status === 'not_found'
              ? (outcome.message ?? 'Commander sync failed')
              : null,
        };
      });
      return outcome;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set((state) => {
        const remaining = state.syncingIds.filter((id) => id !== commanderId);
        return {
          syncingIds: remaining,
          isSyncing: remaining.length > 0,
          lastError: message,
        };
      });
      throw err;
    }
  },

  refreshStale: async (options) => {
    const { watchlistSync, userRepo, ramCache } = getAppServices();
    set({ isSyncing: true, lastError: null });
    try {
      const outcomes = await watchlistSync.refreshStaleCommanders(options);
      const commanders = userRepo.listWatchlistCommanders();
      const ramStats = ramCache.getStats();
      const firstError = outcomes.find(
        (o) => o.status === 'error' || o.status === 'not_found',
      );
      set({
        commanders,
        ramStats,
        isSyncing: false,
        lastError: firstError?.message ?? null,
      });
      return outcomes;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ isSyncing: false, lastError: message });
      throw err;
    }
  },

  reset: () => set({ ...INITIAL_DATA }),
}));
