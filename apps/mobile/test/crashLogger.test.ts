import { describe, expect, it, vi } from 'vitest';
import {
  CrashLogger,
  formatDiagnosticEntry,
  safeSerializeData,
  sanitizeDiagnosticText,
  utf8ByteLength,
  type NativeDiagnosticsBridge,
  type NativeDiagnosticsSnapshot,
} from '../src/diagnostics/crashLogger';

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    ensureDirectory: vi.fn(async (dirPath: string) => {
      dirs.add(dirPath);
    }),
    readTextFile: vi.fn(async (filePath: string) => files.get(filePath) ?? null),
    writeTextFile: vi.fn(async (filePath: string, content: string) => {
      files.set(filePath, content);
    }),
    deleteFile: vi.fn(async (filePath: string) => {
      files.delete(filePath);
    }),
  };
}

function makeNativeSnapshot(
  overrides: Partial<NativeDiagnosticsSnapshot> = {},
): NativeDiagnosticsSnapshot {
  return {
    platform: 'android',
    manufacturer: 'Google',
    model: 'Pixel 8 Pro',
    osVersion: 'Android 15',
    sdkInt: 35,
    abi: 'arm64-v8a',
    appVersion: '0.2.3',
    versionCode: '42',
    nativeCrashLog: '',
    hasNativeCrashLog: false,
    hasCrashExitReason: false,
    exitReasonsText: '(No historical process exits recorded)',
    logcatTail: '12-23 01:55:00.000 I/VisionCamera: Camera initialized',
    ...overrides,
  };
}

describe('CrashLogger', () => {
  it('caps the in-memory ring buffer to maxEntries', () => {
    let tick = 1_700_000_000_000;
    const logger = new CrashLogger({
      maxEntries: 5,
      flushDebounceMs: 0,
      logDirectory: null,
      nativeDiagnostics: null,
      now: () => {
        tick += 1000;
        return new Date(tick);
      },
    });

    for (let i = 1; i <= 12; i += 1) {
      logger.logBreadcrumb('Camera', `Event #${i}`, { index: i });
    }

    const entries = logger.getEntries();
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.message)).toEqual([
      'Event #8',
      'Event #9',
      'Event #10',
      'Event #11',
      'Event #12',
    ]);
  });

  it('formats breadcrumbs safely including circular references and BigInt', () => {
    const circular: Record<string, unknown> = { lens: 'wide', zoom: 1 };
    circular.self = circular;
    circular.id = 42n;

    const serialized = safeSerializeData(circular);
    expect(serialized).toContain('"lens":"wide"');
    expect(serialized).toContain('"self":"[Circular]"');
    expect(serialized).toContain('"id":"42"');

    const line = formatDiagnosticEntry({
      timestamp: '2026-12-23T01:55:00.000Z',
      level: 'info',
      category: 'Camera',
      message: 'Enumerated 3 rear device(s)',
      data: { count: 3 },
    });
    expect(line).toBe(
      '[2026-12-23T01:55:00.000Z] [INFO] [Camera] Enumerated 3 rear device(s) {"count":3}',
    );
  });

  it('captures logError with stack trace and flushes immediately to disk', async () => {
    const fs = createMemoryFs();
    const logger = new CrashLogger({
      logDirectory: '/mock/diagnostics',
      ensureDirectory: fs.ensureDirectory,
      readTextFile: fs.readTextFile,
      writeTextFile: fs.writeTextFile,
      deleteFile: fs.deleteFile,
      nativeDiagnostics: null,
      flushDebounceMs: 60_000,
      now: () => new Date('2026-12-23T02:00:00.000Z'),
    });

    const err = new TypeError('Camera device 2 failed to bind');
    err.stack = 'TypeError: Camera device 2 failed to bind\n    at ScanScreen (scan.tsx:610:12)';

    logger.logError('CameraErrorBoundary', err, { deviceId: '2' });
    await logger.flush();

    const entries = logger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe('error');
    expect(entries[0]?.category).toBe('CameraErrorBoundary');
    expect(entries[0]?.message).toBe('TypeError: Camera device 2 failed to bind');
    expect(entries[0]?.stack).toContain('scan.tsx:610:12');

    const persisted = fs.files.get('/mock/diagnostics/js-diagnostics.log');
    expect(persisted).toBeDefined();
    expect(persisted).toContain('[ERROR] [CameraErrorBoundary]');
    expect(persisted).toContain('"deviceId":"2"');
    expect(persisted).toContain('scan.tsx:610:12');
  });

  it('preserves prior-session JS crash logs after app restart and marks hasJsCrash', async () => {
    const priorLog =
      '[2026-12-23T01:00:00.000Z] [FATAL] [AppErrorBoundary] Render boom\n  at RootLayout (_layout.tsx:45:1)';
    const fs = createMemoryFs({
      '/mock/diagnostics/js-diagnostics.log': priorLog,
    });

    const logger = new CrashLogger({
      logDirectory: '/mock/diagnostics',
      ensureDirectory: fs.ensureDirectory,
      readTextFile: fs.readTextFile,
      writeTextFile: fs.writeTextFile,
      deleteFile: fs.deleteFile,
      nativeDiagnostics: null,
      now: () => new Date('2026-12-23T02:05:00.000Z'),
    });

    logger.logBreadcrumb('App', 'Restarted cleanly');
    const report = await logger.buildDiagnosticsReport();

    expect(report.hasJsCrash).toBe(true);
    expect(report.hasCrash).toBe(true);
    expect(report.eventCount).toBe(2);
    expect(report.reportText).toContain('Render boom');
    expect(report.reportText).toContain('Restarted cleanly');
  });

  it('assembles full diagnostics report with native crashes, API 30+ exit reasons, logcat, and JS logs', async () => {
    const fs = createMemoryFs();
    const nativeBridge: NativeDiagnosticsBridge = {
      getNativeDiagnostics: vi.fn(async () =>
        makeNativeSnapshot({
          hasNativeCrashLog: true,
          nativeCrashLog: '=== NATIVE JVM CRASH ===\njava.lang.IllegalStateException: Camera closed',
          hasCrashExitReason: true,
          exitReasonsText:
            '[#1] 2026-12-23T01:50:00.000Z | reason=CRASH_NATIVE (5) | status=11 | description: SIGSEGV in libcamera.so',
          logcatTail: '12-23 01:55:01.000 E/CameraX: Failed to configure session',
        }),
      ),
      copyToClipboard: vi.fn(async () => true),
      clearNativeDiagnostics: vi.fn(async () => true),
      saveDiagnosticsToDownloads: vi.fn(async () => 'Downloads/ManaDrain/ManaDrain-diagnostics-20261223.txt'),
    };

    const logger = new CrashLogger({
      logDirectory: '/mock/diagnostics',
      ensureDirectory: fs.ensureDirectory,
      readTextFile: fs.readTextFile,
      writeTextFile: fs.writeTextFile,
      deleteFile: fs.deleteFile,
      nativeDiagnostics: nativeBridge,
      now: () => new Date('2026-12-23T02:10:00.000Z'),
    });

    logger.logBreadcrumb('Camera', 'Switching rear lens', { targetKey: '2@1x' });
    const report = await logger.buildDiagnosticsReport();

    expect(report.hasCrash).toBe(true);
    expect(report.hasNativeCrash).toBe(true);
    expect(report.hasNativeExitCrash).toBe(true);
    expect(report.hasJsCrash).toBe(false);
    expect(report.truncated).toBe(false);
    expect(report.reportText).toContain('Google Pixel 8 Pro');
    expect(report.reportText).toContain('IllegalStateException: Camera closed');
    expect(report.reportText).toContain('reason=CRASH_NATIVE (5)');
    expect(report.reportText).toContain('Switching rear lens');
    expect(report.reportText).toContain('Failed to configure session');

    const copied = await logger.copyReportToClipboard(report.reportText);
    expect(copied).toBe(true);
    expect(nativeBridge.copyToClipboard).toHaveBeenCalledWith(report.reportText);

    const savedPath = await logger.saveDiagnosticsToDownloads(report.reportText);
    expect(savedPath).toBe('Downloads/ManaDrain/ManaDrain-diagnostics-20261223.txt');
    expect(nativeBridge.saveDiagnosticsToDownloads).toHaveBeenCalledWith(report.reportText);
  });

  it('enforces maxBytes report cap for Android Binder safety while prioritizing crash traces over logcat', async () => {
    const hugeLogcat = Array.from(
      { length: 400 },
      (_, i) => `12-23 01:55:${String(i % 60).padStart(2, '0')}.000 D/CameraX: verbose frame log line ${i} ${'x'.repeat(80)}`,
    ).join('\n');

    const nativeBridge: NativeDiagnosticsBridge = {
      getNativeDiagnostics: vi.fn(async () =>
        makeNativeSnapshot({
          hasNativeCrashLog: true,
          nativeCrashLog: 'CRITICAL_NATIVE_CRASH_MARKER: SIGABRT in Camera2CameraImpl',
          hasCrashExitReason: true,
          exitReasonsText: 'CRITICAL_EXIT_REASON_MARKER: CRASH_NATIVE (5)',
          logcatTail: hugeLogcat,
        }),
      ),
    };

    const logger = new CrashLogger({
      logDirectory: null,
      nativeDiagnostics: nativeBridge,
      now: () => new Date('2026-12-23T02:15:00.000Z'),
    });

    logger.logBreadcrumb('Camera', 'LATEST_BREADCRUMB_MARKER');

    const maxBytes = 4096;
    const report = await logger.buildDiagnosticsReport({ maxBytes });

    expect(report.truncated).toBe(true);
    expect(utf8ByteLength(report.reportText)).toBeLessThanOrEqual(maxBytes);
    expect(report.reportText).toContain('CRITICAL_NATIVE_CRASH_MARKER');
    expect(report.reportText).toContain('CRITICAL_EXIT_REASON_MARKER');
    expect(report.reportText).toContain('LATEST_BREADCRUMB_MARKER');
    expect(report.reportText).toContain('[Report truncated to stay within safe share/clipboard size limit]');
  });

  it('clears in-memory entries, persisted JS log file, and native diagnostics on clearAllDiagnostics', async () => {
    const fs = createMemoryFs({
      '/mock/diagnostics/js-diagnostics.log':
        '[2026-12-23T01:00:00.000Z] [FATAL] [GlobalErrorHandler] Old crash',
    });

    let nativeCleared = false;
    const nativeBridge: NativeDiagnosticsBridge = {
      getNativeDiagnostics: vi.fn(async () =>
        makeNativeSnapshot({
          hasNativeCrashLog: !nativeCleared,
          nativeCrashLog: nativeCleared ? '' : 'Old native crash',
        }),
      ),
      clearNativeDiagnostics: vi.fn(async () => {
        nativeCleared = true;
        return true;
      }),
    };

    const logger = new CrashLogger({
      logDirectory: '/mock/diagnostics',
      ensureDirectory: fs.ensureDirectory,
      readTextFile: fs.readTextFile,
      writeTextFile: fs.writeTextFile,
      deleteFile: fs.deleteFile,
      nativeDiagnostics: nativeBridge,
      now: () => new Date('2026-12-23T02:20:00.000Z'),
    });

    logger.logBreadcrumb('CatalogSync', 'Sync started');
    const before = await logger.buildDiagnosticsReport();
    expect(before.hasCrash).toBe(true);
    expect(before.eventCount).toBe(2);

    await logger.clearAllDiagnostics();

    expect(logger.getEntries()).toHaveLength(0);
    expect(fs.deleteFile).toHaveBeenCalledWith('/mock/diagnostics/js-diagnostics.log');
    expect(nativeBridge.clearNativeDiagnostics).toHaveBeenCalledTimes(1);

    const after = await logger.buildDiagnosticsReport();
    expect(after.hasCrash).toBe(false);
    expect(after.hasNativeCrash).toBe(false);
    expect(after.hasJsCrash).toBe(false);
    expect(after.eventCount).toBe(0);
  });

  it('chains global ErrorUtils handler without suppressing the previous handler', () => {
    const globalObj = globalThis as typeof globalThis & {
      ErrorUtils?: {
        getGlobalHandler: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
        setGlobalHandler: (handler: (error: unknown, isFatal?: boolean) => void) => void;
      };
    };

    const originalErrorUtils = globalObj.ErrorUtils;
    const prevHandler = vi.fn();
    let activeHandler: ((error: unknown, isFatal?: boolean) => void) | undefined = prevHandler;

    globalObj.ErrorUtils = {
      getGlobalHandler: () => activeHandler,
      setGlobalHandler: (h) => {
        activeHandler = h;
      },
    };

    try {
      const installCrashHandler = vi.fn(async () => true);
      const logger = new CrashLogger({
        logDirectory: null,
        nativeDiagnostics: { installCrashHandler },
        now: () => new Date('2026-12-23T02:25:00.000Z'),
      });

      logger.installGlobalErrorHandlers();
      expect(installCrashHandler).toHaveBeenCalledTimes(1);

      const fatalErr = new Error('Uncaught boom');
      activeHandler?.(fatalErr, true);

      expect(prevHandler).toHaveBeenCalledWith(fatalErr, true);
      const entries = logger.getEntries();
      const recorded = entries.find((e) => e.category === 'GlobalErrorHandler');
      expect(recorded).toBeDefined();
      expect(recorded?.level).toBe('fatal');
      expect(recorded?.message).toBe('Uncaught boom');
    } finally {
      if (originalErrorUtils === undefined) {
        delete globalObj.ErrorUtils;
      } else {
        globalObj.ErrorUtils = originalErrorUtils;
      }
    }
  });

  it('strips NUL and control characters from diagnostics reports so Clipboard/Share never truncates', async () => {
    expect(sanitizeDiagnosticText('abc\u0000def\u0007\u001B\u007F\t\n\r日本語')).toBe(
      'abcdef\t\n\r日本語',
    );

    const copyToClipboard = vi.fn(async () => true);
    const saveDiagnosticsToDownloads = vi.fn(async () => 'Downloads/ManaDrain/report.txt');
    const nativeBridge: NativeDiagnosticsBridge = {
      getNativeDiagnostics: vi.fn(async () =>
        makeNativeSnapshot({
          model: 'Pixel 11 Pro',
          osVersion: 'Android 17',
          sdkInt: 37,
          hasCrashExitReason: true,
          exitReasonsText:
            '[#2] reason=CRASH_NATIVE (5) | status=6\n  tombstone:\n    Ggoogle/grizzly\u0000\u0001\u001F\u007FSignal: SIGABRT (6)',
          nativeCrashLog: 'JVM\u0000log\u0008entry',
          logcatTail: '12-23 01:55:00.000 I/VisionCamera: \u0000Camera ready',
        }),
      ),
      copyToClipboard,
      saveDiagnosticsToDownloads,
    };

    const logger = new CrashLogger({
      logDirectory: null,
      nativeDiagnostics: nativeBridge,
      now: () => new Date('2026-12-23T02:30:00.000Z'),
    });

    logger.logBreadcrumb('Camera', 'Enumerated\u0000 3 rear devices', { model: 'grizzly\u0000' });
    const report = await logger.buildDiagnosticsReport();

    // No NUL or C0/DEL control characters (other than \t, \n, \r) remain anywhere
    // biome-ignore lint/suspicious/noControlCharactersInRegex: verifying C0/DEL control characters are stripped
    expect(report.reportText).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/);
    // Subsequent sections after the binary-tainted exit reason remain completely intact
    expect(report.reportText).toContain('=== PROCESS EXIT REASONS ===');
    expect(report.reportText).toContain('Signal: SIGABRT (6)');
    expect(report.reportText).toContain('=== JS ERRORS & BREADCRUMBS ===');
    expect(report.reportText).toContain('Enumerated 3 rear devices');
    expect(report.reportText).toContain('=== NATIVE LOGCAT TAIL (OWN PID) ===');
    expect(report.reportText).toContain('Camera ready');

    await logger.copyReportToClipboard('before\u0000after\u0007');
    expect(copyToClipboard).toHaveBeenCalledWith('beforeafter');

    await logger.saveDiagnosticsToDownloads('head\u0000tail\u001B');
    expect(saveDiagnosticsToDownloads).toHaveBeenCalledWith('headtail');
  });

  it('preserves JS camera enumeration breadcrumbs even when native crash and exit traces are huge', async () => {
    const hugeNativeCrash = `JVM_CRASH_HEAD\n${'A'.repeat(6000)}`;
    const hugeExitTrace = `TOMBSTONE_HEAD: SIGABRT (6)\n${'B'.repeat(6000)}`;
    const nativeBridge: NativeDiagnosticsBridge = {
      getNativeDiagnostics: vi.fn(async () =>
        makeNativeSnapshot({
          hasNativeCrashLog: true,
          nativeCrashLog: hugeNativeCrash,
          hasCrashExitReason: true,
          exitReasonsText: hugeExitTrace,
          logcatTail: 'C'.repeat(4000),
        }),
      ),
    };

    const logger = new CrashLogger({
      logDirectory: null,
      nativeDiagnostics: nativeBridge,
      now: () => new Date('2026-12-23T02:32:00.000Z'),
    });

    logger.logBreadcrumb('Camera', 'PIXEL_11_CAMERA_ENUMERATION_MARKER', { rearCount: 4 });
    const maxBytes = 4096;
    const report = await logger.buildDiagnosticsReport({ maxBytes });

    expect(report.truncated).toBe(true);
    expect(utf8ByteLength(report.reportText)).toBeLessThanOrEqual(maxBytes);
    expect(report.reportText).toContain('JVM_CRASH_HEAD');
    expect(report.reportText).toContain('TOMBSTONE_HEAD: SIGABRT (6)');
    expect(report.reportText).toContain('=== JS ERRORS & BREADCRUMBS ===');
    expect(report.reportText).toContain('PIXEL_11_CAMERA_ENUMERATION_MARKER');
  });
});
