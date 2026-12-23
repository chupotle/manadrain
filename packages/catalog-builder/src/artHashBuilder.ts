/**
 * Incremental, resumable Scryfall `art_crop` perceptual hash builder backed by
 * `art-hashes-cache.sqlite`.
 *
 * Uses `sharp` (libvips + libjpeg-turbo) to decode Scryfall `art_crop` JPEGs into
 * raw RGBA pixels, then delegates to `@manadrain/core`'s canonical
 * `computeArtHash256FromRgba` so catalog hashes match native Kotlin & Swift bit-for-bit.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import {
  ART_HASH_BYTE_LENGTH,
  ART_HASH_VERSION,
  computeArtHash256FromRgba,
} from '@manadrain/core';
import { DEFAULT_USER_AGENT, type BaseFetchOptions } from './utils.js';

export const DEFAULT_ART_HASH_CONCURRENCY = 10;
export const DEFAULT_ART_HASH_CHECKPOINT_INTERVAL = 500;
const MAX_FETCH_RETRIES = 4;
const INITIAL_BACKOFF_MS = 250;

export const ART_HASH_CACHE_DDL = `
CREATE TABLE IF NOT EXISTS art_hash_cache (
  illustration_id TEXT PRIMARY KEY,
  hash BLOB NOT NULL,
  hash_version INTEGER NOT NULL,
  art_crop_url TEXT,
  computed_at TEXT NOT NULL
);
`;

export interface ArtHashTarget {
  illustrationId: string;
  artCropUrl: string;
}

export interface DecodedRgbaImage {
  data: Uint8Array;
  width: number;
  height: number;
}

export type ImageToRgbaDecoder = (buffer: Buffer) => Promise<DecodedRgbaImage>;

export interface ArtHashBuildOptions extends BaseFetchOptions {
  /** Path to persistent `art-hashes-cache.sqlite` (created if missing). */
  cacheDbPath?: string;
  /** Number of concurrent `art_crop` HTTP downloads (default: 10). */
  concurrency?: number;
  /** Optional cap on newly fetched & hashed illustrations in a single run. */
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

export interface ArtHashBuildResult {
  hashesByIllustrationId: Map<string, Uint8Array>;
  cacheHits: number;
  newlyComputed: number;
  failed: number;
  skippedByLimit: number;
}

/**
 * Decodes an encoded image buffer (JPEG/PNG/WebP) into raw 4-channel RGBA bytes using `sharp`.
 */
export async function decodeImageBufferToRgba(buffer: Buffer): Promise<DecodedRgbaImage> {
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

/**
 * Opens (or creates) an incremental `art-hashes-cache.sqlite` database.
 */
export function openArtHashCacheDb(cacheDbPath: string): Database.Database {
  const resolved = path.resolve(cacheDbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new Database(resolved);
  db.exec('PRAGMA journal_mode = DELETE;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(ART_HASH_CACHE_DDL);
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

      const isRetryable = response.status === 429 || (response.status >= 500 && response.status < 600);
      if (!isRetryable || attempt === MAX_FETCH_RETRIES) {
        throw new Error(`HTTP ${response.status} ${response.statusText} for ${url}`);
      }

      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN;
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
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
 * Resolves 256-bit perceptual art hashes for a collection of `(illustrationId, artCropUrl)`
 * targets using an incremental SQLite cache.
 *
 * - Reads all valid cached hashes matching `ART_HASH_VERSION`.
 * - Fetches ONLY missing `art_crop` images with bounded concurrency & exponential backoff.
 * - Persists checkpoints to `art_hash_cache` every `checkpointInterval` (default 500) hashes
 *   and always flushes any remaining computed hashes on exit, making long seed runs 100% resumable.
 */
export async function buildArtHashes(
  targets: Iterable<ArtHashTarget>,
  options: ArtHashBuildOptions = {},
): Promise<ArtHashBuildResult> {
  const log = options.logger ?? ((msg: string) => console.log(`[art-hash] ${msg}`));
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const decodeImage = options.decodeImageToRgba ?? decodeImageBufferToRgba;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_ART_HASH_CONCURRENCY));
  const checkpointInterval = Math.max(
    1,
    Math.floor(options.checkpointInterval ?? DEFAULT_ART_HASH_CHECKPOINT_INTERVAL),
  );

  // Deduplicate targets by illustrationId (first non-empty artCropUrl wins)
  const uniqueTargets = new Map<string, string>();
  for (const target of targets) {
    if (!target.illustrationId || !target.artCropUrl) {
      continue;
    }
    if (!uniqueTargets.has(target.illustrationId)) {
      uniqueTargets.set(target.illustrationId, target.artCropUrl);
    }
  }

  const hashesByIllustrationId = new Map<string, Uint8Array>();
  let cacheHits = 0;
  let newlyComputed = 0;
  let failed = 0;
  let skippedByLimit = 0;

  const cacheDb = options.cacheDbPath ? openArtHashCacheDb(options.cacheDbPath) : null;

  try {
    if (cacheDb) {
      const cachedRows = cacheDb
        .prepare(
          'SELECT illustration_id, hash FROM art_hash_cache WHERE hash_version = ?',
        )
        .all(ART_HASH_VERSION) as Array<{ illustration_id: string; hash: Buffer }>;

      for (const row of cachedRows) {
        if (
          uniqueTargets.has(row.illustration_id) &&
          row.hash &&
          row.hash.byteLength === ART_HASH_BYTE_LENGTH
        ) {
          hashesByIllustrationId.set(
            row.illustration_id,
            new Uint8Array(row.hash.buffer, row.hash.byteOffset, row.hash.byteLength).slice(),
          );
          cacheHits += 1;
        }
      }
    }

    const missing: ArtHashTarget[] = [];
    for (const [illustrationId, artCropUrl] of uniqueTargets) {
      if (!hashesByIllustrationId.has(illustrationId)) {
        missing.push({ illustrationId, artCropUrl });
      }
    }

    if (options.skipFetch || missing.length === 0) {
      return {
        hashesByIllustrationId,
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
      `Art-hash cache: ${cacheHits} hits, ${workQueue.length} to fetch` +
        (skippedByLimit > 0 ? ` (${skippedByLimit} deferred by maxNewHashes)` : '') +
        ` (concurrency=${concurrency})`,
    );

    interface PendingCacheRow {
      illustrationId: string;
      hash: Uint8Array;
      artCropUrl: string;
      computedAt: string;
    }

    const pendingCheckpoint: PendingCacheRow[] = [];
    const upsertStmt = cacheDb
      ? cacheDb.prepare(`
          INSERT OR REPLACE INTO art_hash_cache (
            illustration_id, hash, hash_version, art_crop_url, computed_at
          ) VALUES (?, ?, ?, ?, ?)
        `)
      : null;

    const flushCheckpoint = cacheDb && upsertStmt
      ? cacheDb.transaction((rows: PendingCacheRow[]) => {
          for (const row of rows) {
            upsertStmt.run(
              row.illustrationId,
              Buffer.from(row.hash.buffer, row.hash.byteOffset, row.hash.byteLength),
              ART_HASH_VERSION,
              row.artCropUrl,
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
        `Checkpointed ${batch.length} hashes (total newly computed: ${newlyComputed}/${workQueue.length}, failed: ${failed})`,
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
              target.artCropUrl,
              fetchFn,
              userAgent,
              options.signal,
              sleepFn,
            );
            const decoded = await decodeImage(imgBuf);
            const hash = computeArtHash256FromRgba(decoded.data, decoded.width, decoded.height);
            hashesByIllustrationId.set(target.illustrationId, hash);
            newlyComputed += 1;
            if (flushCheckpoint) {
              pendingCheckpoint.push({
                illustrationId: target.illustrationId,
                hash,
                artCropUrl: target.artCropUrl,
                computedAt: new Date().toISOString(),
              });
              maybeFlush(false);
            }
          } catch (err) {
            failed += 1;
            if (failed <= 10) {
              log(
                `Warning: failed to hash illustration ${target.illustrationId} (${target.artCropUrl}): ${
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
      hashesByIllustrationId,
      cacheHits,
      newlyComputed,
      failed,
      skippedByLimit,
    };
  } finally {
    cacheDb?.close();
  }
}
