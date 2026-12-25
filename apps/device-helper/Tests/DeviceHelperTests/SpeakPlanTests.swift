@testable import DeviceHelper
import Testing

@Suite("Which voice reads a reply aloud")
struct SpeakPlanTests {
    private let yelda = VoiceOffer(id: "yelda", name: "Yelda", language: "tr-TR", quality: 1, novelty: false)
    private let samantha = VoiceOffer(id: "samantha", name: "Samantha", language: "en-US", quality: 1, novelty: false)
    private let daniel = VoiceOffer(id: "daniel", name: "Daniel", language: "en-GB", quality: 1, novelty: false)
    private let zoe = VoiceOffer(id: "zoe", name: "Zoe", language: "en-US", quality: 3, novelty: false)
    private let bells = VoiceOffer(id: "bells", name: "Bells", language: "en-US", quality: 3, novelty: true)

    @Test("the owner's voice reads its own language, never another")
    func wanted() {
        let voices = [samantha, daniel, yelda]
        #expect(chooseVoice(language: "en", wanted: "daniel", voices: voices, systemVoice: "samantha") == "daniel")
        #expect(chooseVoice(language: "tr", wanted: "daniel", voices: voices, systemVoice: nil) == "yelda")
        #expect(chooseVoice(language: nil, wanted: "daniel", voices: voices, systemVoice: nil) == "daniel")
    }

    @Test("without one: the best quality, then the system's choice, then the home region")
    func automatic() {
        #expect(chooseVoice(language: "en", wanted: "", voices: [samantha, daniel, zoe, bells], systemVoice: "samantha") == "zoe")
        #expect(chooseVoice(language: "en", wanted: "", voices: [samantha, daniel], systemVoice: "daniel") == "daniel")
        #expect(chooseVoice(language: "en", wanted: "", voices: [daniel, samantha], systemVoice: nil) == "samantha")
    }

    @Test("no voice for the language, or none told: the system's own")
    func none() {
        #expect(chooseVoice(language: "tr", wanted: "", voices: [samantha, bells], systemVoice: nil) == nil)
        #expect(chooseVoice(language: nil, wanted: "gone", voices: [samantha], systemVoice: nil) == nil)
    }

    @Test("a short Turkish reply with English names in it is Turkish")
    func detects() {
        #expect(detectLanguage("Testler geçti, branch'i main'e merge ettim.") == "tr")
        #expect(detectLanguage("The tests pass and the branch is merged.") == "en")
    }
}
