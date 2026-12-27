import XCTest
@testable import AftermathKit

/// Starting work from the phone (iPhone spec §12): the RPC mirrors match `packages/contracts`
/// (`GetNewChatOptions`, `CreateThread`, `SendMessage`, `CreateCard`, the attachment upload), the
/// options decode tolerantly and resolve kept choices, and "New chat" shows only on a 1.2+ host.
final class NewChatTests: XCTestCase {
    func wire(_ call: NewChatCall) -> String { "\(call.tag) \(call.payload.compactText)" }

    static let optionsJSON = #"""
    {"agents":[{"id":"claude","label":"Claude","scripted":false,"models":[{"id":"default","label":"Default"},{"id":"claude-opus-5-5","label":"Opus 5.5"},{"odd":1}]}],
     "accounts":[{"id":"a1","kind":"claude","label":"me@example.com","isDefault":true,"status":"ok"},
                 {"id":"a2","kind":"claude","label":"Work","isDefault":false,"status":"needs-login","extra":true},
                 {"kind":"claude"}],
     "defaults":{"agent":"claude","model":"default","permissionMode":"auto","worktree":false},
     "future":"ignored"}
    """#

    func options() throws -> NewChatOptions {
        try JSONDecoder().decode(NewChatOptions.self, from: Data(Self.optionsJSON.utf8))
    }

    // MARK: feature gate

    func testNewChatNeedsContract12OnOurMajor() {
        XCTAssertFalse(HostFeatures.newChat(contract: nil))
        XCTAssertFalse(HostFeatures.newChat(contract: "1.0"))
        XCTAssertFalse(HostFeatures.newChat(contract: "1.1"))
        XCTAssertTrue(HostFeatures.newChat(contract: "1.2"))
        XCTAssertTrue(HostFeatures.newChat(contract: "1.9"))
        XCTAssertFalse(HostFeatures.newChat(contract: "2.5"))
        XCTAssertFalse(HostFeatures.newChat(contract: "1"))
        XCTAssertEqual(contractMinor("1.12"), 12)
        XCTAssertFalse(HostFeatures.placesThreads(contract: "1.2"))
        XCTAssertTrue(HostFeatures.placesThreads(contract: "1.3"))
        XCTAssertFalse(HostFeatures.placesThreads(contract: nil))
    }

    // MARK: options

    func testOptionsDecodeTolerantly() throws {
        let o = try options()
        XCTAssertEqual(o.agents.map(\.id), ["claude"])
        XCTAssertEqual(o.agents[0].models.map(\.id), ["default", "claude-opus-5-5"])
        XCTAssertEqual(o.accounts.map(\.id), ["a1", "a2"])
        XCTAssertTrue(o.accounts[1].needsLogin)
        XCTAssertEqual(o.defaults, ChatChoice(agent: "claude", model: "default", accountId: nil, mode: .auto, worktree: false))
        // The Mac's defaults with the default account picked.
        XCTAssertEqual(o.initialChoice.accountId, "a1")
    }

    func testOptionsWithoutDefaultsFallBackToTheFirstAgentAndModel() throws {
        let o = try JSONDecoder().decode(NewChatOptions.self, from: Data(#"{"agents":[{"id":"claude","models":[{"id":"m1","label":"M1"}]}],"accounts":[]}"#.utf8))
        XCTAssertEqual(o.defaults.model, "m1")
        XCTAssertEqual(o.defaults.mode, .auto)
        XCTAssertNil(o.initialChoice.accountId)
    }

    func testAnUnknownModeReadsAsAuto() throws {
        let o = try JSONDecoder().decode(NewChatOptions.self, from: Data(#"{"agents":[],"accounts":[],"defaults":{"agent":"claude","model":"default","permissionMode":"yolo","worktree":true}}"#.utf8))
        XCTAssertEqual(o.defaults.mode, .auto)
        XCTAssertTrue(o.defaults.worktree)
    }

    func testAKeptChoiceIsResolvedAgainstWhatTheHostOffersNow() throws {
        let o = try options()
        // Kept as made.
        let kept = ChatChoice(agent: "claude", model: "claude-opus-5-5", accountId: "a2", mode: .plan, worktree: true)
        XCTAssertEqual(o.resolve(kept), kept)
        // A gone model and account fall back; the mode and worktree stay.
        let stale = ChatChoice(agent: "claude", model: "gone", accountId: "gone", mode: .ask, worktree: true)
        XCTAssertEqual(o.resolve(stale), ChatChoice(agent: "claude", model: "default", accountId: "a1", mode: .ask, worktree: true))
        // A gone agent is the defaults.
        XCTAssertEqual(o.resolve(ChatChoice(agent: "codex", model: "x")), o.initialChoice)
        XCTAssertEqual(o.resolve(nil), o.initialChoice)
    }

    // MARK: wire

    func testOptionsCall() {
        XCTAssertEqual(wire(.options), "GetNewChatOptions {}")
    }

    func testCreateThreadPayload() {
        let plain = ChatChoice(agent: "claude", model: "default", accountId: nil, mode: .auto, worktree: false)
        XCTAssertEqual(wire(.createThread(projectId: "p", title: "Fix login", choice: plain)),
                       #"CreateThread {"agent":"claude","model":"default","permissionMode":"auto","projectId":"p","title":"Fix login"}"#)
        let full = ChatChoice(agent: "claude", model: "claude-opus-5-5", accountId: "a2", mode: .plan, worktree: true)
        XCTAssertEqual(wire(.createThread(projectId: "p", title: "T", choice: full)),
                       #"CreateThread {"accountId":"a2","agent":"claude","model":"claude-opus-5-5","permissionMode":"plan","projectId":"p","title":"T","worktree":true}"#)
    }

    /// No project: the key is left out (the host's daily threads), and a kept Worktree choice with it.
    func testCreateThreadWithoutAProject() {
        let choice = ChatChoice(agent: "claude", model: "default", mode: .auto, worktree: true)
        XCTAssertEqual(wire(.createThread(projectId: nil, title: "Hi", choice: choice)),
                       #"CreateThread {"agent":"claude","model":"default","permissionMode":"auto","title":"Hi"}"#)
    }

    func testFirstMessagePayload() {
        XCTAssertEqual(wire(.send(threadId: "t", text: "hi", attachmentIds: [])), #"SendMessage {"text":"hi","threadId":"t"}"#)
        XCTAssertEqual(wire(.send(threadId: "t", text: "look", attachmentIds: ["x1", "x2"])), #"SendMessage {"attachmentIds":["x1","x2"],"text":"look","threadId":"t"}"#)
    }

    func testCreateCardPayload() {
        let c = ChatChoice(agent: "claude", model: "default", accountId: "a1", mode: .auto)
        XCTAssertEqual(wire(.createCard(projectId: "p", column: .backlog, title: "  Fix login ", description: " ", choice: c)),
                       #"CreateCard {"accountId":"a1","agent":"claude","column":"backlog","model":"default","permissionMode":"auto","projectId":"p","title":"Fix login"}"#)
        // Plan mode is not for cards: it asks.
        let plan = ChatChoice(agent: "claude", model: "default", mode: .plan)
        XCTAssertEqual(wire(.createCard(projectId: "p", column: .todo, title: "T", description: "Do it", choice: plan)),
                       #"CreateCard {"agent":"claude","column":"todo","description":"Do it","model":"default","permissionMode":"ask","projectId":"p","title":"T"}"#)
    }

    func testAttachmentPayloads() {
        XCTAssertEqual(AttachmentUpload.beginPayload(name: "IMG_1.jpg", mime: "image/jpeg", size: 300).compactText,
                       #"{"mime":"image/jpeg","name":"IMG_1.jpg","size":300}"#)
        // Standard, padded base64 (`Uint8ArrayFromBase64`), not base64url.
        XCTAssertEqual(AttachmentUpload.chunkPayload(attachmentId: "x", offset: 0, bytes: Data([0xFB, 0xFF])).compactText,
                       #"{"attachmentId":"x","bytes":"+/8=","offset":0}"#)
    }

    // MARK: titles and drafts

    func testTitleFromPromptMatchesTheHost() {
        XCTAssertEqual(NewChat.title(from: "\n  \nFix the login bug\nmore"), "Fix the login bug")
        XCTAssertEqual(NewChat.title(from: "[Image #1] look at  this"), "look at this")
        XCTAssertEqual(NewChat.title(from: "[Image #1]\n"), "New chat")
        XCTAssertEqual(NewChat.title(from: ""), "New chat")
        XCTAssertEqual(NewChat.title(from: String(repeating: "a", count: 80)).count, 60)
    }

    func testDraftsSurviveCodingAndKnowWhenTheyCanGo() throws {
        var d = NewChatDraft(projectId: nil, text: "hi")
        XCTAssertFalse(d.canSend)
        d.pick("p")
        d.choice = ChatChoice(agent: "claude", model: "default", accountId: "a1", mode: .ask, worktree: true)
        d.attachments = [DraftAttachment(id: "1", file: "1.jpg", name: "IMG.jpg", mime: "image/jpeg")]
        XCTAssertTrue(d.canSend)
        XCTAssertEqual(try JSONDecoder().decode(NewChatDraft.self, from: JSONEncoder().encode(d)), d)
        XCTAssertTrue(NewChatDraft(projectId: "p", text: "  ").isEmpty)

        var card = NewCardDraft(projectId: "p", title: " ")
        XCTAssertFalse(card.canCreate)
        card.title = String(repeating: "x", count: 121)
        XCTAssertFalse(card.canCreate)
        card.title = "Fix login"
        XCTAssertTrue(card.canCreate)
        XCTAssertEqual(try JSONDecoder().decode(NewCardDraft.self, from: JSONEncoder().encode(card)), card)
    }

    func testADraftGoesWithoutAProjectOnlyOncePicked() throws {
        var d = NewChatDraft(text: "hi")
        XCTAssertFalse(d.canSend, "nothing picked yet")
        d.pick(nil)
        XCTAssertTrue(d.canSend)
        d.pickDefault(projects: ["p"], mayGoWithout: true)
        XCTAssertNil(d.projectId, "a default never replaces No project")
        XCTAssertEqual(try JSONDecoder().decode(NewChatDraft.self, from: JSONEncoder().encode(d)), d)
        d.pick("p")
        XCTAssertEqual(d, NewChatDraft(projectId: "p", text: "hi"))
        // A draft kept by an earlier build has no such key.
        XCTAssertEqual(try JSONDecoder().decode(NewChatDraft.self, from: Data(#"{"text":"hi","attachments":[]}"#.utf8)), NewChatDraft(text: "hi"))
    }

    func testTheDefaultProjectIsTheFirstElseNone() {
        var d = NewChatDraft(text: "hi")
        d.pickDefault(projects: [], mayGoWithout: false)
        XCTAssertFalse(d.canSend, "a guest needs a project")
        d.pickDefault(projects: ["a", "b"], mayGoWithout: true)
        XCTAssertEqual(d.projectId, "a")
        var bare = NewChatDraft(text: "hi")
        bare.pickDefault(projects: [], mayGoWithout: true)
        XCTAssertTrue(bare.canSend, "a Mac with no projects still takes a thread")
    }

    func testCardDraftsAreKeptPerHostAndProject() {
        let a = NewCardDraft.storeKey(hostId: "h", projectId: "pA")
        XCTAssertNotEqual(a, NewCardDraft.storeKey(hostId: "h", projectId: "pB"))
        XCTAssertNotEqual(a, NewCardDraft.storeKey(hostId: "h2", projectId: "pA"))
        XCTAssertEqual(a, NewCardDraft.storeKey(hostId: "h", projectId: "pA"))
        XCTAssertNotEqual(NewCardDraft.legacyStoreKey(hostId: "h"), a)
        XCTAssertNotEqual(NewCardDraft.seedStoreKey(hostId: "h"), NewCardDraft.legacyStoreKey(hostId: "h"))
    }

    /// Follow-ups batch 4: a card half-written under the old one-per-host key survives the update,
    /// and a project with no draft keeps the host's last column and agent/model choice.
    func testLegacyCardDraftMovesToItsProjectAndSeedsTheChoice() {
        let choice = ChatChoice(agent: "claude", model: "claude-opus-5-5", accountId: "a1", mode: .ask)
        let legacy = NewCardDraft(projectId: "pA", column: .todo, title: "Half", description: "written", choice: choice)

        let moved = NewCardDraft.migrate(legacy: legacy) { _ in false }
        XCTAssertEqual(moved.move, legacy)
        XCTAssertEqual(moved.seed, NewCardDraft(column: .todo, choice: choice))

        // A newer draft of that project is never overwritten; the seed still carries over.
        let kept = NewCardDraft.migrate(legacy: legacy) { $0 == "pA" }
        XCTAssertNil(kept.move)
        XCTAssertEqual(kept.seed.column, .todo)

        // An empty legacy draft only seeds.
        XCTAssertNil(NewCardDraft.migrate(legacy: NewCardDraft(projectId: "pA", column: .todo)) { _ in false }.move)

        // Project B, never drafted: To do + Opus, not the defaults; no text from A.
        let fresh = NewCardDraft.fresh(projectId: "pB", seed: moved.seed)
        XCTAssertEqual(fresh, NewCardDraft(projectId: "pB", column: .todo, choice: choice))
        XCTAssertEqual(NewCardDraft.fresh(projectId: "pB", seed: nil), NewCardDraft(projectId: "pB"))
    }

    // MARK: errors

    func fail(_ tag: String, _ reason: String? = nil) -> RpcFailure {
        var o: [String: JSONValue] = ["_tag": .string(tag)]
        if let reason { o["reason"] = .string(reason) }
        return .fail(tag: tag, error: .object(o))
    }

    func testInlineErrors() {
        XCTAssertEqual(NewChat.words(RpcFailure.disconnected, hostName: "Studio"), "Studio is offline. Your draft is kept.")
        XCTAssertEqual(NewChat.words(fail("AccessRemoved"), hostName: "Studio"), "You don't have access to this project on Studio.")
        XCTAssertEqual(NewChat.words(fail("AccountInvalid", "removed"), hostName: "Studio"), "That account was removed on Studio. Pick another.")
        XCTAssertEqual(NewChat.words(fail("AccountNotFound"), hostName: "Studio"), "That account is gone from Studio. Pick another.")
        XCTAssertEqual(NewChat.words(fail("WorktreeError", "no-commits"), hostName: "Studio"), "The repository has no commits yet")
        XCTAssertEqual(NewChat.words(fail("CardInvalid", "title"), hostName: "Studio"), "The title must be 1 to 120 characters.")
        XCTAssertEqual(NewChat.words(fail("SomethingNew"), hostName: "Studio"), "The Mac refused: SomethingNew")
    }

    // MARK: Send over a client

    /// A client whose host answers each request with `answer(tag, payload, id)`.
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

    static func failure(_ id: String, _ tag: String, _ reason: String? = nil) -> JSONValue {
        var e: [String: JSONValue] = ["_tag": .string(tag)]
        if let reason { e["reason"] = .string(reason) }
        return .object(["_tag": .string("Exit"), "requestId": .string(id), "exit": .object(["_tag": .string("Failure"), "cause": .array([.object(["_tag": .string("Fail"), "error": .object(e)])])])])
    }

    func testSendCreatesTheThreadThenSendsTheFirstMessage() async throws {
        let (c, socket) = await client { tag, _, id in
            tag == "CreateThread" ? FakeHost.success(id, .object(["id": .string("t9")])) : FakeHost.success(id, .object(["turnId": .string("u1")]))
        }
        let choice = ChatChoice(agent: "claude", model: "default", accountId: "a1")
        let out = try await NewChat.start(text: " Fix login \n", projectId: "p", choice: choice, attachmentIds: ["x1"], via: c)
        XCTAssertEqual(out, NewChatResult(threadId: "t9", turnId: "u1", sendError: nil))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("CreateThread"), .string("SendMessage")])
        XCTAssertEqual(socket.sentJSON[0]["payload"]?["title"], .string("Fix login"))
        XCTAssertEqual(socket.sentJSON[1]["payload"], .object(["threadId": .string("t9"), "text": .string("Fix login"), "attachmentIds": .array([.string("x1")])]))
    }

    func testAFailedCreateThrowsAndSendsNothingMore() async throws {
        let (c, socket) = await client { _, _, id in Self.failure(id, "AccountInvalid", "removed") }
        do {
            _ = try await NewChat.start(text: "hi", projectId: "p", choice: ChatChoice(agent: "claude", model: "default"), via: c)
            XCTFail("should fail")
        } catch {
            XCTAssertEqual(NewChat.words(error, hostName: "Mac"), "That account was removed on Mac. Pick another.")
        }
        XCTAssertEqual(socket.sentJSON.count, 1)
    }

    func testAFailedFirstMessageStillOpensTheThread() async throws {
        let (c, _) = await client { tag, _, id in
            tag == "CreateThread" ? FakeHost.success(id, .object(["id": .string("t9")])) : Self.failure(id, "AttachmentRejected", "too-large")
        }
        let out = try await NewChat.start(text: "hi", projectId: "p", choice: ChatChoice(agent: "claude", model: "default"), via: c)
        XCTAssertEqual(out.threadId, "t9")
        XCTAssertNotNil(out.sendError)
    }

    func testAnyFirstMessageErrorBecomesTheSendErrorNotAThrow() {
        struct Odd: Error {}
        XCTAssertEqual(NewChat.sendFailure(RpcFailure.interrupted), .interrupted)
        XCTAssertEqual(NewChat.sendFailure(CancellationError()), .disconnected)
        guard case .badResponse = NewChat.sendFailure(Odd()) else { return XCTFail("a foreign error is still a send error") }
    }

    func testADroppedConnectionAfterCreateStillReturnsTheThread() async throws {
        let (c, socket) = await client { _, _, id in FakeHost.success(id, .object(["id": .string("t9")])) }
        socket.onSend = { [weak socket] text in
            guard let socket, let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), let id = v["id"]?.stringValue else { return }
            if v["tag"]?.stringValue == "CreateThread" { socket.push(FakeHost.success(id, .object(["id": .string("t9")]))) } else { socket.close() }
        }
        let out = try await NewChat.start(text: "hi", projectId: "p", choice: ChatChoice(agent: "claude", model: "default"), via: c)
        XCTAssertEqual(out.threadId, "t9")
        XCTAssertEqual(out.sendError, .disconnected)
    }

    func testCreateCardDecodesTheCard() async throws {
        let (c, socket) = await client { _, _, id in
            FakeHost.success(id, .object(["id": .string("c1"), "projectId": .string("p"), "column": .string("backlog"), "rank": .string("a"), "title": .string("Fix login"), "threadId": .null, "badge": .null, "updatedAt": .string("")]))
        }
        let card = try await NewChat.createCard(NewCardDraft(projectId: "p", title: "Fix login"), choice: ChatChoice(agent: "claude", model: "default"), via: c)
        XCTAssertEqual(card.id, "c1")
        XCTAssertEqual(card.columnKind, .backlog)
        XCTAssertNil(card.threadId)
        XCTAssertEqual(socket.sentJSON.map { $0["tag"] }, [.string("CreateCard")])
    }

    func testUploadSendsChunksInOrderThenCommits() async throws {
        let (c, socket) = await client { tag, _, id in
            tag == "BeginAttachment" ? FakeHost.success(id, .object(["attachmentId": .string("x1")])) : FakeHost.success(id, .object([:]))
        }
        let data = Data(repeating: 7, count: AttachmentUpload.chunkBytes * 2 + 10)
        let ref = try await AttachmentUpload.upload(data, name: "IMG.jpg", mime: "image/jpeg", via: c)
        XCTAssertEqual(ref, CommittedAttachment(id: "x1"))
        XCTAssertEqual(socket.sentJSON.map { $0["tag"]?.stringValue ?? "" }, ["BeginAttachment", "AppendAttachmentChunk", "AppendAttachmentChunk", "AppendAttachmentChunk", "CommitAttachment"])
        XCTAssertEqual(socket.sentJSON.compactMap { $0["payload"]?["offset"]?.numberValue }, [0, Double(AttachmentUpload.chunkBytes), Double(AttachmentUpload.chunkBytes * 2)])
    }

    func testAFailedUploadIsDiscarded() async throws {
        let (c, socket) = await client { tag, _, id in
            switch tag {
            case "BeginAttachment": return FakeHost.success(id, .object(["attachmentId": .string("x1")]))
            case "CommitAttachment": return Self.failure(id, "AttachmentRejected", "unsupported-type")
            default: return FakeHost.success(id, .object([:]))
            }
        }
        do {
            _ = try await AttachmentUpload.upload(Data([1, 2, 3]), name: "a.heic", mime: "image/heic", via: c)
            XCTFail("should fail")
        } catch {
            XCTAssertEqual(NewChat.words(error, hostName: "Mac"), "This file's type isn't supported")
        }
        XCTAssertEqual(socket.sentJSON.last?["tag"], .string("DiscardAttachment"))
    }
}
