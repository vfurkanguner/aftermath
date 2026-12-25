import XCTest
@testable import AftermathKit

final class NaturalVoiceTests: XCTestCase {
    func testPiecesFitTheVoiceAndLoseNoWord() {
        let text = "Testleri çalıştırdım, hepsi geçti. Bağlantı artık mobil veride kesilmiyor, çünkü çalışan bağlantı yenisi açılmadan kapatılmıyor, eskisi de ancak ondan sonra bırakılıyor ve bunu üç kez denedim.\n\nŞimdi telefona kuruyorum!"
        let pieces = NaturalVoiceText.pieces(text, language: "tr")
        XCTAssertGreaterThan(pieces.count, 2)
        for p in pieces {
            XCTAssertLessThanOrEqual(NaturalVoiceText.tagged(p, language: "tr").unicodeScalars.count, 128, p)
        }
        XCTAssertEqual(pieces.joined(separator: " ").split(separator: " "), text.split(whereSeparator: \.isWhitespace).map { $0 })
        XCTAssertEqual(NaturalVoiceText.pieces("---\n✅", language: "tr"), [])
        XCTAssertEqual(NaturalVoiceText.pieces(String(repeating: "a", count: 400), language: "en").joined().count, 400)
    }

    func testAnAnswerIsReadWithoutItsMarkup() {
        let answer = "## Bitti\n\n**Testler** geçti, `main` dalında.\n\n```sh\nrm -rf x\n```\n\n- bir\n- [iki](https://a.b/c)\n\nBak: https://a.b/c"
        XCTAssertEqual(NaturalVoiceText.spoken(answer), "Bitti\nTestler geçti, main dalında.\nbir\niki\nBak:")
    }

    func testTextIsCleanedAndEnds() {
        XCTAssertEqual(NaturalVoiceText.tagged("Bitti ✅ `main` dalında", language: "tr"), "<tr>\("Bitti 'main' dalında".decomposedStringWithCompatibilityMapping).</tr>")
        XCTAssertEqual(NaturalVoiceText.code("tr-TR"), "tr")
        XCTAssertNil(NaturalVoiceText.code("zh-CN"))
    }

    func testADownloadGoesOnFromWhereItStoppedAndRefusesDamage() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let good = Data("hello".utf8)
        let hash = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        let files = [NaturalVoiceFiles.File(path: "a/one", bytes: 5, sha256: hash), .init(path: "two", bytes: 5, sha256: hash)]
        let asked = StateBox<[String]>([])
        let bad = StateBox(true)
        let fetch: @Sendable (URL, @escaping @Sendable (Int64) -> Void) async throws -> URL = { url, _ in
            asked.change { $0.append(url.lastPathComponent) }
            let t = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
            try (url.lastPathComponent == "two" && bad.get ? Data("hullo".utf8) : good).write(to: t)
            return t
        }
        do {
            try await NaturalVoiceFiles.download(files, to: folder, fetch: fetch) { _ in }
            XCTFail("a damaged file is refused")
        } catch NaturalVoiceFiles.Failure.damaged {}
        XCTAssertFalse(NaturalVoiceFiles.has(files[1], in: folder))
        bad.change { $0 = false }
        try await NaturalVoiceFiles.download(files, to: folder, fetch: fetch) { _ in }
        XCTAssertEqual(asked.get, ["one", "two", "two"])
        XCTAssertTrue(files.allSatisfy { NaturalVoiceFiles.has($0, in: folder) })
    }

    /// With the files at hand (`AFTERMATH_VOICE_FILES`): real speech, as WAV files beside them.
    func testItSpeaks() async throws {
        guard let path = ProcessInfo.processInfo.environment["AFTERMATH_VOICE_FILES"] else { throw XCTSkip("needs the voice's files") }
        guard #available(macOS 15, iOS 18, *) else { return }
        let folder = URL(filePath: path)
        XCTAssertTrue(NaturalVoiceFiles.complete(in: folder))
        var began = ContinuousClock.now
        let voice = try await NaturalVoice(folder: folder)
        print("loaded in", ContinuousClock.now - began)
        let text = "Testleri çalıştırdım, hepsi geçti. Bağlantı artık mobil veride kesilmiyor. İstersen değişiklikleri şimdi kaydedip telefonuna kurabilirim, yaklaşık 15 dakika sürer."
        for (name, language, words) in [("F1", "tr", text), ("M1", "tr", text), ("F2", "en", "All 290 tests passed. Should I install it on your phone?")] {
            began = .now
            var all: [Float] = []
            for p in NaturalVoiceText.pieces(words, language: language) { all += try await voice.say(p, language: language, voice: name) }
            print(name, "took", ContinuousClock.now - began, "for", Double(all.count) / 44100, "s, peak", all.map(abs).max() ?? 0)
            XCTAssertGreaterThan(all.count, 44100 * 2)
            var wav = Data()
            func put<T>(_ v: T) { withUnsafeBytes(of: v) { wav.append(contentsOf: $0) } }
            wav += Data("RIFF".utf8); put(UInt32(36 + all.count * 2)); wav += Data("WAVEfmt ".utf8)
            put(UInt32(16)); put(UInt16(1)); put(UInt16(1)); put(UInt32(44100)); put(UInt32(88200)); put(UInt16(2)); put(UInt16(16))
            wav += Data("data".utf8); put(UInt32(all.count * 2))
            for s in all { put(Int16(max(-1, min(1, s)) * 32767)) }
            try wav.write(to: folder.deletingLastPathComponent().appending(path: "out-\(name)-\(language).wav"))
        }
    }
}

final class StateBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T
    init(_ value: T) { self.value = value }
    var get: T { lock.withLock { value } }
    func change(_ f: (inout T) -> Void) { lock.withLock { f(&value) } }
}
