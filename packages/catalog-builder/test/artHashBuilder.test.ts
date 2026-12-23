import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ART_HASH_BYTE_LENGTH,
  ART_HASH_VERSION,
  artHashToHex,
  computeArtHash256FromRgba,
} from '@manadrain/core';
import {
  buildArtHashes,
  buildCatalogFromSources,
  decodeImageBufferToRgba,
  parseCliArgs,
  parseScryfallCard,
  parseSeedArtHashesArgs,
  type RawScryfallCard,
} from '../src/index.js';

async function makeSyntheticPngBuffer(seed: number, width = 64, height = 48): Promise<{
  png: Buffer;
  expectedHash: Uint8Array;
}> {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      rgba[p] = (x * (3 + seed) + y * 5 + seed * 37) & 0xff;
      rgba[p + 1] = ((width - 1 - x) * 4 + y * (2 + seed) + seed * 19) & 0xff;
      rgba[p + 2] = ((x ^ y) * (5 + seed) + seed * 53) & 0xff;
      rgba[p + 3] = 255;
    }
  }
  const png = await sharp(Buffer.from(rgba), {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toBuffer();

  const decoded = await decodeImageBufferToRgba(png);
  const expectedHash = computeArtHash256FromRgba(decoded.data, decoded.width, decoded.height);
  return { png, expectedHash };
}

describe('Perceptual Art-Hash Builder & Catalog Integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'manadrain-arthash-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts illustrationId and artCropUrl for normal and DFC Scryfall cards', () => {
    const normalRaw: RawScryfallCard = {
      id: 'sf-sol-1',
      oracle_id: 'orc-sol',
      illustration_id: 'illu-sol-a',
      name: 'Sol Ring',
      set: 'cmm',
      collector_number: '1',
      image_uris: {
        small: 'https://cards.scryfall.io/small/sol.jpg',
        normal: 'https://cards.scryfall.io/normal/sol.jpg',
        art_crop: 'https://cards.scryfall.io/art_crop/sol.jpg',
      },
    };
    const parsedNormal = parseScryfallCard(normalRaw);
    expect(parsedNormal?.illustrationId).toBe('illu-sol-a');
    expect(parsedNormal?.artCropUrl).toBe('https://cards.scryfall.io/art_crop/sol.jpg');

    const dfcRaw: RawScryfallCard = {
      id: 'sf-dfc-1',
      oracle_id: 'orc-dfc',
      name: 'Delver of Secrets // Insectile Aberration',
      layout: 'transform',
      set: 'isd',
      collector_number: '51',
      card_faces: [
        {
          name: 'Delver of Secrets',
          illustration_id: 'illu-delver-front',
          image_uris: {
            small: 'https://cards.scryfall.io/small/delver-front.jpg',
            normal: 'https://cards.scryfall.io/normal/delver-front.jpg',
            art_crop: 'https://cards.scryfall.io/art_crop/delver-front.jpg',
          },
        },
        {
          name: 'Insectile Aberration',
          illustration_id: 'illu-delver-back',
          image_uris: {
            art_crop: 'https://cards.scryfall.io/art_crop/delver-back.jpg',
          },
        },
      ],
    };
    const parsedDfc = parseScryfallCard(dfcRaw);
    expect(parsedDfc?.illustrationId).toBe('illu-delver-front');
    expect(parsedDfc?.artCropUrl).toBe('https://cards.scryfall.io/art_crop/delver-front.jpg');
  });

  it('fetches, decodes via sharp, checkpoints to SQLite cache, and serves 100% cache hits on rerun', async () => {
    const imgA = await makeSyntheticPngBuffer(1);
    const imgB = await makeSyntheticPngBuffer(2);
    const imgC = await makeSyntheticPngBuffer(3);

    const urlMap = new Map<string, Buffer>([
      ['https://example.test/art/a.png', imgA.png],
      ['https://example.test/art/b.png', imgB.png],
      ['https://example.test/art/c.png', imgC.png],
    ]);

    let fetchCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCount += 1;
      const url = typeof input === 'string' ? input : input.toString();
      const buf = urlMap.get(url);
      if (!buf) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    };

    const cacheDbPath = path.join(tmpDir, 'art-hashes-cache.sqlite');
    const targets = [
      { illustrationId: 'illu-a', artCropUrl: 'https://example.test/art/a.png' },
      { illustrationId: 'illu-b', artCropUrl: 'https://example.test/art/b.png' },
      { illustrationId: 'illu-c', artCropUrl: 'https://example.test/art/c.png' },
      // Duplicate illustrationId should be deduplicated
      { illustrationId: 'illu-a', artCropUrl: 'https://example.test/art/a.png' },
    ];

    const first = await buildArtHashes(targets, {
      cacheDbPath,
      concurrency: 2,
      checkpointInterval: 2,
      fetchFn: mockFetch,
      logger: () => {},
    });

    expect(first.cacheHits).toBe(0);
    expect(first.newlyComputed).toBe(3);
    expect(first.failed).toBe(0);
    expect(fetchCount).toBe(3);
    expect(artHashToHex(first.hashesByIllustrationId.get('illu-a')!)).toBe(
      artHashToHex(imgA.expectedHash),
    );
    expect(artHashToHex(first.hashesByIllustrationId.get('illu-b')!)).toBe(
      artHashToHex(imgB.expectedHash),
    );
    expect(artHashToHex(first.hashesByIllustrationId.get('illu-c')!)).toBe(
      artHashToHex(imgC.expectedHash),
    );

    // Second run with same cache must hit 0 network requests
    fetchCount = 0;
    const second = await buildArtHashes(targets, {
      cacheDbPath,
      concurrency: 2,
      fetchFn: mockFetch,
      logger: () => {},
    });
    expect(second.cacheHits).toBe(3);
    expect(second.newlyComputed).toBe(0);
    expect(fetchCount).toBe(0);
    expect(artHashToHex(second.hashesByIllustrationId.get('illu-a')!)).toBe(
      artHashToHex(imgA.expectedHash),
    );
  });

  it('retries HTTP 429/503 with exponential backoff and respects maxNewHashes', async () => {
    const imgA = await makeSyntheticPngBuffer(4);
    const imgB = await makeSyntheticPngBuffer(5);

    let attemptsA = 0;
    const sleeps: number[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/a.png')) {
        attemptsA += 1;
        if (attemptsA === 1) {
          return new Response('Too Many Requests', { status: 429 });
        }
        return new Response(new Uint8Array(imgA.png), { status: 200 });
      }
      return new Response(new Uint8Array(imgB.png), { status: 200 });
    };

    const cacheDbPath = path.join(tmpDir, 'retry-cache.sqlite');
    const result = await buildArtHashes(
      [
        { illustrationId: 'illu-a', artCropUrl: 'https://example.test/a.png' },
        { illustrationId: 'illu-b', artCropUrl: 'https://example.test/b.png' },
      ],
      {
        cacheDbPath,
        concurrency: 1,
        maxNewHashes: 1,
        fetchFn: mockFetch,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        logger: () => {},
      },
    );

    expect(attemptsA).toBe(2);
    expect(sleeps.length).toBe(1);
    expect(result.newlyComputed).toBe(1);
    expect(result.skippedByLimit).toBe(1);
    expect(result.hashesByIllustrationId.has('illu-a')).toBe(true);
    expect(result.hashesByIllustrationId.has('illu-b')).toBe(false);
  });

  it('populates art_hashes table and printings.art_id in buildCatalogFromSources (sharing art_id across reprints)', async () => {
    const cards = [
      parseScryfallCard({
        id: 'sf-sol-cmm',
        oracle_id: 'orc-sol',
        illustration_id: 'illu-sol-shared',
        name: 'Sol Ring',
        set: 'cmm',
        collector_number: '1',
        released_at: '2023-08-04',
        image_uris: { art_crop: 'https://example.test/sol.jpg' },
        prices: { usd: '1.50' },
      })!,
      parseScryfallCard({
        id: 'sf-sol-cmr',
        oracle_id: 'orc-sol',
        illustration_id: 'illu-sol-shared',
        name: 'Sol Ring',
        set: 'cmr',
        collector_number: '332',
        released_at: '2020-11-20',
        image_uris: { art_crop: 'https://example.test/sol.jpg' },
        prices: { usd: '1.25' },
      })!,
      parseScryfallCard({
        id: 'sf-bolt-lea',
        oracle_id: 'orc-bolt',
        illustration_id: 'illu-bolt-1',
        name: 'Lightning Bolt',
        set: 'lea',
        collector_number: '161',
        released_at: '1993-08-05',
        image_uris: { art_crop: 'https://example.test/bolt.jpg' },
        prices: { usd: '500.00' },
      })!,
    ];

    const hashBolt = new Uint8Array(ART_HASH_BYTE_LENGTH).fill(0xaa);
    const hashSol = new Uint8Array(ART_HASH_BYTE_LENGTH).fill(0x55);
    const artHashesByIllustrationId = new Map<string, Uint8Array>([
      ['illu-bolt-1', hashBolt],
      ['illu-sol-shared', hashSol],
    ]);

    const result = await buildCatalogFromSources(
      {
        scryfallCards: cards,
        artHashesByIllustrationId,
      },
      {
        outDir: path.join(tmpDir, 'out'),
        catalogVersion: 20261223,
        verify: true,
        verifyOptions: { production: false },
      },
    );

    expect(result.manifest.counts.artHashes).toBe(2);

    const db = new Database(result.dbPath, { readonly: true });
    try {
      const artRows = db
        .prepare('SELECT art_id, oracle_row_id, hash FROM art_hashes ORDER BY art_id ASC')
        .all() as Array<{ art_id: number; oracle_row_id: number; hash: Buffer }>;
      expect(artRows).toHaveLength(2);
      // Sorted lexicographically: 'illu-bolt-1' -> art_id 1, 'illu-sol-shared' -> art_id 2
      expect(artRows[0]!.art_id).toBe(1);
      expect(artRows[0]!.hash.byteLength).toBe(32);
      expect(artRows[0]!.hash[0]).toBe(0xaa);
      expect(artRows[1]!.art_id).toBe(2);
      expect(artRows[1]!.hash[0]).toBe(0x55);

      // Both Sol Ring reprints share art_id = 2
      const solPrintings = db
        .prepare('SELECT scryfall_id, art_id FROM printings WHERE oracle_id = ? ORDER BY scryfall_id')
        .all('orc-sol') as Array<{ scryfall_id: string; art_id: number | null }>;
      expect(solPrintings).toEqual([
        { scryfall_id: 'sf-sol-cmm', art_id: 2 },
        { scryfall_id: 'sf-sol-cmr', art_id: 2 },
      ]);

      const metaRows = db
        .prepare("SELECT key, value FROM catalog_meta WHERE key IN ('art_hash_version', 'art_hash_count')")
        .all() as Array<{ key: string; value: string }>;
      const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));
      expect(metaMap.get('art_hash_version')).toBe(String(ART_HASH_VERSION));
      expect(metaMap.get('art_hash_count')).toBe('2');
    } finally {
      db.close();
    }
  });

  it('parses new art-hash CLI flags for build:catalog and seed:art-hashes', () => {
    const buildArgs = parseCliArgs([
      '--art-hash-cache',
      '/tmp/cache.sqlite',
      '--art-hash-concurrency=12',
      '--max-new-art-hashes',
      '250',
      '--skip-art-hashes',
    ]);
    expect(buildArgs.artHashCachePath).toBe(path.resolve('/tmp/cache.sqlite'));
    expect(buildArgs.artHashConcurrency).toBe(12);
    expect(buildArgs.maxNewArtHashes).toBe(250);
    expect(buildArgs.skipArtHashes).toBe(true);

    const seedArgs = parseSeedArtHashesArgs([
      '--cache=/tmp/seed.sqlite',
      '--concurrency',
      '16',
      '--max-new=5000',
    ]);
    expect(seedArgs.cachePath).toBe(path.resolve('/tmp/seed.sqlite'));
    expect(seedArgs.concurrency).toBe(16);
    expect(seedArgs.maxNewHashes).toBe(5000);
  });
});
