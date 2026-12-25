import AftermathKit
import SwiftUI
import UIKit

/// The voice answers are read in: the iPhone's own, or a natural one made on the phone once its files
/// were downloaded (only when asked; they can be removed again).
@MainActor
@Observable
final class ReadingVoice {
    static let shared = ReadingVoice()

    /// The natural voices need iOS 18.
    static var offered: Bool {
        if #available(iOS 18, *) { VoiceSupport.enabled } else { false }
    }

    static let voices = ["F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"]

    enum Files: Equatable {
        case none
        case coming(Double)
        /// iOS makes the models ready for this phone.
        case preparing
        case failed
        case ready
    }

    typealias Say = @Sendable (_ piece: String, _ language: String, _ voice: String) async throws -> [Float]

    private(set) var files: Files
    /// nil: the iPhone's own.
    private(set) var picked: String?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var loading: Task<Say?, Never>?
    @ObservationIgnored private var users = 0

    private static let key = "AftermathReadingVoice"
    private static let folder = URL.applicationSupportDirectory.appending(path: "Voice", directoryHint: .isDirectory)

    private init() {
        files = NaturalVoiceFiles.complete(in: Self.folder) ? .ready : .none
        picked = UserDefaults.standard.string(forKey: Self.key).flatMap { Self.voices.contains($0) ? $0 : nil }
    }

    /// The natural voice in use, when there is one.
    var natural: String? { Self.offered && files == .ready ? picked : nil }

    var name: String { natural.map(Self.name) ?? "iPhone" }

    static func name(_ voice: String) -> String { (voice.hasPrefix("F") ? "Woman " : "Man ") + voice.dropFirst() }

    static var size: String { ByteCountFormatter.string(fromByteCount: Int64(NaturalVoiceFiles.bytes), countStyle: .file) }

    func pick(_ voice: String?) {
        picked = voice
        UserDefaults.standard.set(voice, forKey: Self.key)
        if voice != nil { load() }
    }

    // MARK: files

    func download() {
        guard work == nil, files != .ready else { return }
        files = .coming(0)
        work = Task {
            // A little longer when the app is left; what came stays, so the rest can follow later.
            var more = UIBackgroundTaskIdentifier.invalid
            func end() {
                guard more != .invalid else { return }
                UIApplication.shared.endBackgroundTask(more)
                more = .invalid
            }
            more = UIApplication.shared.beginBackgroundTask { MainActor.assumeIsolated { end() } }
            defer {
                end()
                work = nil
            }
            do {
                try await NaturalVoiceFiles.download(to: Self.folder) { part in
                    Task { @MainActor in
                        if case let .coming(now) = self.files, part > now { self.files = .coming(part) }
                    }
                }
                files = .preparing
                load()
                guard await loading?.value != nil else {
                    // The files are whole (they were checked): trying again only loads them again.
                    loading = nil
                    files = .failed
                    return
                }
                files = .ready
                if picked == nil { pick(Self.voices[0]) }
                if users == 0 { loading = nil }
            } catch {
                if Task.isCancelled {
                    // Not wanted after all: nothing is left behind.
                    clear()
                    files = .none
                } else {
                    files = .failed
                    VoiceSupport.log.error("voice not downloaded: \(error.localizedDescription, privacy: .public)")
                }
            }
        }
    }

    func cancel() { work?.cancel() }

    func remove() {
        guard work == nil else { return }
        pick(nil)
        clear()
        files = .none
    }

    private func clear() {
        loading = nil
        try? FileManager.default.removeItem(at: Self.folder)
    }

    // MARK: the models, in memory while voice mode or the voice sheet is open

    func wake() {
        users += 1
        if natural != nil { load() }
    }

    func rest() {
        users = max(users - 1, 0)
        if users == 0, files == .ready { loading = nil }
    }

    /// What speaks, once it is ready.
    func say() async -> Say? {
        guard natural != nil else { return nil }
        load()
        return await loading?.value
    }

    private func load() {
        guard loading == nil, #available(iOS 18, *) else { return }
        let folder = Self.folder
        loading = Task.detached(priority: .userInitiated) {
            do {
                let voice = try await NaturalVoice(folder: folder)
                return { try await voice.say($0, language: $1, voice: $2) }
            } catch {
                VoiceSupport.log.error("voice not loaded: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        }
    }
}
