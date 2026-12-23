/**
 * CatalogSyncService — Daily versioned catalog snapshot downloader, SHA-256
 * verifier, gzip decompressor, `PRAGMA quick_check` validator, and safe swap
 * orchestrator (Section 4.3).
 *
 * On React Native, streams the compressed `.sqlite.gz` snapshot directly to disk
 * via `expo-file-system`'s `createDownloadResumable` and performs SHA-256 +
 * streaming 64 KB GZIP decompression natively via `NativeModules.ManadrainCatalogIo`
 * (zero JS-heap OOM on 127 MB SQLite snapshots).
 *
 * Fully injectable (`fetchJson`, `ensureDirectory`, `downloadToFile`,
 * `verifyAndGunzipFile`, `downloadBytes`, `sha256Hex`, `gunzip`, `writeFile`,
 * `removeFile`, `verifyQuickCheck`) for deterministic Vitest tests on Linux.
 */

import { CATALOG_SCHEMA_VERSION, type CatalogManifest } from '@manadrain/core';
import { gunzipSync } from 'fflate';
import { CATALOG_ALIAS, type DatabaseManager } from '../db/databaseManager';
import { normalizeFsPathForSqlite } from '../db/driver';
import type { UserRepository } from '../db/userRepository';
import mobilePkg from '../../package.json';

const CATALOG_SYNC_USER_AGENT = `ManaDrain/${
  typeof mobilePkg.version === 'string' && mobilePkg.version.trim().length > 0
    ? mobilePkg.version.trim()
    : '0.5.1'
}`;

export const DEFAULT_CATALOG_MANIFEST_URL =
  'https://github.com/chupotle/manadrain/releases/download/catalog-latest/manifest.json';

export const SKIPPED_CATALOG_VERSION_KEY = 'skipped_catalog_version';
export const CATALOG_SHA256_KEY = 'catalog_sha256';
export const CATALOG_UNCOMPRESSED_SHA256_KEY = 'catalog_uncompressed_sha256';
export const CATALOG_IDENTITY_VERSION_KEY = 'catalog_identity_version';
export const CATALOG_IDENTITY_FILE_KEY = 'catalog_identity_file';
export const CATALOG_IDENTITY_BUILT_AT_KEY = 'catalog_identity_built_at';

export type CatalogSyncStage =
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'decompressing'
  | 'swapping'
  | 'complete';

export interface CatalogDownloadProgress {
  bytesWritten: number;
  totalBytesExpected: number;
  /** Fraction `0..1` when `totalBytesExpected > 0`, otherwise `null`. */
  progress: number | null;
}

export interface VerifyAndGunzipResult {
  ok: boolean;
  bytesWritten: number;
  gzSha256?: string;
  uncompressedSha256?: string;
}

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
      status: 'cancelled';
    }
  | {
      status: 'skipped';
      version: number;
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
  fetchJson?: (url: string, signal?: AbortSignal) => Promise<unknown>;
  ensureDirectory?: (dirPath: string) => Promise<void>;
  /** Streaming disk download (default: `expo-file-system` `createDownloadResumable`). */
  downloadToFile?: (
    url: string,
    destGzPath: string,
    onProgress?: (progress: CatalogDownloadProgress) => void,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Native streaming SHA-256 verification + GZIP extraction (default: `ManadrainCatalogIo`). */
  verifyAndGunzipFile?: (
    sourceGzPath: string,
    destDbPath: string,
    expectedGzSha256: string,
    expectedUncompressedSha256?: string | null,
  ) => Promise<VerifyAndGunzipResult>;
  /** Legacy / Node-test in-memory download pipeline overrides. */
  downloadBytes?: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
  sha256Hex?: (bytes: Uint8Array) => Promise<string>;
  gunzip?: (compressed: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  writeFile?: (filePath: string, bytes: Uint8Array) => Promise<void>;
  removeFile?: (filePath: string) => Promise<void>;
  /** Optional pre-swap check (e.g. standalone `PRAGMA quick_check` before attaching). */
  verifyQuickCheck?: (filePath: string) => Promise<boolean> | boolean;
}

export interface CatalogSyncOptions {
  force?: boolean;
  /** Clears/ignores persisted skip markers without bypassing the up-to-date check. */
  ignoreSkip?: boolean;
  signal?: AbortSignal;
  onStageChange?: (stage: CatalogSyncStage) => void;
  onProgress?: (progress: CatalogDownloadProgress) => void;
  onManifestResolved?: (manifest: CatalogManifest) => void;
}

interface NativeManadrainCatalogIo {
  verifyAndGunzip(
    sourceGzPath: string,
    destDbPath: string,
    expectedGzSha256: string,
    expectedUncompressedSha256: string | null,
  ): Promise<VerifyAndGunzipResult>;
  loadArtHashIndex?(catalogPath: string): Promise<number>;
}

class CatalogSyncCancelledError extends Error {
  constructor(message = 'Catalog sync cancelled') {
    super(message);
    this.name = 'CatalogSyncCancelledError';
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof CatalogSyncCancelledError) {
    return true;
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'CatalogSyncCancelledError') {
      return true;
    }
    if (/abort|cancel/i.test(err.message)) {
      return true;
    }
  }
  return false;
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

export function toFileUri(filePath: string): string {
  const trimmed = filePath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^file:/i.test(trimmed)) {
    const stripped = trimmed.slice('file:'.length).replace(/^\/+/, '/');
    return `file://${stripped}`;
  }
  return trimmed.startsWith('/') ? `file://${trimmed}` : `file:///${trimmed}`;
}

function getExpoFileSystem(): typeof import('expo-file-system') | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsMod = require('expo-file-system') as typeof import('expo-file-system');
    return fsMod && typeof fsMod.makeDirectoryAsync === 'function' ? fsMod : null;
  } catch {
    return null;
  }
}

function getNativeCatalogIo(): NativeManadrainCatalogIo | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { ManadrainCatalogIo?: NativeManadrainCatalogIo };
    };
    const mod = rn.NativeModules?.ManadrainCatalogIo;
    return mod && typeof mod.verifyAndGunzip === 'function' ? mod : null;
  } catch {
    return null;
  }
}

async function defaultFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': CATALOG_SYNC_USER_AGENT },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Manifest fetch failed with HTTP ${res.status}`);
  }
  return res.json();
}

async function defaultEnsureDirectory(dirPath: string): Promise<void> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) {
    return;
  }
  await FileSystem.makeDirectoryAsync(toFileUri(dirPath), { intermediates: true });
}

async function defaultDownloadToFile(
  url: string,
  destGzPath: string,
  onProgress?: (progress: CatalogDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new CatalogSyncCancelledError();
  }

  const FileSystem = getExpoFileSystem();
  if (!FileSystem || typeof FileSystem.createDownloadResumable !== 'function') {
    throw new Error('expo-file-system createDownloadResumable is unavailable on this runtime');
  }

  const partUri = toFileUri(`${destGzPath}.part`);
  const destUri = toFileUri(destGzPath);

  await FileSystem.deleteAsync(partUri, { idempotent: true });
  await FileSystem.deleteAsync(destUri, { idempotent: true });

  let cancelled = false;
  const resumable = FileSystem.createDownloadResumable(
    url,
    partUri,
    {
      headers: { 'User-Agent': CATALOG_SYNC_USER_AGENT },
    },
    (data) => {
      if (cancelled || !onProgress) {
        return;
      }
      const bytesWritten = Math.max(0, data.totalBytesWritten ?? 0);
      const totalBytesExpected = Math.max(0, data.totalBytesExpectedToWrite ?? 0);
      const progress =
        totalBytesExpected > 0
          ? Math.min(1, Math.max(0, bytesWritten / totalBytesExpected))
          : null;
      onProgress({ bytesWritten, totalBytesExpected, progress });
    },
  );

  const onAbort = () => {
    cancelled = true;
    void resumable.cancelAsync().catch(() => undefined);
  };

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const result = await resumable.downloadAsync();
    if (cancelled || signal?.aborted) {
      throw new CatalogSyncCancelledError();
    }
    if (
      !result ||
      (typeof result.status === 'number' && (result.status < 200 || result.status >= 300))
    ) {
      throw new Error(`Catalog download failed with HTTP ${result?.status ?? 'unknown'}`);
    }
    await FileSystem.moveAsync({ from: partUri, to: destUri });
  } catch (err) {
    await FileSystem.deleteAsync(partUri, { idempotent: true }).catch(() => undefined);
    await FileSystem.deleteAsync(destUri, { idempotent: true }).catch(() => undefined);
    if (cancelled || signal?.aborted || isAbortError(err)) {
      throw new CatalogSyncCancelledError();
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function defaultVerifyAndGunzipFile(
  sourceGzPath: string,
  destDbPath: string,
  expectedGzSha256: string,
  expectedUncompressedSha256?: string | null,
): Promise<VerifyAndGunzipResult> {
  const nativeIo = getNativeCatalogIo();
  if (!nativeIo) {
    throw new Error('Native ManadrainCatalogIo module is unavailable on this runtime');
  }
  return nativeIo.verifyAndGunzip(
    sourceGzPath,
    destDbPath,
    expectedGzSha256,
    expectedUncompressedSha256 ?? null,
  );
}

async function defaultDownloadBytes(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': CATALOG_SYNC_USER_AGENT },
    signal,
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
  await FileSystem.writeAsStringAsync(toFileUri(filePath), bytesToBase64(bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
}

async function defaultRemoveFile(filePath: string): Promise<void> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) {
    return;
  }
  await FileSystem.deleteAsync(toFileUri(filePath), { idempotent: true });
}

function joinCatalogFilePath(directory: string, version: number): string {
  const cleanDir = directory.replace(/\/+$/, '');
  return `${cleanDir}/catalog-v${version}.db`;
}

function getFileBasename(filePath: string): string {
  const normalized = normalizeFsPathForSqlite(filePath).replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function resolveTargetCatalogPath(
  directory: string,
  version: number,
  sha256: string,
  currentAttachedPath: string | null,
): string {
  const cleanDir = directory.replace(/\/+$/, '');
  const defaultPath = joinCatalogFilePath(cleanDir, version);
  const normalizedCurrent = currentAttachedPath
    ? normalizeFsPathForSqlite(currentAttachedPath)
    : null;
  if (!normalizedCurrent || normalizeFsPathForSqlite(defaultPath) !== normalizedCurrent) {
    return defaultPath;
  }

  const normalizedSha = sha256.trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  const shortSha = normalizedSha.slice(0, 8) || 'rebuild';
  const suffixedPath = `${cleanDir}/catalog-v${version}-${shortSha}.db`;
  if (normalizeFsPathForSqlite(suffixedPath) !== normalizedCurrent) {
    return suffixedPath;
  }

  return `${cleanDir}/catalog-v${version}-${shortSha}-${Date.now()}.db`;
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
  private readonly fetchJson: (url: string, signal?: AbortSignal) => Promise<unknown>;
  private readonly ensureDirectory: (dirPath: string) => Promise<void>;
  private readonly downloadToFileOverride?: CatalogSyncDependencies['downloadToFile'];
  private readonly verifyAndGunzipFileOverride?: CatalogSyncDependencies['verifyAndGunzipFile'];
  private readonly downloadBytesOverride?: CatalogSyncDependencies['downloadBytes'];
  private readonly downloadBytes: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
  private readonly sha256Hex: (bytes: Uint8Array) => Promise<string>;
  private readonly gunzip: (compressed: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  private readonly writeFile: (filePath: string, bytes: Uint8Array) => Promise<void>;
  private readonly removeFile: (filePath: string) => Promise<void>;
  private readonly verifyQuickCheck?: (filePath: string) => Promise<boolean> | boolean;

  private activeAbortController: AbortController | null = null;

  constructor(deps: CatalogSyncDependencies) {
    this.dbManager = deps.dbManager;
    this.userRepo = deps.userRepo;
    this.catalogDirectory = deps.catalogDirectory;
    this.fetchJson = deps.fetchJson ?? defaultFetchJson;
    this.ensureDirectory = deps.ensureDirectory ?? defaultEnsureDirectory;
    this.downloadToFileOverride = deps.downloadToFile;
    this.verifyAndGunzipFileOverride = deps.verifyAndGunzipFile;
    this.downloadBytesOverride = deps.downloadBytes;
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

  getSkippedCatalogVersion(): number | null {
    const stored = this.userRepo.getSetting(SKIPPED_CATALOG_VERSION_KEY);
    if (!stored) {
      return null;
    }
    const parsed = Number.parseInt(stored, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  private readAttachedCatalogMetaBuiltAt(): string | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }
    try {
      const row = this.dbManager.withCatalogRead((driver) =>
        driver.queryFirst<{ value: string }>(
          `SELECT value FROM ${CATALOG_ALIAS}.catalog_meta WHERE key = 'built_at'`,
        ),
      );
      const val = row?.value?.trim();
      return val && val.length > 0 ? val : null;
    } catch {
      return null;
    }
  }

  private isLocalCatalogUpToDate(manifest: CatalogManifest, localVersion: number): boolean {
    if (!this.dbManager.hasCatalog()) {
      return false;
    }

    const remoteGzSha = manifest.sha256.trim().toLowerCase();
    const remoteUncompressedSha = manifest.uncompressedSha256?.trim().toLowerCase() || null;
    const remoteBuiltAt =
      typeof manifest.builtAt === 'string' && manifest.builtAt.trim().length > 0
        ? manifest.builtAt.trim()
        : null;

    const catalogState = this.dbManager.getCatalogState();
    const attachedMetaBuiltAt = this.readAttachedCatalogMetaBuiltAt();
    const currentFileName = catalogState.filePath ? getFileBasename(catalogState.filePath) : null;

    const storedIdentityVersionRaw = this.userRepo.getSetting(CATALOG_IDENTITY_VERSION_KEY);
    const storedIdentityVersionParsed = storedIdentityVersionRaw
      ? Number.parseInt(storedIdentityVersionRaw, 10)
      : Number.NaN;
    const storedIdentityVersion = Number.isFinite(storedIdentityVersionParsed)
      ? storedIdentityVersionParsed
      : null;
    const storedIdentityFile = this.userRepo.getSetting(CATALOG_IDENTITY_FILE_KEY)?.trim() || null;
    const storedIdentityBuiltAt =
      this.userRepo.getSetting(CATALOG_IDENTITY_BUILT_AT_KEY)?.trim() || null;

    const identityMatchesAttached =
      storedIdentityVersion !== null &&
      storedIdentityVersion === localVersion &&
      (!storedIdentityFile || !currentFileName || storedIdentityFile === currentFileName) &&
      (!storedIdentityBuiltAt ||
        !attachedMetaBuiltAt ||
        storedIdentityBuiltAt === attachedMetaBuiltAt);

    const localGzSha = identityMatchesAttached
      ? this.userRepo.getSetting(CATALOG_SHA256_KEY)?.trim().toLowerCase() || null
      : null;
    const localUncompressedSha = identityMatchesAttached
      ? this.userRepo.getSetting(CATALOG_UNCOMPRESSED_SHA256_KEY)?.trim().toLowerCase() || null
      : null;

    // 1. Exact cryptographic match (handles identical content even if version changed)
    if (
      (localGzSha && remoteGzSha && localGzSha === remoteGzSha) ||
      (localUncompressedSha &&
        remoteUncompressedSha &&
        localUncompressedSha === remoteUncompressedSha)
    ) {
      return true;
    }

    // 2. Older remote version: never downgrade
    if (manifest.catalogVersion < localVersion) {
      return true;
    }

    // 3. Newer remote version
    if (manifest.catalogVersion > localVersion) {
      return false;
    }

    // 4. Same catalogVersion
    const localBuiltMs = attachedMetaBuiltAt ? Date.parse(attachedMetaBuiltAt) : Number.NaN;
    const remoteBuiltMs = remoteBuiltAt ? Date.parse(remoteBuiltAt) : Number.NaN;

    const hasComparableLocalHash = Boolean(
      localGzSha || (localUncompressedSha && remoteUncompressedSha),
    );
    if (hasComparableLocalHash) {
      if (
        Number.isFinite(localBuiltMs) &&
        Number.isFinite(remoteBuiltMs) &&
        remoteBuiltMs < localBuiltMs
      ) {
        return true;
      }
      return false;
    }

    // Legacy local catalog without persisted SHA-256 identity yet
    if (Number.isFinite(localBuiltMs) && Number.isFinite(remoteBuiltMs)) {
      return remoteBuiltMs <= localBuiltMs;
    }
    return true;
  }

  private persistCatalogIdentity(
    filePath: string,
    version: number,
    gzSha256: string,
    uncompressedSha256: string | null,
  ): void {
    const normalizedGz = gzSha256.trim().toLowerCase();
    if (normalizedGz) {
      this.userRepo.setSetting(CATALOG_SHA256_KEY, normalizedGz);
    } else {
      this.userRepo.deleteSetting(CATALOG_SHA256_KEY);
    }

    const normalizedUncompressed = uncompressedSha256?.trim().toLowerCase() || null;
    if (normalizedUncompressed) {
      this.userRepo.setSetting(CATALOG_UNCOMPRESSED_SHA256_KEY, normalizedUncompressed);
    } else {
      this.userRepo.deleteSetting(CATALOG_UNCOMPRESSED_SHA256_KEY);
    }

    this.userRepo.setSetting(CATALOG_IDENTITY_VERSION_KEY, String(version));
    this.userRepo.setSetting(CATALOG_IDENTITY_FILE_KEY, getFileBasename(filePath));

    const attachedMetaBuiltAt = this.readAttachedCatalogMetaBuiltAt();
    if (attachedMetaBuiltAt) {
      this.userRepo.setSetting(CATALOG_IDENTITY_BUILT_AT_KEY, attachedMetaBuiltAt);
    } else {
      this.userRepo.deleteSetting(CATALOG_IDENTITY_BUILT_AT_KEY);
    }
  }

  /**
   * Aborts any in-flight catalog download/sync cleanly without affecting the
   * currently attached local catalog.
   */
  cancelActiveSync(): boolean {
    if (!this.activeAbortController) {
      return false;
    }
    this.activeAbortController.abort();
    return true;
  }

  private shouldUseStreamingPipeline(): boolean {
    if (this.downloadToFileOverride || this.verifyAndGunzipFileOverride) {
      return true;
    }
    if (this.downloadBytesOverride) {
      return false;
    }
    const fsMod = getExpoFileSystem();
    return (
      fsMod !== null &&
      typeof fsMod.createDownloadResumable === 'function' &&
      getNativeCatalogIo() !== null
    );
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
    const notifyProgress = options.onProgress;

    const controller = new AbortController();
    const signal = controller.signal;

    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        return { status: 'cancelled' };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const previousController = this.activeAbortController;
    this.activeAbortController = controller;

    const assertNotAborted = () => {
      if (signal.aborted) {
        throw new CatalogSyncCancelledError();
      }
    };

    try {
      assertNotAborted();
      notify('checking');

      const rawManifest = await this.fetchJson(manifestUrl, signal);
      assertNotAborted();

      if (!isCatalogManifest(rawManifest)) {
        return {
          status: 'error',
          message: 'Invalid catalog manifest payload',
        };
      }

      const manifest = rawManifest;
      options.onManifestResolved?.(manifest);

      if (manifest.schemaVersion !== CATALOG_SCHEMA_VERSION) {
        return {
          status: 'incompatible_schema',
          expectedSchemaVersion: CATALOG_SCHEMA_VERSION,
          remoteSchemaVersion: manifest.schemaVersion,
          manifest,
        };
      }

      const bypassSkip = Boolean(options.force || options.ignoreSkip);
      if (bypassSkip) {
        this.userRepo.deleteSetting(SKIPPED_CATALOG_VERSION_KEY);
      }

      const localVersion = this.getLocalCatalogVersion();
      if (!options.force && this.isLocalCatalogUpToDate(manifest, localVersion)) {
        notify('complete');
        return {
          status: 'up_to_date',
          version: localVersion,
          manifest,
        };
      }

      // Respect persisted update skip when user already has a working local catalog
      if (!bypassSkip && this.dbManager.hasCatalog()) {
        const skippedVersion = this.getSkippedCatalogVersion();
        if (skippedVersion !== null && manifest.catalogVersion <= skippedVersion) {
          return {
            status: 'skipped',
            version: manifest.catalogVersion,
            manifest,
          };
        }
      }

      assertNotAborted();
      await this.ensureDirectory(this.catalogDirectory);
      assertNotAborted();

      const resolvedDownloadUrl = resolveCatalogDownloadUrl(manifest.downloadUrl, manifestUrl);
      const expectedSha256 = manifest.sha256.trim().toLowerCase();
      const expectedUncompressedSha256 = manifest.uncompressedSha256
        ? manifest.uncompressedSha256.trim().toLowerCase()
        : null;
      let verifiedUncompressedSha256 = expectedUncompressedSha256;
      const currentAttachedPath = this.dbManager.getCatalogState().filePath;
      const targetPath = resolveTargetCatalogPath(
        this.catalogDirectory,
        manifest.catalogVersion,
        expectedSha256,
        currentAttachedPath,
      );

      if (this.shouldUseStreamingPipeline()) {
        const downloadToFile = this.downloadToFileOverride ?? defaultDownloadToFile;
        const verifyAndGunzipFile = this.verifyAndGunzipFileOverride ?? defaultVerifyAndGunzipFile;
        const tempGzPath = `${targetPath}.gz`;

        notify('downloading');
        if (manifest.compressedBytes > 0) {
          notifyProgress?.({
            bytesWritten: 0,
            totalBytesExpected: manifest.compressedBytes,
            progress: 0,
          });
        }

        try {
          await downloadToFile(
            resolvedDownloadUrl,
            tempGzPath,
            (p) => {
              if (signal.aborted || !notifyProgress) {
                return;
              }
              const total =
                p.totalBytesExpected > 0
                  ? p.totalBytesExpected
                  : Math.max(0, manifest.compressedBytes);
              const progress =
                total > 0 ? Math.min(1, Math.max(0, p.bytesWritten / total)) : p.progress;
              notifyProgress({
                bytesWritten: p.bytesWritten,
                totalBytesExpected: total,
                progress,
              });
            },
            signal,
          );

          assertNotAborted();

          notify('verifying');
          notify('decompressing');
          const nativeResult = await verifyAndGunzipFile(
            tempGzPath,
            targetPath,
            expectedSha256,
            expectedUncompressedSha256,
          );
          if (!nativeResult.ok) {
            throw new Error('Catalog verification and decompression failed');
          }
          if (nativeResult.uncompressedSha256?.trim()) {
            verifiedUncompressedSha256 = nativeResult.uncompressedSha256.trim().toLowerCase();
          }

          assertNotAborted();
        } catch (err) {
          await this.safeRemoveFile(targetPath);
          await this.safeRemoveFile(`${targetPath}.tmp`);
          throw err;
        } finally {
          await this.safeRemoveFile(tempGzPath);
          await this.safeRemoveFile(`${tempGzPath}.part`);
        }
      } else {
        notify('downloading');
        const compressedBytes = await this.downloadBytes(resolvedDownloadUrl, signal);
        assertNotAborted();

        const expectedTotal =
          manifest.compressedBytes > 0 ? manifest.compressedBytes : compressedBytes.byteLength;
        notifyProgress?.({
          bytesWritten: compressedBytes.byteLength,
          totalBytesExpected: expectedTotal,
          progress: expectedTotal > 0 ? Math.min(1, compressedBytes.byteLength / expectedTotal) : 1,
        });

        notify('verifying');
        const actualSha256 = (await this.sha256Hex(compressedBytes)).toLowerCase();
        if (actualSha256 !== expectedSha256) {
          return {
            status: 'error',
            message: `Catalog SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
          };
        }

        assertNotAborted();
        notify('decompressing');
        const sqliteBytes = await this.gunzip(compressedBytes);
        assertNotAborted();

        if (expectedUncompressedSha256) {
          const uncompressedActual = (await this.sha256Hex(sqliteBytes)).toLowerCase();
          if (uncompressedActual !== expectedUncompressedSha256) {
            return {
              status: 'error',
              message: `Decompressed catalog SHA-256 mismatch: expected ${expectedUncompressedSha256}, got ${uncompressedActual}`,
            };
          }
        }

        assertNotAborted();
        await this.writeFile(targetPath, sqliteBytes);
      }

      try {
        assertNotAborted();
        if (this.verifyQuickCheck) {
          const ok = await this.verifyQuickCheck(targetPath);
          if (!ok) {
            throw new Error('Pre-swap PRAGMA quick_check failed');
          }
        }

        assertNotAborted();
        notify('swapping');
        await this.dbManager.swapCatalog(targetPath, manifest.catalogVersion);
      } catch (swapErr) {
        // Clean up failed/cancelled new catalog file without touching previous version
        await this.safeRemoveFile(targetPath);
        throw swapErr;
      }

      this.persistCatalogIdentity(
        targetPath,
        manifest.catalogVersion,
        expectedSha256,
        verifiedUncompressedSha256,
      );

      // Clear any skipped version marker once an update has been applied
      this.userRepo.deleteSetting(SKIPPED_CATALOG_VERSION_KEY);

      notify('complete');
      return {
        status: 'updated',
        previousVersion: localVersion,
        version: manifest.catalogVersion,
        filePath: targetPath,
        manifest,
      };
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        return { status: 'cancelled' };
      }
      return {
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = previousController;
      }
    }
  }

  private async safeRemoveFile(filePath: string): Promise<void> {
    try {
      await this.removeFile(filePath);
    } catch {
      // Best-effort cleanup
    }
  }
}
