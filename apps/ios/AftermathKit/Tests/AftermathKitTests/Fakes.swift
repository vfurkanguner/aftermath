import CryptoKit
import Foundation
import XCTest
@testable import AftermathKit

/// A scripted text socket: the test (or a fake host) pushes frames in and reads what was sent.
final class FakeSocket: TextSocket, @unchecked Sendable {
    let lock = NSLock()
    private var _sent: [String] = []
    private var queue: [String] = []
    private var waiters: [CheckedContinuation<String, Error>] = []
    private var isClosed = false
    private var closeError: Error = SocketError.closed
    /// Called with each sent frame (a fake host answers from here).
    var onSend: (@Sendable (String) -> Void)?
    private var _lastBytes: ContinuousClock.Instant?
    /// Bytes of a frame that is still coming.
    var lastBytes: ContinuousClock.Instant? { lock.withLock { _lastBytes } }
    func trickle() { lock.withLock { _lastBytes = .now } }

    var sent: [String] { lock.withLock { _sent } }
    var closed: Bool { lock.withLock { isClosed } }

    func send(_ text: String) async throws {
        let closed = lock.withLock { () -> Bool in
            if isClosed { return true }
            _sent.append(text)
            return false
        }
        if closed { throw SocketError.closed }
        onSend?(text)
    }

    func receive() async throws -> String {
        try await withCheckedThrowingContinuation { c in
            lock.lock()
            if !queue.isEmpty {
                let t = queue.removeFirst()
                lock.unlock()
                c.resume(returning: t)
            } else if isClosed {
                let e = closeError
                lock.unlock()
                c.resume(throwing: e)
            } else {
                waiters.append(c)
                lock.unlock()
            }
        }
    }

    func push(_ text: String) {
        lock.lock()
        if !waiters.isEmpty {
            let w = waiters.removeFirst()
            lock.unlock()
            w.resume(returning: text)
        } else {
            queue.append(text)
            lock.unlock()
        }
    }

    func push(_ value: JSONValue) { push(value.compactText) }

    /// Ends the socket (as the network would): pending and later reads throw `error`.
    func drop(_ error: Error = SocketError.closed) {
        lock.lock()
        isClosed = true
        closeError = error
        let ws = waiters
        waiters = []
        lock.unlock()
        for w in ws { w.resume(throwing: error) }
    }

    func close() { drop() }

    /// The sent frames as JSON.
    var sentJSON: [JSONValue] {
        sent.compactMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0.utf8)) }
    }
}

/// Waits (polling) until `condition` holds.
func eventually(_ what: String = "condition", timeout: TimeInterval = 5, _ condition: @escaping () async -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("timed out waiting for \(what)")
    throw HostError.timeout
}

/// A host on fake routes: answers `/hello` with a real Ed25519 proof and serves RPC sockets that a
/// handler scripts. Records every `/rpc` upgrade's headers.
final class FakeHost: HostTransport, @unchecked Sendable {
    let hostKey = Curve25519.Signing.PrivateKey()
    let hostId = "host-1"
    var contract: String? = "1.1"
    var reachable: Set<String>
    /// Routes that never answer (an address of another network): a request there waits for its timeout.
    var silent: Set<String> = []
    /// How long a route takes to answer `/hello`.
    var delays: [String: Duration] = [:]
    private var _dialed: [String] = []
    /// Every route a `/hello` was sent to, in order.
    var helloRoutes: [String] { lock.withLock { _dialed } }
    var helloDate: String?
    var upgradeRefusal: String?
    let lock = NSLock()
    private var _sockets: [(route: String, path: String, headers: [String: String], socket: FakeSocket)] = []
    /// Answers one request: (tag, payload, id, socket).
    var handler: @Sendable (String, JSONValue, String, FakeSocket) -> Void = { _, _, _, _ in }

    init(reachable: Set<String>) { self.reachable = reachable }

    var hostPub: String { Base64URL.encode(hostKey.publicKey.rawRepresentation) }
    var sockets: [(route: String, path: String, headers: [String: String], socket: FakeSocket)] { lock.withLock { _sockets } }

    func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        let route = "\(url.host!):\(url.port!)"
        let (mute, delay) = lock.withLock { () -> (Bool, Duration?) in
            _dialed.append(route)
            return (silent.contains(route), delays[route])
        }
        if mute { try await Task.sleep(for: .seconds(timeout)); throw URLError(.timedOut) }
        if let delay { try await Task.sleep(for: delay) }
        guard lock.withLock({ reachable.contains(route) }) else { throw URLError(.cannotConnectToHost) }
        let c = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first { $0.name == "c" }!.value!
        let sig = try hostKey.signature(for: Data("aftermath-host-v1\n\(hostId)\n\(c)".utf8))
        var body: [String: JSONValue] = ["hostId": .string(hostId), "sig": .string(Base64URL.encode(sig))]
        if let contract { body["contract"] = .string(contract) }
        var headers: [String: String] = [:]
        if let helloDate { headers["Date"] = helloDate }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (Data(JSONValue.object(body).compactText.utf8), response)
    }

    private var _fetched: [URLRequest] = []
    /// Signed HTTP requests (`/files`), in order.
    var fetched: [URLRequest] { lock.withLock { _fetched } }
    /// Answers a fetch: (status, body).
    var files: @Sendable (URLRequest) -> (Int, Data) = { _ in (404, Data()) }
    /// The answer's headers for a fetch (`Aftermath-Refusal`, …).
    var answerHeaders: @Sendable (URLRequest) -> [String: String] = { _ in [:] }

    func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let route = "\(request.url!.host!):\(request.url!.port!)"
        guard lock.withLock({ reachable.contains(route) }) else { throw URLError(.cannotConnectToHost) }
        lock.withLock { _fetched.append(request) }
        let (status, body) = files(request)
        return (body, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: answerHeaders(request))!)
    }

    func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket {
        let socket = FakeSocket()
        let route = "\(url.host!):\(url.port!)"
        lock.withLock { _sockets.append((route, url.path, headers, socket)) }
        if let refusal = upgradeRefusal {
            socket.drop(SocketError.refused(status: 401, refusal: refusal))
            return socket
        }
        let handler = self.handler
        socket.onSend = { [weak socket] text in
            guard let socket, let v = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)),
                  v["_tag"]?.stringValue == "Request", let id = v["id"]?.stringValue, let tag = v["tag"]?.stringValue
            else { return }
            handler(tag, v["payload"] ?? .null, id, socket)
        }
        return socket
    }

    static func success(_ id: String, _ value: JSONValue) -> JSONValue {
        .object(["_tag": .string("Exit"), "requestId": .string(id), "exit": .object(["_tag": .string("Success"), "value": value])])
    }

    static func chunk(_ id: String, _ values: [JSONValue]) -> JSONValue {
        .object(["_tag": .string("Chunk"), "requestId": .string(id), "values": .array(values)])
    }
}

func resource(_ name: String, _ ext: String) throws -> String {
    let url = try XCTUnwrap(Bundle.module.url(forResource: name, withExtension: ext, subdirectory: "Resources"))
    return try String(contentsOf: url, encoding: .utf8)
}

/// The recorded stream's events, chunk by chunk.
func recordedBatches(_ name: String = "thread-stream-1") throws -> [[ThreadEvent]] {
    try resource(name, "ndjson").split(separator: "\n").map { line in
        guard case let .chunk(_, values) = RpcServerMessage.decode(String(line)).first else { throw HostError.badAnswer }
        return values.compactMap { try? $0.decode(ThreadEvent.self) }
    }
}
