import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG_SCHEMA_VERSION, type CatalogManifest } from '@manadrain/core';
import { DatabaseManager } from '../src/db/databaseManager';
import { CatalogQueries } from '../src/db/catalogQueries';
import { UserRepository } from '../src/db/userRepository';
import { CatalogSyncService } from '../src/services/catalogSync';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

describe('DatabaseManager & CatalogSyncService', () => {
  let tmpDir: string;
  let userDbPath: string;
  let catalogV1Path: string;
  let catalogV2Path: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-dbm-'));
    userDbPath = path.join(tmpDir, 'user.db');
    catalogV1Path = path.join(tmpDir, 'catalog-v1.db');
    catalogV2Path = path.join(tmpDir, 'catalog-v2.db');

    buildTestCatalogFile(catalogV1Path, { catalogVersion: 1 });
    buildTestCatalogFile(catalogV2Path, {
      catalogVersion: 2,
      extraOracleCard: {
        id: 99,
        oracleId: 'orc-v2-only',
        scryfallId: 'sf-v2-only',
        name: 'Emerald Charm V2',
        nameNorm: 'emerald charm v2',
        edhrecSlug: 'emerald-charm-v2',
        edhrecRank: 500,
        tcgCents: 600,
      },
    });

    const driver = new BetterSqliteTestDriver(userDbPath);
    dbManager = new DatabaseManager({
      driver,
      initialCatalogPath: catalogV1Path,
      initialCatalogVersion: 1,
      removeFile: async (p) => {
        if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      },
    });
    dbManager.initialize();
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('seeds built-in flag_presets, default user_settings, and Main Binder + Wishlist containers', () => {
    const userRepo = new UserRepository(dbManager);

    const presets = userRepo.listFlagPresets();
    expect(presets.map((p) => p.id).sort()).toEqual([
      'bulk-box-sifter',
      'commander-deckbuilder',
      'seller-buylist',
    ]);

    expect(userRepo.getSetting('pricing_provider')).toBe('tcgplayer');
    expect(userRepo.getSetting('active_preset_id')).toBe('bulk-box-sifter');
    expect(userRepo.getSetting('catalog_version')).toBe('1');

    const containers = userRepo.listContainers();
    expect(containers.map((c) => `${c.name}:${c.type}`)).toEqual([
      'Main Binder:binder',
      'Wishlist:list',
    ]);
  });

  it('enforces PRAGMA foreign_keys = ON cascade deletes on watchlist, containers, and scan sessions', () => {
    const userRepo = new UserRepository(dbManager);
    const fkRow = dbManager
      .getDriver()
      .queryFirst<{ foreign_keys: number }>('PRAGMA foreign_keys;');
    expect(fkRow?.foreign_keys).toBe(1);

    // 1. watchlist_commanders -> watchlist_commander_cards cascade
    const cmdr = userRepo.upsertWatchlistCommander({
      slug: 'yuriko-the-tigers-shadow',
      displayName: "Yuriko, the Tiger's Shadow",
      colorIdentity: 'UB',
    });
    userRepo.replaceWatchlistCommanderCards(cmdr.id, [
      {
        commanderId: cmdr.id,
        cardSlug: 'ingenious-infiltrator',
        oracleId: 'orc-infiltrator',
        cardName: 'Ingenious Infiltrator',
        numDecks: 15000,
        potentialDecks: 22000,
        inclusionPct: 68.1,
        synergy: 0.44,
        lift: 5.2,
        trendZscore: null,
        category: 'creatures',
      },
    ]);
    expect(userRepo.listCardsForCommander(cmdr.id)).toHaveLength(1);
    userRepo.deleteWatchlistCommander(cmdr.id);
    expect(userRepo.listCardsForCommander(cmdr.id)).toHaveLength(0);

    // 2. containers -> collection_entries cascade
    const binder = userRepo.createContainer('Temp Binder', 'binder');
    userRepo.addCollectionEntry({
      containerId: binder.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      quantity: 2,
    });
    expect(userRepo.listCollectionEntries(binder.id)).toHaveLength(1);
    userRepo.deleteContainer(binder.id);
    expect(userRepo.listCollectionEntries(binder.id)).toHaveLength(0);

    // 3. scan_sessions -> scan_items cascade
    const session = userRepo.createScanSession({ presetId: 'bulk-box-sifter' });
    userRepo.upsertScanItem({
      sessionId: session.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'nonfoil',
      quantity: 1,
      priceCents: 3500,
      triageBucket: 'sell',
      winningRuleId: 'bulk-sifter-sell',
      signalsJson: '{}',
      scannedAt: '2026-12-22T00:00:00.000Z',
    });
    expect(userRepo.listScanItems(session.id)).toHaveLength(1);
    userRepo.deleteScanSession(session.id);
    expect(userRepo.listScanItems(session.id)).toHaveLength(0);
  });

  it('opens attached catalog read-only so accidental writes throw', () => {
    expect(() =>
      dbManager
        .getDriver()
        .exec(`DELETE FROM catalog.oracle_cards WHERE oracle_id = 'orc-sol-ring'`),
    ).toThrow(/readonly/i);
  });

  it('atomically swaps catalog-v1.db -> catalog-v2.db, drains active reads, updates version, and unlinks v1', async () => {
    const queries = new CatalogQueries(dbManager);
    const userRepo = new UserRepository(dbManager);

    expect(queries.findOracleById('orc-v2-only')).toBeNull();
    expect(fs.existsSync(catalogV1Path)).toBe(true);

    // Hold an in-flight async read so swapCatalog must wait for it to drain
    let releaseRead!: () => void;
    let swapCompleted = false;
    const inflightRead = dbManager.withCatalogReadAsync(async () => {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      // Still sees v1 while read is in flight
      return dbManager.getCatalogState().version;
    });

    const swapPromise = dbManager.swapCatalog(catalogV2Path, 2).then(() => {
      swapCompleted = true;
    });

    // Yield microtasks: swap should still be waiting for the in-flight read
    await new Promise((r) => setTimeout(r, 15));
    expect(swapCompleted).toBe(false);

    releaseRead();
    const versionDuringRead = await inflightRead;
    await swapPromise;

    expect(versionDuringRead).toBe(1);
    expect(swapCompleted).toBe(true);
    expect(dbManager.getCatalogState().version).toBe(2);
    expect(userRepo.getSetting('catalog_version')).toBe('2');
    expect(queries.findOracleById('orc-v2-only')?.name).toBe('Emerald Charm V2');
    // Old v1 file was unlinked after swap succeeded
    expect(fs.existsSync(catalogV1Path)).toBe(false);
  });

  it('rolls back cleanly to previous catalog if new catalog file is corrupt', async () => {
    const corruptPath = path.join(tmpDir, 'catalog-v99.db');
    fs.writeFileSync(corruptPath, Buffer.from('not-a-valid-sqlite-file'));

    await expect(dbManager.swapCatalog(corruptPath, 99)).rejects.toThrow();

    // Still attached to v1 and functional!
    expect(dbManager.hasCatalog()).toBe(true);
    expect(dbManager.getCatalogState().version).toBe(1);
    const queries = new CatalogQueries(dbManager);
    expect(queries.findOracleById('orc-sol-ring')?.name).toBe('Sol Ring');
  });

  it('downloads gzipped catalog, verifies SHA-256, decompresses, and swaps via CatalogSyncService', async () => {
    const userRepo = new UserRepository(dbManager);
    const rawV2Bytes = new Uint8Array(fs.readFileSync(catalogV2Path));
    const gzBytes = gzipSync(rawV2Bytes);
    const sha256 = createHash('sha256').update(gzBytes).digest('hex');

    // Remove pre-created v2 so CatalogSyncService writes it fresh
    fs.unlinkSync(catalogV2Path);

    const manifest: CatalogManifest = {
      schemaVersion: CATALOG_SCHEMA_VERSION,
      catalogVersion: 2,
      builtAt: '2026-12-22T01:00:00.000Z',
      downloadUrl: 'https://example.test/catalog-v2.sqlite.gz',
      filename: 'catalog-v2.sqlite.gz',
      compressedBytes: gzBytes.byteLength,
      uncompressedBytes: rawV2Bytes.byteLength,
      sha256,
      counts: {
        oracleCards: 12,
        printings: 16,
        prices: 14,
        oraclePriceSummaries: 10,
        edhrecCommanders: 2,
      },
      sources: {
        scryfallUpdatedAt: null,
        mtgjsonDate: null,
        cardkingdomUpdatedAt: null,
        manapoolUpdatedAt: null,
        edhrecUpdatedAt: null,
      },
    };

    const syncService = new CatalogSyncService({
      dbManager,
      userRepo,
      catalogDirectory: tmpDir,
      fetchJson: async () => manifest,
      downloadBytes: async () => gzBytes,
      writeFile: async (p, bytes) => {
        fs.writeFileSync(p, bytes);
      },
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
    });

    // Reject SHA-256 mismatch
    const badSync = new CatalogSyncService({
      dbManager,
      userRepo,
      catalogDirectory: tmpDir,
      fetchJson: async () => ({ ...manifest, sha256: '0'.repeat(64) }),
      downloadBytes: async () => gzBytes,
      writeFile: async (p, bytes) => fs.writeFileSync(p, bytes),
      removeFile: async () => undefined,
    });
    const badRes = await badSync.syncIfNeeded('https://example.test/manifest.json');
    expect(badRes.status).toBe('error');
    expect(badRes.status === 'error' && badRes.message).toMatch(/SHA-256 mismatch/i);

    // Valid sync updates v1 -> v2
    const okRes = await syncService.syncIfNeeded('https://example.test/manifest.json');
    expect(okRes.status).toBe('updated');
    if (okRes.status === 'updated') {
      expect(okRes.previousVersion).toBe(1);
      expect(okRes.version).toBe(2);
    }

    // Re-running sees up_to_date
    const secondRes = await syncService.syncIfNeeded('https://example.test/manifest.json');
    expect(secondRes.status).toBe('up_to_date');
  });

  it('resolves both absolute and relative manifest downloadUrl against manifestUrl', async () => {
    const userRepo = new UserRepository(dbManager);
    const rawV2Bytes = new Uint8Array(fs.readFileSync(catalogV2Path));
    const gzBytes = gzipSync(rawV2Bytes);
    const sha256 = createHash('sha256').update(gzBytes).digest('hex');

    fs.unlinkSync(catalogV2Path);

    const requestedUrls: string[] = [];
    const relativeManifest: CatalogManifest = {
      schemaVersion: CATALOG_SCHEMA_VERSION,
      catalogVersion: 2,
      builtAt: '2026-12-22T08:00:00.000Z',
      downloadUrl: 'catalog-v2.sqlite.gz',
      filename: 'catalog-v2.sqlite.gz',
      compressedBytes: gzBytes.byteLength,
      uncompressedBytes: rawV2Bytes.byteLength,
      sha256,
      counts: {
        oracleCards: 12,
        printings: 16,
        prices: 14,
        oraclePriceSummaries: 10,
        edhrecCommanders: 2,
      },
      sources: {
        scryfallUpdatedAt: null,
        mtgjsonDate: null,
        cardkingdomUpdatedAt: null,
        manapoolUpdatedAt: null,
        edhrecUpdatedAt: null,
      },
    };

    const relSync = new CatalogSyncService({
      dbManager,
      userRepo,
      catalogDirectory: tmpDir,
      fetchJson: async () => relativeManifest,
      downloadBytes: async (url) => {
        requestedUrls.push(url);
        return gzBytes;
      },
      writeFile: async (p, bytes) => {
        fs.writeFileSync(p, bytes);
      },
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
    });

    const relRes = await relSync.syncIfNeeded(
      'https://github.com/chupotle/manadrain/releases/download/catalog-latest/manifest.json',
    );
    expect(relRes.status).toBe('updated');
    expect(requestedUrls).toEqual([
      'https://github.com/chupotle/manadrain/releases/download/catalog-latest/catalog-v2.sqlite.gz',
    ]);

    const absUrl =
      'https://github.com/chupotle/manadrain/releases/download/catalog-v20261222/catalog-v20261222.sqlite.gz';
    const absSync = new CatalogSyncService({
      dbManager,
      userRepo,
      catalogDirectory: tmpDir,
      fetchJson: async () => ({
        ...relativeManifest,
        catalogVersion: 20261222,
        downloadUrl: absUrl,
      }),
      downloadBytes: async (url) => {
        requestedUrls.push(url);
        return gzBytes;
      },
      writeFile: async (p, bytes) => {
        fs.writeFileSync(p, bytes);
      },
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
    });

    // Reuse gzBytes/sha256 purely to verify absolute downloadUrl resolution
    const absRes = await absSync.syncIfNeeded(
      'https://github.com/chupotle/manadrain/releases/download/catalog-latest/manifest.json',
      { force: true },
    );
    expect(absRes.status).toBe('updated');
    expect(requestedUrls[1]).toBe(absUrl);
  });

  it('rejects missing catalog file inside an existing writable directory and cleans up empty stub', async () => {
    const missingCatalogPath = path.join(tmpDir, 'catalog-missing.db');
    const removedPaths: string[] = [];
    const freshUserDbPath = path.join(tmpDir, 'user-missing-test.db');
    const freshDbManager = new DatabaseManager({
      driver: new BetterSqliteTestDriver(freshUserDbPath),
      removeFile: async (p) => {
        removedPaths.push(p);
        if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      },
    });
    freshDbManager.initialize();

    try {
      expect(() => freshDbManager.attachCatalog(missingCatalogPath, 1)).toThrow(
        /missing required oracle_cards table/i,
      );
      expect(freshDbManager.hasCatalog()).toBe(false);

      // Flush async best-effort stub removal microtask
      await new Promise((r) => setTimeout(r, 10));
      expect(removedPaths).toContain(missingCatalogPath);
      expect(fs.existsSync(missingCatalogPath)).toBe(false);
    } finally {
      freshDbManager.close();
    }

    // swapCatalog also rejects a missing file and rolls back to the healthy catalog
    await expect(dbManager.swapCatalog(missingCatalogPath, 999)).rejects.toThrow(
      /missing required oracle_cards table/i,
    );
    expect(dbManager.hasCatalog()).toBe(true);
    expect(dbManager.getCatalogState().version).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(fs.existsSync(missingCatalogPath)).toBe(false);
  });
});
