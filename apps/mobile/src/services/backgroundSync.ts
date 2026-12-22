/**
 * Pure runtime background-sync orchestrator invoked by `app/_layout.tsx` on
 * startup and foreground resume.
 *
 * Explicitly respects `lookupMode`:
 * - Only auto-checks/downloads the 31 MB offline catalog when `lookupMode === 'offline'`.
 * - Still refreshes stale EDHREC Watchlist commanders in both modes.
 */

import { hasAppServices } from '../store/serviceRegistry';
import {
  shouldAutoSyncCatalog,
  useSettingsStore,
} from '../store/settingsStore';
import { useWatchlistStore } from '../store/watchlistStore';

export interface RunRootBackgroundSyncOptions {
  manifestUrl: string | null;
  isCancelled?: () => boolean;
}

export interface RunRootBackgroundSyncResult {
  catalogSyncAttempted: boolean;
  watchlistRefreshAttempted: boolean;
}

export async function runRootBackgroundSync(
  options: RunRootBackgroundSyncOptions,
): Promise<RunRootBackgroundSyncResult> {
  if (!hasAppServices() || options.isCancelled?.()) {
    return {
      catalogSyncAttempted: false,
      watchlistRefreshAttempted: false,
    };
  }

  let catalogSyncAttempted = false;
  let watchlistRefreshAttempted = false;

  try {
    const settingsState = useSettingsStore.getState();
    if (options.manifestUrl && shouldAutoSyncCatalog(settingsState)) {
      catalogSyncAttempted = true;
      await settingsState
        .syncCatalog(options.manifestUrl, { force: false, manual: false })
        .catch(() => undefined);
    }

    if (options.isCancelled?.()) {
      return { catalogSyncAttempted, watchlistRefreshAttempted };
    }

    const watchlistState = useWatchlistStore.getState();
    if (!watchlistState.isSyncing && watchlistState.commanders.length > 0) {
      watchlistRefreshAttempted = true;
      await watchlistState.refreshStale({ force: false }).catch(() => undefined);
    }
  } catch {
    // Swallow offline/background network errors silently
  }

  return { catalogSyncAttempted, watchlistRefreshAttempted };
}
