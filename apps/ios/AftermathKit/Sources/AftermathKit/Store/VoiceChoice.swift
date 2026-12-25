import Foundation
import NaturalLanguage

/// Which language voice mode hears and speaks, from what the iPhone offers.
public enum VoiceChoice {
    private static func code(_ id: String) -> String { String(id.prefix { $0 != "-" && $0 != "_" }).lowercased() }

    /// The first of `preferred` (the iPhone's languages, in order) that `supported` has: the same
    /// region, or the same language.
    public static func first(of preferred: [String], in supported: [String]) -> String? {
        for want in preferred {
            if let match = match(want, in: supported) { return match }
        }
        return nil
    }

    private static func match(_ want: String, in supported: [String]) -> String? {
        if supported.contains(want) { return want }
        // "zh-Hant-TW" is "zh-TW" there.
        if let region = Locale.Language(identifier: want).region?.identifier, supported.contains(code(want) + "-" + region) { return code(want) + "-" + region }
        let same = supported.filter { code($0) == code(want) }
        // The language's own region first ("en-TR" hears as "en-US").
        let usual = Locale.Language(identifier: code(want)).maximalIdentifier.split(separator: "-").last.map { code(want) + "-" + $0 }
        return same.first { $0 == usual } ?? same.first
    }

    /// The iPhone's languages Speech hears, then English, and the one in use.
    public static func near(_ preferred: [String], in supported: [String], with current: String) -> [String] {
        var out: [String] = []
        for id in preferred.compactMap({ match($0, in: supported) }) + ["en-US", current] where !out.contains(id) { out.append(id) }
        return out
    }

    /// The language `text` is written in, when it is clear; `fallback` otherwise, also when only its
    /// region differs.
    public static func language(of text: String, else fallback: String) -> String {
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(String(text.prefix(2000)))
        guard let (found, sure) = recognizer.languageHypotheses(withMaximum: 1).first, sure > 0.8 else { return fallback }
        if code(found.rawValue) == code(fallback) { return fallback }
        let region = Locale.Language(identifier: found.rawValue).maximalIdentifier.split(separator: "-").last
        return region.map { code(found.rawValue) + "-" + $0 } ?? fallback
    }
}
