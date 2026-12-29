@testable import AftermathKit
import Foundation
import Network
import XCTest

/// A cloud host on the phone: how its address is read, and a real WebSocket as the byte stream.
final class CloudRouteTests: XCTestCase {
    func testTheDirectorysAddress() throws {
        XCTAssertEqual(CloudRoute.parse("wss://1-2-3-4.sslip.io/noise?kind=cloud"), "1-2-3-4.sslip.io:443")
        XCTAssertEqual(CloudRoute.parse("wss://a.hosts.example.com:443/noise?kind=cloud"), "a.hosts.example.com:443")
        for bad in ["ws://a.example.com/noise", "wss://a.example.com/other", "wss://u@a.example.com/noise", "wss://a.example.com:8443/noise", "192.168.1.5:52345"] {
            XCTAssertNil(CloudRoute.parse(bad), bad)
        }
        XCTAssertEqual(CloudRoute.url(host: "a.example.com")?.absoluteString, "wss://a.example.com/noise?kind=cloud")

        let key = Base64URL.encode(Data(repeating: 9, count: 32))
        let body = #"{"macs":[{"hostId":"h","name":"Trial","noisePub":"\#(key)","routes":["wss://h.example.com/noise?kind=cloud","wss://1-2-3-4.sslip.io/noise?kind=cloud"],"updatedAt":1}]}"#
        XCTAssertEqual(try MacDirectory.parse(Data(body.utf8)).first?.routes, ["h.example.com:443", "1-2-3-4.sslip.io:443"])
    }

    func testOnlyACloudHostIsOne() {
        XCTAssertEqual(RouteKind(route: "1-2-3-4.sslip.io:443"), .cloud)
        XCTAssertEqual(RouteKind(route: RelayRoute.route), .relay)
        XCTAssertEqual(RouteKind(route: RelayRoute.directRoute), .direct)
        XCTAssertEqual(RouteKind(route: "192.168.1.20:4870"), .lan)
        XCTAssertTrue(PairedHost(hostId: "h", hostPub: "", hostName: "Trial", deviceId: "d", routes: ["a.example.com:443"], owner: true).isCloud)
        XCTAssertFalse(PairedHost(hostId: "h", hostPub: "", hostName: "Studio", deviceId: "d", routes: ["10.0.0.1:4870"], owner: true).isCloud)
    }

    func testWhatTheAppAsksByItselfIsNotAPerson() {
        func headers(_ tag: String) -> JSONValue? { RpcClientMessage.request(id: "1", tag: tag, payload: .null).json["headers"] }
        XCTAssertEqual(headers(RpcTag.watchWorkspace), .array([.array([.string("aftermath-background"), .string("1")])]))
        XCTAssertEqual(headers(RpcTag.subscribeThread), .array([]))
        XCTAssertEqual(headers(RpcTag.sendMessage), .array([]))
    }

    func testBytesCrossTheWebSocketBothWays() async throws {
        let (port, stop) = try await echo()
        defer { stop() }
        let stream = try await CloudByteStream.connect(URL(string: "ws://127.0.0.1:\(port)/noise?kind=cloud")!, timeout: 5)
        let sent = Data((0 ..< 200_000).map { UInt8(truncatingIfNeeded: $0) })
        stream.send(sent)
        var got = Data()
        while got.count < sent.count {
            let next = try await stream.receive()
            if next.isEmpty { break }
            got.append(next)
        }
        XCTAssertEqual(got, sent)
        stream.close()
    }

    func testAHostThatIsNotThereFailsTheDial() async throws {
        let (port, stop) = try await echo()
        stop()
        try await Task.sleep(for: .milliseconds(200))
        do {
            _ = try await CloudByteStream.connect(URL(string: "ws://127.0.0.1:\(port)/noise")!, timeout: 3)
            XCTFail("connected to nothing")
        } catch {}
    }

    /// A WebSocket server that sends every binary message back.
    private func echo() async throws -> (UInt16, () -> Void) {
        let parameters = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = 1 << 20
        parameters.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { c in
            @Sendable func next() {
                c.receiveMessage { data, context, _, error in
                    guard error == nil, let data else { return }
                    // The ping that opens the stream arrives here too.
                    let got = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                    guard got?.opcode == .binary else { return next() }
                    let context = NWConnection.ContentContext(identifier: "echo", metadata: [NWProtocolWebSocket.Metadata(opcode: .binary)])
                    c.send(content: data, contentContext: context, isComplete: true, completion: .idempotent)
                    next()
                }
            }
            c.start(queue: .global())
            next()
        }
        let port: UInt16 = await withCheckedContinuation { done in
            listener.stateUpdateHandler = { if case .ready = $0 { done.resume(returning: listener.port!.rawValue) } }
            listener.start(queue: .global())
        }
        return (port, { listener.cancel() })
    }
}
