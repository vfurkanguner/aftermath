@testable import DeviceHelper
import Testing

@Suite("Which recogniser dictates in a language")
struct EnginePlanTests {
    @Test("an installed SpeechAnalyzer model runs, whatever the legacy recogniser offers")
    func installedModel() {
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.speech, .installed))) == .analyzer)
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.dictation, .installed), legacy: .onDevice)) == .analyzer)
    }

    @Test("Turkish on macOS 26: dictation asset never installs, legacy on device runs at once")
    func turkish() {
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.dictation, .downloadable), legacy: .onDevice)) == .legacy)
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.dictation, .unsupported), legacy: .onDevice)) == .legacy)
    }

    @Test("SpeechTranscriber's model is downloaded, the legacy recogniser kept as fallback")
    func speechDownload() {
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.speech, .downloadable), legacy: .onDevice)) == .download(fallback: true))
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.speech, .downloadable))) == .download(fallback: false))
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.dictation, .downloadable), legacy: .serverOnly)) == .download(fallback: false))
    }

    @Test("no model offered: locale-unavailable; nothing knows the language: unsupported-locale")
    func unavailable() {
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.dictation, .unsupported))) == .unavailable(reason: "locale-unavailable"))
        #expect(EnginePlan.choose(LocaleOffer(analyzer: (.speech, .unsupported), legacy: .serverOnly)) == .unavailable(reason: "locale-unavailable"))
        #expect(EnginePlan.choose(LocaleOffer(legacy: .serverOnly)) == .unavailable(reason: "locale-unavailable"))
        #expect(EnginePlan.choose(LocaleOffer()) == .unavailable(reason: "unsupported-locale"))
    }

    @Test("legacy only, on device")
    func legacyOnly() {
        #expect(EnginePlan.choose(LocaleOffer(legacy: .onDevice)) == .legacy)
    }
}

@Suite("The languages reported in ready")
struct ReportedLocalesTests {
    @Test("installed only where a dictation starts without a download; unavailable ones left out")
    func installedMeansStartsAtOnce() {
        let offers: [String: LocaleOffer] = [
            "en-US": LocaleOffer(analyzer: (.speech, .installed), legacy: .onDevice),
            "de-DE": LocaleOffer(analyzer: (.speech, .downloadable), legacy: .onDevice),
            "tr-TR": LocaleOffer(analyzer: (.dictation, .downloadable), legacy: .onDevice),
            "ka-GE": LocaleOffer(analyzer: (.dictation, .unsupported)),
            "is-IS": LocaleOffer(legacy: .serverOnly),
            "fi-FI": LocaleOffer(analyzer: (.dictation, .downloadable)),
            "uk-UA": LocaleOffer(legacy: .onDevice),
        ]
        let (supported, installed) = reportedLocales(offers)
        #expect(supported == ["de-DE", "en-US", "fi-FI", "tr-TR", "uk-UA"])
        #expect(installed == ["en-US", "tr-TR", "uk-UA"])
    }

    @Test("the old bug: a dictation model the system lists but SpeechAnalyzer can't use is not installed")
    func unsupportedAssetNotInstalled() {
        let (supported, installed) = reportedLocales(["tr-TR": LocaleOffer(analyzer: (.dictation, .unsupported))])
        #expect(supported.isEmpty)
        #expect(installed.isEmpty)
    }
}
