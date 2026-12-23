import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG_SCHEMA_VERSION, type CatalogManifest } from '@manadrain/core';
import { CatalogQueries } from '../src/db/catalogQueries';
import { DatabaseManager } from '../src/db/databaseManager';
import {
  attachDatabaseReadOnly,
  normalizeFsPathForSqlite,
} from '../src/db/driver';
import { UserRepository } from '../src/db/userRepository';
import {
  CATALOG_IDENTITY_BUILT_AT_KEY,
  CATALOG_IDENTITY_FILE_KEY,
  CATALOG_IDENTITY_VERSION_KEY,
  CATALOG_SHA256_KEY,
  CATALOG_UNCOMPRESSED_SHA256_KEY,
  CatalogSyncService,
  SKIPPED_CATALOG_VERSION_KEY,
  type CatalogDownloadProgress,
  type CatalogSyncStage,
} from '../src/services/catalogSync';
import { initializeAppContext, resetAppContext } from '../src/store/appContext';
import { useSettingsStore } from '../src/store/settingsStore';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

interface BuiltSnapshotFixture {
  rawPath: string;
  rawBytes: Uint8Array;
  gzBytes: Uint8Array;
  gzSha256: string;
  uncompressedSha256: string;
  manifest: CatalogManifest;
}

function buildGzippedSnapshot(
  tmpDir: string,
  version: number,
  extraCardName?: string,
  options?: { builtAt?: string; fileTag?: string },
): BuiltSnapshotFixture {
  const suffix = options?.fileTag ? `-${options.fileTag}` : '';
  const builtAt = options?.builtAt ?? '2026-12-22T06:00:00.000Z';
  const rawPath = path.join(tmpDir, `source-v${version}${suffix}.db`);
  buildTestCatalogFile(rawPath, {
    catalogVersion: version,
    builtAt: options?.builtAt,
    extraOracleCard: extraCardName
      ? {
          id: 100 + version,
          oracleId: `orc-v${version}`,
          scryfallId: `sf-v${version}`,
          name: extraCardName,
          nameNorm: extraCardName.toLowerCase(),
          edhrecSlug: extraCardName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          edhrecRank: 400 + version,
          tcgCents: 1200,
        }
      : undefined,
  });

  const rawBytes = new Uint8Array(fs.readFileSync(rawPath));
  const gzBytes = gzipSync(rawBytes);
  const gzSha256 = createHash('sha256').update(gzBytes).digest('hex');
  const uncompressedSha256 = createHash('sha256').update(rawBytes).digest('hex');

  const manifest: CatalogManifest = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    catalogVersion: version,
    builtAt,
    downloadUrl: `https://example.test/releases/catalog-v${version}.sqlite.gz`,
    filename: `catalog-v${version}.sqlite.gz`,
    compressedBytes: gzBytes.byteLength,
    uncompressedBytes: rawBytes.byteLength,
    sha256: gzSha256,
    uncompressedSha256,
    counts: {
      oracleCards: 12,
      printings: 16,
      prices: 14,
      oraclePriceSummaries: 10,
      edhrecCommanders: 2,
    },
    sources: {
      scryfallUpdatedAt: '2026-12-22T00:00:00.000Z',
      mtgjsonDate: '2026-12-22',
      cardkingdomUpdatedAt: null,
      manapoolUpdatedAt: null,
      edhrecUpdatedAt: null,
    },
  };

  return { rawPath, rawBytes, gzBytes, gzSha256, uncompressedSha256, manifest };
}

/**
 * Node-backed simulation of the native `ManadrainCatalogIo.verifyAndGunzip`
 * streaming contract (verifies gz SHA-256, gunzips to `.tmp`, verifies
 * uncompressed SHA-256, atomically renames to `destDbPath`).
 */
async function simulateNativeVerifyAndGunzip(
  sourceGzPath: string,
  destDbPath: string,
  expectedGzSha256: string,
  expectedUncompressedSha256?: string | null,
): Promise<{ ok: boolean; bytesWritten: number }> {
  const srcFs = normalizeFsPathForSqlite(sourceGzPath);
  const dstFs = normalizeFsPathForSqlite(destDbPath);
  const tmpFs = `${dstFs}.tmp`;

  try {
    const gzBytes = new Uint8Array(fs.readFileSync(srcFs));
    const actualGzSha = createHash('sha256').update(gzBytes).digest('hex');
    if (actualGzSha !== expectedGzSha256.trim().toLowerCase()) {
      throw new Error(
        `Catalog SHA-256 mismatch: expected ${expectedGzSha256}, got ${actualGzSha}`,
      );
    }

    const dbBytes = gunzipSync(gzBytes);
    const actualDbSha = createHash('sha256').update(dbBytes).digest('hex');
    if (
      expectedUncompressedSha256 &&
      actualDbSha !== expectedUncompressedSha256.trim().toLowerCase()
    ) {
      throw new Error(
        `Decompressed catalog SHA-256 mismatch: expected ${expectedUncompressedSha256}, got ${actualDbSha}`,
      );
    }

    fs.mkdirSync(path.dirname(dstFs), { recursive: true });
    fs.writeFileSync(tmpFs, dbBytes);
    fs.renameSync(tmpFs, dstFs);
    return { ok: true, bytesWritten: dbBytes.byteLength };
  } catch (err) {
    if (fs.existsSync(tmpFs)) {
      fs.unlinkSync(tmpFs);
    }
    throw err;
  }
}

describe('Streaming CatalogSyncService, Skip Semantics & URI Normalization', () => {
  let fixtureDir: string;
  let fixtureV1: BuiltSnapshotFixture;
  let fixtureV2: BuiltSnapshotFixture;
  let fixtureV3: BuiltSnapshotFixture;

  let tmpDir: string;
  let catalogDir: string;
  let userDbPath: string;

  beforeAll(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-csync-fixtures-'));
    fixtureV1 = buildGzippedSnapshot(fixtureDir, 1, 'First Launch V1');
    fixtureV2 = buildGzippedSnapshot(fixtureDir, 2, 'Streaming Lotus V2');
    fixtureV3 = buildGzippedSnapshot(fixtureDir, 3, 'Snapshot V3');
  }, 30_000);

  afterAll(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetAppContext();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-csync-'));
    catalogDir = path.join(tmpDir, 'nested', 'catalog');
    userDbPath = path.join(tmpDir, 'user.db');
  });

  afterEach(() => {
    resetAppContext();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function copyFixtureV1(destPath: string): void {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(fixtureV1.rawPath, destPath);
    fs.chmodSync(destPath, 0o644);
  }

  it('normalizes file://, file:file://, and percent-encoded URIs in attachDatabaseReadOnly without double file: prefix', () => {
    expect(
      normalizeFsPathForSqlite('file:///data/user/0/com.manadrain.app/files/catalog/catalog-v1.db'),
    ).toBe('/data/user/0/com.manadrain.app/files/catalog/catalog-v1.db');

    expect(
      normalizeFsPathForSqlite('file:file:///data/user/0/com.manadrain.app/files/catalog/catalog-v1.db'),
    ).toBe('/data/user/0/com.manadrain.app/files/catalog/catalog-v1.db');

    expect(
      normalizeFsPathForSqlite('file://localhost/data/catalog/catalog-v1.db?mode=ro'),
    ).toBe('/data/catalog/catalog-v1.db');

    expect(
      normalizeFsPathForSqlite('file:///tmp/my%20catalog/catalog-v1.db'),
    ).toBe('/tmp/my catalog/catalog-v1.db');

    const executedSql: string[] = [];
    attachDatabaseReadOnly(
      (sql) => {
        executedSql.push(sql);
      },
      'file:///data/user/0/com.manadrain.app/files/catalog/catalog-v1.db',
      'catalog',
    );

    expect(executedSql).toEqual([
      "ATTACH DATABASE 'file:/data/user/0/com.manadrain.app/files/catalog/catalog-v1.db?mode=ro' AS catalog;",
    ]);
    expect(executedSql[0]).not.toContain('file:file://');

    // End-to-end attach with a real SQLite catalog via file:// URI
    const realCatPath = path.join(tmpDir, 'catalog-v1.db');
    copyFixtureV1(realCatPath);
    const driver = new BetterSqliteTestDriver(userDbPath);
    const dbManager = new DatabaseManager({ driver });
    dbManager.initialize();
    try {
      dbManager.attachCatalog(`file://${realCatPath}`, 1);
      expect(dbManager.hasCatalog()).toBe(true);
      expect(dbManager.getCatalogState().version).toBe(1);
      const queries = new CatalogQueries(dbManager);
      expect(queries.findOracleById('orc-sol-ring')?.name).toBe('Sol Ring');
    } finally {
      dbManager.close();
    }
  });

  it('streams downloadToFile + verifyAndGunzipFile with progress events, directory creation, temp cleanup, and atomic swap', async () => {
    const v1Path = path.join(catalogDir, 'catalog-v1.db');
    copyFixtureV1(v1Path);
    const v2 = fixtureV2;

    // Use a brand new directory to verify ensureDirectory creates it before downloading
    const freshCatalogDir = path.join(tmpDir, 'fresh-dir', 'catalog');
    let ensuredDirPath: string | null = null;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: v1Path,
      initialCatalogVersion: 1,
      catalogDirectory: freshCatalogDir,
      removeFile: async (p) => {
        const fsPath = normalizeFsPathForSqlite(p);
        if (fs.existsSync(fsPath)) fs.unlinkSync(fsPath);
      },
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        ensureDirectory: async (dirPath) => {
          ensuredDirPath = dirPath;
          fs.mkdirSync(normalizeFsPathForSqlite(dirPath), { recursive: true });
        },
        downloadToFile: async (_url, destGzPath, onProgress) => {
          const total = v2.gzBytes.byteLength;
          onProgress?.({
            bytesWritten: Math.floor(total / 2),
            totalBytesExpected: total,
            progress: 0.5,
          });
          fs.writeFileSync(destGzPath, v2.gzBytes);
          onProgress?.({
            bytesWritten: total,
            totalBytesExpected: total,
            progress: 1,
          });
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          const fsPath = normalizeFsPathForSqlite(p);
          if (fs.existsSync(fsPath)) fs.unlinkSync(fsPath);
        },
      },
    });

    const stages: CatalogSyncStage[] = [];
    const progressEvents: CatalogDownloadProgress[] = [];

    const directRes = await services.catalogSync.syncIfNeeded(
      'https://example.test/manifest.json',
      {
        onStageChange: (stage) => stages.push(stage),
        onProgress: (p) => progressEvents.push(p),
      },
    );

    expect(directRes.status).toBe('updated');
    expect(ensuredDirPath).toBe(freshCatalogDir);
    expect(stages).toEqual([
      'checking',
      'downloading',
      'verifying',
      'decompressing',
      'swapping',
      'complete',
    ]);
    expect(progressEvents.length).toBeGreaterThanOrEqual(2);
    expect(progressEvents.some((p) => p.progress !== null && Math.abs(p.progress - 0.5) < 0.01)).toBe(true);
    expect(progressEvents[progressEvents.length - 1]?.progress).toBe(1);

    // Atomic swap succeeded and queries now see v2 card
    expect(services.dbManager.getCatalogState().version).toBe(2);
    expect(services.catalogQueries.findOracleById('orc-v2')?.name).toBe('Streaming Lotus V2');

    // Temporary .gz file was cleaned up after decompression
    expect(fs.existsSync(path.join(freshCatalogDir, 'catalog-v2.db.gz'))).toBe(false);
    expect(fs.existsSync(path.join(freshCatalogDir, 'catalog-v2.db'))).toBe(true);
  });

  it('aborts an in-flight download via skipCatalogUpdate(), cleans up temp files, and keeps existing catalog intact', async () => {
    const v1Path = path.join(catalogDir, 'catalog-v1.db');
    copyFixtureV1(v1Path);
    const v2 = fixtureV2;

    let downloadStartedResolve!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      downloadStartedResolve = resolve;
    });

    let partFilePath = '';
    let abortedObserved = false;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: v1Path,
      initialCatalogVersion: 1,
      catalogDirectory: catalogDir,
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath, onProgress, signal) => {
          partFilePath = `${destGzPath}.part`;
          fs.writeFileSync(partFilePath, v2.gzBytes.subarray(0, 128));
          onProgress?.({
            bytesWritten: 128,
            totalBytesExpected: v2.gzBytes.byteLength,
            progress: 128 / v2.gzBytes.byteLength,
          });
          downloadStartedResolve();

          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                abortedObserved = true;
                if (fs.existsSync(partFilePath)) fs.unlinkSync(partFilePath);
                const err = new Error('Download aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          });
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    const syncPromise = useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false });

    await downloadStarted;
    expect(useSettingsStore.getState().catalogSyncStage).toBe('downloading');
    expect(useSettingsStore.getState().catalogBytesWritten).toBe(128);

    // User taps "Skip for now" mid-download
    useSettingsStore.getState().skipCatalogUpdate();

    const result = await syncPromise;
    expect(result).toEqual({ status: 'cancelled' });
    expect(abortedObserved).toBe(true);

    // Temp files cleaned up and v1 catalog remains intact & queryable
    expect(fs.existsSync(partFilePath)).toBe(false);
    expect(fs.existsSync(path.join(catalogDir, 'catalog-v2.db.gz'))).toBe(false);
    expect(fs.existsSync(path.join(catalogDir, 'catalog-v2.db'))).toBe(false);
    expect(services.dbManager.hasCatalog()).toBe(true);
    expect(services.dbManager.getCatalogState().version).toBe(1);
    expect(services.catalogQueries.findOracleById('orc-sol-ring')?.name).toBe('Sol Ring');

    // Persisted skipped_catalog_version = '2' since v1 was already attached
    expect(services.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY)).toBe('2');
    expect(useSettingsStore.getState().skippedCatalogVersion).toBe(2);
    expect(useSettingsStore.getState().catalogSyncStage).toBe('idle');
    expect(useSettingsStore.getState().catalogBannerDismissed).toBe(true);
  });

  it('persists skipped_catalog_version to suppress auto-sync for V, resumes for V+1, and allows force:true override', async () => {
    const v1Path = path.join(catalogDir, 'catalog-v1.db');
    copyFixtureV1(v1Path);
    const v2 = fixtureV2;
    const v3 = fixtureV3;

    let currentManifest = v2.manifest;
    let currentGz = v2.gzBytes;
    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: v1Path,
      initialCatalogVersion: 1,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => currentManifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, currentGz);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    // Simulate user having skipped version 2 previously
    services.userRepo.setSetting(SKIPPED_CATALOG_VERSION_KEY, '2');
    useSettingsStore.getState().hydrate();
    expect(useSettingsStore.getState().skippedCatalogVersion).toBe(2);

    // Auto-sync (force: false) for v2 should return skipped without downloading
    const skippedRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false });
    expect(skippedRes.status).toBe('skipped');
    expect(downloadCalls).toBe(0);
    expect(services.dbManager.getCatalogState().version).toBe(1);

    // Manual check (force: true) overrides skip, clears skipped_catalog_version, and downloads v2
    const forcedRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: true });
    expect(forcedRes.status).toBe('updated');
    expect(downloadCalls).toBe(1);
    expect(services.dbManager.getCatalogState().version).toBe(2);
    expect(services.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY)).toBeNull();
    expect(useSettingsStore.getState().skippedCatalogVersion).toBeNull();
    expect(useSettingsStore.getState().catalogSyncMessage).toBe('Catalog v2 ready');

    // Now skip v2 again and verify that a newer daily snapshot v3 (V + 1) auto-syncs without force
    services.userRepo.setSetting(SKIPPED_CATALOG_VERSION_KEY, '2');
    currentManifest = v3.manifest;
    currentGz = v3.gzBytes;

    const nextDayRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false });
    expect(nextDayRes.status).toBe('updated');
    expect(downloadCalls).toBe(2);
    expect(services.dbManager.getCatalogState().version).toBe(3);
    expect(services.catalogQueries.findOracleById('orc-v3')?.name).toBe('Snapshot V3');
    expect(services.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY)).toBeNull();
  });

  it('first-launch skip (no catalog attached) cancels for current session without persisting skipped_catalog_version', async () => {
    const v1 = fixtureV1;

    let downloadStartedResolve!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      downloadStartedResolve = resolve;
    });
    let downloadAttempts = 0;
    let shouldBlockFirstAttempt = true;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: catalogDir,
      catalogSyncOverrides: {
        fetchJson: async () => v1.manifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath, _onProgress, signal) => {
          downloadAttempts += 1;
          if (shouldBlockFirstAttempt) {
            shouldBlockFirstAttempt = false;
            downloadStartedResolve();
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('Cancelled by user');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true },
              );
            });
            return;
          }
          fs.writeFileSync(destGzPath, v1.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    expect(services.dbManager.hasCatalog()).toBe(false);

    // First-launch auto-sync starts downloading
    const firstPromise = useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false });
    await downloadStarted;

    // User taps "Skip for now"
    useSettingsStore.getState().skipCatalogUpdate();
    const cancelled = await firstPromise;
    expect(cancelled).toEqual({ status: 'cancelled' });

    // Session skip is active, but NO permanent skipped_catalog_version is persisted
    expect(useSettingsStore.getState().sessionSkippedCatalog).toBe(true);
    expect(services.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY)).toBeNull();
    expect(useSettingsStore.getState().skippedCatalogVersion).toBeNull();

    // Another auto-sync during the same session is suppressed without hitting network
    const secondAuto = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false });
    expect(secondAuto).toEqual({ status: 'cancelled' });
    expect(downloadAttempts).toBe(1);

    // User taps "Download Catalog" / Retry manually -> clears session skip and installs catalog!
    const manualRes = await useSettingsStore
      .getState()
      .retryCatalogSync('https://example.test/manifest.json');
    expect(manualRes.status).toBe('updated');
    expect(downloadAttempts).toBe(2);
    expect(useSettingsStore.getState().sessionSkippedCatalog).toBe(false);
    expect(useSettingsStore.getState().catalogAttached).toBe(true);
    expect(useSettingsStore.getState().catalogVersion).toBe(1);
    expect(services.catalogQueries.findOracleById('orc-v1')?.name).toBe('First Launch V1');
  });

  it('rejects SHA-256 mismatch in streaming verifyAndGunzipFile without corrupting existing catalog', async () => {
    const v1Path = path.join(catalogDir, 'catalog-v1.db');
    copyFixtureV1(v1Path);
    const v2 = fixtureV2;

    const driver = new BetterSqliteTestDriver(userDbPath);
    const dbManager = new DatabaseManager({
      driver,
      initialCatalogPath: v1Path,
      initialCatalogVersion: 1,
    });
    dbManager.initialize();
    const userRepo = new UserRepository(dbManager);

    try {
      const syncService = new CatalogSyncService({
        dbManager,
        userRepo,
        catalogDirectory: catalogDir,
        fetchJson: async () => ({ ...v2.manifest, sha256: 'f'.repeat(64) }),
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          fs.writeFileSync(destGzPath, v2.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      });

      const res = await syncService.syncIfNeeded('https://example.test/manifest.json');
      expect(res.status).toBe('error');
      expect(res.status === 'error' && res.message).toMatch(/SHA-256 mismatch/i);

      // Existing v1 catalog untouched and temp files removed
      expect(dbManager.getCatalogState().version).toBe(1);
      expect(fs.existsSync(path.join(catalogDir, 'catalog-v2.db'))).toBe(false);
      expect(fs.existsSync(path.join(catalogDir, 'catalog-v2.db.gz'))).toBe(false);
      expect(fs.existsSync(path.join(catalogDir, 'catalog-v2.db.tmp'))).toBe(false);
    } finally {
      dbManager.close();
    }
  });

  it('skips downloading on manual check and retryCatalogSync when local catalog hash matches remote (even if catalogVersion bumped)', async () => {
    const v2 = fixtureV2;
    let currentManifest: CatalogManifest = v2.manifest;
    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => currentManifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, v2.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    // Initial install downloads v2 once and persists identity metadata
    const first = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(first.status).toBe('updated');
    expect(downloadCalls).toBe(1);
    expect(services.userRepo.getSetting(CATALOG_SHA256_KEY)).toBe(v2.gzSha256);
    expect(services.userRepo.getSetting(CATALOG_UNCOMPRESSED_SHA256_KEY)).toBe(
      v2.uncompressedSha256,
    );
    expect(services.userRepo.getSetting(CATALOG_IDENTITY_VERSION_KEY)).toBe('2');
    expect(services.userRepo.getSetting(CATALOG_IDENTITY_FILE_KEY)).toBe('catalog-v2.db');
    expect(services.userRepo.getSetting(CATALOG_IDENTITY_BUILT_AT_KEY)).toBe(
      '2026-12-22T00:00:00.000Z',
    );

    // Manual "Check for Catalog Update" returns up_to_date with zero downloads
    const manualRecheck = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(manualRecheck).toEqual({
      status: 'up_to_date',
      version: 2,
      manifest: v2.manifest,
    });
    expect(downloadCalls).toBe(1);

    // retryCatalogSync also skips redownload when remote is identical
    const retryRes = await useSettingsStore
      .getState()
      .retryCatalogSync('https://example.test/manifest.json');
    expect(retryRes.status).toBe('up_to_date');
    expect(downloadCalls).toBe(1);

    // Even if remote bumps catalogVersion with identical SHA-256 content, skip redownload
    currentManifest = { ...v2.manifest, catalogVersion: 20261299 };
    const sameHashBumpRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(sameHashBumpRes.status).toBe('up_to_date');
    expect(downloadCalls).toBe(1);
  });

  it('clears persisted skipped_catalog_version and sessionSkippedCatalog on manual check without forcing redownload of matching DB', async () => {
    const v1Path = path.join(catalogDir, 'catalog-v1.db');
    copyFixtureV1(v1Path);
    const v2 = fixtureV2;
    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: v1Path,
      initialCatalogVersion: 1,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, v2.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    // Simulate both persisted skip for v2 and session skip active
    services.userRepo.setSetting(SKIPPED_CATALOG_VERSION_KEY, '2');
    useSettingsStore.getState().hydrate();
    useSettingsStore.setState({ sessionSkippedCatalog: true });

    // Manual check (force: false, manual: true) clears skips and downloads genuinely newer v2
    const updateRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(updateRes.status).toBe('updated');
    expect(downloadCalls).toBe(1);
    expect(services.dbManager.getCatalogState().version).toBe(2);
    expect(services.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY)).toBeNull();
    expect(useSettingsStore.getState().skippedCatalogVersion).toBeNull();
    expect(useSettingsStore.getState().sessionSkippedCatalog).toBe(false);

    // Next manual check returns up_to_date without redownloading
    const secondRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(secondRes.status).toBe('up_to_date');
    expect(downloadCalls).toBe(1);
  });

  it('recognizes legacy local catalog (without persisted SHA-256) as up_to_date when version and built_at match', async () => {
    const legacyBuiltAt = '2026-12-23T15:26:18.020Z';
    const legacySnapshot = buildGzippedSnapshot(tmpDir, 20261223, 'Legacy Card', {
      builtAt: legacyBuiltAt,
      fileTag: 'legacy',
    });
    const installedPath = path.join(catalogDir, 'catalog-v20261223.db');
    fs.mkdirSync(path.dirname(installedPath), { recursive: true });
    fs.copyFileSync(legacySnapshot.rawPath, installedPath);

    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: installedPath,
      initialCatalogVersion: 20261223,
      catalogDirectory: catalogDir,
      catalogSyncOverrides: {
        fetchJson: async () => legacySnapshot.manifest,
        downloadToFile: async () => {
          downloadCalls += 1;
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    // Confirm no persisted hash exists yet (simulates pre-upgrade install)
    expect(services.userRepo.getSetting(CATALOG_SHA256_KEY)).toBeNull();

    const res = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(res.status).toBe('up_to_date');
    expect(downloadCalls).toBe(0);
  });

  it('downloads same-version rebuild to a non-colliding filename, swaps atomically, and preserves existing catalog on failure', async () => {
    const buildA = buildGzippedSnapshot(tmpDir, 20261223, 'Morning Card', {
      builtAt: '2026-12-23T08:00:00.000Z',
      fileTag: 'build-a',
    });
    const buildB = buildGzippedSnapshot(tmpDir, 20261223, 'Afternoon Rebuild Card', {
      builtAt: '2026-12-23T18:00:00.000Z',
      fileTag: 'build-b',
    });

    const initialPath = path.join(catalogDir, 'catalog-v20261223.db');
    fs.mkdirSync(path.dirname(initialPath), { recursive: true });
    fs.copyFileSync(buildA.rawPath, initialPath);

    let currentManifest = buildA.manifest;
    let currentGz = buildA.gzBytes;
    let failVerify = false;
    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: initialPath,
      initialCatalogVersion: 20261223,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => currentManifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, currentGz);
        },
        verifyAndGunzipFile: async (src, dst, gzSha, rawSha) => {
          if (failVerify) {
            throw new Error('Simulated rebuild verification failure');
          }
          return simulateNativeVerifyAndGunzip(src, dst, gzSha, rawSha);
        },
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    // Build B fails verification -> existing build A remains intact & queryable at original path
    currentManifest = buildB.manifest;
    currentGz = buildB.gzBytes;
    failVerify = true;
    const failedRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(failedRes.status).toBe('error');
    expect(services.dbManager.hasCatalog()).toBe(true);
    expect(services.dbManager.getCatalogState().filePath).toBe(initialPath);
    expect(services.catalogQueries.findOracleById('orc-v20261223')?.name).toBe('Morning Card');
    expect(fs.existsSync(initialPath)).toBe(true);

    // Retry Build B cleanly -> writes to non-colliding catalog-v20261223-{sha8}.db, swaps, unlinks old
    failVerify = false;
    const rebuiltRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    const expectedPath = path.join(
      catalogDir,
      `catalog-v20261223-${buildB.gzSha256.slice(0, 8)}.db`,
    );
    expect(rebuiltRes.status).toBe('updated');
    if (rebuiltRes.status === 'updated') {
      expect(rebuiltRes.filePath).toBe(expectedPath);
    }
    expect(fs.existsSync(expectedPath)).toBe(true);
    expect(fs.existsSync(initialPath)).toBe(false);
    expect(services.catalogQueries.findOracleById('orc-v20261223')?.name).toBe(
      'Afternoon Rebuild Card',
    );
    expect(downloadCalls).toBe(2);

    // Subsequent check against Build B skips redownload
    const recheckRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(recheckRes.status).toBe('up_to_date');
    expect(downloadCalls).toBe(2);
  });

  it('recovers cold-boot catalog re-attach after container directory relocation without redownloading', async () => {
    const v2 = fixtureV2;
    let downloadCalls = 0;

    // First session installs catalog into catalogDir
    const firstServices = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, v2.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    const installRes = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(installRes.status).toBe('updated');
    expect(downloadCalls).toBe(1);

    // Simulate container UUID change: persisted catalog_file_path points to a non-existent old directory
    const relocatedOldPath = path.join(tmpDir, 'nonexistent-old-container', 'catalog', 'catalog-v2.db');
    firstServices.userRepo.setSetting('catalog_file_path', relocatedOldPath);
    resetAppContext();

    // Cold boot recovers from relocated path using catalogDirectory/catalog-v2.db
    const secondServices = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: catalogDir,
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        downloadToFile: async () => {
          downloadCalls += 1;
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    expect(secondServices.dbManager.hasCatalog()).toBe(true);
    expect(secondServices.dbManager.getCatalogState().version).toBe(2);
    expect(secondServices.catalogQueries.findOracleById('orc-v2')?.name).toBe('Streaming Lotus V2');

    const syncAfterReboot = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(syncAfterReboot.status).toBe('up_to_date');
    expect(downloadCalls).toBe(1);
  });

  it('re-downloads an already-matching catalog cleanly to a non-colliding path when force: true is requested', async () => {
    const v2 = fixtureV2;
    let downloadCalls = 0;

    const services = initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: catalogDir,
      removeFile: async (p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      },
      catalogSyncOverrides: {
        fetchJson: async () => v2.manifest,
        ensureDirectory: async (dirPath) => {
          fs.mkdirSync(dirPath, { recursive: true });
        },
        downloadToFile: async (_url, destGzPath) => {
          downloadCalls += 1;
          fs.writeFileSync(destGzPath, v2.gzBytes);
        },
        verifyAndGunzipFile: simulateNativeVerifyAndGunzip,
        removeFile: async (p) => {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        },
      },
    });

    const initialInstall = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(initialInstall.status).toBe('updated');
    expect(downloadCalls).toBe(1);
    const originalPath = path.join(catalogDir, 'catalog-v2.db');
    expect(fs.existsSync(originalPath)).toBe(true);

    // Explicit force: true repair writes to non-colliding catalog-v2-{sha8}.db and swaps cleanly
    const repaired = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: true, manual: true });
    const repairedPath = path.join(catalogDir, `catalog-v2-${v2.gzSha256.slice(0, 8)}.db`);
    expect(repaired.status).toBe('updated');
    if (repaired.status === 'updated') {
      expect(repaired.filePath).toBe(repairedPath);
    }
    expect(downloadCalls).toBe(2);
    expect(fs.existsSync(repairedPath)).toBe(true);
    expect(fs.existsSync(originalPath)).toBe(false);
    expect(services.catalogQueries.findOracleById('orc-v2')?.name).toBe('Streaming Lotus V2');

    // Subsequent non-forced check skips redownload again
    const recheck = await useSettingsStore
      .getState()
      .syncCatalog('https://example.test/manifest.json', { force: false, manual: true });
    expect(recheck.status).toBe('up_to_date');
    expect(downloadCalls).toBe(2);
  });
});
