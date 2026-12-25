import AVFoundation
import Foundation

/// Low-latency native sound-effects pool for ManaDrain's scanner audio cues on iOS.
///
/// Preloads all 6 short PCM `.wav` cues into RAM and keeps 2 pre-prepared
/// `AVAudioPlayer(data:)` voices per cue so consecutive scans play in `< 2 ms`
/// without `AVPlayer`'s `CMTime.positiveInfinity` seek tolerance bug or audio
/// session churn. Uses `.ambient` + `.mixWithOthers` to respect the silent switch
/// and mix cleanly with background audio.
@objc(ManadrainSoundPool)
public class ManadrainSoundPool: NSObject {

  private static let voicesPerCue = 2
  private static let httpTimeoutSeconds: TimeInterval = 5.0

  private let serialQueue = DispatchQueue(
    label: "com.manadrain.soundpool",
    qos: .userInteractive
  )

  private var generation: UInt64 = 0
  private var voicePools: [String: [AVAudioPlayer]] = [:]
  private var voiceIndices: [String: Int] = [:]

  @objc
  public static func requiresMainQueueSetup() -> Bool {
    return false
  }

  deinit {
    let pools = voicePools
    for voices in pools.values {
      for player in voices {
        player.stop()
      }
    }
  }

  private func configureAudioSession() {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.ambient, mode: .default, options: [.mixWithOthers])
      try session.setActive(true)
    } catch {
      // Non-fatal: scanner must never fail if audio session activation is denied
    }
  }

  private func normalizeFilePath(_ rawPath: String) -> String {
    var normalized = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    var strippedScheme = false

    while normalized.lowercased().hasPrefix("file:") {
      strippedScheme = true
      let lower = normalized.lowercased()
      if lower.hasPrefix("file://localhost/") {
        normalized = String(normalized.dropFirst("file://localhost".count))
      } else if lower.hasPrefix("file://") {
        normalized = String(normalized.dropFirst("file://".count))
      } else {
        normalized = String(normalized.dropFirst("file:".count))
      }
    }

    if strippedScheme {
      if let qIdx = normalized.firstIndex(of: "?") {
        normalized = String(normalized[..<qIdx])
      }
      if let decoded = normalized.removingPercentEncoding {
        normalized = decoded
      }
      while normalized.hasPrefix("//") {
        normalized = String(normalized.dropFirst())
      }
    }

    return normalized
  }

  private func loadAudioData(
    uriString: String,
    completion: @escaping (Data?) -> Void
  ) {
    let trimmed = uriString.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      completion(nil)
      return
    }
    let lower = trimmed.lowercased()

    if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
      guard let url = URL(string: trimmed) else {
        completion(nil)
        return
      }
      var request = URLRequest(url: url)
      request.timeoutInterval = Self.httpTimeoutSeconds
      URLSession.shared.dataTask(with: request) { data, response, error in
        if error != nil {
          completion(nil)
          return
        }
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
          completion(nil)
          return
        }
        completion(data)
      }.resume()
      return
    }

    if lower.hasPrefix("file:") || trimmed.hasPrefix("/") {
      let path = normalizeFilePath(trimmed)
      if FileManager.default.fileExists(atPath: path) {
        completion(try? Data(contentsOf: URL(fileURLWithPath: path)))
        return
      }
      if let url = URL(string: trimmed), url.isFileURL {
        completion(try? Data(contentsOf: url))
        return
      }
      completion(nil)
      return
    }

    // Bare bundle resource name (e.g. "bulk.wav" or "bulk")
    let nsName = trimmed as NSString
    let ext = nsName.pathExtension.isEmpty ? "wav" : nsName.pathExtension
    let base = nsName.pathExtension.isEmpty ? trimmed : nsName.deletingPathExtension
    if let bundleURL = Bundle.main.url(forResource: base, withExtension: ext) {
      completion(try? Data(contentsOf: bundleURL))
      return
    }

    if FileManager.default.fileExists(atPath: trimmed) {
      completion(try? Data(contentsOf: URL(fileURLWithPath: trimmed)))
      return
    }

    completion(nil)
  }

  private func buildVoices(from data: Data) -> [AVAudioPlayer] {
    var voices: [AVAudioPlayer] = []
    voices.reserveCapacity(Self.voicesPerCue)
    for _ in 0..<Self.voicesPerCue {
      if let player = try? AVAudioPlayer(data: data) {
        player.prepareToPlay()
        voices.append(player)
      }
    }
    return voices
  }

  private func clearPoolsLocked() {
    for voices in voicePools.values {
      for player in voices {
        player.stop()
      }
    }
    voicePools.removeAll()
    voiceIndices.removeAll()
  }

  @objc(preload:resolver:rejecter:)
  public func preload(
    _ sources: NSDictionary,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    var entries: [(String, String)] = []
    for (rawKey, rawValue) in sources {
      guard let cue = rawKey as? String, let uri = rawValue as? String else {
        continue
      }
      let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        entries.append((cue, trimmed))
      }
    }

    serialQueue.async { [weak self] in
      guard let self = self else {
        resolve(0)
        return
      }

      self.generation &+= 1
      let myGeneration = self.generation
      self.clearPoolsLocked()

      guard !entries.isEmpty else {
        resolve(0)
        return
      }

      self.configureAudioSession()

      let group = DispatchGroup()
      let resultsLock = NSLock()
      var loadedData: [String: Data] = [:]

      for (cue, uri) in entries {
        group.enter()
        DispatchQueue.global(qos: .utility).async {
          self.loadAudioData(uriString: uri) { data in
            if let data = data, !data.isEmpty {
              resultsLock.lock()
              loadedData[cue] = data
              resultsLock.unlock()
            }
            group.leave()
          }
        }
      }

      group.notify(queue: self.serialQueue) { [weak self] in
        guard let self = self, self.generation == myGeneration else {
          resolve(0)
          return
        }

        var loadedCues = 0
        for (cue, data) in loadedData {
          let voices = self.buildVoices(from: data)
          if !voices.isEmpty {
            self.voicePools[cue] = voices
            self.voiceIndices[cue] = 0
            loadedCues += 1
          }
        }
        resolve(loadedCues)
      }
    }
  }

  @objc(play:volume:resolver:rejecter:)
  public func play(
    _ cue: String,
    volume: NSNumber,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    let clampedVol = max(0.0, min(1.0, volume.floatValue))

    serialQueue.async { [weak self] in
      guard let self = self, let voices = self.voicePools[cue], !voices.isEmpty else {
        resolve(false)
        return
      }

      // Prefer an idle voice so overlapping rapid scans never cut off a chime tail
      let selected: AVAudioPlayer
      if let idle = voices.first(where: { !$0.isPlaying }) {
        selected = idle
      } else {
        let idx = self.voiceIndices[cue] ?? 0
        selected = voices[idx % voices.count]
        self.voiceIndices[cue] = (idx + 1) % voices.count
      }

      selected.volume = clampedVol
      selected.currentTime = 0
      var started = selected.play()
      if !started {
        // Re-activate AVAudioSession once in case an OS/camera interruption deactivated it
        self.configureAudioSession()
        selected.prepareToPlay()
        selected.currentTime = 0
        started = selected.play()
      }
      resolve(started)
    }
  }

  @objc
  public func dispose() {
    serialQueue.async { [weak self] in
      guard let self = self else { return }
      self.generation &+= 1
      self.clearPoolsLocked()
    }
  }
}
