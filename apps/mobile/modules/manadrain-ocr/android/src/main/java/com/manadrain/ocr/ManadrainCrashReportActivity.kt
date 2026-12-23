package com.manadrain.ocr

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors

/**
 * Isolated standalone pure-Android Crash & Diagnostics Recovery Activity.
 *
 * Runs in `android:process=":crash"` using zero React Native, VisionCamera,
 * Expo, or SQLite APIs so it ALWAYS opens cleanly even if the main ManaDrain
 * app is crash-looping on launch or hit a native C++/JNI `SIGSEGV`.
 *
 * Accessible in two ways:
 * 1. Automatically launched immediately after an uncaught Android JVM crash
 * 2. Anytime via home-screen long-press on the ManaDrain icon -> "Crash Logs"
 */
class ManadrainCrashReportActivity : Activity() {

  companion object {
    const val EXTRA_FRESH_CRASH = "com.manadrain.ocr.EXTRA_FRESH_CRASH"
    private const val MAX_BINDER_SHARE_BYTES = 56 * 1024

    fun isCrashProcess(context: Context): Boolean {
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          Application.getProcessName()?.endsWith(":crash") == true
        } else {
          val pid = Process.myPid()
          val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
          am?.runningAppProcesses?.any { it.pid == pid && it.processName.endsWith(":crash") } == true
        }
      } catch (_: Throwable) {
        false
      }
    }
  }

  private val bgExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainCrashViewer").apply {
      isDaemon = true
    }
  }

  private lateinit var statusTextView: TextView
  private lateinit var feedbackTextView: TextView
  private lateinit var logTextView: TextView
  @Volatile
  private var fullReportText: String = ""

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.parseColor("#0B0E14"))
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }

    val basePad = dp(16)
    root.setPadding(basePad, basePad, basePad, basePad)

    // Safe edge-to-edge system bar insets padding on Android 11+ (API 30+)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      root.setOnApplyWindowInsetsListener { view, insets ->
        val sysBars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
        view.setPadding(
          basePad + sysBars.left,
          basePad + sysBars.top,
          basePad + sysBars.right,
          basePad + sysBars.bottom,
        )
        insets
      }
    } else {
      root.fitsSystemWindows = true
    }

    // Header
    val titleView = TextView(this).apply {
      text = "ManaDrain Crash & Diagnostics"
      setTextColor(Color.parseColor("#F3F6FC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f)
      setTypeface(Typeface.DEFAULT_BOLD)
    }
    root.addView(titleView)

    val launchedFromCrash = !intent?.getStringExtra(EXTRA_FRESH_CRASH).isNullOrBlank()
    statusTextView = TextView(this).apply {
      text = if (launchedFromCrash) {
        "ManaDrain crashed and saved this recovery report. Copy, Share, or Save to Downloads below."
      } else {
        "Safe recovery viewer — reads native crashes, Android exit reasons & JS logs."
      }
      setTextColor(
        if (launchedFromCrash) Color.parseColor("#FCA5A5") else Color.parseColor("#A3B1C6"),
      )
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
      setPadding(0, dp(4), 0, dp(10))
    }
    root.addView(statusTextView)

    // Inline feedback banner (initially hidden)
    feedbackTextView = TextView(this).apply {
      visibility = View.GONE
      setTextColor(Color.parseColor("#86EFAC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      setPadding(dp(10), dp(7), dp(10), dp(7))
      background = roundedRect("#132A22", "#22C55E", dp(8))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply {
        bottomMargin = dp(8)
      }
    }
    root.addView(feedbackTextView)

    // Action Buttons Row 1: Copy Log | Share Log
    val row1 = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply {
        bottomMargin = dp(8)
      }
    }
    row1.addView(
      makeActionButton(
        label = "Copy Log",
        bgHex = "#1A2130",
        strokeHex = "#38BDF8",
        textHex = "#38BDF8",
        marginEndDp = 8,
      ) { handleCopyLog() },
    )
    row1.addView(
      makeActionButton(
        label = "Share Log",
        bgHex = "#38BDF8",
        strokeHex = "#38BDF8",
        textHex = "#0B0E14",
        marginEndDp = 0,
      ) { handleShareLog() },
    )
    root.addView(row1)

    // Action Buttons Row 2: Save to Downloads | Open ManaDrain
    val row2 = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply {
        bottomMargin = dp(10)
      }
    }
    row2.addView(
      makeActionButton(
        label = "Save to Downloads",
        bgHex = "#1A2130",
        strokeHex = "#34425E",
        textHex = "#F3F6FC",
        marginEndDp = 8,
      ) { handleSaveToDownloads() },
    )
    row2.addView(
      makeActionButton(
        label = "Open ManaDrain",
        bgHex = "#131822",
        strokeHex = "#34425E",
        textHex = "#A3B1C6",
        marginEndDp = 0,
      ) { handleOpenMainApp() },
    )
    root.addView(row2)

    // Scrollable Monospace Log Box
    val scrollView = ScrollView(this).apply {
      background = roundedRect("#070A10", "#242E42", dp(10))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        0,
        1f,
      )
    }

    logTextView = TextView(this).apply {
      text = "Loading crash & diagnostics logs..."
      setTextColor(Color.parseColor("#DCE4F0"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      typeface = Typeface.MONOSPACE
      setTextIsSelectable(true)
      setPadding(dp(12), dp(12), dp(12), dp(12))
    }
    scrollView.addView(logTextView)
    root.addView(scrollView)

    setContentView(root)
    loadDiagnosticsAsync()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    loadDiagnosticsAsync()
  }

  override fun onDestroy() {
    super.onDestroy()
    bgExecutor.shutdownNow()
  }

  private fun loadDiagnosticsAsync() {
    val freshCrash = intent?.getStringExtra(EXTRA_FRESH_CRASH)?.trim().orEmpty()
    bgExecutor.execute {
      val report = buildStandaloneReport(freshCrash)
      fullReportText = report
      runOnUiThread {
        if (!isFinishing && !isDestroyed) {
          logTextView.text = report
        }
      }
    }
  }

  private fun buildStandaloneReport(freshCrashExtra: String): String {
    val cleanFreshCrash = TombstoneProtoDecoder.sanitizeControlChars(freshCrashExtra)
    val (appVersion, versionCode) = ManadrainDiagnosticsModule.readAppVersionInfo(this)
    val clearedAtMs = ManadrainDiagnosticsModule.readClearedAtMs(this)
    val nativeCrashLog = ManadrainDiagnosticsModule.readNativeCrashLog(this)
    val (exitReasonsText, hasCrashExit) = ManadrainDiagnosticsModule.collectExitReasons(
      this,
      clearedAtMs,
    )
    val jsLog = ManadrainDiagnosticsModule.readJsDiagnosticsLog(this, maxBytes = 24 * 1024)

    val hasNativeCrash = nativeCrashLog.isNotBlank() || cleanFreshCrash.isNotBlank()

    val assembled = buildString {
      append("=== MANADRAIN CRASH RECOVERY REPORT ===\n")
      append("Generated: ").append(ManadrainDiagnosticsModule.formatUtcIso(System.currentTimeMillis())).append('\n')
      append("App Version: ").append(appVersion).append(" (build ").append(versionCode).append(")\n")
      append("Device: ").append(Build.MANUFACTURER ?: "unknown").append(' ')
        .append(Build.MODEL ?: "unknown")
        .append(" | Android ").append(Build.VERSION.RELEASE ?: "unknown")
        .append(" (API ").append(Build.VERSION.SDK_INT).append(")\n")
      append("ABI: ").append(Build.SUPPORTED_ABIS?.firstOrNull() ?: "unknown").append('\n')
      append("Crash Detected: ")
        .append(if (hasNativeCrash || hasCrashExit) "YES" else "CHECK LOGS BELOW")
        .append('\n')

      if (cleanFreshCrash.isNotBlank() && !nativeCrashLog.contains(cleanFreshCrash.take(120))) {
        append("\n=== LATEST CRASH (JUST CAPTURED) ===\n")
        append(cleanFreshCrash).append('\n')
      }

      append("\n=== NATIVE CRASH LOG ===\n")
      append(nativeCrashLog.ifBlank { "(No native JVM crashes recorded)" }).append('\n')

      append("\n=== ANDROID PROCESS EXIT REASONS (API 30+) ===\n")
      append(exitReasonsText).append('\n')

      append("\n=== JS ERRORS & BREADCRUMBS ===\n")
      append(jsLog.ifBlank { "(No JS logs recorded yet)" }).append('\n')
    }
    return TombstoneProtoDecoder.sanitizeControlChars(assembled)
  }

  private fun getBinderSafeReportText(): String {
    val text = TombstoneProtoDecoder.sanitizeControlChars(
      fullReportText.ifBlank { logTextView.text?.toString().orEmpty() },
    )
    val bytes = text.toByteArray(StandardCharsets.UTF_8)
    if (bytes.size <= MAX_BINDER_SHARE_BYTES) {
      return text
    }
    val head = String(bytes, 0, MAX_BINDER_SHARE_BYTES - 96, StandardCharsets.UTF_8)
    return "$head\n\n[Truncated for Android Share/Clipboard limit — tap Save to Downloads for full file]"
  }

  private fun handleCopyLog() {
    try {
      val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      if (clipboard == null) {
        showFeedback("Clipboard unavailable — use Share or Save to Downloads.", isError = true)
        return
      }
      clipboard.setPrimaryClip(
        ClipData.newPlainText("ManaDrain Crash Log", getBinderSafeReportText()),
      )
      showFeedback("Copied crash log to clipboard!", isError = false)
      Toast.makeText(this, "Crash log copied", Toast.LENGTH_SHORT).show()
    } catch (err: Throwable) {
      showFeedback("Copy failed: ${err.message}", isError = true)
    }
  }

  private fun handleShareLog() {
    try {
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_SUBJECT, "ManaDrain Crash & Diagnostics Log")
        putExtra(Intent.EXTRA_TEXT, getBinderSafeReportText())
      }
      startActivity(Intent.createChooser(sendIntent, "Share ManaDrain Crash Log"))
    } catch (err: Throwable) {
      showFeedback("Share failed: ${err.message}", isError = true)
    }
  }

  private fun handleSaveToDownloads() {
    val content = fullReportText.ifBlank { logTextView.text?.toString().orEmpty() }
    bgExecutor.execute {
      try {
        val savedPath = ManadrainDiagnosticsModule.saveTextToDownloads(
          this,
          content,
          filePrefix = "crash-report",
        )
        runOnUiThread {
          if (!isFinishing && !isDestroyed) {
            showFeedback("Saved to $savedPath", isError = false)
            Toast.makeText(this, "Saved to $savedPath", Toast.LENGTH_LONG).show()
          }
        }
      } catch (err: Throwable) {
        runOnUiThread {
          if (!isFinishing && !isDestroyed) {
            showFeedback("Save failed: ${err.message}", isError = true)
          }
        }
      }
    }
  }

  private fun handleOpenMainApp() {
    try {
      val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
      if (launchIntent != null) {
        launchIntent.addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK,
        )
        startActivity(launchIntent)
        finish()
      } else {
        showFeedback("Unable to locate main ManaDrain activity.", isError = true)
      }
    } catch (err: Throwable) {
      showFeedback("Could not open ManaDrain: ${err.message}", isError = true)
    }
  }

  private fun showFeedback(message: String, isError: Boolean) {
    feedbackTextView.text = message
    feedbackTextView.visibility = View.VISIBLE
    if (isError) {
      feedbackTextView.setTextColor(Color.parseColor("#FCA5A5"))
      feedbackTextView.background = roundedRect("#2A1215", "#EF4444", dp(8))
    } else {
      feedbackTextView.setTextColor(Color.parseColor("#86EFAC"))
      feedbackTextView.background = roundedRect("#132A22", "#22C55E", dp(8))
    }
  }

  private fun makeActionButton(
    label: String,
    bgHex: String,
    strokeHex: String,
    textHex: String,
    marginEndDp: Int,
    onClick: () -> Unit,
  ): Button {
    return Button(this).apply {
      text = label
      isAllCaps = false
      setTextColor(Color.parseColor(textHex))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      setTypeface(Typeface.DEFAULT_BOLD)
      gravity = Gravity.CENTER
      background = roundedRect(bgHex, strokeHex, dp(10))
      minimumHeight = dp(42)
      minHeight = dp(42)
      setPadding(dp(10), dp(8), dp(10), dp(8))
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
        if (marginEndDp > 0) {
          marginEnd = dp(marginEndDp)
        }
      }
      setOnClickListener { onClick() }
    }
  }

  private fun roundedRect(bgHex: String, strokeHex: String, radiusPx: Int): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = radiusPx.toFloat()
      setColor(Color.parseColor(bgHex))
      setStroke(dp(1), Color.parseColor(strokeHex))
    }
  }

  private fun dp(value: Int): Int {
    return TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics,
    ).toInt()
  }
}
