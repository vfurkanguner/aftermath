// Which recogniser dictates in a language, decided from what this Mac offers for it. Pure (no
// Speech framework), so the choice the helper makes at `start` and the languages it reports in
// `ready` come from one rule, and the rule is unit-tested (Tests/DeviceHelperTests).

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
            // DictationTranscriber's asset is the one Apple may never install: Turkish on macOS 26).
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
