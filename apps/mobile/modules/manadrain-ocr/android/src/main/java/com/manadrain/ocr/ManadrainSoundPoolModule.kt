package com.manadrain.ocr

import android.media.AudioAttributes
import android.media.SoundPool
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Low-latency native sound-effects pool for ManaDrain's scanner audio cues.
 *
 * Uses Android's `SoundPool` with `USAGE_GAME` + `CONTENT_TYPE_SONIFICATION` so all
 * 6 short PCM `.wav` cues (~117 KB total) stay decoded in native AudioFlinger
 * shared memory instead of spinning up 9 Media3 `ExoPlayer` instances, tearing down
 * `AudioTrack`s between scans, churning `AudioFocus`, or calling deprecated
 * `AudioManager.setSpeakerphoneOn(true)`.
 */
class ManadrainSoundPoolModule(
  private val appContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(appContext) {

  companion object {
    const val MODULE_NAME = "ManadrainSoundPool"
    private const val TAG = "ManadrainSoundPool"
    private const val MAX_STREAMS = 6
    private const val PENDING_PLAY_MAX_AGE_MS = 500L
    private const val PRELOAD_WAIT_TIMEOUT_MS = 2_000L
    private const val HTTP_TIMEOUT_MS = 5_000
  }

  private data class PendingPlay(
    val volume: Float,
    val requestedAtMs: Long,
  )

  private val executor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainSoundPool").apply {
      isDaemon = true
    }
  }

  private val lock = Any()
  private var generation: Long = 0L
  private var soundPool: SoundPool? = null
  private var activeLatch: CountDownLatch? = null
  private val sourceUris = HashMap<String, String>()
  private val soundIdByCue = HashMap<String, Int>()
  private val cueBySoundId = HashMap<Int, String>()
  private val loadingCues = HashSet<String>()
  private val loadedSoundIds = HashSet<Int>()
  private val earlyLoadedStatus = HashMap<Int, Int>()
  private val pendingPlays = HashMap<String, PendingPlay>()

  override fun getName(): String = MODULE_NAME

  override fun invalidate() {
    super.invalidate()
    releasePoolInternal()
    executor.shutdownNow()
  }

  private fun drainLatch(latch: CountDownLatch?) {
    if (latch == null) return
    while (latch.count > 0L) {
      latch.countDown()
    }
  }

  private fun releasePoolInternal() {
    val oldPool: SoundPool?
    val oldLatch: CountDownLatch?
    synchronized(lock) {
      generation += 1L
      oldPool = soundPool
      soundPool = null
      oldLatch = activeLatch
      activeLatch = null
      soundIdByCue.clear()
      cueBySoundId.clear()
      loadingCues.clear()
      loadedSoundIds.clear()
      earlyLoadedStatus.clear()
      pendingPlays.clear()
    }
    drainLatch(oldLatch)
    try {
      oldPool?.release()
    } catch (_: Throwable) {
      // Best-effort cleanup
    }
  }

  private fun createSoundPool(): SoundPool {
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_GAME)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
    return SoundPool.Builder()
      .setMaxStreams(MAX_STREAMS)
      .setAudioAttributes(attrs)
      .build()
  }

  private fun normalizeFilePath(rawPath: String): String {
    var normalized = rawPath.trim()
    var strippedScheme = false

    while (normalized.startsWith("file:", ignoreCase = true)) {
      strippedScheme = true
      normalized = when {
        normalized.startsWith("file://localhost/", ignoreCase = true) ->
          normalized.substring("file://localhost".length)
        normalized.startsWith("file://", ignoreCase = true) ->
          normalized.substring("file://".length)
        else ->
          normalized.substring("file:".length)
      }
    }

    if (strippedScheme) {
      val queryIdx = normalized.indexOf('?')
      if (queryIdx >= 0) {
        normalized = normalized.substring(0, queryIdx)
      }
      normalized = Uri.decode(normalized)
      while (normalized.startsWith("//")) {
        normalized = normalized.substring(1)
      }
    }

    return normalized
  }

  private fun downloadToCache(cue: String, uriString: String): File? {
    val cacheDir = File(appContext.cacheDir, "manadrain-sfx")
    if (!cacheDir.exists() && !cacheDir.mkdirs()) {
      return null
    }
    val safeKey = cue.replace(Regex("[^a-zA-Z0-9._-]"), "_")
    val targetFile = File(cacheDir, "$safeKey.wav")
    val tempFile = File(cacheDir, "$safeKey.wav.tmp")

    var conn: HttpURLConnection? = null
    return try {
      conn = (URL(uriString).openConnection() as HttpURLConnection).apply {
        connectTimeout = HTTP_TIMEOUT_MS
        readTimeout = HTTP_TIMEOUT_MS
        instanceFollowRedirects = true
      }
      if (conn.responseCode !in 200..299) {
        return null
      }
      conn.inputStream.use { input ->
        FileOutputStream(tempFile).use { output ->
          input.copyTo(output, bufferSize = 16 * 1024)
          output.flush()
        }
      }
      if (targetFile.exists()) {
        targetFile.delete()
      }
      if (!tempFile.renameTo(targetFile)) {
        tempFile.copyTo(targetFile, overwrite = true)
        tempFile.delete()
      }
      targetFile
    } catch (err: Throwable) {
      Log.w(TAG, "Failed to cache dev audio cue '$cue' from $uriString: ${err.message}")
      try {
        if (tempFile.exists()) tempFile.delete()
      } catch (_: Throwable) {
        // Ignore
      }
      null
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
        // Ignore
      }
    }
  }

  private fun resolveRawResourceId(rawName: String): Int {
    val resources = appContext.resources
    val pkg = appContext.packageName
    var resId = resources.getIdentifier(rawName, "raw", pkg)
    if (resId == 0 && rawName.contains('.')) {
      val stripped = rawName.substringBeforeLast('.')
      if (stripped.isNotEmpty()) {
        resId = resources.getIdentifier(stripped, "raw", pkg)
      }
    }
    return resId
  }

  private fun loadCueIntoPool(pool: SoundPool, cue: String, uriString: String): Int {
    val trimmed = uriString.trim()
    if (trimmed.isEmpty()) {
      return 0
    }
    val lower = trimmed.lowercase(Locale.US)

    return try {
      when {
        lower.startsWith("http://") || lower.startsWith("https://") -> {
          val cached = downloadToCache(cue, trimmed) ?: return 0
          pool.load(cached.absolutePath, 1)
        }
        lower.startsWith("file:") || trimmed.startsWith("/") -> {
          val filePath = normalizeFilePath(trimmed)
          val file = File(filePath)
          if (file.isFile) pool.load(file.absolutePath, 1) else 0
        }
        lower.startsWith("android.resource://") || lower.startsWith("content://") -> {
          appContext.contentResolver
            .openAssetFileDescriptor(Uri.parse(trimmed), "r")
            ?.use { afd -> pool.load(afd, 1) }
            ?: 0
        }
        lower.startsWith("asset:") -> {
          val withoutScheme = when {
            lower.startsWith("asset://") -> trimmed.substring("asset://".length)
            lower.startsWith("asset:/") -> trimmed.substring("asset:/".length)
            else -> trimmed.substring("asset:".length)
          }
          val stripped = withoutScheme.trimStart('/').substringBefore('?')
          if (stripped.isEmpty()) {
            0
          } else {
            appContext.assets.openFd(stripped).use { afd ->
              pool.load(afd, 1)
            }
          }
        }
        else -> {
          val resId = resolveRawResourceId(trimmed)
          if (resId != 0) {
            pool.load(appContext, resId, 1)
          } else {
            val file = File(trimmed)
            if (file.isFile) {
              pool.load(file.absolutePath, 1)
            } else {
              try {
                appContext.assets.openFd(trimmed).use { afd ->
                  pool.load(afd, 1)
                }
              } catch (_: Throwable) {
                0
              }
            }
          }
        }
      }
    } catch (err: Throwable) {
      Log.w(TAG, "Failed to load audio cue '$cue' ($trimmed): ${err.message}")
      0
    }
  }

  private fun startPreloadInternal(
    entries: Map<String, String>,
    promise: Promise?,
  ) {
    if (entries.isEmpty() || executor.isShutdown) {
      releasePoolInternal()
      synchronized(lock) {
        sourceUris.clear()
      }
      promise?.resolve(0)
      return
    }

    val newPool = createSoundPool()
    val myGeneration: Long
    val oldPool: SoundPool?
    val oldLatch: CountDownLatch?
    val latch = CountDownLatch(entries.size)

    synchronized(lock) {
      generation += 1L
      myGeneration = generation
      oldPool = soundPool
      soundPool = newPool
      oldLatch = activeLatch
      activeLatch = latch
      sourceUris.clear()
      sourceUris.putAll(entries)
      soundIdByCue.clear()
      cueBySoundId.clear()
      loadingCues.clear()
      loadingCues.addAll(entries.keys)
      loadedSoundIds.clear()
      earlyLoadedStatus.clear()
      pendingPlays.clear()
    }

    drainLatch(oldLatch)
    try {
      oldPool?.release()
    } catch (_: Throwable) {
      // Ignore cleanup error on superseded pool
    }

    fun handleLoadCompletionLocked(cue: String, sampleId: Int, status: Int): PendingPlay? {
      loadingCues.remove(cue)
      val pending = pendingPlays.remove(cue)
      return if (status == 0) {
        loadedSoundIds.add(sampleId)
        pending
      } else {
        Log.w(TAG, "SoundPool decode failed for cue '$cue' (sampleId=$sampleId, status=$status)")
        null
      }
    }

    newPool.setOnLoadCompleteListener { pool, sampleId, status ->
      var deferredPlay: PendingPlay? = null
      var shouldCountDown = false
      synchronized(lock) {
        if (generation != myGeneration || soundPool !== pool) {
          return@setOnLoadCompleteListener
        }
        val cue = cueBySoundId[sampleId]
        if (cue == null) {
          // Callback beat pool.load() return; defer until soundIdByCue is recorded
          earlyLoadedStatus[sampleId] = status
          return@setOnLoadCompleteListener
        }
        deferredPlay = handleLoadCompletionLocked(cue, sampleId, status)
        shouldCountDown = true
      }
      if (shouldCountDown) {
        latch.countDown()
      }
      val playReq = deferredPlay
      if (playReq != null && SystemClock.elapsedRealtime() - playReq.requestedAtMs <= PENDING_PLAY_MAX_AGE_MS) {
        try {
          pool.play(sampleId, playReq.volume, playReq.volume, 1, 0, 1.0f)
        } catch (_: Throwable) {
          // Non-fatal
        }
      }
    }

    try {
      executor.execute {
        try {
          for ((cue, uri) in entries) {
            val stillCurrent = synchronized(lock) {
              generation == myGeneration && soundPool === newPool
            }
            if (!stillCurrent) {
              promise?.resolve(0)
              return@execute
            }

            val sampleId = loadCueIntoPool(newPool, cue, uri)
            var deferredPlay: PendingPlay? = null
            var shouldCountDown = false

            synchronized(lock) {
              if (generation != myGeneration || soundPool !== newPool) {
                promise?.resolve(0)
                return@execute
              }
              if (sampleId <= 0) {
                loadingCues.remove(cue)
                pendingPlays.remove(cue)
                shouldCountDown = true
              } else {
                soundIdByCue[cue] = sampleId
                cueBySoundId[sampleId] = cue
                val earlyStatus = earlyLoadedStatus.remove(sampleId)
                if (earlyStatus != null) {
                  deferredPlay = handleLoadCompletionLocked(cue, sampleId, earlyStatus)
                  shouldCountDown = true
                }
              }
            }

            if (shouldCountDown) {
              latch.countDown()
            }
            val playReq = deferredPlay
            if (playReq != null && SystemClock.elapsedRealtime() - playReq.requestedAtMs <= PENDING_PLAY_MAX_AGE_MS) {
              try {
                newPool.play(sampleId, playReq.volume, playReq.volume, 1, 0, 1.0f)
              } catch (_: Throwable) {
                // Non-fatal
              }
            }
          }

          try {
            latch.await(PRELOAD_WAIT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
          }

          val loadedCount = synchronized(lock) {
            if (activeLatch === latch) {
              activeLatch = null
            }
            if (generation == myGeneration && soundPool === newPool) {
              loadedSoundIds.size
            } else {
              0
            }
          }
          promise?.resolve(loadedCount)
        } catch (err: Throwable) {
          Log.w(TAG, "SoundPool preload failed: ${err.message}")
          promise?.reject("SOUNDPOOL_PRELOAD_ERROR", err.message ?: "SoundPool preload failed", err)
        }
      }
    } catch (_: Throwable) {
      promise?.resolve(0)
    }
  }

  @ReactMethod
  fun preload(sources: ReadableMap, promise: Promise) {
    val entries = LinkedHashMap<String, String>()
    val iter = sources.keySetIterator()
    while (iter.hasNextKey()) {
      val cue = iter.nextKey()
      if (sources.getType(cue) == ReadableType.String) {
        val uri = sources.getString(cue)?.trim()
        if (!uri.isNullOrEmpty()) {
          entries[cue] = uri
        }
      }
    }
    startPreloadInternal(entries, promise)
  }

  @ReactMethod
  fun play(cue: String, volume: Double, promise: Promise) {
    val clampedVol = volume.toFloat().coerceIn(0f, 1f)
    val poolToUse: SoundPool?
    val sampleIdToPlay: Int
    var queuedWhileLoading = false
    var shouldTriggerRecovery = false
    var recoveryEntries: Map<String, String>? = null

    synchronized(lock) {
      poolToUse = soundPool
      val sampleId = soundIdByCue[cue]
      if (poolToUse != null && sampleId != null && loadedSoundIds.contains(sampleId)) {
        sampleIdToPlay = sampleId
      } else if (poolToUse != null && loadingCues.contains(cue)) {
        pendingPlays[cue] = PendingPlay(clampedVol, SystemClock.elapsedRealtime())
        sampleIdToPlay = 0
        queuedWhileLoading = true
      } else {
        sampleIdToPlay = 0
      }
    }

    if (queuedWhileLoading) {
      promise.resolve(true)
      return
    }

    if (poolToUse == null || sampleIdToPlay <= 0) {
      promise.resolve(false)
      return
    }

    val streamId = try {
      poolToUse.play(sampleIdToPlay, clampedVol, clampedVol, 1, 0, 1.0f)
    } catch (err: Throwable) {
      Log.w(TAG, "SoundPool.play('$cue') threw: ${err.message}")
      0
    }

    if (streamId > 0) {
      promise.resolve(true)
      return
    }

    // streamId == 0 on a previously loaded sample usually indicates an audioserver
    // restart or released track. Rebuild the pool asynchronously for upcoming scans
    // and return false so JS immediately falls back for this single cue.
    Log.w(TAG, "SoundPool.play('$cue') returned 0; rebuilding pool asynchronously")
    synchronized(lock) {
      if (soundPool === poolToUse && sourceUris.isNotEmpty()) {
        shouldTriggerRecovery = true
        recoveryEntries = HashMap(sourceUris)
      }
    }
    val entries = recoveryEntries
    if (shouldTriggerRecovery && entries != null) {
      startPreloadInternal(entries, promise = null)
    }
    promise.resolve(false)
  }

  @ReactMethod
  fun dispose() {
    releasePoolInternal()
    synchronized(lock) {
      sourceUris.clear()
    }
  }
}
