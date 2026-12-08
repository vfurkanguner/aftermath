@testable import AftermathKit
import XCTest

/// A host whose `GetPushPrefs` / `SetPushPrefs` answer when the test says so.
@MainActor
final class GatedPushHost {
    var stored = PushPrefs(approvals: true, turns: true, cards: true)
    var readFails: Error?
    var saveFails: Error?
    var holdReads = false
    var holdSaves = false
    private(set) var reads = 0
    private var readWaiters: [CheckedContinuation<Void, Never>] = []
    private var saveWaiters: [CheckedContinuation<Void, Never>] = []

    func model() -> PushSettingsModel {
        PushSettingsModel(
            read: { [self] in
                reads += 1
                let snapshot = stored
                if holdReads { await withCheckedContinuation { readWaiters.append($0) } }
                if let readFails { throw readFails }
                return .switches(snapshot, phoneDenied: false)
            },
            save: { [self] prefs in
                if holdSaves { await withCheckedContinuation { saveWaiters.append($0) } }
                if let saveFails { throw saveFails }
                stored = prefs
            }
        )
    }

    func answerReads() { let w = readWaiters; readWaiters = []; w.forEach { $0.resume() } }
    func answerFirstSave() { saveWaiters.removeFirst().resume() }
    func answerSaves() { let w = saveWaiters; saveWaiters = []; w.forEach { $0.resume() } }
    var waitingReads: Int { readWaiters.count }
    var waitingSaves: Int { saveWaiters.count }
}

@MainActor
final class PushSettingsModelTests: XCTestCase {
    let allOn = PushPrefs(approvals: true, turns: true, cards: true)
    let turnsOff = PushPrefs(approvals: true, turns: false, cards: true)

    /// Lets the main actor run queued tasks until `done` holds.
    func until(_ done: @escaping @MainActor () -> Bool) async {
        var tries = 0
        while !done(), tries < 200 {
            tries += 1
            await Task.yield()
        }
        let ok = done()
        XCTAssertTrue(ok)
    }

    func testAFlipShowsAtOnceAndIsSaved() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        await m.setPush(turnsOff)
        XCTAssertEqual(m.state, .switches(turnsOff, phoneDenied: false))
        XCTAssertEqual(host.stored, turnsOff)
        XCTAssertNil(m.error)
    }

    func testARefusedFlipIsPutBack() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        host.saveFails = RpcFailure.disconnected
        await m.setPush(turnsOff)
        XCTAssertEqual(m.state, .switches(allOn, phoneDenied: false))
        XCTAssertEqual(m.error, "Couldn't save: Not connected.")
    }

    func testOnlyAnUnchangedFlipIsPutBack() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        host.holdSaves = true
        host.saveFails = RpcFailure.disconnected
        let first = Task { await m.setPush(self.turnsOff) }
        await until { host.waitingSaves == 1 }
        let cardsOffToo = PushPrefs(approvals: true, turns: false, cards: false)
        let second = Task { await m.setPush(cardsOffToo) }
        await until { host.waitingSaves == 2 }
        host.answerFirstSave()
        await first.value
        host.answerSaves()
        await second.value
        // The first refusal found a later flip on screen and left it; the second put its own old one back.
        XCTAssertEqual(m.state, .switches(turnsOff, phoneDenied: false))
    }

    func testAReadWhileASaveIsOutWaitsForTheSave() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        host.holdSaves = true
        let save = Task { await m.setPush(self.turnsOff) }
        await until { host.waitingSaves == 1 }
        await m.load() // back to the foreground mid-save: skipped, not read
        XCTAssertEqual(host.reads, 1)
        XCTAssertEqual(m.state, .switches(turnsOff, phoneDenied: false))
        host.answerSaves()
        await save.value
        XCTAssertEqual(host.reads, 2, "read again once the save answered")
        XCTAssertEqual(m.state, .switches(turnsOff, phoneDenied: false))
    }

    func testAReadAnsweredAfterAFlipIsReadAgain() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        host.holdReads = true
        let read = Task { await m.load() } // reads the old "turns on"
        await until { host.waitingReads == 1 }
        host.holdReads = false
        await m.setPush(turnsOff)
        host.answerReads()
        await read.value
        XCTAssertEqual(m.state, .switches(turnsOff, phoneDenied: false))
        XCTAssertEqual(host.reads, 3)
    }

    func testAFailedReloadKeepsTheSwitchesAndDropsTheOldSaveError() async {
        let host = GatedPushHost()
        let m = host.model()
        await m.load()
        host.saveFails = RpcFailure.disconnected
        await m.setPush(turnsOff)
        XCTAssertEqual(m.error, "Couldn't save: Not connected.")
        host.readFails = RpcFailure.disconnected
        await m.load()
        XCTAssertEqual(m.state, .switches(allOn, phoneDenied: false))
        XCTAssertEqual(m.error, "Couldn't refresh: Not connected.")
    }

    func testAFailedFirstReadIsTheGroupsTextWithNoFooterError() async {
        let host = GatedPushHost()
        host.readFails = RpcFailure.disconnected
        let m = host.model()
        await m.load()
        XCTAssertEqual(m.state, .failed("Not connected."))
        XCTAssertNil(m.error)
    }

    func testNothingIsReadWhileTheHostIsConnecting() async {
        let host = GatedPushHost()
        host.readFails = RpcFailure.disconnected
        let m = host.model()
        await m.load(connecting: true)
        XCTAssertEqual(m.state, .loading)
        XCTAssertEqual(host.reads, 0)
        await m.load() // unreachable: now it says why
        XCTAssertEqual(m.state, .failed("Not connected."))
        await m.load(connecting: true) // reconnecting: Loading… again, not the old failure
        XCTAssertEqual(m.state, .loading)
    }
}
