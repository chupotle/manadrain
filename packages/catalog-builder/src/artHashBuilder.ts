/**
 * Incremental, resumable Scryfall `art_crop` perceptual hash builder backed by
 * `art-hashes-cache.sqlite`.
 *
 * Uses `sharp` (libvips + libjpeg-turbo) to decode Scryfall `art_crop` JPEGs into
 * raw RGBA pixels, then delegates to `@manadrain/core`'s canonical
 * `computeArtHash256FromRgba` so catalog hashes match native Kotlin & Swift bit-for-bit.
 */

import type Database from 'better-sqlite3';
import { ART_HASH_VERSION } from '@manadrain/core';
import {
  DEFAULT_HASH_CHECKPOINT_INTERVAL,
  DEFAULT_HASH_CONCURRENCY,
  buildIncrementalImageHashes,
  decodeImageBufferToRgba,
  openIncrementalHashCacheDb,
  type DecodedRgbaImage,
  type ImageToRgbaDecoder,
  type IncrementalHashBuildOptions,
} from './hashing/incrementalHashCache.js';

export {
  decodeImageBufferToRgba,
  type DecodedRgbaImage,
  type ImageToRgbaDecoder,
};

export const DEFAULT_ART_HASH_CONCURRENCY = DEFAULT_HASH_CONCURRENCY;
export const DEFAULT_ART_HASH_CHECKPOINT_INTERVAL = DEFAULT_HASH_CHECKPOINT_INTERVAL;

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

export type ArtHashBuildOptions = IncrementalHashBuildOptions;

export interface ArtHashBuildResult {
  hashesByIllustrationId: Map<string, Uint8Array>;
  cacheHits: number;
  newlyComputed: number;
  failed: number;
  skippedByLimit: number;
}

/**
 * Opens (or creates) an incremental `art-hashes-cache.sqlite` database.
 */
export function openArtHashCacheDb(cacheDbPath: string): Database.Database {
  return openIncrementalHashCacheDb(cacheDbPath, ART_HASH_CACHE_DDL);
}

/**
 * Resolves 256-bit perceptual art hashes for a collection of `(illustrationId, artCropUrl)`
 * targets using an incremental SQLite cache.
 */
export async function buildArtHashes(
  targets: Iterable<ArtHashTarget>,
  options: ArtHashBuildOptions = {},
): Promise<ArtHashBuildResult> {
  const mappedTargets = mapArtHashTargets(targets);
  const result = await buildIncrementalImageHashes(
    mappedTargets,
    {
      tableName: 'art_hash_cache',
      idColumn: 'illustration_id',
      urlColumn: 'art_crop_url',
      ddl: ART_HASH_CACHE_DDL,
      hashVersion: ART_HASH_VERSION,
      logPrefix: 'art-hash',
      cacheLabel: 'Art-hash cache',
      itemNoun: 'illustration',
      checkpointLabel: 'hashes',
    },
    options,
  );
  return {
    hashesByIllustrationId: result.hashesById,
    cacheHits: result.cacheHits,
    newlyComputed: result.newlyComputed,
    failed: result.failed,
    skippedByLimit: result.skippedByLimit,
  };
}

function* mapArtHashTargets(targets: Iterable<ArtHashTarget>) {
  for (const target of targets) {
    yield { id: target.illustrationId, imageUrl: target.artCropUrl };
  }
}
