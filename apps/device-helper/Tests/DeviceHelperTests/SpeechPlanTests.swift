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

@Suite("Legacy recogniser language matching")
struct MatchLocaleTests {
    let legacy = ["de-AT", "de-CH", "de-DE", "en-AU", "en-GB", "en-US", "es-ES", "es-MX", "fr-FR", "ja-JP", "tr-TR", "zh-CN", "zh-HK", "zh-TW"]

    @Test("same id, any spelling")
    func exact() {
        #expect(matchLocale("tr-TR", among: legacy) == "tr-TR")
        #expect(matchLocale("es_MX", among: legacy) == "es-MX")
        #expect(matchLocale("ja-jp", among: legacy) == "ja-JP")
    }

    @Test("same language and region, the script dropped")
    func region() {
        #expect(matchLocale("zh-Hant-TW", among: legacy) == "zh-TW")
        #expect(matchLocale("zh-Hans-CN", among: legacy) == "zh-CN")
        #expect(matchLocale("zh-Hant", among: legacy) == "zh-TW")
        #expect(matchLocale("zh-Hant", among: ["zh-CN", "zh-HK"]) == "zh-HK")
    }

    @Test("a region it doesn't have: the language's home region, else its first")
    func language() {
        #expect(matchLocale("de-LU", among: legacy) == "de-DE")
        #expect(matchLocale("fr", among: legacy) == "fr-FR")
        #expect(matchLocale("tr", among: legacy) == "tr-TR")
        #expect(matchLocale("en-TR", among: legacy) == "en-US")
        #expect(matchLocale("zh", among: legacy) == "zh-CN")
        #expect(matchLocale("es-AR", among: legacy) == "es-ES")
        #expect(matchLocale("de-LU", among: ["de-AT", "de-CH"]) == "de-AT")
    }

    @Test("an unknown language: none")
    func unknown() {
        #expect(matchLocale("ka-GE", among: legacy) == nil)
        #expect(matchLocale("", among: legacy) == nil)
    }
}

@Suite("Joining transcript pieces")
struct JoinTranscriptTests {
    @Test("a space between words in spaced scripts")
    func spaced() {
        #expect(joinTranscript("merhaba ", " dünya") == "merhaba dünya")
        #expect(joinTranscript("привет", "мир") == "привет мир")
        #expect(joinTranscript("", "hello") == "hello")
    }

    @Test("no space in scripts written without spaces")
    func unspaced() {
        #expect(joinTranscript("今日は", "いい天気です。") == "今日はいい天気です。")
        #expect(joinTranscript("你好", "世界") == "你好世界")
        #expect(joinTranscript("สวัสดี", "ครับ") == "สวัสดีครับ")
    }
}

@Suite("A legacy request's final text")
struct LegacyFinalTextTests {
    @Test("an empty final after a silence keeps the last partial (auto-send lost the text)")
    func emptyFinal() {
        #expect(legacyFinalText("", lastPartial: "Merhaba nasılsın") == "Merhaba nasılsın")
        #expect(legacyFinalText("  ", lastPartial: "Merhaba nasılsın") == "Merhaba nasılsın")
    }

    @Test("a final with text is the request's text, even when it differs from the partials")
    func finalWithText() {
        #expect(legacyFinalText("Merhaba, nasılsın?", lastPartial: "merhaba nasılsın") == "Merhaba, nasılsın?")
        #expect(legacyFinalText("", lastPartial: "") == "")
    }
}
