/**
 * CatalogSyncService — Daily versioned catalog snapshot downloader, SHA-256
 * verifier, gzip decompressor, `PRAGMA quick_check` validator, and safe swap
 * orchestrator (Section 4.3).
 *
 * Fully injectable (`fetchJson`, `downloadBytes`, `sha256Hex`, `gunzip`,
 * `writeFile`, `removeFile`, `verifyQuickCheck`) for deterministic Vitest tests
 * on Linux while providing React Native / Expo runtime defaults out of the box.
 */

import { CATALOG_SCHEMA_VERSION, type CatalogManifest } from '@manadrain/core';
import { gunzipSync } from 'fflate';
import type { DatabaseManager } from '../db/databaseManager';
import type { UserRepository } from '../db/userRepository';

export type CatalogSyncStage =
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'decompressing'
  | 'swapping'
  | 'complete';

export type CatalogSyncResult =
  | {
      status: 'up_to_date';
      version: number;
      manifest: CatalogManifest;
    }
  | {
      status: 'updated';
      previousVersion: number;
      version: number;
      filePath: string;
      manifest: CatalogManifest;
    }
  | {
      status: 'incompatible_schema';
      expectedSchemaVersion: number;
      remoteSchemaVersion: number;
      manifest: CatalogManifest;
    }
  | {
      status: 'error';
      message: string;
    };

export interface CatalogSyncDependencies {
  dbManager: DatabaseManager;
  userRepo: UserRepository;
  catalogDirectory: string;
  fetchJson?: (url: string) => Promise<unknown>;
  downloadBytes?: (url: string) => Promise<Uint8Array>;
  sha256Hex?: (bytes: Uint8Array) => Promise<string>;
  gunzip?: (compressed: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  writeFile?: (filePath: string, bytes: Uint8Array) => Promise<void>;
  removeFile?: (filePath: string) => Promise<void>;
  /** Optional pre-swap check (e.g. standalone `PRAGMA quick_check` before attaching). */
  verifyQuickCheck?: (filePath: string) => Promise<boolean> | boolean;
}

export interface CatalogSyncOptions {
  force?: boolean;
  onStageChange?: (stage: CatalogSyncStage) => void;
}

function isCatalogManifest(value: unknown): value is CatalogManifest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.schemaVersion === 'number' &&
    typeof obj.catalogVersion === 'number' &&
    typeof obj.downloadUrl === 'string' &&
    typeof obj.sha256 === 'string' &&
    obj.sha256.length > 0
  );
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    result +=
      alphabet[(n >>> 18) & 63]! +
      alphabet[(n >>> 12) & 63]! +
      alphabet[(n >>> 6) & 63]! +
      alphabet[n & 63]!;
  }
  if (i < bytes.length) {
    const rem = bytes.length - i;
    const n = (bytes[i]! << 16) | (rem === 2 ? bytes[i + 1]! << 8 : 0);
    result += alphabet[(n >>> 18) & 63]! + alphabet[(n >>> 12) & 63]!;
    result += rem === 2 ? `${alphabet[(n >>> 6) & 63]!}=` : '==';
  }
  return result;
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'ManaDrain/0.1' },
  });
  if (!res.ok) {
    throw new Error(`Manifest fetch failed with HTTP ${res.status}`);
  }
  return res.json();
}

async function defaultDownloadBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': 'ManaDrain/0.1' },
  });
  if (!res.ok) {
    throw new Error(`Catalog download failed with HTTP ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

async function defaultSha256Hex(bytes: Uint8Array): Promise<string> {
  // Prefer Web Crypto (available in Node 22 and modern runtimes)
  const webCrypto = (
    globalThis as {
      crypto?: {
        subtle?: { digest(algorithm: string, data: ArrayBuffer): Promise<ArrayBuffer> };
      };
    }
  ).crypto;
  if (webCrypto?.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await webCrypto.subtle.digest('SHA-256', copy.buffer);
    return bytesToHex(new Uint8Array(digest));
  }

  // Fallback to expo-crypto on React Native
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const expoCrypto = require('expo-crypto') as typeof import('expo-crypto');
  const digest = await expoCrypto.digest(
    expoCrypto.CryptoDigestAlgorithm.SHA256,
    bytes,
  );
  return bytesToHex(new Uint8Array(digest));
}

function defaultGunzip(compressed: Uint8Array): Uint8Array {
  return gunzipSync(compressed);
}

async function defaultWriteFile(filePath: string, bytes: Uint8Array): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
  const uri = filePath.startsWith('file://') ? filePath : `file://${filePath}`;
  await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
}

async function defaultRemoveFile(filePath: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
  const uri = filePath.startsWith('file://') ? filePath : `file://${filePath}`;
  await FileSystem.deleteAsync(uri, { idempotent: true });
}

function joinCatalogFilePath(directory: string, version: number): string {
  const cleanDir = directory.replace(/\/+$/, '');
  return `${cleanDir}/catalog-v${version}.db`;
}

/**
 * Resolves a manifest `downloadUrl` (either absolute HTTPS URL or relative
 * asset filename like `catalog-v20261222.sqlite.gz`) against `manifestUrl`.
 */
export function resolveCatalogDownloadUrl(downloadUrl: string, manifestUrl: string): string {
  const trimmed = downloadUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  try {
    return new URL(trimmed, manifestUrl).toString();
  } catch {
    const base = manifestUrl.replace(/[^/]*$/, '');
    return `${base}${trimmed.replace(/^\/+/, '')}`;
  }
}

export class CatalogSyncService {
  private readonly dbManager: DatabaseManager;
  private readonly userRepo: UserRepository;
  private readonly catalogDirectory: string;
  private readonly fetchJson: (url: string) => Promise<unknown>;
  private readonly downloadBytes: (url: string) => Promise<Uint8Array>;
  private readonly sha256Hex: (bytes: Uint8Array) => Promise<string>;
  private readonly gunzip: (compressed: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  private readonly writeFile: (filePath: string, bytes: Uint8Array) => Promise<void>;
  private readonly removeFile: (filePath: string) => Promise<void>;
  private readonly verifyQuickCheck?: (filePath: string) => Promise<boolean> | boolean;

  constructor(deps: CatalogSyncDependencies) {
    this.dbManager = deps.dbManager;
    this.userRepo = deps.userRepo;
    this.catalogDirectory = deps.catalogDirectory;
    this.fetchJson = deps.fetchJson ?? defaultFetchJson;
    this.downloadBytes = deps.downloadBytes ?? defaultDownloadBytes;
    this.sha256Hex = deps.sha256Hex ?? defaultSha256Hex;
    this.gunzip = deps.gunzip ?? defaultGunzip;
    this.writeFile = deps.writeFile ?? defaultWriteFile;
    this.removeFile = deps.removeFile ?? defaultRemoveFile;
    this.verifyQuickCheck = deps.verifyQuickCheck;
  }

  getLocalCatalogVersion(): number {
    const stateVersion = this.dbManager.getCatalogState().version;
    if (stateVersion !== null) {
      return stateVersion;
    }
    const stored = this.userRepo.getSetting('catalog_version');
    const parsed = stored ? Number.parseInt(stored, 10) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /**
   * Checks `manifestUrl`, downloads `catalog-v{N}.sqlite.gz` if a newer version
   * exists, verifies SHA-256, decompresses, validates `PRAGMA quick_check`, and
   * atomically swaps the attached catalog via `DatabaseManager.swapCatalog`.
   */
  async syncIfNeeded(
    manifestUrl: string,
    options: CatalogSyncOptions = {},
  ): Promise<CatalogSyncResult> {
    const notify = options.onStageChange ?? (() => undefined);

    try {
      notify('checking');
      const rawManifest = await this.fetchJson(manifestUrl);
      if (!isCatalogManifest(rawManifest)) {
        return {
          status: 'error',
          message: 'Invalid catalog manifest payload',
        };
      }

      const manifest = rawManifest;
      if (manifest.schemaVersion !== CATALOG_SCHEMA_VERSION) {
        return {
          status: 'incompatible_schema',
          expectedSchemaVersion: CATALOG_SCHEMA_VERSION,
          remoteSchemaVersion: manifest.schemaVersion,
          manifest,
        };
      }

      const localVersion = this.getLocalCatalogVersion();
      if (!options.force && this.dbManager.hasCatalog() && manifest.catalogVersion <= localVersion) {
        notify('complete');
        return {
          status: 'up_to_date',
          version: localVersion,
          manifest,
        };
      }

      notify('downloading');
      const resolvedDownloadUrl = resolveCatalogDownloadUrl(manifest.downloadUrl, manifestUrl);
      const compressedBytes = await this.downloadBytes(resolvedDownloadUrl);

      notify('verifying');
      const actualSha256 = (await this.sha256Hex(compressedBytes)).toLowerCase();
      const expectedSha256 = manifest.sha256.trim().toLowerCase();
      if (actualSha256 !== expectedSha256) {
        return {
          status: 'error',
          message: `Catalog SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
        };
      }

      notify('decompressing');
      const sqliteBytes = await this.gunzip(compressedBytes);

      if (manifest.uncompressedSha256) {
        const uncompressedActual = (await this.sha256Hex(sqliteBytes)).toLowerCase();
        const uncompressedExpected = manifest.uncompressedSha256.trim().toLowerCase();
        if (uncompressedActual !== uncompressedExpected) {
          return {
            status: 'error',
            message: `Decompressed catalog SHA-256 mismatch: expected ${uncompressedExpected}, got ${uncompressedActual}`,
          };
        }
      }

      const targetPath = joinCatalogFilePath(
        this.catalogDirectory,
        manifest.catalogVersion,
      );
      await this.writeFile(targetPath, sqliteBytes);

      try {
        if (this.verifyQuickCheck) {
          const ok = await this.verifyQuickCheck(targetPath);
          if (!ok) {
            throw new Error('Pre-swap PRAGMA quick_check failed');
          }
        }

        notify('swapping');
        await this.dbManager.swapCatalog(targetPath, manifest.catalogVersion);
      } catch (swapErr) {
        // Clean up failed new catalog file without touching previous version
        try {
          await this.removeFile(targetPath);
        } catch {
          // Best-effort cleanup
        }
        throw swapErr;
      }

      notify('complete');
      return {
        status: 'updated',
        previousVersion: localVersion,
        version: manifest.catalogVersion,
        filePath: targetPath,
        manifest,
      };
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
