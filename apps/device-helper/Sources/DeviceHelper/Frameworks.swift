import Darwin
import Foundation

// Finding and loading Xcode's private simulator frameworks.
//
// CoreSimulator is installed system-wide (`/Library/Developer/PrivateFrameworks`), with a copy in
// older developer directories. SimulatorKit lives in the developer directory's
// `Library/PrivateFrameworks` up to Xcode 26 and in the app's `Contents/SharedFrameworks` from
// Xcode 27. Both locations are tried; anything missing is reported as `unsupported-xcode`, never
// a crash: every class and symbol is looked up and checked before it is used.
//
// The candidate order and the developer directory lookup follow OpenSimulator (MIT, see
// THIRD_PARTY_NOTICES.md).

/// The failure reasons of the protocol's `error` message.
enum FailureReason: String {
    case unsupportedXcode = "unsupported-xcode"
    case notBooted = "not-booted"
    case noDisplay = "no-display"
    /// The server sent a frame that cannot be read (a zero or oversized length).
    case `protocol` = "protocol"
}

struct HelperFailure: Error {
    let reason: FailureReason
    let detail: String
}

/// The SimulatorKit Indigo HID message builders this helper calls.
enum IndigoSymbol {
    static let mouse = "IndigoHIDMessageForMouseNSEvent"
    static let keyboard = "IndigoHIDMessageForKeyboardArbitrary"
    static let button = "IndigoHIDMessageForButton"
    static let all = [mouse, keyboard, button]
}

/// The CoreSimulator / SimulatorKit classes this helper messages.
enum PrivateClass {
    static let serviceContext = "SimServiceContext"
    static let legacyHIDClient = "SimulatorKit.SimDeviceLegacyHIDClient"
}

/// The loaded frameworks: where they came from and SimulatorKit's handle for `dlsym`.
struct LoadedFrameworks: @unchecked Sendable {
    let developerDir: String
    let xcodePath: String?
    let xcodeVersion: String?
    let coreSimulatorPath: String
    let simulatorKitPath: String
    let simulatorKit: UnsafeMutableRawPointer

    func symbol(_ name: String) -> UnsafeMutableRawPointer? {
        dlsym(simulatorKit, name)
    }
}

enum Frameworks {
    static let developerSuffix = "/Contents/Developer"
    private static let commandLineTools = "/Library/Developer/CommandLineTools"
    private static let defaultDeveloperDir = "/Applications/Xcode.app/Contents/Developer"
    private static let systemPrivateFrameworks = "/Library/Developer/PrivateFrameworks"
    private static let coreSimulatorBinary = "CoreSimulator.framework/CoreSimulator"
    private static let simulatorKitBinary = "SimulatorKit.framework/SimulatorKit"

    /// `$DEVELOPER_DIR` when set (taken as given: a broken one is reported, never skipped), then
    /// `xcode-select -p` unless it names the Command Line Tools, then the default install. Each is
    /// normalised the way xcode-select reads it: no trailing slash, and an `.app` means its
    /// `Contents/Developer`.
    static func developerDirectory() -> String? {
        if let override = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !override.isEmpty {
            return normalised(override)
        }
        if let selected = xcodeSelectPath().map(normalised), !selected.hasPrefix(commandLineTools),
           FileManager.default.fileExists(atPath: selected) {
            return selected
        }
        return FileManager.default.fileExists(atPath: defaultDeveloperDir) ? defaultDeveloperDir : nil
    }

    private static func xcodeSelectPath() -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
        process.arguments = ["-p"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        let path = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return path.isEmpty ? nil : path
    }

    static func normalised(_ path: String) -> String {
        var standard = (path as NSString).standardizingPath
        while standard.count > 1, standard.hasSuffix("/") { standard.removeLast() }
        return standard.hasSuffix(".app") ? standard + developerSuffix : standard
    }

    /// The `.app` a developer directory belongs to, when it has the usual layout.
    static func xcodeApp(of developerDir: String) -> String? {
        developerDir.hasSuffix(developerSuffix) ? String(developerDir.dropLast(developerSuffix.count)) : nil
    }

    static func coreSimulatorCandidates(developerDir: String) -> [String] {
        [
            "\(systemPrivateFrameworks)/\(coreSimulatorBinary)",
            "\(developerDir)/Library/PrivateFrameworks/\(coreSimulatorBinary)",
        ]
    }

    /// Xcode 27's `SharedFrameworks` first, then the developer directory (Xcode ≤ 26).
    static func simulatorKitCandidates(developerDir: String) -> [String] {
        var paths: [String] = []
        if let app = xcodeApp(of: developerDir) {
            paths.append("\(app)/Contents/SharedFrameworks/\(simulatorKitBinary)")
        }
        paths.append("\(developerDir)/Library/PrivateFrameworks/\(simulatorKitBinary)")
        return paths
    }

    private static func xcodeVersion(app: String?) -> String? {
        guard let app else { return nil }
        let plist = URL(fileURLWithPath: "\(app)/Contents/version.plist")
        guard let data = try? Data(contentsOf: plist),
              let dict = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
        else { return nil }
        return dict["CFBundleShortVersionString"] as? String
    }

    /// dlopens the first existing candidate; `attempts` collects why the others failed.
    private static func loadFirst(_ paths: [String], attempts: inout [String]) -> (String, UnsafeMutableRawPointer)? {
        for path in paths {
            guard FileManager.default.fileExists(atPath: path) else {
                attempts.append("\(path) (missing)")
                continue
            }
            if let handle = dlopen(path, RTLD_LAZY | RTLD_GLOBAL) {
                return (path, handle)
            }
            let reason = dlerror().map { String(cString: $0) } ?? "dlopen failed"
            attempts.append("\(path) (\(reason))")
        }
        return nil
    }

    /// Loads both frameworks and checks every class and symbol the helper needs.
    static func load() -> Result<LoadedFrameworks, HelperFailure> {
        guard let developerDir = developerDirectory() else {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "no Xcode developer directory"))
        }
        var attempts: [String] = []
        guard let (coreSimulatorPath, _) = loadFirst(coreSimulatorCandidates(developerDir: developerDir), attempts: &attempts) else {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "CoreSimulator not loaded: \(attempts.joined(separator: "; "))"))
        }
        guard let (simulatorKitPath, simulatorKit) = loadFirst(simulatorKitCandidates(developerDir: developerDir), attempts: &attempts) else {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "SimulatorKit not loaded: \(attempts.joined(separator: "; "))"))
        }
        let missingClasses = [PrivateClass.serviceContext, PrivateClass.legacyHIDClient].filter { NSClassFromString($0) == nil }
        let missingSymbols = IndigoSymbol.all.filter { dlsym(simulatorKit, $0) == nil }
        if !missingClasses.isEmpty || !missingSymbols.isEmpty {
            return .failure(HelperFailure(
                reason: .unsupportedXcode,
                detail: "missing classes \(missingClasses), symbols \(missingSymbols)"
            ))
        }
        let app = xcodeApp(of: developerDir)
        return .success(LoadedFrameworks(
            developerDir: developerDir,
            xcodePath: app,
            xcodeVersion: xcodeVersion(app: app),
            coreSimulatorPath: coreSimulatorPath,
            simulatorKitPath: simulatorKitPath,
            simulatorKit: simulatorKit
        ))
    }

    /// `--probe`: `{ok, xcodePath, simulatorKitPath, reason?}` (plus the version and a detail line).
    static func probeJSON() -> [String: Any] {
        switch load() {
        case let .success(loaded):
            var out: [String: Any] = [
                "ok": true,
                "xcodePath": loaded.xcodePath ?? loaded.developerDir,
                "simulatorKitPath": loaded.simulatorKitPath,
                "coreSimulatorPath": loaded.coreSimulatorPath,
            ]
            if let version = loaded.xcodeVersion { out["xcodeVersion"] = version }
            return out
        case let .failure(failure):
            let dev = developerDirectory()
            return [
                "ok": false,
                "xcodePath": (dev.flatMap(xcodeApp(of:)) ?? dev) as Any? ?? NSNull(),
                "simulatorKitPath": NSNull(),
                "reason": failure.reason.rawValue,
                "detail": failure.detail,
            ]
        }
    }
}
