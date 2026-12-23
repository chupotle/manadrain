import Foundation
import UIKit

/// Native iOS diagnostics & clipboard bridge matching Android's `ManadrainDiagnosticsModule`.
@objc(ManadrainDiagnostics)
public class ManadrainDiagnostics: NSObject {

  @objc
  public static func requiresMainQueueSetup() -> Bool {
    return false
  }

  private func deviceMachineIdentifier() -> String {
    var systemInfo = utsname()
    uname(&systemInfo)
    let machineMirror = Mirror(reflecting: systemInfo.machine)
    return machineMirror.children.reduce("") { identifier, element in
      guard let value = element.value as? Int8, value != 0 else { return identifier }
      return identifier + String(UnicodeScalar(UInt8(value)))
    }
  }

  @objc(installCrashHandler:rejecter:)
  public func installCrashHandler(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    // JS global error handler & ErrorBoundaries handle JS crashes; iOS native crash
    // reports are captured automatically by the OS without unsafe signal overrides.
    resolve(true)
  }

  @objc(getNativeDiagnostics:rejecter:)
  public func getNativeDiagnostics(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        reject("DIAGNOSTICS_ERROR", "ManadrainDiagnostics deallocated", nil)
        return
      }
      let device = UIDevice.current
      let machine = self.deviceMachineIdentifier()
      let modelLabel = machine.isEmpty ? device.model : "\(device.model) (\(machine))"
      let osVersion = "\(device.systemName) \(device.systemVersion)"
      let info = Bundle.main.infoDictionary
      let appVersion = (info?["CFBundleShortVersionString"] as? String) ?? "unknown"
      let versionCode = (info?["CFBundleVersion"] as? String) ?? "0"

      #if arch(arm64)
      let abi = "arm64"
      #elseif arch(x86_64)
      let abi = "x86_64"
      #else
      let abi = "unknown"
      #endif

      resolve([
        "platform": "ios",
        "manufacturer": "Apple",
        "model": modelLabel,
        "osVersion": osVersion,
        "abi": abi,
        "appVersion": appVersion,
        "versionCode": versionCode,
        "nativeCrashLog": "",
        "hasNativeCrashLog": false,
        "hasCrashExitReason": false,
        "exitReasonsText": "(iOS native crash logs are available in Settings > Privacy & Security > Analytics & Improvements)",
        "logcatTail": "",
      ])
    }
  }

  @objc(clearNativeDiagnostics:rejecter:)
  public func clearNativeDiagnostics(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    resolve(true)
  }

  @objc(copyToClipboard:resolver:rejecter:)
  public func copyToClipboard(
    _ text: String,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async {
      UIPasteboard.general.string = text
      resolve(true)
    }
  }

  @objc(saveDiagnosticsToDownloads:resolver:rejecter:)
  public func saveDiagnosticsToDownloads(
    _ report: String,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.global(qos: .utility).async {
      do {
        let fm = FileManager.default
        guard let docsDir = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
          reject("DOWNLOADS_EXPORT_ERROR", "Documents directory unavailable", nil)
          return
        }
        let diagDir = docsDir.appendingPathComponent("diagnostics", isDirectory: true)
        if !fm.fileExists(atPath: diagDir.path) {
          try fm.createDirectory(at: diagDir, withIntermediateDirectories: true)
        }
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        let filename = "ManaDrain-diagnostics-\(formatter.string(from: Date())).txt"
        let outURL = diagDir.appendingPathComponent(filename)
        try report.write(to: outURL, atomically: true, encoding: .utf8)
        resolve("Documents/diagnostics/\(filename)")
      } catch {
        reject("DOWNLOADS_EXPORT_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc(setKeepScreenOn:resolve:reject:)
  public func setKeepScreenOn(
    _ enabled: Bool,
    resolve: @escaping (Any?) -> Void,
    reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async {
      UIApplication.shared.isIdleTimerDisabled = enabled
      resolve(nil)
    }
  }

  @objc(getMaterialYouPalette:rejecter:)
  public func getMaterialYouPalette(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    resolve(["supported": false])
  }
}
