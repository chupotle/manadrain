package com.manadrain.ocr

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Environment
import android.os.Process
import android.provider.MediaStore
import android.util.Log
import android.view.WindowManager
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native Android crash & diagnostics capture module for ManaDrain.
 *
 * Captures:
 * - Chained JVM `Thread.setDefaultUncaughtExceptionHandler` persisted synchronously to:
 *   1. `${filesDir}/diagnostics/native-crash.log`
 *   2. `${getExternalFilesDir("diagnostics")}/manadrain-last-crash.txt`
 *   3. `Downloads/ManaDrain/ManaDrain-crash-YYYYMMDD-HHMMSS.txt` via MediaStore (API 29+, no permissions)
 *   and launches the isolated `:crash` `ManadrainCrashReportActivity` (loop-guarded > 3s)
 * - Android 11+ (API 30+) `ActivityManager.getHistoricalProcessExitReasons` (native C++/JNI
 *   `SIGSEGV`, ANRs, OOM kills, and JVM crashes)
 * - Own-PID native `logcat` tail (CameraX / VisionCamera / ML Kit / SQLite logs)
 * - Native Android `ClipboardManager` copy & `Downloads/ManaDrain` export helpers
 */
class ManadrainDiagnosticsModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  companion object {
    const val MODULE_NAME = "ManadrainDiagnostics"
    const val DIAGNOSTICS_DIR = "diagnostics"
    const val NATIVE_CRASH_FILE = "native-crash.log"
    const val JS_DIAGNOSTICS_FILE = "js-diagnostics.log"
    const val EXTERNAL_LAST_CRASH_FILE = "manadrain-last-crash.txt"
    private const val CLEARED_AT_FILE = "cleared-at.txt"
    private const val LAST_CRASH_LAUNCH_FILE = "last-crash-launch.txt"
    private const val CRASH_LAUNCH_COOLDOWN_MS = 3000L
    private const val MAX_NATIVE_CRASH_BYTES = 48 * 1024
    private const val MAX_EXIT_TRACE_BYTES = 8 * 1024
    private const val MAX_TOMBSTONE_PROTO_BYTES = 512 * 1024
    private const val MAX_LOGCAT_BYTES = 24 * 1024
    private const val LOGCAT_TIMEOUT_MS = 2500L

    private val handlerInstalled = AtomicBoolean(false)

    fun formatUtcIso(epochMs: Long): String {
      val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
      sdf.timeZone = TimeZone.getTimeZone("UTC")
      return sdf.format(Date(epochMs))
    }

    private fun formatFileTimestamp(epochMs: Long): String {
      val sdf = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
      sdf.timeZone = TimeZone.getTimeZone("UTC")
      return sdf.format(Date(epochMs))
    }

    fun diagnosticsDir(context: Context): File {
      return File(context.filesDir, DIAGNOSTICS_DIR)
    }

    fun nativeCrashFile(context: Context): File {
      return File(diagnosticsDir(context), NATIVE_CRASH_FILE)
    }

    fun jsDiagnosticsFile(context: Context): File {
      return File(diagnosticsDir(context), JS_DIAGNOSTICS_FILE)
    }

    private fun clearedAtFile(context: Context): File {
      return File(diagnosticsDir(context), CLEARED_AT_FILE)
    }

    private fun lastCrashLaunchFile(context: Context): File {
      return File(diagnosticsDir(context), LAST_CRASH_LAUNCH_FILE)
    }

    fun readAppVersionInfo(context: Context): Pair<String, String> {
      return try {
        val pm = context.packageManager
        val pkgName = context.packageName
        val info: PackageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          pm.getPackageInfo(pkgName, PackageManager.PackageInfoFlags.of(0))
        } else {
          @Suppress("DEPRECATION")
          pm.getPackageInfo(pkgName, 0)
        }
        val versionName = info.versionName ?: "unknown"
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          info.longVersionCode.toString()
        } else {
          @Suppress("DEPRECATION")
          info.versionCode.toString()
        }
        Pair(versionName, versionCode)
      } catch (_: Throwable) {
        Pair("unknown", "0")
      }
    }

    fun readClearedAtMs(context: Context): Long {
      return try {
        val file = clearedAtFile(context)
        if (!file.exists() || !file.isFile) {
          0L
        } else {
          file.readText(StandardCharsets.UTF_8).trim().toLongOrNull() ?: 0L
        }
      } catch (_: Throwable) {
        0L
      }
    }

    fun readNativeCrashLog(context: Context): String {
      return try {
        val file = nativeCrashFile(context)
        if (!file.exists() || !file.isFile) {
          ""
        } else {
          TombstoneProtoDecoder.sanitizeControlChars(
            file.readText(StandardCharsets.UTF_8),
          ).trim()
        }
      } catch (err: Throwable) {
        "(Failed to read native-crash.log: ${err.message})"
      }
    }

    fun readJsDiagnosticsLog(context: Context, maxBytes: Int = 32 * 1024): String {
      return try {
        val file = jsDiagnosticsFile(context)
        if (!file.exists() || !file.isFile) {
          ""
        } else {
          file.inputStream().use { input ->
            TombstoneProtoDecoder.sanitizeControlChars(
              readStreamCapped(input, maxBytes, keepTail = true),
            ).trim()
          }
        }
      } catch (err: Throwable) {
        "(Failed to read js-diagnostics.log: ${err.message})"
      }
    }

    /**
     * Saves a plain-text diagnostics or crash report into Android's public
     * `Downloads/ManaDrain/` folder via MediaStore on Android 10+ (API 29+,
     * zero storage permissions required), with a fallback to app external files.
     *
     * Returns a human-readable saved path.
     */
    fun saveTextToDownloads(
      context: Context,
      content: String,
      filePrefix: String = "diagnostics",
    ): String {
      val appContext = context.applicationContext ?: context
      val filename = "ManaDrain-$filePrefix-${formatFileTimestamp(System.currentTimeMillis())}.txt"
      val sanitizedContent = TombstoneProtoDecoder.sanitizeControlChars(content)
      val bytes = sanitizedContent.toByteArray(StandardCharsets.UTF_8)

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = appContext.contentResolver
        val values = ContentValues().apply {
          put(MediaStore.Downloads.DISPLAY_NAME, filename)
          put(MediaStore.Downloads.MIME_TYPE, "text/plain")
          put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/ManaDrain")
          put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        if (uri != null) {
          try {
            resolver.openOutputStream(uri)?.use { out ->
              out.write(bytes)
              out.flush()
            } ?: throw IllegalStateException("ContentResolver returned null OutputStream")

            val doneValues = ContentValues().apply {
              put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(uri, doneValues, null, null)
            return "Downloads/ManaDrain/$filename"
          } catch (err: Throwable) {
            try {
              resolver.delete(uri, null, null)
            } catch (_: Throwable) {
              // Ignore cleanup error
            }
            throw err
          }
        }
      }

      // Fallback for Android 9 and below (or if MediaStore insert returned null)
      val extDir = appContext.getExternalFilesDir(DIAGNOSTICS_DIR) ?: diagnosticsDir(appContext)
      if (!extDir.exists()) {
        extDir.mkdirs()
      }
      val outFile = File(extDir, filename)
      FileOutputStream(outFile, false).use { out ->
        out.write(bytes)
        out.flush()
      }
      return outFile.absolutePath
    }

    /**
     * Installs a chained JVM uncaught exception handler once per process.
     * Safe to call multiple times (idempotent). Skips installation in the `:crash` process.
     */
    fun installCrashHandlerInternal(context: Context) {
      val appContext = context.applicationContext ?: context
      if (ManadrainCrashReportActivity.isCrashProcess(appContext)) {
        return
      }
      if (!handlerInstalled.compareAndSet(false, true)) {
        return
      }
      val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
      Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
        try {
          handleUncaughtCrashSync(appContext, thread, throwable)
        } catch (_: Throwable) {
          // Never throw from inside an uncaught exception handler
        } finally {
          previousHandler?.uncaughtException(thread, throwable)
        }
      }
    }

    private fun handleUncaughtCrashSync(
      context: Context,
      thread: Thread,
      throwable: Throwable,
    ) {
      val crashEntry = formatCrashEntry(context, thread, throwable)

      // 1. Synchronous internal crash log
      try {
        writeInternalCrashLogSync(context, crashEntry)
      } catch (_: Throwable) {
        // Continue to mirrors & recovery UI
      }

      // Build out-of-band crash export containing the crash + recent JS breadcrumbs
      val fullCrashExport = buildString {
        append(crashEntry)
        val jsTail = try {
          readJsDiagnosticsLog(context, maxBytes = 16 * 1024)
        } catch (_: Throwable) {
          ""
        }
        if (jsTail.isNotBlank()) {
          append("=== RECENT JS BREADCRUMBS ===\n")
          append(jsTail)
          append('\n')
        }
      }

      // 2. Mirror to external app diagnostics dir (accessible via USB / file manager)
      try {
        val extDir = context.getExternalFilesDir(DIAGNOSTICS_DIR)
        if (extDir != null) {
          if (!extDir.exists()) {
            extDir.mkdirs()
          }
          val mirrorFile = File(extDir, EXTERNAL_LAST_CRASH_FILE)
          FileOutputStream(mirrorFile, false).use { out ->
            out.write(fullCrashExport.toByteArray(StandardCharsets.UTF_8))
            out.flush()
          }
        }
      } catch (_: Throwable) {
        // Best-effort external mirror
      }

      // 3. Auto-save timestamped crash report into Downloads/ManaDrain (Android 10+, zero perms)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        try {
          saveTextToDownloads(context, fullCrashExport, filePrefix = "crash")
        } catch (_: Throwable) {
          // Best-effort MediaStore export
        }
      }

      // 4. Launch isolated :crash recovery Activity (cooldown-guarded > 3s against loops)
      try {
        maybeLaunchCrashReportActivity(context, crashEntry)
      } catch (_: Throwable) {
        // Best-effort crash viewer launch
      }
    }

    private fun maybeLaunchCrashReportActivity(context: Context, crashEntry: String) {
      val nowMs = System.currentTimeMillis()
      val dir = diagnosticsDir(context)
      if (!dir.exists()) {
        dir.mkdirs()
      }
      val launchMarker = lastCrashLaunchFile(context)
      val lastLaunchMs = try {
        if (launchMarker.exists() && launchMarker.isFile) {
          launchMarker.readText(StandardCharsets.UTF_8).trim().toLongOrNull() ?: 0L
        } else {
          0L
        }
      } catch (_: Throwable) {
        0L
      }

      if (lastLaunchMs > 0L && (nowMs - lastLaunchMs) in 0..CRASH_LAUNCH_COOLDOWN_MS) {
        return
      }

      try {
        launchMarker.writeText(nowMs.toString(), StandardCharsets.UTF_8)
      } catch (_: Throwable) {
        // Continue launching recovery screen
      }

      val cappedExtra = if (crashEntry.length > 12_000) {
        crashEntry.substring(0, 12_000) + "\n[Truncated in intent extra; full log read from disk]"
      } else {
        crashEntry
      }

      val intent = Intent(context, ManadrainCrashReportActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_CLEAR_TASK or
            Intent.FLAG_ACTIVITY_NO_ANIMATION,
        )
        putExtra(ManadrainCrashReportActivity.EXTRA_FRESH_CRASH, cappedExtra)
      }
      context.startActivity(intent)
    }

    private fun formatCrashEntry(
      context: Context,
      thread: Thread,
      throwable: Throwable,
    ): String {
      val (appVersion, versionCode) = readAppVersionInfo(context)
      val stackTrace = Log.getStackTraceString(throwable)
      return buildString {
        append("=== NATIVE JVM CRASH ===\n")
        append("Timestamp: ").append(formatUtcIso(System.currentTimeMillis())).append('\n')
        append("Thread: ").append(thread.name)
          .append(" (daemon=").append(thread.isDaemon).append(")\n")
        append("Device: ").append(Build.MANUFACTURER ?: "unknown").append(' ')
          .append(Build.MODEL ?: "unknown")
          .append(" (Android ").append(Build.VERSION.RELEASE ?: "unknown")
          .append(", SDK ").append(Build.VERSION.SDK_INT).append(")\n")
        append("App: ").append(appVersion).append(" (versionCode=").append(versionCode).append(")\n")
        append("Exception: ").append(throwable.javaClass.name)
          .append(": ").append(throwable.message ?: "").append('\n')
        append(stackTrace)
        if (!stackTrace.endsWith("\n")) {
          append('\n')
        }
        append('\n')
      }
    }

    private fun writeInternalCrashLogSync(context: Context, entry: String) {
      val dir = diagnosticsDir(context)
      if (!dir.exists()) {
        dir.mkdirs()
      }
      val file = nativeCrashFile(context)

      val existing = try {
        if (file.exists() && file.isFile) {
          file.readText(StandardCharsets.UTF_8)
        } else {
          ""
        }
      } catch (_: Throwable) {
        ""
      }

      val combined = existing + entry
      val bytes = combined.toByteArray(StandardCharsets.UTF_8)
      val toWrite = if (bytes.size > MAX_NATIVE_CRASH_BYTES) {
        val sliceStart = bytes.size - MAX_NATIVE_CRASH_BYTES
        val tailStr = String(bytes, sliceStart, MAX_NATIVE_CRASH_BYTES, StandardCharsets.UTF_8)
        val firstNewline = tailStr.indexOf('\n')
        val cleanTail = if (firstNewline in 0..256) {
          tailStr.substring(firstNewline + 1)
        } else {
          tailStr
        }
        "[Earlier native crashes truncated]\n$cleanTail".toByteArray(StandardCharsets.UTF_8)
      } else {
        bytes
      }

      FileOutputStream(file, false).use { out ->
        out.write(toWrite)
        out.flush()
        try {
          out.fd.sync()
        } catch (_: Throwable) {
          // Best-effort fsync
        }
      }
    }

    fun readBytesCapped(stream: InputStream, maxBytes: Int): ByteArray {
      val buffer = ByteArray(8192)
      val out = ByteArrayOutputStream()
      var total = 0
      while (total < maxBytes) {
        val toRead = minOf(buffer.size, maxBytes - total)
        val read = stream.read(buffer, 0, toRead)
        if (read <= 0) break
        out.write(buffer, 0, read)
        total += read
      }
      return out.toByteArray()
    }

    fun readStreamCapped(stream: InputStream, maxBytes: Int, keepTail: Boolean): String {
      val buffer = ByteArray(4096)
      if (!keepTail) {
        val out = ByteArrayOutputStream()
        var total = 0
        var truncated = false
        while (true) {
          val read = stream.read(buffer)
          if (read <= 0) break
          val remaining = maxBytes - total
          if (remaining <= 0) {
            truncated = true
            break
          }
          val toCopy = minOf(read, remaining)
          out.write(buffer, 0, toCopy)
          total += toCopy
          if (toCopy < read) {
            truncated = true
            break
          }
        }
        val text = TombstoneProtoDecoder.sanitizeControlChars(
          out.toString(StandardCharsets.UTF_8.name()),
        )
        return if (truncated) "$text\n[Trace truncated at ${maxBytes} bytes]" else text
      }

      val maxAccumulate = maxBytes * 4
      val out = ByteArrayOutputStream()
      var truncated = false
      while (true) {
        val read = stream.read(buffer)
        if (read <= 0) break
        out.write(buffer, 0, read)
        if (out.size() > maxAccumulate) {
          val current = out.toByteArray()
          out.reset()
          out.write(current, current.size - maxBytes, maxBytes)
          truncated = true
        }
      }
      val finalBytes = out.toByteArray()
      return if (finalBytes.size > maxBytes) {
        val tail = TombstoneProtoDecoder.sanitizeControlChars(
          String(
            finalBytes,
            finalBytes.size - maxBytes,
            maxBytes,
            StandardCharsets.UTF_8,
          ),
        )
        val nl = tail.indexOf('\n')
        val clean = if (nl in 0..256) tail.substring(nl + 1) else tail
        "[Earlier log lines truncated]\n$clean"
      } else {
        val text = TombstoneProtoDecoder.sanitizeControlChars(
          String(finalBytes, StandardCharsets.UTF_8),
        )
        if (truncated) "[Earlier log lines truncated]\n$text" else text
      }
    }

    private fun exitReasonName(reason: Int): String {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        return "REASON_$reason"
      }
      return when (reason) {
        ApplicationExitInfo.REASON_UNKNOWN -> "UNKNOWN"
        ApplicationExitInfo.REASON_EXIT_SELF -> "EXIT_SELF"
        ApplicationExitInfo.REASON_SIGNALED -> "SIGNALED"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY"
        ApplicationExitInfo.REASON_CRASH -> "CRASH"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
        ApplicationExitInfo.REASON_ANR -> "ANR"
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "INITIALIZATION_FAILURE"
        ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "PERMISSION_CHANGE"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
        ApplicationExitInfo.REASON_USER_REQUESTED -> "USER_REQUESTED"
        ApplicationExitInfo.REASON_USER_STOPPED -> "USER_STOPPED"
        ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "DEPENDENCY_DIED"
        ApplicationExitInfo.REASON_OTHER -> "OTHER"
        else -> "REASON_$reason"
      }
    }

    private fun isCrashExitReason(reason: Int, importance: Int): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        return false
      }
      return when (reason) {
        ApplicationExitInfo.REASON_CRASH,
        ApplicationExitInfo.REASON_CRASH_NATIVE,
        ApplicationExitInfo.REASON_ANR,
        ApplicationExitInfo.REASON_SIGNALED,
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE,
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE,
        -> true
        ApplicationExitInfo.REASON_LOW_MEMORY ->
          importance < ActivityManager.RunningAppProcessInfo.IMPORTANCE_CACHED
        else -> false
      }
    }

    fun collectExitReasons(context: Context, clearedAtMs: Long): Pair<String, Boolean> {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        return Pair("(Unavailable: requires Android 11 / API 30+)", false)
      }

      return try {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
          ?: return Pair("(ActivityManager unavailable)", false)
        val reasons = am.getHistoricalProcessExitReasons(context.packageName, 0, 5)
        if (reasons.isEmpty()) {
          return Pair("(No historical process exits recorded)", false)
        }

        var hasNewCrash = false
        var skippedCleared = 0
        val sb = StringBuilder()

        for ((index, info) in reasons.withIndex()) {
          if (clearedAtMs > 0L && info.timestamp <= clearedAtMs) {
            skippedCleared += 1
            continue
          }
          val reasonLabel = exitReasonName(info.reason)
          if (isCrashExitReason(info.reason, info.importance)) {
            hasNewCrash = true
          }
          val safeProcName = TombstoneProtoDecoder.sanitizeControlChars(info.processName ?: "")
          sb.append("[#").append(index + 1).append("] ")
            .append(formatUtcIso(info.timestamp))
            .append(" | proc=").append(safeProcName)
            .append(" | reason=").append(reasonLabel)
            .append(" (").append(info.reason).append(')')
            .append(" | status=").append(info.status)
            .append(" | importance=").append(info.importance)
            .append(" | pid=").append(info.pid)
            .append(" | pss=").append(info.pss).append("KB")
            .append(" | rss=").append(info.rss).append("KB\n")

          val desc = info.description?.let { TombstoneProtoDecoder.sanitizeControlChars(it) }
          if (!desc.isNullOrBlank()) {
            sb.append("  description: ").append(desc.trim()).append('\n')
          }

          val traceText = try {
            info.traceInputStream?.use { stream ->
              if (info.reason == ApplicationExitInfo.REASON_CRASH_NATIVE) {
                val protoBytes = readBytesCapped(stream, MAX_TOMBSTONE_PROTO_BYTES)
                TombstoneProtoDecoder.decode(protoBytes, maxFrames = 25)
              } else {
                TombstoneProtoDecoder.sanitizeControlChars(
                  readStreamCapped(stream, MAX_EXIT_TRACE_BYTES, keepTail = false),
                )
              }
            }
          } catch (err: Throwable) {
            "(Failed to read exit trace: ${err.message})"
          }
          if (!traceText.isNullOrBlank()) {
            val traceLabel = if (info.reason == ApplicationExitInfo.REASON_CRASH_NATIVE) {
              "  tombstone:\n"
            } else {
              "  trace:\n"
            }
            sb.append(traceLabel)
            for (line in traceText.lines()) {
              sb.append("    ").append(line).append('\n')
            }
          }
        }

        if (sb.isEmpty()) {
          val msg = if (skippedCleared > 0) {
            "(No new process exits since logs were cleared; $skippedCleared earlier OS entries hidden)"
          } else {
            "(No historical process exits recorded)"
          }
          Pair(msg, false)
        } else {
          if (skippedCleared > 0) {
            sb.append("($skippedCleared earlier OS exit entries hidden after log clear)\n")
          }
          Pair(TombstoneProtoDecoder.sanitizeControlChars(sb.toString()).trimEnd(), hasNewCrash)
        }
      } catch (err: Throwable) {
        Pair("(Failed to read ApplicationExitInfo: ${err.message})", false)
      }
    }
  }

  private val executor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainDiagnostics").apply {
      isDaemon = true
    }
  }

  init {
    installCrashHandlerInternal(reactContext)
  }

  override fun getName(): String = MODULE_NAME

  override fun initialize() {
    super.initialize()
    installCrashHandlerInternal(reactApplicationContext)
  }

  override fun invalidate() {
    super.invalidate()
    executor.shutdownNow()
  }

  @ReactMethod
  fun installCrashHandler(promise: Promise) {
    try {
      installCrashHandlerInternal(reactApplicationContext)
      promise.resolve(true)
    } catch (err: Throwable) {
      promise.reject("DIAGNOSTICS_ERROR", err.message ?: "Failed to install crash handler", err)
    }
  }

  @ReactMethod
  fun getNativeDiagnostics(promise: Promise) {
    executor.execute {
      try {
        val appContext = reactApplicationContext.applicationContext ?: reactApplicationContext
        val (appVersion, versionCode) = readAppVersionInfo(appContext)
        val clearedAtMs = readClearedAtMs(appContext)
        val nativeCrashText = readNativeCrashLog(appContext)
        val (exitReasonsText, hasCrashExit) = collectExitReasons(appContext, clearedAtMs)
        val logcatText = collectOwnPidLogcat()

        val result = Arguments.createMap().apply {
          putString("platform", "android")
          putString("manufacturer", Build.MANUFACTURER ?: "unknown")
          putString("model", Build.MODEL ?: "unknown")
          putString("osVersion", "Android ${Build.VERSION.RELEASE ?: "unknown"}")
          putInt("sdkInt", Build.VERSION.SDK_INT)
          putString("abi", Build.SUPPORTED_ABIS?.firstOrNull() ?: "unknown")
          putString("appVersion", appVersion)
          putString("versionCode", versionCode)
          putString("nativeCrashLog", nativeCrashText)
          putBoolean("hasNativeCrashLog", nativeCrashText.isNotBlank())
          putBoolean("hasCrashExitReason", hasCrashExit)
          putString("exitReasonsText", exitReasonsText)
          putString("logcatTail", logcatText)
        }
        promise.resolve(result)
      } catch (err: Throwable) {
        promise.reject(
          "DIAGNOSTICS_ERROR",
          err.message ?: "Failed to collect native diagnostics",
          err,
        )
      }
    }
  }

  @ReactMethod
  fun clearNativeDiagnostics(promise: Promise) {
    executor.execute {
      try {
        val appContext = reactApplicationContext.applicationContext ?: reactApplicationContext
        val dir = diagnosticsDir(appContext)
        if (!dir.exists()) {
          dir.mkdirs()
        }
        val crashFile = nativeCrashFile(appContext)
        if (crashFile.exists()) {
          crashFile.delete()
        }
        try {
          val extDir = appContext.getExternalFilesDir(DIAGNOSTICS_DIR)
          val mirrorFile = if (extDir != null) File(extDir, EXTERNAL_LAST_CRASH_FILE) else null
          if (mirrorFile != null && mirrorFile.exists()) {
            mirrorFile.delete()
          }
        } catch (_: Throwable) {
          // Best-effort cleanup of external mirror
        }
        clearedAtFile(appContext).writeText(
          System.currentTimeMillis().toString(),
          StandardCharsets.UTF_8,
        )
        promise.resolve(true)
      } catch (err: Throwable) {
        promise.reject(
          "DIAGNOSTICS_ERROR",
          err.message ?: "Failed to clear native diagnostics",
          err,
        )
      }
    }
  }

  @ReactMethod
  fun copyToClipboard(text: String, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      try {
        val clipboard = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        if (clipboard == null) {
          promise.reject("CLIPBOARD_UNAVAILABLE", "Android ClipboardManager is unavailable")
          return@runOnUiThread
        }
        val cleanText = TombstoneProtoDecoder.sanitizeControlChars(text)
        val clip = ClipData.newPlainText("ManaDrain Diagnostics", cleanText)
        clipboard.setPrimaryClip(clip)
        promise.resolve(true)
      } catch (err: Throwable) {
        promise.reject("CLIPBOARD_ERROR", err.message ?: "Failed to copy to clipboard", err)
      }
    }
  }

  @ReactMethod
  fun saveDiagnosticsToDownloads(report: String, promise: Promise) {
    executor.execute {
      try {
        val appContext = reactApplicationContext.applicationContext ?: reactApplicationContext
        val savedPath = saveTextToDownloads(appContext, report, filePrefix = "diagnostics")
        promise.resolve(savedPath)
      } catch (err: Throwable) {
        promise.reject(
          "DOWNLOADS_EXPORT_ERROR",
          err.message ?: "Failed to save diagnostics to Downloads",
          err,
        )
      }
    }
  }

  @ReactMethod
  fun setKeepScreenOn(enabled: Boolean, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      try {
        val window = reactApplicationContext.currentActivity?.window
        if (window != null) {
          if (enabled) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
          }
        }
      } catch (_: Throwable) {
        // Safe no-op if activity or window is unavailable
      } finally {
        promise.resolve(null)
      }
    }
  }

  private fun colorToHex(color: Int): String {
    return String.format(Locale.US, "#%06X", color and 0xFFFFFF)
  }

  private fun blendColors(base: Int, overlay: Int, ratio: Float): Int {
    val clamped = ratio.coerceIn(0f, 1f)
    val inv = 1f - clamped
    val r = (Color.red(base) * inv + Color.red(overlay) * clamped).toInt().coerceIn(0, 255)
    val g = (Color.green(base) * inv + Color.green(overlay) * clamped).toInt().coerceIn(0, 255)
    val b = (Color.blue(base) * inv + Color.blue(overlay) * clamped).toInt().coerceIn(0, 255)
    return Color.rgb(r, g, b)
  }

  @ReactMethod
  fun getMaterialYouPalette(promise: Promise) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      val unsupported = Arguments.createMap().apply {
        putBoolean("supported", false)
      }
      promise.resolve(unsupported)
      return
    }

    try {
      val ctx = reactApplicationContext.applicationContext ?: reactApplicationContext
      fun sysColor(resId: Int): Int = ContextCompat.getColor(ctx, resId)

      val n1_0 = sysColor(android.R.color.system_neutral1_0)
      val n1_10 = sysColor(android.R.color.system_neutral1_10)
      val n1_50 = sysColor(android.R.color.system_neutral1_50)
      val n1_100 = sysColor(android.R.color.system_neutral1_100)
      val n1_700 = sysColor(android.R.color.system_neutral1_700)
      val n1_800 = sysColor(android.R.color.system_neutral1_800)
      val n1_900 = sysColor(android.R.color.system_neutral1_900)
      val n1_1000 = sysColor(android.R.color.system_neutral1_1000)

      val n2_100 = sysColor(android.R.color.system_neutral2_100)
      val n2_200 = sysColor(android.R.color.system_neutral2_200)
      val n2_400 = sysColor(android.R.color.system_neutral2_400)
      val n2_500 = sysColor(android.R.color.system_neutral2_500)
      val n2_700 = sysColor(android.R.color.system_neutral2_700)

      val a1_100 = sysColor(android.R.color.system_accent1_100)
      val a1_200 = sysColor(android.R.color.system_accent1_200)
      val a1_600 = sysColor(android.R.color.system_accent1_600)
      val a1_700 = sysColor(android.R.color.system_accent1_700)
      val a1_800 = sysColor(android.R.color.system_accent1_800)
      val a1_900 = sysColor(android.R.color.system_accent1_900)

      val darkMap = Arguments.createMap().apply {
        putString("surface", colorToHex(n1_900))
        putString("surfaceContainerLowest", colorToHex(n1_1000))
        putString("surfaceContainerLow", colorToHex(blendColors(n1_900, n1_800, 0.30f)))
        putString("surfaceContainer", colorToHex(blendColors(n1_900, n1_800, 0.55f)))
        putString("surfaceContainerHigh", colorToHex(n1_800))
        putString("surfaceContainerHighest", colorToHex(blendColors(n1_800, n1_700, 0.45f)))
        putString("onSurface", colorToHex(n1_100))
        putString("onSurfaceVariant", colorToHex(n2_200))
        putString("outline", colorToHex(n2_400))
        putString("outlineVariant", colorToHex(n2_700))
        putString("primary", colorToHex(a1_200))
        putString("onPrimary", colorToHex(a1_800))
        putString("primaryContainer", colorToHex(a1_700))
        putString("onPrimaryContainer", colorToHex(a1_100))
      }

      val lightMap = Arguments.createMap().apply {
        putString("surface", colorToHex(n1_10))
        putString("surfaceContainerLowest", colorToHex(n1_0))
        putString("surfaceContainerLow", colorToHex(n1_50))
        putString("surfaceContainer", colorToHex(blendColors(n1_50, n2_100, 0.45f)))
        putString("surfaceContainerHigh", colorToHex(n2_100))
        putString("surfaceContainerHighest", colorToHex(blendColors(n2_100, n2_200, 0.45f)))
        putString("onSurface", colorToHex(n1_900))
        putString("onSurfaceVariant", colorToHex(n2_700))
        putString("outline", colorToHex(n2_500))
        putString("outlineVariant", colorToHex(n2_200))
        putString("primary", colorToHex(a1_600))
        putString("onPrimary", "#FFFFFF")
        putString("primaryContainer", colorToHex(a1_100))
        putString("onPrimaryContainer", colorToHex(a1_900))
      }

      val result = Arguments.createMap().apply {
        putBoolean("supported", true)
        putMap("dark", darkMap)
        putMap("light", lightMap)
      }
      promise.resolve(result)
    } catch (_: Throwable) {
      val fallback = Arguments.createMap().apply {
        putBoolean("supported", false)
      }
      promise.resolve(fallback)
    }
  }

  private fun collectOwnPidLogcat(): String {
    var process: java.lang.Process? = null
    return try {
      val pid = Process.myPid()
      val proc = ProcessBuilder(
        "logcat",
        "-d",
        "-v",
        "time",
        "-t",
        "200",
        "--pid=$pid",
      )
        .redirectErrorStream(true)
        .start()
      process = proc
      var output = ""
      val readerThread = Thread {
        try {
          proc.inputStream.use { input ->
            output = readStreamCapped(input, MAX_LOGCAT_BYTES, keepTail = true)
          }
        } catch (_: Throwable) {
          // Stream closed on timeout or process termination
        }
      }.apply {
        name = "ManadrainLogcatReader"
        isDaemon = true
        start()
      }

      readerThread.join(LOGCAT_TIMEOUT_MS)
      if (readerThread.isAlive) {
        proc.destroyForcibly()
        readerThread.join(300)
      } else {
        proc.waitFor(500, TimeUnit.MILLISECONDS)
      }

      TombstoneProtoDecoder.sanitizeControlChars(output)
        .trim()
        .ifEmpty { "(No logcat output for PID $pid)" }
    } catch (err: Throwable) {
      "(logcat unavailable: ${err.message})"
    } finally {
      try {
        process?.destroyForcibly()
      } catch (_: Throwable) {
        // Ignore cleanup failure
      }
    }
  }
}
