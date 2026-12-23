package com.manadrain.ocr

import android.net.Uri
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.zip.GZIPInputStream

/**
 * Native streaming SHA-256 verifier + GZIP decompressor for ManaDrain's daily
 * SQLite catalog snapshot (~30 MB `.sqlite.gz` -> ~127 MB `.db`).
 *
 * Streams exclusively in 64 KB native buffers on a single background executor
 * thread so the React Native JS heap never allocates the full database in RAM
 * (avoiding Hermes OOM crashes on mobile devices).
 */
class ManadrainCatalogIoModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  companion object {
    const val MODULE_NAME = "ManadrainCatalogIo"
    private const val CHUNK_SIZE = 64 * 1024
    private val HEX_CHARS = "0123456789abcdef".toCharArray()
  }

  private val executor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "ManadrainCatalogIo").apply {
      isDaemon = true
    }
  }

  override fun getName(): String = MODULE_NAME

  override fun invalidate() {
    super.invalidate()
    executor.shutdownNow()
  }

  private fun normalizePath(rawPath: String): String {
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

  private fun bytesToHex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xFF
      chars[i * 2] = HEX_CHARS[v ushr 4]
      chars[i * 2 + 1] = HEX_CHARS[v and 0x0F]
    }
    return String(chars)
  }

  private fun atomicMove(tempFile: File, destFile: File) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        Files.move(
          tempFile.toPath(),
          destFile.toPath(),
          StandardCopyOption.REPLACE_EXISTING,
          StandardCopyOption.ATOMIC_MOVE,
        )
        return
      } catch (_: AtomicMoveNotSupportedException) {
        Files.move(
          tempFile.toPath(),
          destFile.toPath(),
          StandardCopyOption.REPLACE_EXISTING,
        )
        return
      }
    }

    if (destFile.exists() && !destFile.delete()) {
      throw IOException("Failed to remove existing catalog file at ${destFile.absolutePath}")
    }
    if (!tempFile.renameTo(destFile)) {
      throw IOException("Failed to move temporary catalog to ${destFile.absolutePath}")
    }
  }

  @ReactMethod
  fun verifyAndGunzip(
    sourceGzPath: String,
    destDbPath: String,
    expectedGzSha256: String,
    expectedUncompressedSha256: String?,
    promise: Promise,
  ) {
    executor.execute {
      val srcPath = normalizePath(sourceGzPath)
      val dstPath = normalizePath(destDbPath)
      val sourceFile = File(srcPath)
      val destFile = File(dstPath)
      val tempFile = File("$dstPath.tmp")

      try {
        if (!sourceFile.exists() || !sourceFile.isFile) {
          promise.reject("ENOENT", "Compressed catalog file not found at $srcPath")
          return@execute
        }

        val parentDir = destFile.parentFile
        if (parentDir != null && !parentDir.exists() && !parentDir.mkdirs()) {
          promise.reject("EIO", "Failed to create catalog directory at ${parentDir.absolutePath}")
          return@execute
        }

        if (tempFile.exists()) {
          tempFile.delete()
        }

        val buffer = ByteArray(CHUNK_SIZE)

        // Pass 1: Stream sourceGzPath in 64 KB chunks to compute SHA-256
        val gzDigest = MessageDigest.getInstance("SHA-256")
        BufferedInputStream(FileInputStream(sourceFile), CHUNK_SIZE).use { input ->
          while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            gzDigest.update(buffer, 0, read)
          }
        }

        val actualGzSha256 = bytesToHex(gzDigest.digest())
        val normalizedExpectedGz = expectedGzSha256.trim().lowercase(Locale.US)
        if (normalizedExpectedGz.isNotEmpty() && actualGzSha256 != normalizedExpectedGz) {
          tempFile.delete()
          sourceFile.delete()
          promise.reject(
            "SHA256_MISMATCH",
            "Catalog SHA-256 mismatch: expected $normalizedExpectedGz, got $actualGzSha256",
          )
          return@execute
        }

        // Pass 2: Stream GZIPInputStream in 64 KB chunks into destDbPath.tmp while computing uncompressed SHA-256
        val dbDigest = MessageDigest.getInstance("SHA-256")
        var bytesWritten = 0L

        GZIPInputStream(BufferedInputStream(FileInputStream(sourceFile), CHUNK_SIZE), CHUNK_SIZE).use { gzipIn ->
          FileOutputStream(tempFile).use { fileOut ->
            while (true) {
              val read = gzipIn.read(buffer)
              if (read == -1) break
              fileOut.write(buffer, 0, read)
              dbDigest.update(buffer, 0, read)
              bytesWritten += read.toLong()
            }
            fileOut.flush()
            fileOut.fd.sync()
          }
        }

        val actualDbSha256 = bytesToHex(dbDigest.digest())
        val normalizedExpectedDb = expectedUncompressedSha256?.trim()?.lowercase(Locale.US)
        if (!normalizedExpectedDb.isNullOrEmpty() && actualDbSha256 != normalizedExpectedDb) {
          tempFile.delete()
          promise.reject(
            "SHA256_MISMATCH",
            "Decompressed catalog SHA-256 mismatch: expected $normalizedExpectedDb, got $actualDbSha256",
          )
          return@execute
        }

        atomicMove(tempFile, destFile)

        val result = Arguments.createMap().apply {
          putBoolean("ok", true)
          putDouble("bytesWritten", bytesWritten.toDouble())
          putString("gzSha256", actualGzSha256)
          putString("uncompressedSha256", actualDbSha256)
        }
        promise.resolve(result)
      } catch (err: Throwable) {
        try {
          if (tempFile.exists()) {
            tempFile.delete()
          }
        } catch (_: Throwable) {
          // Best-effort temp cleanup
        }
        promise.reject(
          "CATALOG_IO_ERROR",
          err.message ?: "Failed to verify and decompress catalog",
          err,
        )
      }
    }
  }

  @ReactMethod
  fun loadArtHashIndex(catalogPath: String, promise: Promise) {
    executor.execute {
      try {
        val count = ArtHashIndex.loadFromCatalogDb(catalogPath)
        promise.resolve(count)
      } catch (err: Throwable) {
        promise.reject(
          "ART_HASH_LOAD_ERROR",
          err.message ?: "Failed to load art-hash index",
          err,
        )
      }
    }
  }
}
