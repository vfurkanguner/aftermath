// Which voice reads a reply aloud, decided from the voices on this Mac. Pure (no AVFAudio), so it is
// unit-tested (Tests/DeviceHelperTests).

import Foundation

/// One voice installed on this Mac.
struct VoiceOffer: Equatable, Sendable {
    let id: String
    let name: String
    /// BCP-47 ("tr-TR").
    let language: String
    /// 1 default, 2 enhanced, 3 premium (AVSpeechSynthesisVoiceQuality).
    let quality: Int
    /// A joke voice (Bells, Boing): offered nowhere, chosen never.
    let novelty: Bool
}

/// "tr-TR" → "tr".
func baseLanguage(_ tag: String) -> String {
    tag.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map { $0.lowercased() } ?? ""
}

/// The id of the voice that reads a text in `language`, or nil for the system's own.
///
/// The owner's voice (`wanted`) when it speaks that language (or the language is unknown); else the
/// best one installed for it, where the system's choice (`systemVoice`) wins among equals. A voice of
/// another language is never used: Turkish read by an English voice can't be understood.
func chooseVoice(language: String?, wanted: String, voices: [VoiceOffer], systemVoice: String?) -> String? {
    let base = language.map(baseLanguage)
    if let voice = voices.first(where: { $0.id == wanted }), base == nil || baseLanguage(voice.language) == base {
        return voice.id
    }
    guard let base else { return nil }
    let speaking = voices.filter { !$0.novelty && baseLanguage($0.language) == base }
    guard let best = speaking.map(\.quality).max() else { return nil }
    let top = speaking.filter { $0.quality == best }
    if let system = top.first(where: { $0.id == systemVoice }) { return system.id }
    let home = matchLocale(base, among: top.map(\.language))
    return (top.first(where: { $0.language == home }) ?? top.first)?.id
}
