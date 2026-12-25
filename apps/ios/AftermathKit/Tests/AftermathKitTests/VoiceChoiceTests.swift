import XCTest
@testable import AftermathKit

final class VoiceChoiceTests: XCTestCase {
    let supported = ["en-AU", "en-US", "de-DE", "pt-PT", "pt-BR", "tr-TR"]

    func testTheIPhonesFirstLanguageThatCanBeHeard() {
        XCTAssertEqual(VoiceChoice.first(of: ["tr-TR", "en-US"], in: supported), "tr-TR")
        XCTAssertEqual(VoiceChoice.first(of: ["kk-KZ", "en-TR"], in: supported), "en-US")
        XCTAssertEqual(VoiceChoice.first(of: ["pt-AO"], in: supported), "pt-BR")
        XCTAssertEqual(VoiceChoice.first(of: ["zh-Hant-TW"], in: ["zh-CN", "zh-TW"]), "zh-TW")
        XCTAssertNil(VoiceChoice.first(of: ["kk-KZ"], in: supported))
    }

    func testTheNearOnesHoldTheIPhonesTheOneInUseAndEnglish() {
        XCTAssertEqual(VoiceChoice.near(["en-TR", "tr-TR"], in: supported, with: "de-DE"), ["en-US", "tr-TR", "de-DE"])
    }

    func testAnAnswerIsReadInTheLanguageItIsWrittenIn() {
        XCTAssertEqual(VoiceChoice.language(of: "Testleri çalıştırdım, hepsi geçti ve değişiklikleri kaydettim.", else: "en-US"), "tr-TR")
        XCTAssertEqual(VoiceChoice.language(of: "I ran the tests and all of them passed.", else: "tr-TR"), "en-US")
        XCTAssertEqual(VoiceChoice.language(of: "I ran the tests and all of them passed.", else: "en-GB"), "en-GB")
        XCTAssertEqual(VoiceChoice.language(of: "OK", else: "tr-TR"), "tr-TR")
    }
}
