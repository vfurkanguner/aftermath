import CryptoKit
import XCTest
@testable import AftermathKit

/// Steering from the phone (iPhone spec §1, §7.3): the request payloads match
/// `packages/contracts/src/rpc.ts`, and the composer queues while a turn runs.
final class SteerPayloadTests: XCTestCase {
    func wire(_ call: SteerCall) -> String { "\(call.tag) \(call.payload.compactText)" }

    func testMessageAndTurnCalls() {
        XCTAssertEqual(wire(.send(threadId: "t", text: "hi")), #"SendMessage {"text":"hi","threadId":"t"}"#)
        XCTAssertEqual(wire(.queue(threadId: "t", text: "next")), #"QueueMessage {"text":"next","threadId":"t"}"#)
        XCTAssertEqual(wire(.removeQueued(threadId: "t", id: "q1")), #"RemoveQueuedMessage {"id":"q1","threadId":"t"}"#)
        XCTAssertEqual(wire(.sendQueuedNow(threadId: "t")), #"SendQueuedNow {"threadId":"t"}"#)
        XCTAssertEqual(wire(.interrupt(threadId: "t")), #"InterruptTurn {"threadId":"t"}"#)
        XCTAssertEqual(wire(.stopSubagent(threadId: "t", runId: "toolu_1")), #"StopSubagent {"runId":"toolu_1","threadId":"t"}"#)
    }

    func testApprovalAnswers() {
        func respond(_ a: ApprovalAnswer) -> String { wire(.respond(threadId: "t", requestId: "r", a)) }
        XCTAssertEqual(respond(.decide(.approve)), #"RespondToApproval {"decision":"approve","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.decide(.deny)), #"RespondToApproval {"decision":"deny","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.decide(.approveAlways)), #"RespondToApproval {"decision":"approve-always","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.decide(.approveFolder)), #"RespondToApproval {"decision":"approve-folder","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.answers(["Which?": "A, B"])), #"RespondToApproval {"answers":{"Which?":"A, B"},"decision":"approve","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.approvePlan(.ask)), #"RespondToApproval {"decision":"approve","mode":"ask","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.revisePlan(feedback: "  smaller steps \n")), #"RespondToApproval {"decision":"deny","feedback":"smaller steps","requestId":"r","threadId":"t"}"#)
        // Empty words are no feedback.
        XCTAssertEqual(respond(.revisePlan(feedback: "  ")), #"RespondToApproval {"decision":"deny","requestId":"r","threadId":"t"}"#)
        XCTAssertEqual(respond(.skip), #"RespondToApproval {"decision":"deny","requestId":"r","threadId":"t"}"#)
    }

    func testGrantMediaPayloadAndCap() {
        XCTAssertEqual(MediaGrant.attachmentPayload("a1").compactText, #"{"source":{"attachmentId":"a1","kind":"attachment"}}"#)
        XCTAssertEqual(MediaGrant.cap(of: "/files?cap=abc_-1"), "abc_-1")
        XCTAssertNil(MediaGrant.cap(of: "/files?cap="))
        XCTAssertNil(MediaGrant.cap(of: "/device?cap=x"))
        XCTAssertNil(MediaGrant.cap(of: "http://evil/files?cap=x"))
    }
}

final class ComposerTests: XCTestCase {
    func testQueuesWhileATurnRunsOrMessagesWait() {
        XCTAssertFalse(Composer.queues(status: .idle, turnRunning: false, queued: 0))
        XCTAssertTrue(Composer.queues(status: .idle, turnRunning: true, queued: 0))
        XCTAssertTrue(Composer.queues(status: .running, turnRunning: false, queued: 0))
        XCTAssertTrue(Composer.queues(status: .awaitingApproval, turnRunning: false, queued: 0))
        XCTAssertTrue(Composer.queues(status: .idle, turnRunning: false, queued: 1))
        XCTAssertFalse(Composer.queues(status: nil, turnRunning: false, queued: 0))
    }

    /// A client whose host answers each tag with `answer`.
    func client(_ answer: @escaping @Sendable (String, String) -> JSONValue) async -> (RpcClient, FakeSocket) {
        let socket = FakeSocket()
        socket.onSend = { text in
            guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), let id = v["id"]?.stringValue, let tag = v["tag"]?.stringValue else { return }
            socket.push(answer(tag, id))
        }
        let c = RpcClient(socket: socket, pingInterval: nil)
        await c.start()
        return (c, socket)
    }

    func testSendTrimsAndSends() async throws {
        let (c, socket) = await client { _, id in FakeHost.success(id, .object(["turnId": .string("u9")])) }
        let out = try await Composer.send("  hello \n", threadId: "t", queue: false, via: c)
        XCTAssertEqual(out, .sent(turnId: "u9"))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("SendMessage")])
        XCTAssertEqual(socket.sentJSON.first?["payload"], .object(["threadId": .string("t"), "text": .string("hello")]))
    }

    func testQueueGoesStraightToTheQueue() async throws {
        let (c, socket) = await client { _, id in FakeHost.success(id, .object(["id": .string("q1")])) }
        let out = try await Composer.send("later", threadId: "t", queue: true, via: c)
        XCTAssertEqual(out, .queued(id: "q1"))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("QueueMessage")])
    }

    func testABusyThreadQueuesInstead() async throws {
        let (c, socket) = await client { tag, id in
            tag == "SendMessage"
                ? .object(["_tag": .string("Exit"), "requestId": .string(id), "exit": .object(["_tag": .string("Failure"), "cause": .array([.object(["_tag": .string("Fail"), "error": .object(["_tag": .string("ThreadBusy")])])])])])
                : FakeHost.success(id, .object(["id": .string("q2")]))
        }
        let out = try await Composer.send("hi", threadId: "t", queue: false, via: c)
        XCTAssertEqual(out, .queued(id: "q2"))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("SendMessage"), .string("QueueMessage")])
    }

    func testOtherFailuresAreNotQueued() async throws {
        let (c, socket) = await client { _, id in
            .object(["_tag": .string("Exit"), "requestId": .string(id), "exit": .object(["_tag": .string("Failure"), "cause": .array([.object(["_tag": .string("Fail"), "error": .object(["_tag": .string("NotFound")])])])])])
        }
        do {
            _ = try await Composer.send("hi", threadId: "t", queue: false, via: c)
            XCTFail("should fail")
        } catch let f as RpcFailure {
            XCTAssertEqual(f.message, "Not found on the Mac.")
        }
        XCTAssertEqual(socket.sentJSON.count, 1)
    }
}

final class ApprovalOfferTests: XCTestCase {
    func approval(_ tool: String = "Bash", reason: String = "ask-mode", allow: AllowAlways = .no, folder: String? = nil, decision: String? = nil, app: Bool = false, input: JSONValue = .null) -> ApprovalPart {
        ApprovalPart(requestId: "r", toolName: tool, input: input, reason: reason, path: nil, allowAlways: allow, folder: folder, decision: decision, decidedBy: nil, answers: nil, planMode: nil, feedback: nil, app: app)
    }

    func testOfferedDecisionsFollowTheRequest() {
        XCTAssertEqual(approval().offeredDecisions, [.deny, .approve])
        XCTAssertEqual(approval(allow: .yes).offeredDecisions, [.deny, .approveAlways, .approve])
        // Never "always" on an outside-cwd ask.
        XCTAssertEqual(approval(reason: "outside-cwd", allow: .yes).offeredDecisions, [.deny, .approve])
        XCTAssertEqual(approval(reason: "outside-cwd", allow: .folder, folder: "/repo").offeredDecisions, [.deny, .approveFolder, .approve])
        XCTAssertEqual(approval(allow: .folder).offeredDecisions, [.deny, .approve])
    }

    func testAnswerableOnlyWhilePendingInARunningTurnOrAnApp() {
        var turn = TurnView(turnId: "u")
        XCTAssertTrue(turn.isAnswerable(approval()))
        XCTAssertFalse(turn.isAnswerable(approval(decision: "approve")))
        turn.state = .completed
        XCTAssertFalse(turn.isAnswerable(approval()))
        XCTAssertTrue(turn.isAnswerable(approval(app: true)))
    }

    func testPlanText() {
        XCTAssertEqual(approval("ExitPlanMode", input: .object(["plan": .string("  1. do it\n")])).planText, "1. do it")
        XCTAssertEqual(approval("ExitPlanMode").planText, "")
        XCTAssertTrue(approval("ExitPlanMode").isPlan)
        XCTAssertTrue(approval("AskUserQuestion").isQuestion)
    }
}

final class QuestionTests: XCTestCase {
    let input: JSONValue = .object(["questions": .array([
        .object(["question": .string("Which db?"), "header": .string("DB"), "multiSelect": .bool(false), "options": .array([
            .object(["label": .string("Postgres"), "description": .string("relational")]),
            .object(["label": .string("Redis")]),
            .object(["description": .string("no label: dropped")]),
        ])]),
        .object(["question": .string("Which extras?"), "multiSelect": .bool(true), "options": .array([
            .object(["label": .string("Cache")]), .object(["label": .string("Queue")]),
        ])]),
        .object(["header": .string("no question: dropped")]),
        .string("junk"),
    ])])

    func testParseDropsWhatItCantDraw() {
        let qs = Questions.parse(input)
        XCTAssertEqual(qs.map(\.question), ["Which db?", "Which extras?"])
        XCTAssertEqual(qs[0].options.map(\.label), ["Postgres", "Redis"])
        XCTAssertEqual(qs[0].options[0].description, "relational")
        XCTAssertFalse(qs[0].multiSelect)
        XCTAssertTrue(qs[1].multiSelect)
        XCTAssertEqual(Questions.parse(.object([:])), [])
    }

    func testChoicesAndAnswers() {
        let qs = Questions.parse(input)
        var single = Questions.toggle(qs[0], QuestionChoice(), "Redis")
        single = Questions.toggle(qs[0], single, "Postgres")
        XCTAssertEqual(single.picked, ["Postgres"])
        var multi = Questions.toggle(qs[1], QuestionChoice(), "Queue")
        multi = Questions.toggle(qs[1], multi, "Cache")
        // In Claude's order, not the tap order.
        XCTAssertEqual(Questions.answer(qs[1], multi), "Cache, Queue")
        XCTAssertNil(Questions.answers(qs, [single]))
        XCTAssertEqual(Questions.answers(qs, [single, multi]), ["Which db?": "Postgres", "Which extras?": "Cache, Queue"])
        // "Other" needs words; with them it replaces a single choice and joins a multi one.
        var other = Questions.toggle(qs[0], single, nil)
        XCTAssertNil(Questions.answer(qs[0], other))
        other.otherText = " SQLite "
        XCTAssertEqual(Questions.answer(qs[0], other), "SQLite")
        var multiOther = Questions.toggle(qs[1], multi, nil)
        multiOther.otherText = "Search"
        XCTAssertEqual(Questions.answer(qs[1], multiOther), "Cache, Queue, Search")
        XCTAssertNil(Questions.answers([], []))
    }
}

final class ThreadQueueDecodeTests: XCTestCase {
    func testQueueSubagentsAndPauseAreRead() throws {
        let json = #"{"id":"t","projectId":"p","title":"T","status":"running","updatedAt":"2026-12-07","queue":[{"id":"q1","text":"next","attachments":[],"createdAt":"x"},{"broken":1}],"queuePaused":"interrupted","subagents":[{"id":"toolu_1","description":"Explore","state":"running"},{"id":"toolu_2","description":"Old","state":"done"}]}"#
        let t = try JSONDecoder().decode(ThreadSummary.self, from: Data(json.utf8))
        XCTAssertEqual(t.queue, [QueuedMessage(id: "q1", text: "next", createdAt: "x")])
        XCTAssertEqual(t.queuePaused, "interrupted")
        XCTAssertEqual(t.subagents.filter(\.isRunning).map(\.id), ["toolu_1"])
        let bare = try JSONDecoder().decode(ThreadSummary.self, from: Data(#"{"id":"t","projectId":"p","title":"T","status":"idle","updatedAt":"x"}"#.utf8))
        XCTAssertEqual(bare.queue, [])
        XCTAssertNil(bare.queuePaused)
        XCTAssertEqual(bare.subagents, [])
    }
}

/// Images (spec §7.4): granted, fetched signed on the live route, cached on disk by cap.
final class MediaLoaderTests: XCTestCase {
    let lan = "192.168.1.5:7801"

    func testAGrantedFileIsFetchedSignedAndThenServedFromTheCache() async throws {
        let host = FakeHost(reachable: [lan])
        let grants = SeqLog()
        host.handler = { tag, payload, id, socket in
            switch tag {
            case "GetHostInfo": socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Studio")])))
            case "GrantMedia":
                grants.append(1)
                // a1 → CAP1, a2 → CAP2.
                let n = payload["source"]?["attachmentId"]?.stringValue == "a2" ? "2" : "1"
                XCTAssertEqual(payload, MediaGrant.attachmentPayload("a\(n)"))
                socket.push(FakeHost.success(id, .object(["url": .string("/files?cap=CAP\(n)"), "mime": .string("image/png"), "kind": .string("image"), "size": .number(3)])))
            default: break
            }
        }
        host.files = { _ in (200, Data([1, 2, 3])) }
        let key = SoftDeviceKey()
        let conn = HostConnection(host: PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true), key: key, transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("files-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let loader = MediaLoader(cache: FileCache(directory: dir))
        let first = try await loader.attachment("a1", on: conn)
        XCTAssertEqual(first, Data([1, 2, 3]))
        let request = try XCTUnwrap(host.fetched.first)
        XCTAssertEqual(request.url?.absoluteString, "http://\(lan)/files?cap=CAP1")
        // Signed over `GET /files?cap=CAP1`.
        let h = request.allHTTPHeaderFields ?? [:]
        XCTAssertEqual(h["Aftermath-Device"], "dev-1")
        let sig = try XCTUnwrap(Base64URL.decode(try XCTUnwrap(h["Aftermath-Sig"])))
        let pub = try P256.Signing.PublicKey(x963Representation: key.publicPoint)
        XCTAssertTrue(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: canonicalRequest(hostId: host.hostId, method: "GET", pathAndQuery: "/files?cap=CAP1", ts: h["Aftermath-Ts"]!, nonce: h["Aftermath-Nonce"]!)))

        // The second load is granted again but read from disk; the cache file is not named by the cap.
        let second = try await loader.attachment("a1", on: conn)
        XCTAssertEqual(second, first)
        XCTAssertEqual(host.fetched.count, 1)
        XCTAssertEqual(grants.all.count, 2)
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        XCTAssertEqual(names.count, 1)
        XCTAssertFalse(try XCTUnwrap(names.first, "names: \(names) in \(dir.path)").contains("CAP1"))

        // Each fetch has its own signature: a new cap is fetched with a fresh nonce.
        _ = try await loader.attachment("a2", on: conn)
        XCTAssertEqual(host.fetched.count, 2)
        XCTAssertEqual(Set(host.fetched.map { $0.value(forHTTPHeaderField: "Aftermath-Nonce") }).count, 2)
        await conn.stop()
    }

    func testRefusalsAndLimits() async throws {
        let host = FakeHost(reachable: [lan])
        host.handler = { tag, _, id, socket in
            if tag == "GetHostInfo" { socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Studio")]))) }
        }
        host.files = { _ in (404, Data()) }
        let conn = HostConnection(host: PairedHost(hostId: host.hostId, hostPub: host.hostPub, hostName: "Studio", deviceId: "dev-1", routes: [lan], owner: true), key: SoftDeviceKey(), transport: host, backoff: Backoff(jitter: { 0.01 }), pingInterval: nil)
        // Not connected: nothing is signed.
        do { _ = try await conn.signedRequest("/files?cap=x"); XCTFail("not connected") } catch {
            XCTAssertEqual(error as? RpcFailure, .disconnected)
        }
        await conn.start()
        try await eventually("connected") { await conn.state == .connected(route: self.lan) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("files-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let loader = MediaLoader(cache: FileCache(directory: dir), maxBytes: 10)
        do { _ = try await loader.load(MediaGrant(url: "/files?cap=a", mime: "image/png", kind: "image", size: 3), on: conn); XCTFail("404") } catch {
            XCTAssertEqual(error as? FileLoadError, .status(404))
        }
        do { _ = try await loader.load(MediaGrant(url: "/files?cap=b", mime: "image/png", kind: "image", size: 11), on: conn); XCTFail("too large") } catch {
            XCTAssertEqual(error as? FileLoadError, .tooLarge(11))
        }
        do { _ = try await loader.load(MediaGrant(url: "/elsewhere", mime: "image/png", kind: "image", size: 1), on: conn); XCTFail("bad grant") } catch {
            XCTAssertEqual(error as? FileLoadError, .badGrant)
        }
        await conn.stop()
    }

    func testTheCacheDropsTheLeastRecentlyUsedPastItsLimit() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("files-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = FileCache(directory: dir, limitBytes: 10)
        cache.store(Data(repeating: 1, count: 6), for: "a")
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -60)], ofItemAtPath: cache.url(for: "a").path)
        cache.store(Data(repeating: 2, count: 6), for: "b")
        XCTAssertNil(cache.data(for: "a"))
        XCTAssertEqual(cache.data(for: "b"), Data(repeating: 2, count: 6))
    }
}
