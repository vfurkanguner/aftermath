import CryptoKit
import Foundation

/// The natural voice's files, taken from its public place on Hugging Face at one fixed version and
/// checked byte for byte. Kept in Application Support, out of the backups.
public enum NaturalVoiceFiles {
    static let durations = "DurationPredictor_v2.mlmodelc"
    static let words = "TextEncoder_v2.mlmodelc"
    static let shaper = "VectorEstimatorVariants/VectorEstimator_v2_L128_int8.mlmodelc"
    static let sound = "Vocoder.mlmodelc"
    static let letters = "unicode_indexer.json"
    static func style(_ voice: String) -> String { "voice_styles/\(voice).json" }

    struct File: Sendable {
        let path: String
        let bytes: Int
        let sha256: String
    }

    static let source = URL(string: "https://huggingface.co/FluidInference/supertonic-3-coreml/resolve/2b5b939dfa1bca362c5212dcafeb8aadde90b1bc/")!
    public static let license = URL(string: "https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE")!

    static let all: [File] = [
        .init(path: "LICENSE", bytes: 15007, sha256: "0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f"),
        .init(path: "DurationPredictor_v2.mlmodelc/coremldata.bin", bytes: 426, sha256: "f4f1630670632dd149787fb6ea4f934ab915c390a88d87a4e825ca58f041b4b2"),
        .init(path: "DurationPredictor_v2.mlmodelc/model.mil", bytes: 105229, sha256: "0c9c67236d575b2b8f0077815e0b57a30cc7d770dead3ad068fc060c68e33920"),
        .init(path: "DurationPredictor_v2.mlmodelc/weights/weight.bin", bytes: 1797952, sha256: "7f709c544087966d6b2538ac50b7a4014d6e1049e21d713cf3bc71c4c5b9307c"),
        .init(path: "TextEncoder_v2.mlmodelc/coremldata.bin", bytes: 432, sha256: "c1177e3e03cc4130e5dca18eb007f20573bf95d3938abf62ab2d3470b04cbe7f"),
        .init(path: "TextEncoder_v2.mlmodelc/model.mil", bytes: 158547, sha256: "b0fd5d9a34a301221194a90aa2ba9133b34ed981209f5e6c7b89733c1491074b"),
        .init(path: "TextEncoder_v2.mlmodelc/weights/weight.bin", bytes: 18022016, sha256: "7c7afa5d02426a8a363c9cef0e27ce64a5c57a67d1a59f60aac0ac58ffb9877f"),
        .init(path: "VectorEstimatorVariants/VectorEstimator_v2_L128_int8.mlmodelc/coremldata.bin", bytes: 553, sha256: "feeaddf0c93ab0367414cc93c370e4918becfc3c016c671a72f16ea20fe88239"),
        .init(path: "VectorEstimatorVariants/VectorEstimator_v2_L128_int8.mlmodelc/model.mil", bytes: 373223, sha256: "0b130d7a16bdbfe8f1b4754119b68e4aa71ad436fde8c8b94dfef95c055ab029"),
        .init(path: "VectorEstimatorVariants/VectorEstimator_v2_L128_int8.mlmodelc/weights/weight.bin", bytes: 64214944, sha256: "fedb6be05958c6319d614d908ef5cb429444667a7158763c9944173c0966a943"),
        .init(path: "Vocoder.mlmodelc/coremldata.bin", bytes: 388, sha256: "dbf54fc98879ee1c9a213452e16d09367f3c34ad489b175bcae7ef5f74f8d121"),
        .init(path: "Vocoder.mlmodelc/model.mil", bytes: 75626, sha256: "5f57d6b16a4ee7237e046a423c265aa2c487857eb0003bba1c89fa66e577353f"),
        .init(path: "Vocoder.mlmodelc/weights/weight.bin", bytes: 50672512, sha256: "b45e4c17a45cc4de30dcedae9f662548aa35f8f9763632c342b8bbef3089fcee"),
        .init(path: "unicode_indexer.json", bytes: 277676, sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f"),
        .init(path: "voice_styles/F1.json", bytes: 292046, sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2"),
        .init(path: "voice_styles/F2.json", bytes: 292423, sha256: "7c722c6a72707b1a77f035d67f0d1351ba187738e06f7683e8c72b1df3477fc6"),
        .init(path: "voice_styles/F3.json", bytes: 290794, sha256: "12f6ef2573baa2defa1128069cb59f203e3ab67c92af77b42df8a0e3a2f7c6ab"),
        .init(path: "voice_styles/F4.json", bytes: 291808, sha256: "c2fa764c1225a76dfc3e2c73e8aa4f70d9ee48793860eb34c295fff01c2e032b"),
        .init(path: "voice_styles/F5.json", bytes: 291479, sha256: "45966e73316415626cf41a7d1c6f3b4c70dbc1ba2bee5c1978ef0ce33244fc8d"),
        .init(path: "voice_styles/M1.json", bytes: 291748, sha256: "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b"),
        .init(path: "voice_styles/M2.json", bytes: 292055, sha256: "b76cbf62bac707c710cf0ae5aba5e31eea1a6339a9734bfae33ab98499534a50"),
        .init(path: "voice_styles/M3.json", bytes: 290198, sha256: "ea1ac35ccb91b0d7ecad533a2fbd0eec10c91513d8951e3b25fbba99954e159b"),
        .init(path: "voice_styles/M4.json", bytes: 291522, sha256: "ca8eefad4fcd989c9379032ff3e50738adc547eeb5e221b82593a6d7b3bac303"),
        .init(path: "voice_styles/M5.json", bytes: 291469, sha256: "dd22b92740314321f8ae11c5e87f8dd60d060f15dd3a632b5adf77f471f77af2"),
    ]

    public static var bytes: Int { all.reduce(0) { $0 + $1.bytes } }

    /// Whether every file is in `folder` (checked when it came; only the size is looked at here).
    public static func complete(in folder: URL) -> Bool { all.allSatisfy { has($0, in: folder) } }

    static func has(_ file: File, in folder: URL) -> Bool {
        let size = try? FileManager.default.attributesOfItem(atPath: folder.appending(path: file.path).path)[.size] as? Int
        return size == file.bytes
    }

    public enum Failure: Error { case refused, damaged }

    /// Brings the files still missing, one by one, so a download that stopped goes on from there.
    /// `fetch` gives a temporary file; `progress` is 0…1.
    public static func download(
        to folder: URL,
        fetch: @Sendable (URL, @escaping @Sendable (Int64) -> Void) async throws -> URL = NaturalVoiceFetch.file,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws {
        try await download(all, to: folder, fetch: fetch, progress: progress)
    }

    static func download(
        _ files: [File], to folder: URL,
        fetch: @Sendable (URL, @escaping @Sendable (Int64) -> Void) async throws -> URL,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws {
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        var place = folder
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? place.setResourceValues(values)
        let total = Double(max(files.reduce(0) { $0 + $1.bytes }, 1))
        var done = 0
        for file in files {
            try Task.checkCancellation()
            if !has(file, in: folder) {
                let before = done
                let temporary = try await fetch(source.appending(path: file.path)) { progress((Double(before) + Double(min($0, Int64(file.bytes)))) / total) }
                defer { try? fm.removeItem(at: temporary) }
                guard try digest(temporary) == file.sha256 else { throw Failure.damaged }
                let target = folder.appending(path: file.path)
                try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? fm.removeItem(at: target)
                try fm.moveItem(at: temporary, to: target)
            }
            done += file.bytes
            progress(Double(done) / total)
        }
    }

    static func digest(_ url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hash = SHA256()
        while let part = try handle.read(upToCount: 1 << 20), !part.isEmpty { hash.update(data: part) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

/// One file over HTTPS, telling how far it is.
public enum NaturalVoiceFetch {
    private final class Watch: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        let told: @Sendable (Int64) -> Void
        private var observation: NSKeyValueObservation?
        init(_ told: @escaping @Sendable (Int64) -> Void) { self.told = told }
        func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
            observation = task.observe(\.countOfBytesReceived) { [told] task, _ in told(task.countOfBytesReceived) }
        }
    }

    @Sendable public static func file(_ url: URL, _ progress: @escaping @Sendable (Int64) -> Void) async throws -> URL {
        let (temporary, response) = try await URLSession.shared.download(from: url, delegate: Watch(progress))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            try? FileManager.default.removeItem(at: temporary)
            throw NaturalVoiceFiles.Failure.refused
        }
        // The system removes its file once this returns: keep one of ours.
        let kept = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.moveItem(at: temporary, to: kept)
        return kept
    }
}
