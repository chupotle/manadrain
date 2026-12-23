package com.manadrain.ocr

import java.nio.charset.StandardCharsets

/**
 * Zero-dependency pure-Kotlin decoder for Android 11+ (API 30+) binary
 * `ApplicationExitInfo` Tombstone Protobuf payloads (`REASON_CRASH_NATIVE`).
 *
 * Schema reference: AOSP `system/core/debuggerd/proto/tombstone.proto` (proto3):
 * - Tombstone:
 *   - `arch = 1` (enum Architecture)
 *   - `build_fingerprint = 2` (string)
 *   - `revision = 3` (string)
 *   - `timestamp = 4` (string)
 *   - `pid = 5` (uint32)
 *   - `tid = 6` (uint32)
 *   - `command_line = 9` (repeated string)
 *   - `signal_info = 10` (message Signal)
 *   - `abort_message = 14` (string)
 *   - `causes = 15` (repeated message Cause)
 *   - `threads = 16` (map<uint32, Thread> -> repeated map entry: key=1, value=2)
 *   - `crash_details = 21` (repeated message CrashDetail: name=1, data=2)
 *   - `page_size = 22` (uint32)
 *   - `has_been_16kb_mode = 23` (bool)
 * - Signal:
 *   - `number = 1` (int32), `name = 2` (string), `code = 3` (int32),
 *     `code_name = 4` (string), `has_fault_address = 8` (bool), `fault_address = 9` (uint64)
 * - Cause:
 *   - `human_readable = 1` (string)
 * - Thread:
 *   - `id = 1` (int32), `name = 2` (string), `current_backtrace = 4` (repeated BacktraceFrame),
 *     `backtrace_note = 7` (repeated string)
 * - BacktraceFrame:
 *   - `rel_pc = 1` (uint64), `pc = 2` (uint64), `sp = 3` (uint64),
 *     `function_name = 4` (string), `function_offset = 5` (uint64),
 *     `file_name = 6` (string), `build_id = 8` (string)
 */
object TombstoneProtoDecoder {
  private const val WIRE_VARINT = 0
  private const val WIRE_64BIT = 1
  private const val WIRE_LENGTH_DELIMITED = 2
  private const val WIRE_START_GROUP = 3
  private const val WIRE_END_GROUP = 4
  private const val WIRE_32BIT = 5

  private const val DEFAULT_MAX_FRAMES = 25
  private const val MAX_FALLBACK_CHARS = 2048

  private data class SignalInfo(
    var number: Int = 0,
    var name: String = "",
    var code: Int = 0,
    var codeName: String = "",
    var hasFaultAddress: Boolean = false,
    var faultAddress: Long = 0L,
  )

  private data class BacktraceFrame(
    var relPc: Long = 0L,
    var pc: Long = 0L,
    var functionName: String = "",
    var functionOffset: Long = 0L,
    var fileName: String = "",
    var buildId: String = "",
  )

  private data class ThreadSlice(
    val key: Int,
    val start: Int,
    val end: Int,
  )

  private data class DecodedThread(
    var id: Int = 0,
    var name: String = "",
    val backtraceNotes: MutableList<String> = mutableListOf(),
    val frames: MutableList<BacktraceFrame> = mutableListOf(),
  )

  /**
   * Strips NUL (`\u0000`) and non-whitespace ASCII control bytes (`0x00..0x08`,
   * `0x0B`, `0x0C`, `0x0E..0x1F`, `0x7F`) while preserving `\t`, `\n`, `\r`,
   * and valid Unicode text so Android Clipboard / Share payloads can never be
   * silently truncated by binary bytes.
   */
  fun sanitizeControlChars(input: String): String {
    if (input.isEmpty()) return input
    var needsClean = false
    for (i in input.indices) {
      val c = input[i].code
      if (isUnsafeControlCode(c)) {
        needsClean = true
        break
      }
    }
    if (!needsClean) return input

    val sb = StringBuilder(input.length)
    for (i in input.indices) {
      val ch = input[i]
      if (!isUnsafeControlCode(ch.code)) {
        sb.append(ch)
      }
    }
    return sb.toString()
  }

  private fun isUnsafeControlCode(code: Int): Boolean {
    return (code in 0x00..0x08) ||
      code == 0x0B ||
      code == 0x0C ||
      (code in 0x0E..0x1F) ||
      code == 0x7F
  }

  /**
   * Decodes a binary Android Tombstone protobuf byte array into a concise,
   * human-readable crash summary containing Signal, Abort Message, Causes,
   * crashing thread info, and top [maxFrames] backtrace frames.
   *
   * Never returns raw binary or NUL bytes.
   */
  fun decode(bytes: ByteArray, maxFrames: Int = DEFAULT_MAX_FRAMES): String {
    if (bytes.isEmpty()) {
      return "(Empty native crash trace)"
    }

    // If the trace is already plain UTF-8 text (e.g. older/OEM text tombstone), sanitize & return
    if (looksLikePlainText(bytes)) {
      val capped = if (bytes.size > 8 * 1024) {
        String(bytes, 0, 8 * 1024, StandardCharsets.UTF_8) + "\n[Text trace truncated at 8192 bytes]"
      } else {
        String(bytes, StandardCharsets.UTF_8)
      }
      return sanitizeControlChars(capped).trim()
    }

    val decoded = try {
      decodeProto(bytes, maxFrames.coerceIn(1, 64))
    } catch (_: Throwable) {
      null
    }

    if (!decoded.isNullOrBlank()) {
      return sanitizeControlChars(decoded).trim()
    }

    // Safe fallback: extract printable ASCII strings so we never emit raw binary/NUL bytes
    return extractPrintableFallback(bytes)
  }

  private fun looksLikePlainText(bytes: ByteArray): Boolean {
    val sampleLen = minOf(bytes.size, 512)
    var printable = 0
    for (i in 0 until sampleLen) {
      val b = bytes[i].toInt() and 0xFF
      if (b == 0) return false
      if (b in 0x20..0x7E || b == 0x09 || b == 0x0A || b == 0x0D) {
        printable += 1
      }
    }
    return sampleLen > 0 && (printable * 100 / sampleLen) >= 95
  }

  private fun decodeProto(bytes: ByteArray, maxFrames: Int): String? {
    val reader = ProtoReader(bytes, 0, bytes.size)

    var arch = -1
    var buildFingerprint = ""
    var revision = ""
    var timestamp = ""
    var pid = 0
    var tid = 0
    val commandLine = mutableListOf<String>()
    var signalInfo: SignalInfo? = null
    var abortMessage = ""
    val causes = mutableListOf<String>()
    val crashDetails = mutableListOf<Pair<String, String>>()
    val threadSlices = mutableListOf<ThreadSlice>()
    var pageSize = 0
    var hasBeen16kbMode = false
    var parsedAnyKnownField = false

    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()

      when {
        fieldNumber == 1 && wireType == WIRE_VARINT -> {
          arch = (reader.readVarint() ?: break).toInt()
          parsedAnyKnownField = true
        }
        fieldNumber == 2 && wireType == WIRE_LENGTH_DELIMITED -> {
          buildFingerprint = reader.readString() ?: break
          parsedAnyKnownField = true
        }
        fieldNumber == 3 && wireType == WIRE_LENGTH_DELIMITED -> {
          revision = reader.readString() ?: break
          parsedAnyKnownField = true
        }
        fieldNumber == 4 && wireType == WIRE_LENGTH_DELIMITED -> {
          timestamp = reader.readString() ?: break
          parsedAnyKnownField = true
        }
        fieldNumber == 5 && wireType == WIRE_VARINT -> {
          pid = (reader.readVarint() ?: break).toInt()
          parsedAnyKnownField = true
        }
        fieldNumber == 6 && wireType == WIRE_VARINT -> {
          tid = (reader.readVarint() ?: break).toInt()
          parsedAnyKnownField = true
        }
        fieldNumber == 9 && wireType == WIRE_LENGTH_DELIMITED -> {
          val arg = reader.readString() ?: break
          if (arg.isNotBlank() && commandLine.size < 8) {
            commandLine.add(arg)
          }
          parsedAnyKnownField = true
        }
        fieldNumber == 10 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          signalInfo = parseSignal(bytes, slice.first, slice.second)
          parsedAnyKnownField = true
        }
        fieldNumber == 14 && wireType == WIRE_LENGTH_DELIMITED -> {
          abortMessage = reader.readString() ?: break
          parsedAnyKnownField = true
        }
        fieldNumber == 15 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          val causeText = parseCause(bytes, slice.first, slice.second)
          if (causeText.isNotBlank() && causes.size < 8) {
            causes.add(causeText)
          }
          parsedAnyKnownField = true
        }
        fieldNumber == 16 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          val entry = parseThreadMapEntry(bytes, slice.first, slice.second)
          if (entry != null) {
            threadSlices.add(entry)
          }
          parsedAnyKnownField = true
        }
        fieldNumber == 21 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          val detail = parseCrashDetail(bytes, slice.first, slice.second)
          if (detail != null && crashDetails.size < 6) {
            crashDetails.add(detail)
          }
          parsedAnyKnownField = true
        }
        fieldNumber == 22 && wireType == WIRE_VARINT -> {
          pageSize = (reader.readVarint() ?: break).toInt()
          parsedAnyKnownField = true
        }
        fieldNumber == 23 && wireType == WIRE_VARINT -> {
          hasBeen16kbMode = (reader.readVarint() ?: break) != 0L
          parsedAnyKnownField = true
        }
        else -> {
          if (!reader.skipField(wireType)) break
        }
      }
    }

    if (!parsedAnyKnownField) {
      return null
    }

    // Locate and decode the crashing thread (key == tid, else fallback to first thread)
    val crashingThreadSlice = threadSlices.firstOrNull { tid != 0 && it.key == tid }
      ?: threadSlices.firstOrNull()
    val crashingThread = crashingThreadSlice?.let {
      parseThread(bytes, it.start, it.end)
    }

    val sb = StringBuilder()

    // 1. Signal
    if (signalInfo != null && (signalInfo.number != 0 || signalInfo.name.isNotBlank())) {
      sb.append("Signal: ")
      if (signalInfo.name.isNotBlank()) {
        sb.append(signalInfo.name).append(" (").append(signalInfo.number).append(')')
      } else {
        sb.append(signalInfo.number)
      }
      if (signalInfo.codeName.isNotBlank() || signalInfo.code != 0) {
        sb.append(", code ").append(signalInfo.code)
        if (signalInfo.codeName.isNotBlank()) {
          sb.append(" (").append(signalInfo.codeName).append(')')
        }
      }
      if (signalInfo.hasFaultAddress || signalInfo.faultAddress != 0L) {
        sb.append(", fault addr 0x").append(java.lang.Long.toHexString(signalInfo.faultAddress))
      }
      sb.append('\n')
    }

    // 2. Abort message (critical for SIGABRT / JNI / fbjni / std::terminate)
    if (abortMessage.isNotBlank()) {
      sb.append("Abort Message: '").append(abortMessage.trim()).append("'\n")
    }

    // 3. Causes
    for (cause in causes) {
      sb.append("Cause: ").append(cause.trim()).append('\n')
    }

    // 4. Crash details (if printable)
    for ((detailName, detailData) in crashDetails) {
      sb.append("Crash Detail [").append(detailName).append("]: ").append(detailData).append('\n')
    }

    // 5. Process & device metadata
    val metaParts = mutableListOf<String>()
    if (pid != 0) metaParts.add("pid=$pid")
    if (tid != 0) metaParts.add("tid=$tid")
    if (crashingThread != null && crashingThread.name.isNotBlank()) {
      metaParts.add("thread=${crashingThread.name}")
    }
    if (arch >= 0) metaParts.add("arch=${archName(arch)}")
    if (pageSize > 0) metaParts.add("page_size=$pageSize")
    if (hasBeen16kbMode) metaParts.add("16kb_mode=true")
    if (metaParts.isNotEmpty()) {
      sb.append("Process: ").append(metaParts.joinToString(" | ")).append('\n')
    }
    if (commandLine.isNotEmpty()) {
      sb.append("Cmdline: ").append(commandLine.joinToString(" ")).append('\n')
    }
    if (buildFingerprint.isNotBlank()) {
      sb.append("Build: ").append(buildFingerprint)
      if (revision.isNotBlank()) {
        sb.append(" (rev ").append(revision).append(')')
      }
      sb.append('\n')
    }
    if (timestamp.isNotBlank()) {
      sb.append("Timestamp: ").append(timestamp).append('\n')
    }

    // 6. Crashing thread backtrace (top N frames)
    if (crashingThread != null) {
      val threadId = if (crashingThread.id != 0) crashingThread.id else tid
      val threadLabel = if (crashingThread.name.isNotBlank()) {
        "tid=$threadId, name='${crashingThread.name}'"
      } else {
        "tid=$threadId"
      }
      sb.append("Backtrace (").append(threadLabel).append("):\n")
      for (note in crashingThread.backtraceNotes) {
        sb.append("  note: ").append(note).append('\n')
      }
      if (crashingThread.frames.isEmpty()) {
        sb.append("  (No backtrace frames recorded)\n")
      } else {
        val shownCount = minOf(crashingThread.frames.size, maxFrames)
        for (i in 0 until shownCount) {
          val frame = crashingThread.frames[i]
          val idx = i.toString().padStart(2, '0')
          val pcValue = if (frame.relPc != 0L) frame.relPc else frame.pc
          val pcHex = java.lang.Long.toHexString(pcValue).padStart(16, '0')
          val file = frame.fileName.ifBlank { "<unknown>" }
          sb.append("  #").append(idx).append(" pc 0x").append(pcHex).append("  ").append(file)
          if (frame.functionName.isNotBlank()) {
            sb.append(" (").append(frame.functionName)
            if (frame.functionOffset != 0L) {
              sb.append("+0x").append(java.lang.Long.toHexString(frame.functionOffset))
            }
            sb.append(')')
          }
          if (frame.buildId.isNotBlank()) {
            sb.append(" (BuildId: ").append(frame.buildId).append(')')
          }
          sb.append('\n')
        }
        val remaining = crashingThread.frames.size - shownCount
        if (remaining > 0) {
          sb.append("  ... (+").append(remaining).append(" more frames)\n")
        }
      }
    }

    return sb.toString().ifBlank { null }
  }

  private fun parseSignal(bytes: ByteArray, start: Int, end: Int): SignalInfo {
    val reader = ProtoReader(bytes, start, end)
    val info = SignalInfo()
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      when {
        fieldNumber == 1 && wireType == WIRE_VARINT -> info.number = (reader.readVarint() ?: break).toInt()
        fieldNumber == 2 && wireType == WIRE_LENGTH_DELIMITED -> info.name = reader.readString() ?: break
        fieldNumber == 3 && wireType == WIRE_VARINT -> info.code = (reader.readVarint() ?: break).toInt()
        fieldNumber == 4 && wireType == WIRE_LENGTH_DELIMITED -> info.codeName = reader.readString() ?: break
        fieldNumber == 8 && wireType == WIRE_VARINT -> info.hasFaultAddress = (reader.readVarint() ?: break) != 0L
        fieldNumber == 9 && wireType == WIRE_VARINT -> info.faultAddress = reader.readVarint() ?: break
        else -> if (!reader.skipField(wireType)) break
      }
    }
    return info
  }

  private fun parseCause(bytes: ByteArray, start: Int, end: Int): String {
    val reader = ProtoReader(bytes, start, end)
    var humanReadable = ""
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      if (fieldNumber == 1 && wireType == WIRE_LENGTH_DELIMITED) {
        humanReadable = reader.readString() ?: break
      } else {
        if (!reader.skipField(wireType)) break
      }
    }
    return humanReadable
  }

  private fun parseCrashDetail(bytes: ByteArray, start: Int, end: Int): Pair<String, String>? {
    val reader = ProtoReader(bytes, start, end)
    var name = ""
    var data = ""
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      when {
        fieldNumber == 1 && wireType == WIRE_LENGTH_DELIMITED -> name = reader.readString() ?: break
        fieldNumber == 2 && wireType == WIRE_LENGTH_DELIMITED -> {
          val raw = reader.readString() ?: break
          data = if (raw.length > 256) raw.substring(0, 256) + "..." else raw
        }
        else -> if (!reader.skipField(wireType)) break
      }
    }
    if (name.isBlank() && data.isBlank()) return null
    return Pair(name.ifBlank { "detail" }, data)
  }

  private fun parseThreadMapEntry(bytes: ByteArray, start: Int, end: Int): ThreadSlice? {
    val reader = ProtoReader(bytes, start, end)
    var key = 0
    var valueStart = -1
    var valueEnd = -1
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      when {
        fieldNumber == 1 && wireType == WIRE_VARINT -> key = (reader.readVarint() ?: break).toInt()
        fieldNumber == 2 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          valueStart = slice.first
          valueEnd = slice.second
        }
        else -> if (!reader.skipField(wireType)) break
      }
    }
    if (valueStart < 0 || valueEnd < valueStart) return null
    return ThreadSlice(key, valueStart, valueEnd)
  }

  private fun parseThread(bytes: ByteArray, start: Int, end: Int): DecodedThread {
    val reader = ProtoReader(bytes, start, end)
    val thread = DecodedThread()
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      when {
        fieldNumber == 1 && wireType == WIRE_VARINT -> thread.id = (reader.readVarint() ?: break).toInt()
        fieldNumber == 2 && wireType == WIRE_LENGTH_DELIMITED -> thread.name = reader.readString() ?: break
        fieldNumber == 4 && wireType == WIRE_LENGTH_DELIMITED -> {
          val slice = reader.readSlice() ?: break
          thread.frames.add(parseBacktraceFrame(bytes, slice.first, slice.second))
        }
        fieldNumber == 7 && wireType == WIRE_LENGTH_DELIMITED -> {
          val note = reader.readString() ?: break
          if (note.isNotBlank() && thread.backtraceNotes.size < 4) {
            thread.backtraceNotes.add(note)
          }
        }
        else -> if (!reader.skipField(wireType)) break
      }
    }
    return thread
  }

  private fun parseBacktraceFrame(bytes: ByteArray, start: Int, end: Int): BacktraceFrame {
    val reader = ProtoReader(bytes, start, end)
    val frame = BacktraceFrame()
    while (!reader.isEof) {
      val tag = reader.readVarint() ?: break
      if (tag <= 0L) break
      val fieldNumber = (tag ushr 3).toInt()
      val wireType = (tag and 0x7L).toInt()
      when {
        fieldNumber == 1 && wireType == WIRE_VARINT -> frame.relPc = reader.readVarint() ?: break
        fieldNumber == 2 && wireType == WIRE_VARINT -> frame.pc = reader.readVarint() ?: break
        fieldNumber == 4 && wireType == WIRE_LENGTH_DELIMITED -> frame.functionName = reader.readString() ?: break
        fieldNumber == 5 && wireType == WIRE_VARINT -> frame.functionOffset = reader.readVarint() ?: break
        fieldNumber == 6 && wireType == WIRE_LENGTH_DELIMITED -> frame.fileName = reader.readString() ?: break
        fieldNumber == 8 && wireType == WIRE_LENGTH_DELIMITED -> frame.buildId = reader.readString() ?: break
        else -> if (!reader.skipField(wireType)) break
      }
    }
    return frame
  }

  private fun archName(arch: Int): String = when (arch) {
    0 -> "arm32"
    1 -> "arm64"
    2 -> "x86"
    3 -> "x86_64"
    4 -> "riscv64"
    5 -> "none"
    else -> "arch_$arch"
  }

  private fun extractPrintableFallback(bytes: ByteArray): String {
    val sb = StringBuilder()
    sb.append("[Tombstone proto decode fallback — printable strings]\n")
    val run = StringBuilder()
    var emittedChars = 0

    fun flushRun() {
      if (run.length >= 6 && emittedChars < MAX_FALLBACK_CHARS) {
        val text = run.toString().trim()
        if (text.length >= 6) {
          val remaining = MAX_FALLBACK_CHARS - emittedChars
          val chunk = if (text.length > remaining) text.substring(0, remaining) else text
          sb.append(chunk).append('\n')
          emittedChars += chunk.length + 1
        }
      }
      run.setLength(0)
    }

    for (b in bytes) {
      val code = b.toInt() and 0xFF
      if (code in 0x20..0x7E) {
        run.append(code.toChar())
      } else {
        flushRun()
        if (emittedChars >= MAX_FALLBACK_CHARS) break
      }
    }
    flushRun()

    return if (emittedChars == 0) {
      "(Binary native crash trace: ${bytes.size} bytes, no printable strings found)"
    } else {
      sb.toString().trimEnd()
    }
  }

  private class ProtoReader(
    private val bytes: ByteArray,
    start: Int,
    private val end: Int,
  ) {
    var pos: Int = start
      private set

    val isEof: Boolean
      get() = pos >= end

    fun readVarint(): Long? {
      var result = 0L
      var shift = 0
      while (shift < 64 && pos < end) {
        val b = bytes[pos++].toInt() and 0xFF
        result = result or ((b and 0x7F).toLong() shl shift)
        if ((b and 0x80) == 0) {
          return result
        }
        shift += 7
      }
      return null
    }

    fun readSlice(): Pair<Int, Int>? {
      val lenLong = readVarint() ?: return null
      if (lenLong < 0L || lenLong > (end - pos).toLong()) {
        return null
      }
      val sliceStart = pos
      val sliceEnd = pos + lenLong.toInt()
      pos = sliceEnd
      return Pair(sliceStart, sliceEnd)
    }

    fun readString(): String? {
      val slice = readSlice() ?: return null
      val raw = String(bytes, slice.first, slice.second - slice.first, StandardCharsets.UTF_8)
      return sanitizeControlChars(raw)
    }

    fun skipField(wireType: Int): Boolean {
      return when (wireType) {
        WIRE_VARINT -> readVarint() != null
        WIRE_64BIT -> {
          if (end - pos < 8) false else {
            pos += 8
            true
          }
        }
        WIRE_LENGTH_DELIMITED -> readSlice() != null
        WIRE_32BIT -> {
          if (end - pos < 4) false else {
            pos += 4
            true
          }
        }
        WIRE_START_GROUP -> skipGroup()
        WIRE_END_GROUP -> false
        else -> false
      }
    }

    private fun skipGroup(): Boolean {
      var depth = 1
      while (depth > 0 && !isEof) {
        val tag = readVarint() ?: return false
        val wt = (tag and 0x7L).toInt()
        when (wt) {
          WIRE_START_GROUP -> depth += 1
          WIRE_END_GROUP -> depth -= 1
          else -> if (!skipField(wt)) return false
        }
      }
      return depth == 0
    }
  }
}
