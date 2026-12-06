// Which recogniser dictates in a language, decided from what this Mac offers for it. Pure (no
// Speech framework), so the choice the helper makes at `start` and the languages it reports in
// `ready` come from one rule, and the rule is unit-tested (Tests/DeviceHelperTests).

import Foundation

/// What this Mac offers for one language.
struct LocaleOffer: Equatable, Sendable {
    /// SpeechAnalyzer's transcriber for the language: SpeechTranscriber (the newer model) or
    /// DictationTranscriber (the system dictation's models).
    enum Kind: Equatable, Sendable { case speech, dictation }

    /// The transcriber's model, from `AssetInventory.status(forModules:)`.
    enum Asset: Equatable, Sendable {
        case installed
        /// `.supported` or `.downloading`: it installs on request.
        case downloadable
        /// Apple offers no model for this Mac.
        case unsupported
    }

    /// The legacy recogniser (`SFSpeechRecognizer`) for the language.
    enum Legacy: Equatable, Sendable {
        case none
        /// Knows the language, but only on Apple's servers: never used (audio stays on the Mac).
        case serverOnly
        case onDevice
    }

    var analyzer: (kind: Kind, asset: Asset)?
    var legacy: Legacy

    init(analyzer: (kind: Kind, asset: Asset)? = nil, legacy: Legacy = .none) {
        self.analyzer = analyzer
        self.legacy = legacy
    }

    static func == (a: LocaleOffer, b: LocaleOffer) -> Bool {
        a.legacy == b.legacy && a.analyzer?.kind == b.analyzer?.kind && a.analyzer?.asset == b.analyzer?.asset
    }
}

/// How a dictation in one language runs.
enum EnginePlan: Equatable, Sendable {
    /// SpeechAnalyzer, its model on this Mac already.
    case analyzer
    /// SpeechAnalyzer once its model is installed; `fallback`: the legacy recogniser runs if the
    /// install fails.
    case download(fallback: Bool)
    /// The legacy recogniser, on device.
    case legacy
    /// No dictation: `reason` is the wire's error reason ("unsupported-locale" when nothing here
    /// knows the language, "locale-unavailable" when this Mac doesn't offer its model).
    case unavailable(reason: String)

    static func choose(_ offer: LocaleOffer) -> EnginePlan {
        let legacy = offer.legacy == .onDevice
        guard let (kind, asset) = offer.analyzer else {
            switch offer.legacy {
            case .onDevice: return .legacy
            case .serverOnly: return .unavailable(reason: "locale-unavailable")
            case .none: return .unavailable(reason: "unsupported-locale")
            }
        }
        switch (kind, asset) {
        case (_, .installed):
            return .analyzer
        case (_, .unsupported):
            return legacy ? .legacy : .unavailable(reason: "locale-unavailable")
        case (.speech, .downloadable):
            // SpeechTranscriber's model is worth the download over the older recogniser.
            return .download(fallback: legacy)
        case (.dictation, .downloadable):
            // Both run the system dictation's models; the legacy one starts without a download (and
            // DictationTranscriber's asset is the one Apple may never install, e.g. Turkish on macOS 26).
            return legacy ? .legacy : .download(fallback: false)
        }
    }

    /// Starts without installing anything.
    var startsAtOnce: Bool {
        switch self {
        case .analyzer, .legacy: true
        case .download, .unavailable: false
        }
    }

    var isAvailable: Bool {
        if case .unavailable = self { return false }
        return true
    }
}

/// The languages to report in `ready`, as sorted BCP-47 ids: every one a dictation can run in, and
/// those that start without a download.
func reportedLocales(_ offers: [String: LocaleOffer]) -> (supported: [String], installed: [String]) {
    let plans = offers.mapValues(EnginePlan.choose)
    return (
        plans.filter { $0.value.isAvailable }.keys.sorted(),
        plans.filter { $0.value.startsAtOnce }.keys.sorted()
    )
}

/// The legacy recogniser's language for `wanted` among `supported` (BCP-47 ids): the same id, else
/// the same language and region, else the language in its home region ("de" → "de-DE",
/// "de-LU" → "de-DE", "en-TR" → "en-US"), else the first of
/// that language. `nil` when it doesn't know the language. SFSpeechRecognizer matches only exact
/// ids, unlike SpeechAnalyzer's `supportedLocale(equivalentTo:)`; this keeps the two in step for a
/// system language such as "en-TR".
func matchLocale(_ wanted: String, among supported: [String]) -> String? {
    let norm = { (tag: String) in tag.replacingOccurrences(of: "_", with: "-").lowercased() }
    let target = norm(wanted)
    if let exact = supported.first(where: { norm($0) == target }) { return exact }
    let parts = target.split(separator: "-").map(String.init)
    guard let language = parts.first, !language.isEmpty else { return nil }
    let same = supported.filter { norm($0).split(separator: "-").first.map(String.init) == language }.sorted()
    // Same language and region, the script dropped ("zh-Hant-TW" → "zh-TW").
    if let region = parts.dropFirst().first(where: { $0.count == 2 || $0.count == 3 }),
       let regional = same.first(where: { norm($0) == "\(language)-\(region)" }) {
        return regional
    }
    // Traditional Chinese script without a region: Taiwan's, then Hong Kong's, not the mainland's.
    if parts.contains("hant"),
       let traditional = ["tw", "hk", "mo"].lazy.compactMap({ region in same.first(where: { norm($0) == "\(language)-\(region)" }) }).first {
        return traditional
    }
    let home = homeRegions[language] ?? language
    return same.first(where: { norm($0) == "\(language)-\(home)" }) ?? same.first
}

/// A language's most-spoken variant, where its region code isn't its language code ("de-DE" needs
/// no entry).
private let homeRegions = [
    "en": "us", "es": "es", "pt": "br", "zh": "cn", "ar": "sa", "ja": "jp", "ko": "kr", "he": "il",
    "da": "dk", "sv": "se", "nb": "no", "el": "gr", "cs": "cz", "uk": "ua", "vi": "vn", "hi": "in",
    "ms": "my", "ca": "es", "yue": "cn", "wuu": "cn", "fa": "ir", "sl": "si", "et": "ee",
]

/// The text of a legacy request's final result. `SFSpeechRecognizer` may end a request that heard
/// speech and then seconds of silence with an empty final (the end of audio after an auto-send's
/// silence): the words it had shown as partials are kept rather than lost.
func legacyFinalText(_ final: String, lastPartial: String) -> String {
    final.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? lastPartial : final
}

/// Joins two pieces of transcript: one space between them, except where either side is in a script
/// written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer, Myanmar, Tibetan).
func joinTranscript(_ head: String, _ tail: String) -> String {
    let a = head.trimmingCharacters(in: .whitespacesAndNewlines)
    let b = tail.trimmingCharacters(in: .whitespacesAndNewlines)
    if a.isEmpty { return b }
    if b.isEmpty { return a }
    let unspaced = { (c: Character?) in c?.unicodeScalars.first.map(isUnspacedScript) ?? false }
    return unspaced(a.last) || unspaced(b.first) ? a + b : "\(a) \(b)"
}

/// A letter or mark of a script that doesn't put spaces between words (or that script's
/// punctuation: "。", "、", full-width forms).
func isUnspacedScript(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x0E00 ... 0x0EFF, // Thai, Lao
         0x0F00 ... 0x0FFF, // Tibetan
         0x1000 ... 0x109F, // Myanmar
         0x1780 ... 0x17FF, // Khmer
         0x2E80 ... 0x2FFF, // CJK radicals
         0x3000 ... 0x303F, // CJK punctuation
         0x3040 ... 0x30FF, // Hiragana, Katakana
         0x3100 ... 0x31FF, // Bopomofo, Katakana extensions
         0x3400 ... 0x4DBF, // CJK extension A
         0x4E00 ... 0x9FFF, // CJK ideographs
         0xF900 ... 0xFAFF, // CJK compatibility
         0xFF00 ... 0xFFEF, // full-width and half-width forms
         0x20000 ... 0x3FFFF: // CJK extensions B…
        true
    default:
        false
    }
}
