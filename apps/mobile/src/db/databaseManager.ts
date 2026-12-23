/**
 * DatabaseManager — Owns the persistent `user.db` lifecycle, default seeding,
 * read-only `catalog-v{N}.db` attachment, and the safe versioned catalog swap gate
 * (Section 4.2 & 4.3 of the Technical Implementation Plan).
 */

import {
  BUILTIN_FLAG_PRESETS,
  CATALOG_QUICK_CHECK_SQL,
  DEFAULT_FLAG_PRESET_ID,
  USER_DDL_STATEMENTS,
  USER_RUNTIME_PRAGMAS,
  USER_SCHEMA_VERSION,
} from '@manadrain/core';
import type { SqlDriver } from './driver';
import { loadNativeArtHashIndex } from './artHashLoader';

export const CATALOG_ALIAS = 'catalog';

export const DEFAULT_USER_SETTINGS: Readonly<Record<string, string>> = {
  user_schema_version: String(USER_SCHEMA_VERSION),
  catalog_version: '0',
  pricing_provider: 'tcgplayer',
  price_metric: 'market',
  active_preset_id: DEFAULT_FLAG_PRESET_ID,
  quick_mode: 'true',
  sound_enabled: 'true',
  bulk_sound_enabled: 'true',
  haptics_enabled: 'false',
  exclude_bulk_from_total: 'false',
  bulk_cutoff_cents: '100',
  theme_mode: 'dark',
};

export type FileRemover = (filePath: string) => Promise<void> | void;
export type ArtHashIndexLoader = (catalogDbPath: string) => Promise<number>;

export interface DatabaseManagerOptions {
  driver: SqlDriver;
  initialCatalogPath?: string | null;
  initialCatalogVersion?: number | null;
  removeFile?: FileRemover;
  nowIso?: () => string;
  /** Optional override for loading the native art-hash index on catalog attach/swap. */
  loadArtHashIndex?: ArtHashIndexLoader;
}

export interface CatalogState {
  attached: boolean;
  version: number | null;
  filePath: string | null;
}

interface QuickCheckRow {
  quick_check?: string;
}

interface MetaValueRow {
  value: string;
}

interface CountRow {
  cnt: number;
}

export class DatabaseManager {
  private readonly driver: SqlDriver;
  private readonly removeFile?: FileRemover;
  private readonly nowIso: () => string;
  private readonly artHashLoader: ArtHashIndexLoader;

  private initialized = false;
  private closed = false;

  private catalogAttached = false;
  private catalogPath: string | null = null;
  private catalogVersion: number | null = null;

  // Swap gate synchronization state
  private activeReads = 0;
  private swapping = false;
  private drainResolvers: Array<() => void> = [];
  private swapCompleteResolvers: Array<() => void> = [];

  constructor(options: DatabaseManagerOptions) {
    this.driver = options.driver;
    this.removeFile = options.removeFile;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.artHashLoader = options.loadArtHashIndex ?? loadNativeArtHashIndex;
    if (options.initialCatalogPath) {
      this.catalogPath = options.initialCatalogPath;
    }
    if (options.initialCatalogVersion !== undefined) {
      this.catalogVersion = options.initialCatalogVersion;
    }
  }

  /**
   * Initializes `user.db`: applies WAL + `foreign_keys = ON` PRAGMAs, creates all
   * tables/indexes, seeds built-in presets, default settings, and default containers
   * (`Main Binder` + `Wishlist`), and attaches the initial read-only catalog if provided.
   */
  initialize(): void {
    if (this.initialized) {
      return;
    }

    // Apply runtime PRAGMAs outside transaction (journal_mode / foreign_keys)
    for (const pragma of USER_RUNTIME_PRAGMAS) {
      this.driver.exec(pragma);
    }

    // Create schema + seed initial defaults atomically
    this.driver.transaction(() => {
      for (const ddl of USER_DDL_STATEMENTS) {
        this.driver.exec(ddl);
      }

      const now = this.nowIso();

      // Seed built-in flagging presets
      for (const preset of BUILTIN_FLAG_PRESETS) {
        this.driver.execute(
          `INSERT OR IGNORE INTO flag_presets (id, name, is_builtin, config_json, updated_at)
           VALUES (?, ?, 1, ?, ?)`,
          [preset.id, preset.name, JSON.stringify({ ...preset, updatedAt: now }), now],
        );
      }

      // Seed default user settings
      for (const [key, value] of Object.entries(DEFAULT_USER_SETTINGS)) {
        this.driver.execute(
          `INSERT OR IGNORE INTO user_settings (key, value) VALUES (?, ?)`,
          [key, value],
        );
      }

      // Seed default containers if none exist yet
      const containerCount = this.driver.queryFirst<CountRow>(
        `SELECT COUNT(*) AS cnt FROM containers`,
      );
      if (!containerCount || containerCount.cnt === 0) {
        this.driver.execute(
          `INSERT INTO containers (name, type, created_at) VALUES (?, ?, ?)`,
          ['Main Binder', 'binder', now],
        );
        this.driver.execute(
          `INSERT INTO containers (name, type, created_at) VALUES (?, ?, ?)`,
          ['Wishlist', 'list', now],
        );
      }
    });

    // Attach initial catalog if supplied or stored in user_settings
    const initialPath = this.catalogPath;
    if (initialPath) {
      this.attachCatalogInternal(initialPath, this.catalogVersion);
    }

    this.initialized = true;
  }

  private attachCatalogInternal(filePath: string, explicitVersion: number | null): void {
    this.driver.attachReadOnly(filePath, CATALOG_ALIAS);

    const checkRow = this.driver.queryFirst<QuickCheckRow>(
      `PRAGMA ${CATALOG_ALIAS}.quick_check;`,
    );
    const checkStatus = checkRow?.quick_check ?? Object.values(checkRow ?? {})[0];
    if (checkStatus !== 'ok') {
      try {
        this.driver.detach(CATALOG_ALIAS);
      } catch {
        // Ignore cleanup detach failure
      }
      throw new Error(`Catalog quick_check failed: ${String(checkStatus)}`);
    }

    const schemaRow = this.driver.queryFirst<{ name: string }>(
      `SELECT name FROM ${CATALOG_ALIAS}.sqlite_master WHERE type = 'table' AND name = 'oracle_cards'`,
    );
    if (!schemaRow) {
      let isEmpty = false;
      try {
        const tableCount = this.driver.queryFirst<CountRow>(
          `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.sqlite_master`,
        );
        isEmpty = (tableCount?.cnt ?? 0) === 0;
      } catch {
        // Ignore count query failure; still reject missing oracle_cards table
      }
      try {
        this.driver.detach(CATALOG_ALIAS);
      } catch {
        // Ignore cleanup detach failure
      }
      if (isEmpty && this.removeFile) {
        void Promise.resolve(this.removeFile(filePath)).catch(() => undefined);
      }
      throw new Error('Catalog database is missing required oracle_cards table');
    }

    let resolvedVersion = explicitVersion;
    if (resolvedVersion === null) {
      try {
        const metaRow = this.driver.queryFirst<MetaValueRow>(
          `SELECT value FROM ${CATALOG_ALIAS}.catalog_meta WHERE key = 'catalog_version'`,
        );
        if (metaRow) {
          const parsed = Number.parseInt(metaRow.value, 10);
          if (Number.isFinite(parsed)) {
            resolvedVersion = parsed;
          }
        }
      } catch {
        // catalog_meta optional if not populated
      }
    }

    this.catalogAttached = true;
    this.catalogPath = filePath;
    this.catalogVersion = resolvedVersion;

    if (resolvedVersion !== null) {
      this.driver.execute(
        `INSERT INTO user_settings (key, value) VALUES ('catalog_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [String(resolvedVersion)],
      );
    }
    this.driver.execute(
      `INSERT INTO user_settings (key, value) VALUES ('catalog_file_path', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [filePath],
    );

    // Asynchronously load native perceptual art-hash index (non-fatal on legacy catalogs / Node)
    void Promise.resolve(this.artHashLoader(filePath)).catch(() => 0);
  }

  /**
   * Synchronously attaches a catalog when none is currently attached (e.g. cold boot).
   * For replacing an already-attached catalog, use `swapCatalog()` instead.
   */
  attachCatalog(filePath: string, version: number | null = null): void {
    if (this.catalogAttached) {
      throw new Error('Catalog already attached; use swapCatalog() to replace it');
    }
    this.attachCatalogInternal(filePath, version);
  }

  getDriver(): SqlDriver {
    return this.driver;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  hasCatalog(): boolean {
    return this.catalogAttached;
  }

  isSwappingCatalog(): boolean {
    return this.swapping;
  }

  getCatalogState(): CatalogState {
    return {
      attached: this.catalogAttached,
      version: this.catalogVersion,
      filePath: this.catalogPath,
    };
  }

  /**
   * Synchronous read gate for `<16 ms` hot-path lookups against `catalog.*`.
   */
  withCatalogRead<T>(fn: (driver: SqlDriver) => T): T {
    if (this.swapping) {
      throw new Error('Catalog swap in progress; retry read after swap completes');
    }
    if (!this.catalogAttached) {
      throw new Error('Catalog database is not attached');
    }
    this.activeReads += 1;
    try {
      return fn(this.driver);
    } finally {
      this.activeReads -= 1;
      this.notifyDrainWaitersIfIdle();
    }
  }

  /**
   * Async read gate that waits cleanly if a catalog swap is currently in progress.
   */
  async withCatalogReadAsync<T>(fn: (driver: SqlDriver) => Promise<T> | T): Promise<T> {
    while (this.swapping) {
      await new Promise<void>((resolve) => {
        this.swapCompleteResolvers.push(resolve);
      });
    }
    if (!this.catalogAttached) {
      throw new Error('Catalog database is not attached');
    }
    this.activeReads += 1;
    try {
      return await fn(this.driver);
    } finally {
      this.activeReads -= 1;
      this.notifyDrainWaitersIfIdle();
    }
  }

  /**
   * Safe versioned catalog swap gate (Section 4.3):
   * 1. Acquires the swap gate and drains any in-flight catalog reads.
   * 2. Detaches the previous `catalog-v{N-1}.db` (if attached).
   * 3. Attaches `newCatalogPath` read-only as `catalog` and runs `PRAGMA catalog.quick_check`.
   *    If attach or quick_check fails, rolls back to the previous catalog file!
   * 4. Persists `catalog_version` & `catalog_file_path` in `user_settings`.
   * 5. Releases the swap gate and unlinks the superseded catalog file (best effort).
   */
  async swapCatalog(newCatalogPath: string, newVersion: number): Promise<void> {
    // Serialize concurrent swaps
    while (this.swapping) {
      await new Promise<void>((resolve) => {
        this.swapCompleteResolvers.push(resolve);
      });
    }

    this.swapping = true;
    const previousPath = this.catalogPath;
    const previousVersion = this.catalogVersion;
    const wasAttached = this.catalogAttached;

    try {
      // Drain active reads before detaching
      if (this.activeReads > 0) {
        await new Promise<void>((resolve) => {
          this.drainResolvers.push(resolve);
        });
      }

      if (wasAttached) {
        this.driver.detach(CATALOG_ALIAS);
        this.catalogAttached = false;
      }

      try {
        this.attachCatalogInternal(newCatalogPath, newVersion);
      } catch (err) {
        // Attempt rollback to previous catalog if we had one
        if (wasAttached && previousPath) {
          try {
            this.attachCatalogInternal(previousPath, previousVersion);
          } catch {
            // Rollback failed too; leave detached and surface original error
          }
        }
        throw err;
      }
    } finally {
      this.swapping = false;
      const waiters = this.swapCompleteResolvers.splice(0, this.swapCompleteResolvers.length);
      for (const resolve of waiters) {
        resolve();
      }
    }

    // Best-effort unlink of old versioned catalog file after swap succeeds
    if (previousPath && previousPath !== newCatalogPath && this.removeFile) {
      try {
        await this.removeFile(previousPath);
      } catch {
        // Non-fatal: old file can be cleaned up on next startup
      }
    }
  }

  /**
   * Runs `PRAGMA quick_check` on the currently attached catalog.
   */
  quickCheckCatalog(): boolean {
    if (!this.catalogAttached) {
      return false;
    }
    return this.withCatalogRead((driver) => {
      const row = driver.queryFirst<QuickCheckRow>(
        CATALOG_QUICK_CHECK_SQL.replace('PRAGMA ', `PRAGMA ${CATALOG_ALIAS}.`),
      );
      const val = row?.quick_check ?? Object.values(row ?? {})[0];
      return val === 'ok';
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    if (this.catalogAttached) {
      try {
        this.driver.detach(CATALOG_ALIAS);
      } catch {
        // Ignore detach errors on close
      }
      this.catalogAttached = false;
    }
    this.driver.close();
    this.closed = true;
  }

  private notifyDrainWaitersIfIdle(): void {
    if (this.activeReads === 0 && this.drainResolvers.length > 0) {
      const waiters = this.drainResolvers.splice(0, this.drainResolvers.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}
