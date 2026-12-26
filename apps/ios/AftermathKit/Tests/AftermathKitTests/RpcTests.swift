import XCTest
@testable import AftermathKit

/// Effect RPC JSON messages and the client over a scripted socket (iPhone spec §7.2).
final class RpcMessageTests: XCTestCase {
    func testClientMessagesMatchEffectsWireShape() {
        XCTAssertEqual(RpcClientMessage.request(id: "3", tag: "SubscribeThread", payload: .object(["threadId": .string("t"), "afterSeq": .number(12)])).text,
                       #"{"_tag":"Request","headers":[],"id":"3","payload":{"afterSeq":12,"threadId":"t"},"tag":"SubscribeThread"}"#)
        XCTAssertEqual(RpcClientMessage.ack(requestId: "3").text, #"{"_tag":"Ack","requestId":"3"}"#)
        XCTAssertEqual(RpcClientMessage.interrupt(requestId: "3").text, #"{"_tag":"Interrupt","requestId":"3"}"#)
        XCTAssertEqual(RpcClientMessage.ping.text, #"{"_tag":"Ping"}"#)
        XCTAssertEqual(RpcClientMessage.eof.text, #"{"_tag":"Eof"}"#)
    }

    func testServerMessages() {
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Chunk","requestId":"1","values":[1,"a"]}"#), [.chunk(requestId: "1", values: [.number(1), .string("a")])])
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Exit","requestId":2,"exit":{"_tag":"Success","value":{"x":1}}}"#), [.exit(requestId: "2", exit: .success(.object(["x": .number(1)])))])
        // A stream's void success has no `value`.
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}"#), [.exit(requestId: "1", exit: .success(nil))])
        let notFound = #"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":null},{"_tag":"Fail","error":{"_tag":"NotFound","what":"thread","id":"x"}}]}}"#
        guard case let .exit(_, .failure(.fail(tag, error)))? = RpcServerMessage.decode(notFound).first else { return XCTFail("not a failure") }
        XCTAssertEqual(tag, "NotFound")
        XCTAssertEqual(error["what"], .string("thread"))
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"boom"}]}}"#), [.exit(requestId: "1", exit: .failure(.die(.string("boom"))))])
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":7}]}}"#), [.exit(requestId: "1", exit: .failure(.interrupted))])
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Defect","defect":"bad"}"#), [.defect(.string("bad"))])
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Pong"}"#), [.pong])
        XCTAssertEqual(RpcServerMessage.decode(#"{"_tag":"Whatever"}"#), [.unknown("Whatever")])
        XCTAssertEqual(RpcServerMessage.decode(#"[{"_tag":"Pong"},{"_tag":"Pong"}]"#), [.pong, .pong])
        XCTAssertEqual(RpcServerMessage.decode("not json"), [])
    }

    func testFailureWords() {
        XCTAssertEqual(RpcFailure.fail(tag: "SomethingNew", error: .object([:])).message, "The Mac refused: SomethingNew")
        XCTAssertEqual(RpcFailure.fail(tag: "NotFound", error: .object([:])).message, "Not found on the Mac.")
    }
}

final class RpcClientTests: XCTestCase {
    func testUnaryCallAnswersAndFails() async throws {
        let socket = FakeSocket()
        socket.onSend = { text in
            guard let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), let id = v["id"]?.stringValue else { return }
            if v["tag"]?.stringValue == "GetHostInfo" {
                socket.push(FakeHost.success(id, .object(["contract": .string("1.1"), "hostName": .string("Studio")])))
            } else {
                socket.push(#"{"_tag":"Exit","requestId":"\#(id)","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"DbError","message":"locked"}}]}}"#)
            }
        }
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        let info = try await client.call("GetHostInfo", as: HostInfo.self)
        XCTAssertEqual(info, HostInfo(contract: "1.1", hostName: "Studio"))
        do {
            _ = try await client.call("Other")
            XCTFail("should fail")
        } catch let f as RpcFailure {
            XCTAssertEqual(f, .fail(tag: "DbError", error: .object(["_tag": .string("DbError"), "message": .string("locked")])))
        }
    }

    func testStreamAcksEveryChunkAndEndsOnExit() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        var batches: [[JSONValue]] = []
        let stream = client.stream("WatchWorkspace")
        let reader = Task { () -> [[JSONValue]] in
            var out: [[JSONValue]] = []
            for try await b in stream { out.append(b) }
            return out
        }
        try await eventually("request sent") { socket.sent.count == 1 }
        socket.push(FakeHost.chunk("1", [.number(1)]))
        try await eventually("first ack") { socket.sent.count == 2 }
        socket.push(FakeHost.chunk("1", [.number(2), .number(3)]))
        try await eventually("second ack") { socket.sent.count == 3 }
        socket.push(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}"#)
        batches = try await reader.value
        XCTAssertEqual(batches, [[.number(1)], [.number(2), .number(3)]])
        XCTAssertEqual(socket.sentJSON.dropFirst().map { $0["_tag"] }, [.string("Ack"), .string("Ack")])
        XCTAssertEqual(socket.sentJSON.dropFirst().map { $0["requestId"] }, [.string("1"), .string("1")])
    }

    func testCancellingAStreamSendsInterrupt() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        let reader = Task {
            for try await _ in client.stream("SubscribeThread", .object(["threadId": .string("t"), "afterSeq": .number(0)])) {}
        }
        try await eventually("request sent") { socket.sent.count == 1 }
        reader.cancel()
        try await eventually("interrupt sent") { socket.sentJSON.last?["_tag"] == .string("Interrupt") }
        XCTAssertEqual(socket.sentJSON.last?["requestId"], .string("1"))
    }

    func testADroppedSocketFailsOpenCallsAsDisconnected() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        let stream = client.stream("WatchWorkspace")
        let reader = Task { () -> Error? in
            do { for try await _ in stream {} } catch { return error }
            return nil
        }
        try await eventually("request sent") { socket.sent.count == 1 }
        socket.drop(SocketError.refused(status: 401, refusal: "unpaired"))
        let error = await reader.value
        XCTAssertEqual(error as? RpcFailure, .disconnected)
        await client.waitClosed()
        let why = await client.closeError
        XCTAssertEqual(why as? SocketError, .refused(status: 401, refusal: "unpaired"))
        do { _ = try await client.call("GetHostInfo"); XCTFail("closed") } catch {
            XCTAssertEqual(error as? RpcFailure, .disconnected)
        }
    }

    func testTypedStreamSkipsValuesThatDontDecode() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: nil)
        await client.start()
        let reader = Task { () -> [Int] in
            var out: [Int] = []
            for try await events in client.stream("SubscribeThread", of: ThreadEvent.self) { out += events.map(\.seq) }
            return out
        }
        try await eventually("request sent") { socket.sent.count == 1 }
        socket.push(#"{"_tag":"Chunk","requestId":"1","values":[{"threadId":"t","seq":1,"turnId":"u","body":{"type":"turn-started"}},{"broken":true},{"threadId":"t","seq":2,"turnId":"u","body":{"type":"brand-new"}}]}"#)
        socket.push(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}"#)
        let seqs = try await reader.value
        XCTAssertEqual(seqs, [1, 2])
    }

    func testALongMessageStillComingIsNotSilence() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: .milliseconds(20))
        await client.start()
        for _ in 0 ..< 20 {
            socket.trickle()
            try await Task.sleep(for: .milliseconds(20))
        }
        let closed = await client.closed
        XCTAssertFalse(closed)
        await client.waitClosed()
    }

    func testPingKeepsAliveAndASilentSocketIsClosed() async throws {
        let socket = FakeSocket()
        let client = RpcClient(socket: socket, pingInterval: .milliseconds(20))
        await client.start()
        try await eventually("a ping") { socket.sentJSON.contains { $0["_tag"] == .string("Ping") } }
        // Nobody answers: after five silent intervals the client gives up on the socket.
        await client.waitClosed()
        XCTAssertTrue(socket.closed)
    }
}
