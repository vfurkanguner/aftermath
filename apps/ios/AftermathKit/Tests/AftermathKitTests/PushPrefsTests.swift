@testable import AftermathKit
import Foundation
import XCTest

final class PushPrefsTests: XCTestCase {
    func testTheAnswerDecodesAndMissingSwitchesReadAsOn() throws {
        let full = try JSONValue.object([
            "prefs": .object(["approvals": .bool(false), "turns": .bool(true), "cards": .bool(false)]),
            "registered": .bool(true), "configured": .bool(true),
        ]).decode(PushPrefsAnswer.self)
        XCTAssertEqual(full, PushPrefsAnswer(prefs: PushPrefs(approvals: false, turns: true, cards: false), registered: true, configured: true))

        let sparse = try JSONValue.object(["prefs": .object(["turns": .bool(false)]), "extra": .string("x")]).decode(PushPrefsAnswer.self)
        XCTAssertEqual(sparse, PushPrefsAnswer(prefs: PushPrefs(turns: false), registered: false, configured: false))
    }

    func testTheSetPayloadCarriesAllThreeSwitches() {
        XCTAssertEqual(PushPrefs(approvals: true, turns: false, cards: true).payload, .object(["prefs": .object(["approvals": .bool(true), "turns": .bool(false), "cards": .bool(true)])]))
    }

    func testNoKeyWinsOverEverythingElse() {
        let noKey = PushPrefsAnswer(prefs: PushPrefs(), registered: true, configured: false)
        XCTAssertEqual(PushSettingsState(answer: noKey, permission: .denied), .noKey)
        XCTAssertEqual(PushSettingsState(answer: noKey, permission: .allowed), .noKey)
    }

    func testAPhoneThatRefusesNotificationsStillShowsTheSwitches() {
        let ok = PushPrefsAnswer(prefs: PushPrefs(cards: false), registered: false, configured: true)
        XCTAssertEqual(PushSettingsState(answer: ok, permission: .denied), .switches(PushPrefs(cards: false), phoneDenied: true))
        XCTAssertEqual(PushSettingsState(answer: ok, permission: .allowed), .switches(PushPrefs(cards: false), phoneDenied: false))
        XCTAssertEqual(PushSettingsState(answer: ok, permission: .undetermined), .switches(PushPrefs(cards: false), phoneDenied: false))
    }

    func testTheTags() {
        XCTAssertEqual(RpcTag.getPushPrefs, "GetPushPrefs")
        XCTAssertEqual(RpcTag.setPushPrefs, "SetPushPrefs")
    }

    func testNotADeviceReadsAsWords() {
        XCTAssertEqual(RpcFailure.fail(tag: "PushNotADevice", error: .object([:])).message, "The Mac doesn't know this iPhone as a paired device.")
    }

    // MARK: over a client

    func client(_ answer: @escaping @Sendable (String, JSONValue, String) -> JSONValue) async -> (RpcClient, FakeSocket) {
        let socket = FakeSocket()
        socket.onSend = { text in
            guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), let id = v["id"]?.stringValue, let tag = v["tag"]?.stringValue else { return }
            socket.push(answer(tag, v["payload"] ?? .null, id))
        }
        let c = RpcClient(socket: socket, pingInterval: nil)
        await c.start()
        return (c, socket)
    }

    func testReadsAndWritesThePrefs() async throws {
        let (c, socket) = await client { tag, _, id in
            tag == RpcTag.getPushPrefs
                ? FakeHost.success(id, .object(["prefs": .object(["approvals": .bool(true), "turns": .bool(false), "cards": .bool(true)]), "registered": .bool(true), "configured": .bool(true)]))
                : FakeHost.success(id, .null)
        }
        let answer = try await c.pushPrefs()
        XCTAssertEqual(answer.prefs, PushPrefs(turns: false))
        XCTAssertTrue(answer.configured)

        try await c.setPushPrefs(PushPrefs(approvals: false, turns: false))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("GetPushPrefs"), .string("SetPushPrefs")])
        XCTAssertEqual(socket.sentJSON[1]["payload"], PushPrefs(approvals: false, turns: false).payload)
    }

    func testAFailedWriteThrowsTheHostsTag() async {
        let (c, _) = await client { _, _, id in NewChatTests.failure(id, "DbError") }
        do {
            try await c.setPushPrefs(PushPrefs())
            XCTFail("should fail")
        } catch {
            XCTAssertEqual((error as? RpcFailure)?.message, "The Mac couldn't read its database.")
        }
    }
}
