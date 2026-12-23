/**
 * CrashLogger — Persistent JS crash & breadcrumb logger + native diagnostics
 * assembler for ManaDrain mobile.
 *
 * Captures:
 * - Global JS uncaught exceptions (`ErrorUtils.setGlobalHandler`) & unhandled
 *   promise rejections
 * - React ErrorBoundaries (`AppErrorBoundary`, `CameraErrorBoundary`)
 * - Structured app breadcrumbs (camera enumeration, lens switching, catalog sync)
 * - Native Android JVM crashes, Android 11+ `ApplicationExitInfo` (C++/JNI
 *   `SIGSEGV`, ANRs, OOM kills), and own-PID native `logcat` via `ManadrainDiagnostics`
 *
 * Designed with full dependency injection (like `CatalogSyncService`) so unit
 * tests run deterministically in Node/Vitest without native module mocks.
 */

export type DiagnosticLevel = 'info' | 'warn' | 'error' | 'fatal';

export interface DiagnosticEntry {
  timestamp: string;
  level: DiagnosticLevel;
  category: string;
  message: string;
  data?: Record<string, unknown>;
  stack?: string;
}

export interface NativeDiagnosticsSnapshot {
  platform: string;
  manufacturer: string;
  model: string;
  osVersion: string;
  sdkInt?: number;
  abi: string;
  appVersion: string;
  versionCode: string;
  nativeCrashLog: string;
  hasNativeCrashLog: boolean;
  hasCrashExitReason: boolean;
  exitReasonsText: string;
  logcatTail: string;
}

export interface NativeDiagnosticsBridge {
  installCrashHandler?: () => Promise<boolean | void>;
  getNativeDiagnostics?: () => Promise<NativeDiagnosticsSnapshot>;
  clearNativeDiagnostics?: () => Promise<boolean | void>;
  copyToClipboard?: (text: string) => Promise<boolean | void>;
  saveDiagnosticsToDownloads?: (report: string) => Promise<string>;
}

export interface DiagnosticsSummary {
  hasCrash: boolean;
  hasNativeCrash: boolean;
  hasNativeExitCrash: boolean;
  hasJsCrash: boolean;
  eventCount: number;
}

export interface DiagnosticsReport extends DiagnosticsSummary {
  generatedAt: string;
  reportText: string;
  truncated: boolean;
}

export interface CrashLoggerDependencies {
  readTextFile?: (path: string) => Promise<string | null>;
  writeTextFile?: (path: string, content: string) => Promise<void>;
  deleteFile?: (path: string) => Promise<void>;
  ensureDirectory?: (dirPath: string) => Promise<void>;
  logDirectory?: string | null;
  nativeDiagnostics?: NativeDiagnosticsBridge | null;
  getPlatformInfo?: () => { platform: string; appVersion: string };
  now?: () => Date;
  maxEntries?: number;
  maxPersistedBytes?: number;
  flushDebounceMs?: number;
}

interface RNErrorUtils {
  getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void;
}

export const DEFAULT_MAX_ENTRIES = 300;
export const DEFAULT_MAX_PERSISTED_JS_BYTES = 128 * 1024;
/** Safe default report cap (60 KB) to avoid Android Binder TransactionTooLargeException on Share/Clipboard. */
export const DEFAULT_MAX_REPORT_BYTES = 60 * 1024;
const MAX_DATA_SERIALIZED_CHARS = 1600;
const MAX_STACK_CHARS = 4096;
const JS_LOG_FILENAME = 'js-diagnostics.log';
const TRUNCATION_NOTICE = '\n[Report truncated to stay within safe share/clipboard size limit]';

const CRASH_CATEGORIES = new Set([
  'AppErrorBoundary',
  'CameraErrorBoundary',
  'GlobalErrorHandler',
  'AppBoot',
]);

/**
 * Strips NUL (`\u0000`) and non-whitespace ASCII control characters (`0x00..0x08`,
 * `0x0B`, `0x0C`, `0x0E..0x1F`, `0x7F`) while preserving `\t`, `\n`, `\r`, and
 * Unicode text so Android Clipboard & Share payloads can never be truncated.
 */
export function sanitizeDiagnosticText(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally stripping C0/DEL control characters
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Keeps the tail of `text` within `maxBytes` UTF-8 bytes, aligning cleanly on a newline when possible. */
export function trimTextTailToBytes(
  text: string,
  maxBytes: number,
  prefix = '[Earlier entries truncated]\n',
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return { text, truncated: false };
  }

  const prefixBytes = utf8ByteLength(prefix);
  const budget = Math.max(0, maxBytes - prefixBytes);
  if (budget === 0) {
    return { text: sliceUtf8Head(prefix, maxBytes), truncated: true };
  }

  // Binary search from the end for the longest suffix fitting in `budget`
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = text.slice(mid);
    if (utf8ByteLength(candidate) <= budget) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }

  let tail = text.slice(lo);
  // Avoid starting in the middle of a surrogate pair
  if (tail.length > 0) {
    const firstCode = tail.charCodeAt(0);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      tail = tail.slice(1);
    }
  }
  // Prefer starting at a clean line boundary if one is near the top
  const firstNl = tail.indexOf('\n');
  if (firstNl >= 0 && firstNl < Math.min(256, tail.length - 1)) {
    tail = tail.slice(firstNl + 1);
  }
  return { text: `${prefix}${tail}`, truncated: true };
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let head = text.slice(0, lo);
  // Avoid ending on a dangling high surrogate
  if (head.length > 0) {
    const lastCode = head.charCodeAt(head.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      head = head.slice(0, -1);
    }
  }
  return head;
}

export function safeSerializeData(data: Record<string, unknown>): string {
  const seen = new WeakSet<object>();
  try {
    const raw = JSON.stringify(data, (_key, value: unknown) => {
      if (typeof value === 'bigint') {
        return value.toString();
      }
      if (value instanceof Error) {
        return { name: value.name, message: value.message };
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) {
          return '[Circular]';
        }
        seen.add(value);
      }
      return value;
    });
    if (!raw) return '';
    if (raw.length > MAX_DATA_SERIALIZED_CHARS) {
      return `${raw.slice(0, MAX_DATA_SERIALIZED_CHARS)}…`;
    }
    return raw;
  } catch {
    return '[Unserializable data]';
  }
}

export function normalizeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    const namePrefix = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
    const message = `${namePrefix}${error.message || '(empty error message)'}`;
    const stack =
      typeof error.stack === 'string' && error.stack.trim().length > 0
        ? error.stack.trim().slice(0, MAX_STACK_CHARS)
        : undefined;
    return { message, stack };
  }
  if (typeof error === 'string') {
    return { message: error };
  }
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>;
    const msg =
      typeof obj.message === 'string'
        ? obj.message
        : safeSerializeData(obj);
    const code = typeof obj.code === 'string' ? `[${obj.code}] ` : '';
    const stack =
      typeof obj.stack === 'string' && obj.stack.trim().length > 0
        ? obj.stack.trim().slice(0, MAX_STACK_CHARS)
        : undefined;
    return { message: `${code}${msg}`, stack };
  }
  return { message: String(error) };
}

export function formatDiagnosticEntry(entry: DiagnosticEntry): string {
  const levelTag = entry.level.toUpperCase();
  const dataSuffix =
    entry.data && Object.keys(entry.data).length > 0
      ? ` ${safeSerializeData(entry.data)}`
      : '';
  const header = `[${entry.timestamp}] [${levelTag}] [${entry.category}] ${entry.message}${dataSuffix}`;
  if (!entry.stack) {
    return sanitizeDiagnosticText(header);
  }
  const indentedStack = entry.stack
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
  return sanitizeDiagnosticText(`${header}\n${indentedStack}`);
}

function entryIndicatesJsCrash(entry: DiagnosticEntry): boolean {
  if (entry.level === 'fatal') {
    return true;
  }
  return entry.level === 'error' && CRASH_CATEGORIES.has(entry.category);
}

function persistedTextIndicatesJsCrash(text: string): boolean {
  if (!text) return false;
  return (
    text.includes('] [FATAL] [') ||
    text.includes('] [ERROR] [AppErrorBoundary]') ||
    text.includes('] [ERROR] [CameraErrorBoundary]') ||
    text.includes('] [ERROR] [GlobalErrorHandler]') ||
    text.includes('] [ERROR] [AppBoot]')
  );
}

function countLogEntriesInText(text: string): number {
  if (!text) return 0;
  const matches = text.match(/^\[\d{4}-\d{2}-\d{2}T/gm);
  return matches ? matches.length : 0;
}

function getExpoFileSystem(): typeof import('expo-file-system') | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsMod = require('expo-file-system') as typeof import('expo-file-system');
    return fsMod && typeof fsMod.writeAsStringAsync === 'function' ? fsMod : null;
  } catch {
    return null;
  }
}

function getDefaultLogDirectory(): string | null {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem?.documentDirectory) {
    return null;
  }
  const base = FileSystem.documentDirectory.endsWith('/')
    ? FileSystem.documentDirectory
    : `${FileSystem.documentDirectory}/`;
  return `${base}diagnostics`;
}

function getNativeDiagnosticsBridge(): NativeDiagnosticsBridge | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { ManadrainDiagnostics?: NativeDiagnosticsBridge };
    };
    return rn.NativeModules?.ManadrainDiagnostics ?? null;
  } catch {
    return null;
  }
}

function getDefaultPlatformInfo(): { platform: string; appVersion: string } {
  let platform = 'unknown';
  let appVersion = 'unknown';
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { Platform?: { OS?: string; Version?: string | number } };
    if (rn.Platform?.OS) {
      platform =
        rn.Platform.Version !== undefined
          ? `${rn.Platform.OS} (${rn.Platform.Version})`
          : rn.Platform.OS;
    }
  } catch {
    platform = typeof process !== 'undefined' ? `node (${process.platform})` : 'unknown';
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const constants = require('expo-constants') as {
      default?: { expoConfig?: { version?: string } };
      expoConfig?: { version?: string };
    };
    const version =
      constants.default?.expoConfig?.version ?? constants.expoConfig?.version;
    if (typeof version === 'string' && version.trim().length > 0) {
      appVersion = version.trim();
    }
  } catch {
    // Ignore when running outside Expo runtime
  }
  return { platform, appVersion };
}

async function defaultEnsureDirectory(dirPath: string): Promise<void> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) return;
  await FileSystem.makeDirectoryAsync(dirPath, { intermediates: true });
}

async function defaultReadTextFile(filePath: string): Promise<string | null> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) return null;
  try {
    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists) {
      return null;
    }
    return await FileSystem.readAsStringAsync(filePath);
  } catch {
    return null;
  }
}

async function defaultWriteTextFile(filePath: string, content: string): Promise<void> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) return;
  await FileSystem.writeAsStringAsync(filePath, content);
}

async function defaultDeleteFile(filePath: string): Promise<void> {
  const FileSystem = getExpoFileSystem();
  if (!FileSystem) return;
  try {
    await FileSystem.deleteAsync(filePath, { idempotent: true });
  } catch {
    // Ignore missing file errors
  }
}

export class CrashLogger {
  private readonly entries: DiagnosticEntry[] = [];
  private readonly maxEntries: number;
  private readonly maxPersistedBytes: number;
  private readonly flushDebounceMs: number;
  private readonly now: () => Date;
  private readonly readTextFile: (path: string) => Promise<string | null>;
  private readonly writeTextFile: (path: string, content: string) => Promise<void>;
  private readonly deleteFile: (path: string) => Promise<void>;
  private readonly ensureDirectory: (dirPath: string) => Promise<void>;
  private readonly getPlatformInfo: () => { platform: string; appVersion: string };
  private readonly overrideLogDirectory: string | null | undefined;
  private readonly overrideNativeBridge: NativeDiagnosticsBridge | null | undefined;

  private persistedPrefix = '';
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private handlersInstalled = false;

  constructor(deps: CrashLoggerDependencies = {}) {
    this.maxEntries = Math.max(1, deps.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxPersistedBytes = Math.max(
      1024,
      deps.maxPersistedBytes ?? DEFAULT_MAX_PERSISTED_JS_BYTES,
    );
    this.flushDebounceMs = Math.max(0, deps.flushDebounceMs ?? 800);
    this.now = deps.now ?? (() => new Date());
    this.readTextFile = deps.readTextFile ?? defaultReadTextFile;
    this.writeTextFile = deps.writeTextFile ?? defaultWriteTextFile;
    this.deleteFile = deps.deleteFile ?? defaultDeleteFile;
    this.ensureDirectory = deps.ensureDirectory ?? defaultEnsureDirectory;
    this.getPlatformInfo = deps.getPlatformInfo ?? getDefaultPlatformInfo;
    this.overrideLogDirectory = deps.logDirectory;
    this.overrideNativeBridge = deps.nativeDiagnostics;
  }

  private resolveLogDirectory(): string | null {
    if (this.overrideLogDirectory !== undefined) {
      return this.overrideLogDirectory;
    }
    return getDefaultLogDirectory();
  }

  private resolveLogFilePath(): string | null {
    const dir = this.resolveLogDirectory();
    if (!dir) return null;
    return dir.endsWith('/') ? `${dir}${JS_LOG_FILENAME}` : `${dir}/${JS_LOG_FILENAME}`;
  }

  private resolveNativeBridge(): NativeDiagnosticsBridge | null {
    if (this.overrideNativeBridge !== undefined) {
      return this.overrideNativeBridge;
    }
    return getNativeDiagnosticsBridge();
  }

  private ensureHydrated(): Promise<void> {
    if (this.hydrated) {
      return Promise.resolve();
    }
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const filePath = this.resolveLogFilePath();
        if (filePath) {
          try {
            const existing = await this.readTextFile(filePath);
            if (existing && existing.trim().length > 0) {
              const trimmed = trimTextTailToBytes(
                existing.trim(),
                this.maxPersistedBytes,
              );
              this.persistedPrefix = trimmed.text;
            }
          } catch {
            // Best-effort read of previous session logs
          }
        }
        this.hydrated = true;
      })();
    }
    return this.hydratePromise;
  }

  private appendEntry(entry: DiagnosticEntry, immediateFlush: boolean): void {
    this.entries.push(entry);
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    if (immediateFlush) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flush();
    } else {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) {
      return;
    }
    if (this.flushDebounceMs === 0) {
      void this.flush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushDebounceMs);
  }

  private buildCombinedJsLogText(): string {
    const sessionLines = this.entries.map((entry) => formatDiagnosticEntry(entry));
    const sessionText = sessionLines.join('\n');
    if (this.persistedPrefix && sessionText) {
      return `${this.persistedPrefix}\n${sessionText}`;
    }
    return this.persistedPrefix || sessionText;
  }

  logBreadcrumb(
    category: string,
    message: string,
    data?: Record<string, unknown>,
    level: 'info' | 'warn' = 'info',
  ): void {
    const entry: DiagnosticEntry = {
      timestamp: this.now().toISOString(),
      level,
      category,
      message,
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
    };
    this.appendEntry(entry, false);
  }

  logError(
    category: string,
    error: unknown,
    context?: Record<string, unknown>,
    options?: { fatal?: boolean },
  ): void {
    const normalized = normalizeError(error);
    const entry: DiagnosticEntry = {
      timestamp: this.now().toISOString(),
      level: options?.fatal ? 'fatal' : 'error',
      category,
      message: normalized.message,
      ...(context && Object.keys(context).length > 0 ? { data: context } : {}),
      ...(normalized.stack ? { stack: normalized.stack } : {}),
    };
    this.appendEntry(entry, true);
  }

  getEntries(): readonly DiagnosticEntry[] {
    return this.entries;
  }

  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushChain = this.flushChain
      .then(async () => {
        await this.ensureHydrated();
        const dir = this.resolveLogDirectory();
        const filePath = this.resolveLogFilePath();
        if (!dir || !filePath) {
          return;
        }
        const combined = this.buildCombinedJsLogText();
        if (!combined) {
          return;
        }
        const capped = trimTextTailToBytes(combined, this.maxPersistedBytes);
        try {
          await this.ensureDirectory(dir);
          await this.writeTextFile(filePath, capped.text);
        } catch {
          // Never throw from diagnostics persistence
        }
      })
      .catch(() => undefined);

    return this.flushChain;
  }

  installGlobalErrorHandlers(): void {
    if (this.handlersInstalled) {
      return;
    }
    this.handlersInstalled = true;

    const native = this.resolveNativeBridge();
    if (native?.installCrashHandler) {
      void native.installCrashHandler().catch(() => undefined);
    }

    void this.ensureHydrated();
    const info = this.getPlatformInfo();
    this.logBreadcrumb('App', 'Diagnostics initialized', {
      platform: info.platform,
      appVersion: info.appVersion,
    });

    const globalObj = globalThis as typeof globalThis & {
      ErrorUtils?: RNErrorUtils;
      addEventListener?: (
        type: string,
        listener: (event: { reason?: unknown }) => void,
      ) => void;
    };

    const errorUtils = globalObj.ErrorUtils;
    if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
      const previousHandler =
        typeof errorUtils.getGlobalHandler === 'function'
          ? errorUtils.getGlobalHandler()
          : undefined;

      errorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
        this.logError(
          'GlobalErrorHandler',
          error,
          { isFatal: Boolean(isFatal) },
          { fatal: Boolean(isFatal) },
        );
        if (typeof previousHandler === 'function') {
          previousHandler(error, isFatal);
        }
      });
    }

    if (typeof globalObj.addEventListener === 'function') {
      try {
        globalObj.addEventListener('unhandledrejection', (event) => {
          this.logError('UnhandledRejection', event?.reason ?? 'Unhandled promise rejection');
        });
      } catch {
        // Ignore runtimes where addEventListener does not accept unhandledrejection
      }
    }
  }

  async copyReportToClipboard(text: string): Promise<boolean> {
    const cleanText = sanitizeDiagnosticText(text);
    const native = this.resolveNativeBridge();
    if (native?.copyToClipboard) {
      try {
        await native.copyToClipboard(cleanText);
        return true;
      } catch {
        return false;
      }
    }
    const nav = (globalThis as { navigator?: { clipboard?: { writeText?: (t: string) => Promise<void> } } }).navigator;
    if (nav?.clipboard?.writeText) {
      try {
        await nav.clipboard.writeText(cleanText);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async saveDiagnosticsToDownloads(text: string): Promise<string | null> {
    const cleanText = sanitizeDiagnosticText(text);
    const native = this.resolveNativeBridge();
    if (!native?.saveDiagnosticsToDownloads) {
      return null;
    }
    try {
      const savedPath = await native.saveDiagnosticsToDownloads(cleanText);
      return typeof savedPath === 'string' && savedPath.trim().length > 0
        ? savedPath.trim()
        : null;
    } catch {
      return null;
    }
  }

  async clearAllDiagnostics(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushChain;
    this.entries.length = 0;
    this.persistedPrefix = '';
    this.hydrated = true;
    this.hydratePromise = Promise.resolve();

    const filePath = this.resolveLogFilePath();
    if (filePath) {
      try {
        await this.deleteFile(filePath);
      } catch {
        // Ignore cleanup failure
      }
    }

    const native = this.resolveNativeBridge();
    if (native?.clearNativeDiagnostics) {
      try {
        await native.clearNativeDiagnostics();
      } catch {
        // Ignore native cleanup failure
      }
    }
  }

  async buildDiagnosticsReport(options?: { maxBytes?: number }): Promise<DiagnosticsReport> {
    const maxBytes = Math.max(2048, options?.maxBytes ?? DEFAULT_MAX_REPORT_BYTES);
    await this.flush();

    const generatedAt = this.now().toISOString();
    const platformInfo = this.getPlatformInfo();

    let native: NativeDiagnosticsSnapshot | null = null;
    let nativeFetchError: string | null = null;
    const bridge = this.resolveNativeBridge();
    if (bridge?.getNativeDiagnostics) {
      try {
        native = await bridge.getNativeDiagnostics();
      } catch (err) {
        nativeFetchError = normalizeError(err).message;
      }
    }

    const combinedJsText = this.buildCombinedJsLogText();
    const hasNativeCrash = Boolean(native?.hasNativeCrashLog);
    const hasNativeExitCrash = Boolean(native?.hasCrashExitReason);
    const hasJsCrash =
      this.entries.some(entryIndicatesJsCrash) ||
      persistedTextIndicatesJsCrash(this.persistedPrefix);
    const hasCrash = hasNativeCrash || hasNativeExitCrash || hasJsCrash;
    const eventCount =
      countLogEntriesInText(this.persistedPrefix) + this.entries.length;

    const headerLines = [
      '=== MANADRAIN DIAGNOSTICS REPORT ===',
      `Generated: ${generatedAt}`,
      `App Version: ${native?.appVersion && native.appVersion !== 'unknown' ? native.appVersion : platformInfo.appVersion}${native?.versionCode ? ` (build ${native.versionCode})` : ''}`,
      `Platform: ${native ? `${native.platform} (${native.osVersion}${native.sdkInt !== undefined ? `, API ${native.sdkInt}` : ''})` : platformInfo.platform}`,
      ...(native
        ? [`Device: ${native.manufacturer} ${native.model} | ABI: ${native.abi}`]
        : []),
      `Crash Detected: ${hasCrash ? 'YES' : 'NO'} (nativeJvm=${hasNativeCrash}, nativeExit=${hasNativeExitCrash}, jsCrash=${hasJsCrash})`,
      `Recorded JS Events: ${eventCount}`,
      ...(nativeFetchError ? [`Native Diagnostics Error: ${nativeFetchError}`] : []),
    ];

    const headerSection = sanitizeDiagnosticText(headerLines.join('\n'));
    const nativeCrashSectionBody = sanitizeDiagnosticText(
      native
        ? native.nativeCrashLog.trim() || '(No native JVM crashes recorded)'
        : '(Native diagnostics module unavailable on this runtime)',
    );
    const exitReasonsSectionBody = sanitizeDiagnosticText(
      native
        ? native.exitReasonsText.trim() || '(No process exit reasons recorded)'
        : '(Native diagnostics module unavailable on this runtime)',
    );
    const jsSectionBody = sanitizeDiagnosticText(
      combinedJsText.trim() || '(No JS errors or breadcrumbs recorded)',
    );
    const logcatSectionBody = sanitizeDiagnosticText(native?.logcatTail?.trim() || '');

    const assemble = (
      nativeCrashBody: string,
      exitBody: string,
      jsBody: string,
      logcatBody: string,
    ): string => {
      const parts = [
        headerSection,
        '',
        '=== NATIVE CRASH LOG ===',
        nativeCrashBody,
        '',
        '=== PROCESS EXIT REASONS ===',
        exitBody,
        '',
        '=== JS ERRORS & BREADCRUMBS ===',
        jsBody,
      ];
      if (logcatBody) {
        parts.push('', '=== NATIVE LOGCAT TAIL (OWN PID) ===', logcatBody);
      }
      return parts.join('\n');
    };

    let truncated = false;
    let curNativeCrash = nativeCrashSectionBody;
    let curExit = exitReasonsSectionBody;
    let curJs = jsSectionBody;
    let curLogcat = logcatSectionBody;

    let reportText = assemble(curNativeCrash, curExit, curJs, curLogcat);
    const noticeBytes = utf8ByteLength(TRUNCATION_NOTICE);

    // Progressively trim lowest-priority verbose tails first so critical crash traces
    // AND recent JS breadcrumbs (camera enumeration, lens switches) stay intact.
    if (utf8ByteLength(reportText) > maxBytes) {
      truncated = true;
      const targetBytes = Math.max(512, maxBytes - noticeBytes);

      // Step 1: Trim logcat tail first
      if (curLogcat) {
        const withoutLogcat = assemble(curNativeCrash, curExit, curJs, '');
        const remainingForLogcat = targetBytes - utf8ByteLength(withoutLogcat) - 48;
        if (remainingForLogcat <= 256) {
          curLogcat = '(Omitted to preserve crash trace within share size limit)';
        } else {
          curLogcat = trimTextTailToBytes(
            curLogcat,
            remainingForLogcat,
            '[Earlier logcat trimmed]\n',
          ).text;
        }
        reportText = assemble(curNativeCrash, curExit, curJs, curLogcat);
      }

      // Step 2: Trim older JS breadcrumbs if still over budget (always reserving room for recent events)
      if (utf8ByteLength(reportText) > targetBytes) {
        const withoutJs = assemble(curNativeCrash, curExit, '', curLogcat);
        const remainingForJs = targetBytes - utf8ByteLength(withoutJs) - 32;
        if (remainingForJs > 256) {
          curJs = trimTextTailToBytes(
            curJs,
            remainingForJs,
            '[Earlier JS events trimmed]\n',
          ).text;
        } else {
          curJs = trimTextTailToBytes(curJs, Math.max(256, Math.floor(targetBytes * 0.35))).text;
        }
        reportText = assemble(curNativeCrash, curExit, curJs, curLogcat);
      }

      // Step 3: Trim exit reasons tail if still over budget
      if (utf8ByteLength(reportText) > targetBytes) {
        const withoutExit = assemble(curNativeCrash, '', curJs, curLogcat);
        const remainingForExit = targetBytes - utf8ByteLength(withoutExit) - 32;
        const exitBudget =
          remainingForExit > 256
            ? remainingForExit - 32
            : Math.max(256, Math.floor(targetBytes * 0.35));
        if (utf8ByteLength(curExit) > exitBudget) {
          curExit = `${sliceUtf8Head(curExit, exitBudget)}\n[Exit trace trimmed]`;
        }
        reportText = assemble(curNativeCrash, curExit, curJs, curLogcat);
      }

      // Step 3b: Trim native crash log if still over budget so JS events stay visible
      if (utf8ByteLength(reportText) > targetBytes) {
        const withoutNative = assemble('', curExit, curJs, curLogcat);
        const remainingForNative = targetBytes - utf8ByteLength(withoutNative) - 32;
        if (remainingForNative > 256) {
          curNativeCrash = `${sliceUtf8Head(curNativeCrash, remainingForNative - 32)}\n[Native crash log trimmed]`;
          reportText = assemble(curNativeCrash, curExit, curJs, curLogcat);
        }
      }

      // Step 4: Final hard cap so reportText strictly respects maxBytes
      if (utf8ByteLength(reportText) > targetBytes) {
        reportText = sliceUtf8Head(reportText, targetBytes);
      }

      reportText = `${reportText}${TRUNCATION_NOTICE}`;
    }

    reportText = sanitizeDiagnosticText(reportText);

    return {
      generatedAt,
      hasCrash,
      hasNativeCrash,
      hasNativeExitCrash,
      hasJsCrash,
      eventCount,
      reportText,
      truncated,
    };
  }

  async getDiagnosticsSummary(): Promise<DiagnosticsSummary> {
    const report = await this.buildDiagnosticsReport();
    return {
      hasCrash: report.hasCrash,
      hasNativeCrash: report.hasNativeCrash,
      hasNativeExitCrash: report.hasNativeExitCrash,
      hasJsCrash: report.hasJsCrash,
      eventCount: report.eventCount,
    };
  }
}

export const defaultCrashLogger = new CrashLogger();

export function installGlobalErrorHandlers(): void {
  defaultCrashLogger.installGlobalErrorHandlers();
}

export function logBreadcrumb(
  category: string,
  message: string,
  data?: Record<string, unknown>,
  level: 'info' | 'warn' = 'info',
): void {
  defaultCrashLogger.logBreadcrumb(category, message, data, level);
}

export function logError(
  category: string,
  error: unknown,
  context?: Record<string, unknown>,
  options?: { fatal?: boolean },
): void {
  defaultCrashLogger.logError(category, error, context, options);
}

export function buildDiagnosticsReport(options?: {
  maxBytes?: number;
}): Promise<DiagnosticsReport> {
  return defaultCrashLogger.buildDiagnosticsReport(options);
}

export function getDiagnosticsSummary(): Promise<DiagnosticsSummary> {
  return defaultCrashLogger.getDiagnosticsSummary();
}

export function clearAllDiagnostics(): Promise<void> {
  return defaultCrashLogger.clearAllDiagnostics();
}

export function copyReportToClipboard(text: string): Promise<boolean> {
  return defaultCrashLogger.copyReportToClipboard(text);
}

export function saveDiagnosticsToDownloads(text: string): Promise<string | null> {
  return defaultCrashLogger.saveDiagnosticsToDownloads(text);
}
