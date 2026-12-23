/**
 * Synchronous SQLite driver abstraction (`SqlDriver`) + `ExpoSqliteDriver` runtime
 * implementation backed by `expo-sqlite` v15's JSI synchronous API (`openDatabaseSync`).
 *
 * Choosing `expo-sqlite` sync JSI over `@op-engineering/op-sqlite`:
 * - Ships natively with Expo SDK 53 (`enableFTS: true` via config plugin), Fabric /
 *   New Architecture safe out of the box with zero custom C++ build breakage.
 * - Exposes synchronous JSI methods (`execSync`, `runSync`, `getAllSync`, `getFirstSync`,
 *   `withTransactionSync`, `closeSync`) and full `ATTACH DATABASE` / `DETACH DATABASE` support.
 * - Abstracting behind `SqlDriver` also keeps 100% of our DB, service, and store layers
 *   unit-testable on Linux in Vitest via `BetterSqliteTestDriver`.
 */

import type { SQLiteBindValue, SQLiteDatabase } from 'expo-sqlite';

export type SqlParam = string | number | null | Uint8Array;

export interface SqlRunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface SqlDriver {
  /** Execute one or more raw SQL statements (DDL, PRAGMAs, maintenance). */
  exec(sql: string): void;
  /** Execute a single DML statement with bound positional parameters. */
  execute(sql: string, params?: readonly SqlParam[]): SqlRunResult;
  /** Query all matching rows synchronously. */
  queryAll<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): T[];
  /** Query the first matching row synchronously, or `null` if none. */
  queryFirst<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): T | null;
  /** Execute `fn` inside an atomic SQLite transaction (commits or rolls back). */
  transaction<T>(fn: () => T): T;
  /** Attach an external SQLite database file read-only under `alias`. */
  attachReadOnly(filePath: string, alias: string): void;
  /** Detach a previously attached database alias. */
  detach(alias: string): void;
  /** Close the underlying SQLite database connection. */
  close(): void;
}

const VALID_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertValidSqlAlias(alias: string): string {
  if (!VALID_ALIAS_RE.test(alias)) {
    throw new Error(`Invalid SQLite attach alias: "${alias}"`);
  }
  return alias;
}

export function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Strips any leading `file://`, `file://localhost`, or `file:` prefix (including
 * accidental double prefixes like `file:file:///...` from `expo-file-system` URIs)
 * and decodes percent-encoded URI segments so we can construct either a valid
 * SQLite URI (`file:/abs/path?mode=ro`) or a plain filesystem path.
 */
export function normalizeFsPathForSqlite(rawPath: string): string {
  let normalized = rawPath.trim();
  let strippedScheme = false;

  while (/^file:/i.test(normalized)) {
    strippedScheme = true;
    if (/^file:\/\/localhost(?=\/)/i.test(normalized)) {
      normalized = normalized.slice('file://localhost'.length);
    } else if (/^file:\/\//i.test(normalized)) {
      normalized = normalized.slice('file://'.length);
    } else {
      normalized = normalized.slice('file:'.length);
    }
  }

  if (strippedScheme) {
    // Strip any trailing SQLite URI query params if an already-built URI was passed in
    const queryIdx = normalized.indexOf('?');
    if (queryIdx !== -1) {
      normalized = normalized.slice(0, queryIdx);
    }
    // Collapse multiple leading slashes (`///data/...` -> `/data/...`)
    normalized = normalized.replace(/^\/+/, '/');
    try {
      normalized = decodeURIComponent(normalized);
    } catch {
      // Keep raw string when a literal `%` is not valid percent-encoding
    }
  }

  return normalized;
}

/**
 * Attaches `filePath` read-only under `alias`.
 *
 * Attempts SQLite URI `mode=ro` first so SQLite opens ONLY the attached catalog
 * file with `SQLITE_OPEN_READONLY` (zero `-wal`/`-shm` sidecars) while keeping
 * `main` (`user.db`) read-write. Falls back to a plain path when a SQLite build
 * does not enable `SQLITE_OPEN_URI` (in which case OS read-only permissions on
 * `catalog-v{N}.db` enforce read-only access).
 *
 * Note: Never run `PRAGMA catalog.query_only = ON` — in SQLite, `query_only` is
 * connection-wide regardless of schema prefix and would block writes to `user.db`.
 */
export function attachDatabaseReadOnly(
  execFn: (sql: string) => void,
  filePath: string,
  alias: string,
): void {
  const safeAlias = assertValidSqlAlias(alias);
  const fsPath = normalizeFsPathForSqlite(filePath);
  const encodedUriPath = fsPath.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  const uriTarget = `file:${encodedUriPath}?mode=ro`;

  try {
    execFn(`ATTACH DATABASE '${escapeSqlStringLiteral(uriTarget)}' AS ${safeAlias};`);
  } catch {
    execFn(`ATTACH DATABASE '${escapeSqlStringLiteral(fsPath)}' AS ${safeAlias};`);
  }
}

export function detachDatabase(execFn: (sql: string) => void, alias: string): void {
  const safeAlias = assertValidSqlAlias(alias);
  execFn(`DETACH DATABASE ${safeAlias};`);
}

/**
 * Synchronous `SqlDriver` backed by `expo-sqlite` (`SQLiteDatabase`).
 */
export class ExpoSqliteDriver implements SqlDriver {
  private readonly db: SQLiteDatabase;
  private readonly stmtCache = new Map<string, ReturnType<SQLiteDatabase['prepareSync']>>();
  private readonly maxCachedStatements = 64;
  private closed = false;

  constructor(db: SQLiteDatabase) {
    this.db = db;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('ExpoSqliteDriver is already closed');
    }
  }

  private clearStatementCache(): void {
    for (const stmt of this.stmtCache.values()) {
      try {
        stmt.finalizeSync();
      } catch {
        // Ignore already-finalized statement errors
      }
    }
    this.stmtCache.clear();
  }

  private getPrepared(sql: string): ReturnType<SQLiteDatabase['prepareSync']> | null {
    if (typeof this.db.prepareSync !== 'function') {
      return null;
    }
    const existing = this.stmtCache.get(sql);
    if (existing) {
      return existing;
    }
    if (this.stmtCache.size >= this.maxCachedStatements) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.stmtCache.get(oldestKey);
        this.stmtCache.delete(oldestKey);
        try {
          oldest?.finalizeSync();
        } catch {
          // Ignore finalize error
        }
      }
    }
    try {
      const prepared = this.db.prepareSync(sql);
      this.stmtCache.set(sql, prepared);
      return prepared;
    } catch {
      return null;
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    this.db.execSync(sql);
  }

  execute(sql: string, params: readonly SqlParam[] = []): SqlRunResult {
    this.assertOpen();
    const bindParams = params as SQLiteBindValue[];
    const prepared = this.getPrepared(sql);
    if (prepared) {
      const res = prepared.executeSync(bindParams);
      return {
        changes: res.changes,
        lastInsertRowId: res.lastInsertRowId,
      };
    }
    const res = this.db.runSync(sql, bindParams);
    return {
      changes: res.changes,
      lastInsertRowId: res.lastInsertRowId,
    };
  }

  queryAll<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): T[] {
    this.assertOpen();
    const bindParams = params as SQLiteBindValue[];
    const prepared = this.getPrepared(sql);
    if (prepared) {
      return prepared.executeSync<T>(bindParams).getAllSync();
    }
    return this.db.getAllSync<T>(sql, bindParams);
  }

  queryFirst<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): T | null {
    this.assertOpen();
    const bindParams = params as SQLiteBindValue[];
    const prepared = this.getPrepared(sql);
    if (prepared) {
      return prepared.executeSync<T>(bindParams).getFirstSync();
    }
    return this.db.getFirstSync<T>(sql, bindParams);
  }

  transaction<T>(fn: () => T): T {
    this.assertOpen();
    let result!: T;
    this.db.withTransactionSync(() => {
      result = fn();
    });
    return result;
  }

  attachReadOnly(filePath: string, alias: string): void {
    this.assertOpen();
    this.clearStatementCache();
    attachDatabaseReadOnly((sql) => this.db.execSync(sql), filePath, alias);
  }

  detach(alias: string): void {
    this.assertOpen();
    this.clearStatementCache();
    detachDatabase((sql) => this.db.execSync(sql), alias);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.clearStatementCache();
    this.db.closeSync();
    this.closed = true;
  }
}

/**
 * Opens `user.db` via `expo-sqlite` synchronously at runtime on mobile.
 * Uses dynamic `require('expo-sqlite')` so non-RN Node/Vitest environments can
 * import `driver.ts` without loading native Expo modules.
 */
export function openExpoSqliteDriver(
  databaseName = 'user.db',
  directory?: string,
): ExpoSqliteDriver {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const expoSqlite = require('expo-sqlite') as typeof import('expo-sqlite');
  const normalizedName = normalizeFsPathForSqlite(databaseName);
  const normalizedDir = directory ? normalizeFsPathForSqlite(directory) : undefined;
  const db = expoSqlite.openDatabaseSync(normalizedName, undefined, normalizedDir);
  return new ExpoSqliteDriver(db);
}
