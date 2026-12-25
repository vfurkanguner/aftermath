import CoreML
import Foundation

/// A natural voice made on the phone: Supertonic 3 (Supertone, Open RAIL-M) as Core ML, 31 languages,
/// 44.1 kHz. Its files are downloaded only when asked for (`NaturalVoiceFiles`).
///
/// The steps follow Supertone's reference and FluidAudio's port of it (Apache 2.0): how long the words
/// take, the words as numbers, noise shaped into speech over eight steps, then sound.
@available(iOS 18, macOS 15, *)
public actor NaturalVoice {
    public static let sampleRate = 44100
    /// What the models were made for: the text's letters with its language tags, and 8.9 s of sound.
    static let window = 128
    static let channels = 144
    static let slot = 512 * 6
    static let steps = 8

    public enum Failure: Error { case badFiles, badAnswer }

    private struct Style: Sendable {
        let words: MLShapedArray<Float>
        let pace: MLShapedArray<Float>
    }

    private let folder: URL
    private let letters: [Int32]
    private let durations, words, shaper, sound: MLModel
    private var styles: [String: Style] = [:]

    /// Reads the models (a second or more the first time, as iOS prepares them for this phone).
    public init(folder: URL) async throws {
        self.folder = folder
        let index = try JSONDecoder().decode([Int].self, from: Data(contentsOf: folder.appending(path: NaturalVoiceFiles.letters)))
        letters = index.map { Int32($0) }
        let config = MLModelConfiguration()
        config.computeUnits = .cpuAndNeuralEngine
        durations = try await MLModel.load(contentsOf: folder.appending(path: NaturalVoiceFiles.durations), configuration: config)
        words = try await MLModel.load(contentsOf: folder.appending(path: NaturalVoiceFiles.words), configuration: config)
        shaper = try await MLModel.load(contentsOf: folder.appending(path: NaturalVoiceFiles.shaper), configuration: config)
        sound = try await MLModel.load(contentsOf: folder.appending(path: NaturalVoiceFiles.sound), configuration: config)
    }

    /// The sound of one piece of `NaturalVoiceText.pieces`, a little quieter than full scale allows.
    public func say(_ piece: String, language: String, voice: String, speed: Float = 1.05) async throws -> [Float] {
        let style = try style(voice)
        let tagged = NaturalVoiceText.tagged(piece, language: language)
        let scalars = tagged.unicodeScalars.prefix(Self.window)
        var ids = scalars.map { Int($0.value) < letters.count ? letters[Int($0.value)] : -1 }
        // A letter the model does not know is left out, not guessed.
        ids.removeAll { $0 < 0 }
        let length = ids.count
        ids += Array(repeating: 0, count: Self.window - length)
        let idArray = MLShapedArray<Int32>(scalars: ids, shape: [1, Self.window])
        let mask = MLShapedArray<Float>(scalars: (0 ..< Self.window).map { $0 < length ? 1 : 0 }, shape: [1, 1, Self.window])

        let took = try await run(durations, ["text_ids": value(idArray), "text_mask": value(mask), "style_dp": value(style.pace)], "duration")
        guard let raw = took.scalars.first, raw.isFinite else { throw Failure.badAnswer }
        let seconds = max(0.05, raw / speed)
        let slots = (Int(seconds * Float(Self.sampleRate)) + Self.slot - 1) / Self.slot
        if slots > Self.window {
            // Slow words: said as two.
            guard let (a, b) = NaturalVoiceText.halves(piece) else { throw Failure.badAnswer }
            return try await say(a, language: language, voice: voice, speed: speed) + say(b, language: language, voice: voice, speed: speed)
        }

        let meaning = try await run(words, ["text_ids": value(idArray), "text_mask": value(mask), "style_ttl": value(style.words)], "text_emb")
        let latentMask = MLShapedArray<Float>(scalars: (0 ..< Self.window).map { $0 < slots ? 1 : 0 }, shape: [1, 1, Self.window])
        var noise = [Float](repeating: 0, count: Self.channels * Self.window)
        for c in 0 ..< Self.channels {
            for t in 0 ..< slots { noise[c * Self.window + t] = Self.gaussian() }
        }
        var shaped = MLShapedArray<Float>(scalars: noise, shape: [1, Self.channels, Self.window])
        for step in 0 ..< Self.steps {
            try Task.checkCancellation()
            shaped = try await run(shaper, [
                "noisy_latent": value(shaped), "text_emb": value(meaning), "style_ttl": value(style.words),
                "latent_mask": value(latentMask), "text_mask": value(mask),
                "current_step": value(MLShapedArray<Float>(scalars: [Float(step)], shape: [1])),
                "total_step": value(MLShapedArray<Float>(scalars: [Float(Self.steps)], shape: [1])),
            ], "denoised_latent")
        }
        let full = shaped.scalars
        guard full.count == Self.channels * Self.window else { throw Failure.badAnswer }
        var latent: [Float] = []
        latent.reserveCapacity(Self.channels * slots)
        for c in 0 ..< Self.channels { latent += full[c * Self.window ..< c * Self.window + slots] }
        let wave = try await run(sound, ["latent": value(MLShapedArray<Float>(scalars: latent, shape: [1, Self.channels, slots]))], "wav")
        return Array(wave.scalars.prefix(Int(seconds * Float(Self.sampleRate))))
    }

    private func value(_ array: MLShapedArray<Float>) -> MLFeatureValue { MLFeatureValue(multiArray: MLMultiArray(array)) }
    private func value(_ array: MLShapedArray<Int32>) -> MLFeatureValue { MLFeatureValue(multiArray: MLMultiArray(array)) }

    private func run(_ model: MLModel, _ inputs: [String: MLFeatureValue], _ output: String) async throws -> MLShapedArray<Float> {
        let answer = try await model.prediction(from: MLDictionaryFeatureProvider(dictionary: inputs))
        guard let array = answer.featureValue(for: output)?.multiArrayValue else { throw Failure.badAnswer }
        return MLShapedArray<Float>(converting: array)
    }

    private func style(_ voice: String) throws -> Style {
        if let known = styles[voice] { return known }
        struct Part: Decodable {
            let data: [[[Float]]]
            let dims: [Int]
            var array: MLShapedArray<Float> { MLShapedArray(scalars: data.flatMap { $0.flatMap { $0 } }, shape: dims) }
        }
        struct File: Decodable { let style_ttl: Part, style_dp: Part }
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: folder.appending(path: NaturalVoiceFiles.style(voice))))
        guard file.style_ttl.dims == [1, 50, 256], file.style_dp.dims == [1, 8, 16] else { throw Failure.badFiles }
        let style = Style(words: file.style_ttl.array, pace: file.style_dp.array)
        styles[voice] = style
        return style
    }

    private static func gaussian() -> Float {
        let u = Float.random(in: 0.0001 ..< 1), v = Float.random(in: 0 ..< 1)
        return (-2 * log(u)).squareRoot() * cos(2 * .pi * v)
    }
}
