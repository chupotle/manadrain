/**
 * Incremental, resumable Scryfall full-card (`small`) perceptual hash builder backed by
 * `full-card-hashes-cache.sqlite`.
 *
 * Uses `sharp` (libvips + libjpeg-turbo) to decode Scryfall `small` full-card JPEGs into
 * raw RGBA pixels, then delegates to `@manadrain/core`'s canonical
 * `computeArtHash256FromRgba(..., FULL_CARD_HASH_INSET_RATIO)` (3% inset) so catalog
 * hashes match native Kotlin & Swift bit-for-bit across regular, borderless, showcase,
 * alt-art, and split/sideways printings.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  ART_HASH_BYTE_LENGTH,
  FULL_CARD_HASH_INSET_RATIO,
  FULL_CARD_HASH_VERSION,
  computeArtHash256FromRgba,
} from '@manadrain/core';
import {
  decodeImageBufferToRgba,
  DEFAULT_ART_HASH_CHECKPOINT_INTERVAL,
  DEFAULT_ART_HASH_CONCURRENCY,
  type ImageToRgbaDecoder,
} from './artHashBuilder.js';
import { DEFAULT_USER_AGENT, type BaseFetchOptions } from './utils.js';

export const DEFAULT_FULL_CARD_HASH_CONCURRENCY = DEFAULT_ART_HASH_CONCURRENCY;
export const DEFAULT_FULL_CARD_HASH_CHECKPOINT_INTERVAL = DEFAULT_ART_HASH_CHECKPOINT_INTERVAL;
const MAX_FETCH_RETRIES = 4;
const INITIAL_BACKOFF_MS = 250;

export const FULL_CARD_HASH_CACHE_DDL = `
CREATE TABLE IF NOT EXISTS full_card_hash_cache (
  scryfall_id TEXT PRIMARY KEY,
  hash BLOB NOT NULL,
  hash_version INTEGER NOT NULL,
  small_url TEXT,
  computed_at TEXT NOT NULL
);
`;

export interface FullCardHashTarget {
  scryfallId: string;
  smallImageUrl: string;
}

export interface FullCardHashBuildOptions extends BaseFetchOptions {
  /** Path to persistent `full-card-hashes-cache.sqlite` (created if missing). */
  cacheDbPath?: string;
  /** Number of concurrent `small` image HTTP downloads (default: 10). */
  concurrency?: number;
  /** Optional cap on newly fetched & hashed printings in a single run. */
  maxNewHashes?: number;
  /** Flush cached rows to SQLite every N newly computed hashes (default: 500). */
  checkpointInterval?: number;
  /** When true, only return cached hashes without fetching missing URLs. */
  skipFetch?: boolean;
  /** Injectable image decoder for deterministic unit tests (defaults to `sharp`). */
  decodeImageToRgba?: ImageToRgbaDecoder;
  /** Injectable delay function for retry backoff tests. */
  sleepFn?: (ms: number) => Promise<void>;
  logger?: (message: string) => void;
}

export interface FullCardHashBuildResult {
  hashesByScryfallId: Map<string, Uint8Array>;
  cacheHits: number;
  newlyComputed: number;
  failed: number;
  skippedByLimit: number;
}

/**
 * Opens (or creates) an incremental `full-card-hashes-cache.sqlite` database.
 */
export function openFullCardHashCacheDb(cacheDbPath: string): Database.Database {
  const resolved = path.resolve(cacheDbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new Database(resolved);
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(FULL_CARD_HASH_CACHE_DDL);
  return db;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchImageWithRetry(
  url: string,
  fetchFn: typeof fetch,
  userAgent: string,
  signal: AbortSignal | undefined,
  sleepFn: (ms: number) => Promise<void>,
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_FETCH_RETRIES; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        headers: {
          'User-Agent': userAgent,
          Accept: 'image/jpeg,image/png,image/*;q=0.8',
        },
        signal,
      });

      if (response.ok) {
        const arrayBuffer = await response.arrayBuffer();
        return Buffer.from(arrayBuffer);
      }

      const isRetryable =
        response.status === 429 || (response.status >= 500 && response.status < 600);
      if (!isRetryable || attempt === MAX_FETCH_RETRIES) {
        throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
      }

      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN;
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(30_000, Math.ceil(retryAfterSec * 1000))
          : INITIAL_BACKOFF_MS * Math.pow(2, attempt);
      await sleepFn(delayMs);
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      lastError = err;
      if (attempt === MAX_FETCH_RETRIES) {
        throw err;
      }
      await sleepFn(INITIAL_BACKOFF_MS * Math.pow(2, attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
}

/**
 * Resolves 256-bit perceptual full-card hashes (3% inset) for a collection of
 * `(scryfallId, smallImageUrl)` targets using an incremental SQLite cache.
 *
 * - Reads all valid cached hashes matching `FULL_CARD_HASH_VERSION`.
 * - Fetches ONLY missing `small` card images with bounded concurrency & exponential backoff.
 * - Persists checkpoints to `full_card_hash_cache` every `checkpointInterval` (default 500)
 *   hashes and always flushes remaining computed hashes on exit.
 */
export async function buildFullCardHashes(
  targets: Iterable<FullCardHashTarget>,
  options: FullCardHashBuildOptions = {},
): Promise<FullCardHashBuildResult> {
  const log = options.logger ?? ((msg: string) => console.log(`[full-card-hash] ${msg}`));
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const decodeImage = options.decodeImageToRgba ?? decodeImageBufferToRgba;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? DEFAULT_FULL_CARD_HASH_CONCURRENCY),
  );
  const checkpointInterval = Math.max(
    1,
    Math.floor(options.checkpointInterval ?? DEFAULT_FULL_CARD_HASH_CHECKPOINT_INTERVAL),
  );

  // Deduplicate targets by scryfallId (first non-empty smallImageUrl wins)
  const uniqueTargets = new Map<string, string>();
  for (const target of targets) {
    if (!target.scryfallId || !target.smallImageUrl) {
      continue;
    }
    if (!uniqueTargets.has(target.scryfallId)) {
      uniqueTargets.set(target.scryfallId, target.smallImageUrl);
    }
  }

  const hashesByScryfallId = new Map<string, Uint8Array>();
  let cacheHits = 0;
  let newlyComputed = 0;
  let failed = 0;
  let skippedByLimit = 0;

  const cacheDb = options.cacheDbPath ? openFullCardHashCacheDb(options.cacheDbPath) : null;

  try {
    if (cacheDb) {
      const cachedRows = cacheDb
        .prepare('SELECT scryfall_id, hash FROM full_card_hash_cache WHERE hash_version = ?')
        .all(FULL_CARD_HASH_VERSION) as Array<{ scryfall_id: string; hash: Buffer }>;

      for (const row of cachedRows) {
        if (
          uniqueTargets.has(row.scryfall_id) &&
          row.hash &&
          row.hash.byteLength === ART_HASH_BYTE_LENGTH
        ) {
          hashesByScryfallId.set(
            row.scryfall_id,
            new Uint8Array(row.hash.buffer, row.hash.byteOffset, row.hash.byteLength).slice(),
          );
          cacheHits += 1;
        }
      }
    }

    const missing: FullCardHashTarget[] = [];
    for (const [scryfallId, smallImageUrl] of uniqueTargets) {
      if (!hashesByScryfallId.has(scryfallId)) {
        missing.push({ scryfallId, smallImageUrl });
      }
    }

    if (options.skipFetch || missing.length === 0) {
      return {
        hashesByScryfallId,
        cacheHits,
        newlyComputed: 0,
        failed: 0,
        skippedByLimit: 0,
      };
    }

    let workQueue = missing;
    if (
      typeof options.maxNewHashes === 'number' &&
      Number.isFinite(options.maxNewHashes) &&
      options.maxNewHashes >= 0 &&
      missing.length > options.maxNewHashes
    ) {
      skippedByLimit = missing.length - options.maxNewHashes;
      workQueue = missing.slice(0, options.maxNewHashes);
    }

    log(
      `Full-card-hash cache: ${cacheHits} hits, ${workQueue.length} to fetch` +
        (skippedByLimit > 0 ? ` (${skippedByLimit} deferred by maxNewHashes)` : '') +
        ` (concurrency=${concurrency})`,
    );

    interface PendingCacheRow {
      scryfallId: string;
      hash: Uint8Array;
      smallUrl: string;
      computedAt: string;
    }

    const pendingCheckpoint: PendingCacheRow[] = [];
    const upsertStmt = cacheDb
      ? cacheDb.prepare(`
          INSERT OR REPLACE INTO full_card_hash_cache (
            scryfall_id, hash, hash_version, small_url, computed_at
          ) VALUES (?, ?, ?, ?, ?)
        `)
      : null;

    const flushCheckpoint =
      cacheDb && upsertStmt
        ? cacheDb.transaction((rows: PendingCacheRow[]) => {
            for (const row of rows) {
              upsertStmt.run(
                row.scryfallId,
                Buffer.from(row.hash.buffer, row.hash.byteOffset, row.hash.byteLength),
                FULL_CARD_HASH_VERSION,
                row.smallUrl,
                row.computedAt,
              );
            }
          })
        : null;

    const maybeFlush = (force: boolean): void => {
      if (!flushCheckpoint || pendingCheckpoint.length === 0) {
        return;
      }
      if (!force && pendingCheckpoint.length < checkpointInterval) {
        return;
      }
      const batch = pendingCheckpoint.splice(0, pendingCheckpoint.length);
      flushCheckpoint(batch);
      log(
        `Checkpointed ${batch.length} full-card hashes (total newly computed: ${newlyComputed}/${workQueue.length}, failed: ${failed})`,
      );
    };

    let nextIndex = 0;
    const workerCount = Math.min(concurrency, workQueue.length);

    try {
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < workQueue.length) {
          if (options.signal?.aborted) {
            break;
          }
          const idx = nextIndex;
          nextIndex += 1;
          const target = workQueue[idx]!;
          try {
            const imgBuf = await fetchImageWithRetry(
              target.smallImageUrl,
              fetchFn,
              userAgent,
              options.signal,
              sleepFn,
            );
            const decoded = await decodeImage(imgBuf);
            const hash = computeArtHash256FromRgba(
              decoded.data,
              decoded.width,
              decoded.height,
              FULL_CARD_HASH_INSET_RATIO,
            );
            hashesByScryfallId.set(target.scryfallId, hash);
            newlyComputed += 1;
            if (flushCheckpoint) {
              pendingCheckpoint.push({
                scryfallId: target.scryfallId,
                hash,
                smallUrl: target.smallImageUrl,
                computedAt: new Date().toISOString(),
              });
              maybeFlush(false);
            }
          } catch (err) {
            failed += 1;
            if (failed <= 10) {
              log(
                `Warning: failed to hash printing ${target.scryfallId} (${target.smallImageUrl}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        }
      });

      await Promise.all(workers);
    } finally {
      maybeFlush(true);
    }

    return {
      hashesByScryfallId,
      cacheHits,
      newlyComputed,
      failed,
      skippedByLimit,
    };
  } finally {
    cacheDb?.close();
  }
}
