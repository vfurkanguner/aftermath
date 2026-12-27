import XCTest
@testable import AftermathKit

final class SpeechTranscriptTests: XCTestCase {
    private func heard(_ results: [(String, Bool, TimeInterval)]) -> String {
        var t = SpeechTranscript()
        for (words, ended, gap) in results { t.hear(words, ended: ended, gap: gap) }
        return t.text
    }

    func testWordsBeforeAPauseStayWhenTheRecognizerStartsOver() {
        XCTAssertEqual(heard([
            ("Bunu", false, 0.2), ("Bunu düzelt", false, 0.2), ("Bunu düzelt lütfen", true, 0.4),
            ("Sonra", false, 2), ("Sonra testleri çalıştır", false, 0.3),
        ]), "Bunu düzelt lütfen Sonra testleri çalıştır")
    }

    func testAStartOverWithoutItsMarkIsSeenToo() {
        XCTAssertEqual(heard([("fix the login page", false, 0.2), ("then", false, 1.8), ("then run it", false, 0.2)]), "fix the login page then run it")
        // It begins with the same word as before.
        XCTAssertEqual(heard([("bunu düzelt ve bunu sil", false, 0.2), ("bunu", false, 1.8), ("bunu test et", false, 0.2)]), "bunu düzelt ve bunu sil bunu test et")
        XCTAssertEqual(heard([("Merhaba", false, 0.2), ("bugün", false, 1.5)]), "Merhaba bugün")
    }

    func testARevisionReplacesTheWords() {
        XCTAssertEqual(heard([("I scream", false, 0.2), ("ice cream", false, 0.2), ("ice cream please", false, 0.2)]), "ice cream please")
        XCTAssertEqual(heard([("mer haba", false, 0.2), ("merhaba", false, 0.2)]), "merhaba")
    }

    func testAPhraseThatEndedAndGoesOnIsNotDoubled() {
        XCTAssertEqual(heard([("Fix the page", true, 0.2), ("Fix the page.", true, 0.1), ("Fix the page. Then run", false, 2)]), "Fix the page. Then run")
    }

    func testAFinalResultWithEverythingReplacesTheParts() {
        XCTAssertEqual(heard([("fix the login page", true, 0.2), ("then", false, 2), ("Fix the login page, then", true, 0.5)]), "Fix the login page, then")
    }

    func testAnEmptyResultKeepsTheWords() {
        XCTAssertEqual(heard([("hello there", false, 0.2), ("", true, 3)]), "hello there")
    }

    func testThreePhrases() {
        XCTAssertEqual(heard([("one two", true, 0.2), ("three", true, 2), ("four", false, 2)]), "one two three four")
    }

    func testANewRunGoesOnAfterTheLast() {
        var t = SpeechTranscript()
        t.hear("hello there", ended: false, gap: 0)
        t.settle()
        t.hear("hello again", ended: false, gap: 0.1)
        XCTAssertEqual(t.text, "hello there hello again")
    }

    func testNoSpaceBetweenJapanesePhrases() {
        XCTAssertEqual(heard([("今日は", true, 0.2), ("東京", false, 2)]), "今日は東京")
    }
}

final class DictationTextTests: XCTestCase {
    func testWordsGoAfterTheDraft() {
        var d = DictationText("Note")
        d.hear("hello")
        d.hear("hello there")
        XCTAssertEqual(d.text, "Note hello there")
        XCTAssertEqual(d.withoutSpeech, "Note")
    }

    func testWordsGoToTheCaret() {
        var d = DictationText("Fix page now", caret: 4)
        d.hear("the login")
        XCTAssertEqual(d.text, "Fix the login page now")
    }

    func testTypingAfterTheWordsStaysAndSpeechGoesOnAfterIt() {
        var d = DictationText("")
        d.hear("hello")
        for typed in ["hello ", "hello X", "hello XY"] { d.edit(typed) }
        d.hear("hello there")
        XCTAssertEqual(d.text, "hello XY there")
        d.hear("hello there friend")
        XCTAssertEqual(d.text, "hello XY there friend")
        XCTAssertEqual(d.withoutSpeech, " XY")
    }

    func testACorrectionInTheWordsStays() {
        var d = DictationText("")
        d.hear("fix teh page")
        d.edit("fix the page")
        d.hear("fix teh page now")
        XCTAssertEqual(d.text, "fix the page now")
    }

    func testTypingBeforeTheWordsLeavesThemLive() {
        var d = DictationText("Note")
        d.hear("I scream")
        d.edit("Notes I scream")
        d.hear("ice cream")
        XCTAssertEqual(d.text, "Notes ice cream")
    }

    func testClearedWordsDoNotComeBack() {
        var d = DictationText("")
        d.hear("wrong words")
        d.edit("")
        d.hear("wrong words right ones")
        XCTAssertEqual(d.text, "right ones")
    }

    func testClearedWordsDoNotComeBackWithoutSpacesBetweenWords() {
        var d = DictationText("")
        d.hear("今日は")
        d.edit("")
        d.hear("今日は東京")
        XCTAssertEqual(d.text, "東京")
    }

    func testCancelAfterACorrectionLeavesNoLetters() {
        var d = DictationText("Keep")
        d.hear("helo you")
        d.edit("Keep hello you")
        XCTAssertEqual(d.withoutSpeech, "Keep")
    }

    func testTheCaretFollowsWordsPutBeforeOrAtIt() {
        XCTAssertEqual(DictationText.caret(5, from: "hello", to: "hello there"), 11)
        XCTAssertEqual(DictationText.caret(2, from: "hello", to: "hello there"), 2)
        XCTAssertEqual(DictationText.caret(9, from: "hello end", to: "hello there end"), 15)
    }
}
