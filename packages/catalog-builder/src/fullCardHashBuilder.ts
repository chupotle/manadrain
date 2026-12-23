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

import type Database from 'better-sqlite3';
import { FULL_CARD_HASH_INSET_RATIO, FULL_CARD_HASH_VERSION } from '@manadrain/core';
import {
  DEFAULT_HASH_CHECKPOINT_INTERVAL,
  DEFAULT_HASH_CONCURRENCY,
  buildIncrementalImageHashes,
  openIncrementalHashCacheDb,
  type IncrementalHashBuildOptions,
} from './hashing/incrementalHashCache.js';

export const DEFAULT_FULL_CARD_HASH_CONCURRENCY = DEFAULT_HASH_CONCURRENCY;
export const DEFAULT_FULL_CARD_HASH_CHECKPOINT_INTERVAL = DEFAULT_HASH_CHECKPOINT_INTERVAL;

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

export type FullCardHashBuildOptions = IncrementalHashBuildOptions;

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
  return openIncrementalHashCacheDb(cacheDbPath, FULL_CARD_HASH_CACHE_DDL);
}

/**
 * Resolves 256-bit perceptual full-card hashes (3% inset) for a collection of
 * `(scryfallId, smallImageUrl)` targets using an incremental SQLite cache.
 */
export async function buildFullCardHashes(
  targets: Iterable<FullCardHashTarget>,
  options: FullCardHashBuildOptions = {},
): Promise<FullCardHashBuildResult> {
  const result = await buildIncrementalImageHashes(
    mapFullCardHashTargets(targets),
    {
      tableName: 'full_card_hash_cache',
      idColumn: 'scryfall_id',
      urlColumn: 'small_url',
      ddl: FULL_CARD_HASH_CACHE_DDL,
      hashVersion: FULL_CARD_HASH_VERSION,
      insetRatio: FULL_CARD_HASH_INSET_RATIO,
      logPrefix: 'full-card-hash',
      cacheLabel: 'Full-card-hash cache',
      itemNoun: 'printing',
      checkpointLabel: 'full-card hashes',
    },
    options,
  );
  return {
    hashesByScryfallId: result.hashesById,
    cacheHits: result.cacheHits,
    newlyComputed: result.newlyComputed,
    failed: result.failed,
    skippedByLimit: result.skippedByLimit,
  };
}

function* mapFullCardHashTargets(targets: Iterable<FullCardHashTarget>) {
  for (const target of targets) {
    yield { id: target.scryfallId, imageUrl: target.smallImageUrl };
  }
}
