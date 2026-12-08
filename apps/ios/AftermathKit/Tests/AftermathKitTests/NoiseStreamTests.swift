import CryptoKit
import Foundation
import XCTest
@testable import AftermathKit

/// One end of an in-memory byte pipe. `wire` records what this end sent (the sniffer's view).
final class PipeEnd: ByteStream, @unchecked Sendable {
    let lock = NSLock()
    weak var peer: PipeEnd?
    private var queue: [Data] = []
    private var waiters: [CheckedContinuation<Data, Error>] = []
    private var ended = false
    private var closedHere = false
    private var _wire = Data()
    var wire: Data { lock.withLock { _wire } }
    var isClosed: Bool { lock.withLock { closedHere } }

    static func pair() -> (PipeEnd, PipeEnd) {
        let a = PipeEnd(), b = PipeEnd()
        a.peer = b
        b.peer = a
        return (a, b)
    }

    func send(_ data: Data) {
        let ok = lock.withLock { () -> Bool in
            if closedHere { return false }
            _wire.append(data)
            return true
        }
        if ok { peer?.deliver(data) }
    }

    func deliver(_ data: Data) {
        lock.lock()
        if !waiters.isEmpty {
            let w = waiters.removeFirst()
            lock.unlock()
            w.resume(returning: data)
        } else {
            queue.append(data)
            lock.unlock()
        }
    }

    func end() {
        lock.lock()
        ended = true
        let ws = waiters
        waiters = []
        lock.unlock()
        for w in ws { w.resume(returning: Data()) }
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { c in
            lock.lock()
            if closedHere {
                lock.unlock()
                c.resume(throwing: StreamError.closed)
            } else if !queue.isEmpty {
                let d = queue.removeFirst()
                lock.unlock()
                c.resume(returning: d)
            } else if ended {
                lock.unlock()
                c.resume(returning: Data())
            } else {
                waiters.append(c)
                lock.unlock()
            }
        }
    }

    func close() {
        lock.lock()
        let first = !closedHere
        closedHere = true
        let ws = waiters
        waiters = []
        lock.unlock()
        for w in ws { w.resume(throwing: StreamError.closed) }
        if first { peer?.end() }
    }
}

/// Reads exactly `n` bytes (a receive may return part of a write, or several).
func readAll(_ s: ByteStream, _ n: Int) async throws -> Data {
    var out = Data()
    while out.count < n {
        let d = try await s.receive()
        if d.isEmpty { break }
        out.append(d)
    }
    return out
}

struct NoisePair {
    let phone: NoiseStream
    let host: NoiseStream
    let phoneWire: PipeEnd
    let hostWire: PipeEnd

    static func make(rekey: RekeyPolicy = RekeyPolicy(), hostId: String = "host-1") async throws -> NoisePair {
        let (a, b) = PipeEnd.pair()
        let hostStatic = X25519Private()
        let phoneStatic = X25519Private()
        async let host = NoiseStream.respond(b, prologue: Noise.prologue(hostId: hostId), s: hostStatic, authorize: { $0 == phoneStatic.publicKey.rawRepresentation }, rekey: rekey)
        let phone = try await NoiseStream.initiate(a, prologue: Noise.prologue(hostId: hostId), s: phoneStatic, rs: hostStatic.publicKey.rawRepresentation, timeout: 5, rekey: rekey)
        return try await NoisePair(phone: phone, host: host, phoneWire: a, hostWire: b)
    }
}

final class NoiseStreamTests: XCTestCase {
    func testFramesBothWaysAndStartsWithTheNoisePreamble() async throws {
        let p = try await NoisePair.make()
        p.phone.send(Data("GET /rpc HTTP/1.1\r\n\r\n".utf8))
        let got1 = try await readAll(p.host, 21)
        XCTAssertEqual(got1, Data("GET /rpc HTTP/1.1\r\n\r\n".utf8))
        p.host.send(Data("HTTP/1.1 101\r\n\r\n".utf8))
        let got2 = try await readAll(p.phone, 16)
        XCTAssertEqual(got2, Data("HTTP/1.1 101\r\n\r\n".utf8))
        // Message 1 is 96 bytes: `0x00 0x60`, and no plaintext on the wire.
        XCTAssertEqual(Array(p.phoneWire.wire.prefix(2)), [0x00, 0x60])
        XCTAssertNil(p.phoneWire.wire.range(of: Data("GET /rpc".utf8)))
        XCTAssertNil(p.hostWire.wire.range(of: Data("HTTP/1.1".utf8)))
    }

    func testLargeWritesSplitAndArriveWhole() async throws {
        let p = try await NoisePair.make()
        let big = Data((0 ..< 200_000).map { UInt8($0 % 251) })
        p.phone.send(big)
        let got3 = try await readAll(p.host, big.count)
        XCTAssertEqual(got3, big)
    }

    func testRekeyKeepsBothSidesInStep() async throws {
        let p = try await NoisePair.make(rekey: RekeyPolicy(afterMessages: 2))
        for i in 0 ..< 9 {
            p.phone.send(Data("m\(i)".utf8))
            let got4 = try await readAll(p.host, 2)
            XCTAssertEqual(got4, Data("m\(i)".utf8))
            p.host.send(Data("r\(i)".utf8))
            let got5 = try await readAll(p.phone, 2)
            XCTAssertEqual(got5, Data("r\(i)".utf8))
        }
        // 9 data messages and 4 rekeys each way.
        XCTAssertEqual(p.phone.session.send.n, 13)
    }

    func testTamperingEndsTheStreamSendingNothing() async throws {
        let (a, b) = PipeEnd.pair()
        let hostStatic = X25519Private()
        let phoneStatic = X25519Private()
        async let hostSide = NoiseStream.respond(b, prologue: Data(), s: hostStatic, authorize: { _ in true })
        let phone = try await NoiseStream.initiate(a, prologue: Data(), s: phoneStatic, rs: hostStatic.publicKey.rawRepresentation, timeout: 5)
        let host = try await hostSide
        // A forged frame straight onto the phone's socket.
        b.send(Data([0x00, 0x20]) + Data(repeating: 0xAB, count: 32))
        do {
            _ = try await phone.receive()
            XCTFail("a forged frame must end the stream")
        } catch {}
        XCTAssertTrue(a.isClosed)
        _ = host
    }

    func testADestroyedCipherStateRefusesInsteadOfPassingThrough() throws {
        let c = NoiseCipherState(Data(repeating: 1, count: 32))
        c.destroy()
        XCTAssertThrowsError(try c.encrypt(ad: Data(), Data("secret".utf8))) { XCTAssertEqual($0 as? NoiseError, .destroyed) }
        XCTAssertThrowsError(try c.decrypt(ad: Data(), Data(count: 32))) { XCTAssertEqual($0 as? NoiseError, .destroyed) }
        // The handshake's key-less state still passes through (Noise semantics).
        XCTAssertEqual(try NoiseCipherState().encrypt(ad: Data(), Data("hi".utf8)), Data("hi".utf8))
    }

    func testASendAfterCloseNeverGoesOutInClear() async throws {
        /// A transport that still delivers after close (the case the ordering must not rely on).
        final class Leaky: ByteStream, @unchecked Sendable {
            let inner: PipeEnd
            init(_ inner: PipeEnd) { self.inner = inner }
            func send(_ data: Data) { inner.send(data) }
            func receive() async throws -> Data { try await inner.receive() }
            func close() {}
        }
        let (a, b) = PipeEnd.pair()
        let hostStatic = X25519Private()
        let phoneStatic = X25519Private()
        async let hostSide = NoiseStream.respond(b, prologue: Data(), s: hostStatic, authorize: { _ in true })
        let phone = try await NoiseStream.initiate(Leaky(a), prologue: Data(), s: phoneStatic, rs: hostStatic.publicKey.rawRepresentation, timeout: 5)
        let host = try await hostSide
        phone.close()
        phone.send(Data("POST /rpc signed-secret".utf8))
        XCTAssertNil(a.wire.range(of: Data("signed-secret".utf8)))
        _ = host
    }

    func testAnUnknownStaticIsRefused() async throws {
        let (a, b) = PipeEnd.pair()
        let hostStatic = X25519Private()
        Task { _ = try? await NoiseStream.respond(b, prologue: Data(), s: hostStatic, authorize: { _ in false }) }
        do {
            _ = try await NoiseStream.initiate(a, prologue: Data(), s: X25519Private(), rs: hostStatic.publicKey.rawRepresentation, timeout: 5)
            XCTFail("refused")
        } catch is NoiseRefused {}
    }

    func testASilentHostTimesOutAsRefused() async throws {
        let (a, _) = PipeEnd.pair()
        do {
            _ = try await NoiseStream.initiate(a, prologue: Data(), s: X25519Private(), rs: X25519Private().publicKey.rawRepresentation, timeout: 0.2)
            XCTFail("refused")
        } catch is NoiseRefused {}
        XCTAssertTrue(a.isClosed)
    }
}

final class StreamHTTPTests: XCTestCase {
    /// Answers one request on `server` with `response` once the head arrived; returns the request.
    func serve(_ server: ByteStream, _ response: Data) -> Task<Data, Error> {
        Task {
            let reader = StreamReader(server)
            let head = try await reader.until(Data("\r\n\r\n".utf8), max: 65536) ?? Data()
            var request = head + Data("\r\n\r\n".utf8)
            if let text = String(data: head, encoding: .utf8), let line = text.components(separatedBy: "\r\n").first(where: { $0.lowercased().hasPrefix("content-length:") }),
               let n = Int(line.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) {
                request.append(try await reader.exactly(n))
            }
            server.send(response)
            server.close()
            return request
        }
    }

    func testContentLengthAndHeaders() async throws {
        let (a, b) = PipeEnd.pair()
        let seen = serve(b, Data("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nDate: Mon, 01 Dec 2025 00:00:00 GMT\r\n\r\nhello".utf8))
        let url = URL(string: "http://10.0.0.2:52345/hello?c=abc")!
        let (data, response) = try await StreamHTTP.exchange(a, url: url, method: "GET", headers: ["X-A": "1"], body: nil)
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "hello")
        XCTAssertEqual(response.statusCode, 200)
        XCTAssertEqual(response.value(forHTTPHeaderField: "date"), "Mon, 01 Dec 2025 00:00:00 GMT")
        let request = String(decoding: try await seen.value, as: UTF8.self)
        XCTAssertTrue(request.hasPrefix("GET /hello?c=abc HTTP/1.1\r\nHost: 10.0.0.2:52345\r\n"), request)
        XCTAssertTrue(request.contains("X-A: 1\r\n"))
        XCTAssertTrue(request.contains("Connection: close\r\n"))
    }

    func testChunkedBodyAndAPostBody() async throws {
        let (a, b) = PipeEnd.pair()
        let seen = serve(b, Data("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n".utf8))
        let url = URL(string: "http://h:1/noise-key")!
        let (data, _) = try await StreamHTTP.exchange(a, url: url, method: "POST", headers: [:], body: Data("{\"pub\":1}".utf8))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "{\"a\":1}")
        let request = String(decoding: try await seen.value, as: UTF8.self)
        XCTAssertTrue(request.contains("Content-Length: 9\r\n"))
        XCTAssertTrue(request.hasSuffix("\r\n\r\n{\"pub\":1}"))
    }

    func testBodyUntilTheEndAndATruncatedOne() async throws {
        let (a, b) = PipeEnd.pair()
        _ = serve(b, Data("HTTP/1.1 404 Not Found\r\n\r\nnope".utf8))
        let (data, response) = try await StreamHTTP.exchange(a, url: URL(string: "http://h:1/x")!, method: "GET", headers: [:], body: nil)
        XCTAssertEqual(response.statusCode, 404)
        XCTAssertEqual(data, Data("nope".utf8))

        let (c, d) = PipeEnd.pair()
        _ = serve(d, Data("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort".utf8))
        do {
            _ = try await StreamHTTP.exchange(c, url: URL(string: "http://h:1/x")!, method: "GET", headers: [:], body: nil)
            XCTFail("truncated")
        } catch StreamHTTPError.truncated {}
    }
}

/// A WebSocket server end for the tests: upgrades, then speaks unmasked frames.
enum WSServer {
    static func upgrade(_ s: ByteStream, status: String = "101 Switching Protocols", extra: String = "") async throws -> (StreamReader, String) {
        let reader = StreamReader(s)
        let head = String(decoding: try await reader.until(Data("\r\n\r\n".utf8), max: 65536) ?? Data(), as: UTF8.self)
        let key = head.components(separatedBy: "\r\n").first { $0.hasPrefix("Sec-WebSocket-Key:") }!.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)
        let accept = Data(Insecure.SHA1.hash(data: Data((key + StreamWebSocket.guid).utf8))).base64EncodedString()
        s.send(Data("HTTP/1.1 \(status)\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\(extra)\r\n".utf8))
        return (reader, head)
    }

    static func frame(_ op: UInt8, _ payload: Data, fin: Bool = true) -> Data {
        var out = Data([(fin ? 0x80 : 0) | op])
        if payload.count < 126 { out.append(UInt8(payload.count)) } else {
            out.append(126)
            out.append(contentsOf: [UInt8(payload.count >> 8), UInt8(payload.count & 0xFF)])
        }
        return out + payload
    }

    /// A client frame: (op, unmasked payload).
    static func read(_ r: StreamReader) async throws -> (UInt8, Data) {
        let h = try await r.exactly(2)
        let op = h[h.startIndex] & 0x0F
        XCTAssertEqual(h[h.startIndex + 1] & 0x80, 0x80, "client frames are masked")
        var n = Int(h[h.startIndex + 1] & 0x7F)
        if n == 126 {
            let e = try await r.exactly(2)
            n = Int(e[e.startIndex]) << 8 | Int(e[e.startIndex + 1])
        }
        let mask = try await r.exactly(4)
        let body = try await r.exactly(n)
        return (op, Data(body.enumerated().map { $0.element ^ mask[mask.startIndex + $0.offset % 4] }))
    }
}

final class StreamWebSocketTests: XCTestCase {
    func testUpgradesThenTextPingAndFragments() async throws {
        let (a, b) = PipeEnd.pair()
        let socket = StreamWebSocket(url: URL(string: "ws://h:52345/rpc")!, headers: ["Aftermath-Sig": "s"], timeout: 5) { a }
        let (reader, head) = try await WSServer.upgrade(b)
        XCTAssertTrue(head.hasPrefix("GET /rpc HTTP/1.1\r\n"))
        XCTAssertTrue(head.contains("Aftermath-Sig: s\r\n"))
        b.send(WSServer.frame(9, Data("p".utf8)) + WSServer.frame(1, Data("{\"a\"".utf8), fin: false) + WSServer.frame(0, Data(":1}".utf8)))
        let text = try await socket.receive()
        XCTAssertEqual(text, "{\"a\":1}")
        let pong = try await WSServer.read(reader)
        XCTAssertEqual(pong.0, 10)
        XCTAssertEqual(pong.1, Data("p".utf8))
        let long = String(repeating: "x", count: 300)
        try await socket.send(long)
        let sent = try await WSServer.read(reader)
        XCTAssertEqual(sent.0, 1)
        XCTAssertEqual(String(decoding: sent.1, as: UTF8.self), long)
        b.send(WSServer.frame(8, Data([0x03, 0xE8])))
        do {
            _ = try await socket.receive()
            XCTFail("closed")
        } catch SocketError.closed {}
    }

    func testARefusedUpgradeCarriesTheRefusal() async throws {
        let (a, b) = PipeEnd.pair()
        let socket = StreamWebSocket(url: URL(string: "ws://h:1/rpc")!, headers: [:], timeout: 5) { a }
        _ = try await WSServer.upgrade(b, status: "401 Unauthorized", extra: "Aftermath-Refusal: unpaired\r\nContent-Length: 0\r\n")
        do {
            _ = try await socket.receive()
            XCTFail("refused")
        } catch let SocketError.refused(status, refusal) {
            XCTAssertEqual(status, 401)
            XCTAssertEqual(refusal, "unpaired")
        }
    }

    func testCloseBeforeConnectedEndsIt() async throws {
        let socket = StreamWebSocket(url: URL(string: "ws://h:1/rpc")!, headers: [:], timeout: 5) {
            try await Task.sleep(for: .seconds(10))
            throw StreamError.closed
        }
        socket.close()
        do {
            _ = try await socket.receive()
            XCTFail("closed")
        } catch {}
    }

    func testACloseMidDialClosesTheUpgradedStreamNobodyAsksFor() async throws {
        let (a, b) = PipeEnd.pair()
        let socket = StreamWebSocket(url: URL(string: "ws://h:1/rpc")!, headers: [:], timeout: 5) { a }
        // The dial got as far as the request; close lands before the host's 101.
        let read = try await StreamReader(b).until(Data("\r\n\r\n".utf8), max: 65536)
        let head = try XCTUnwrap(read)
        socket.close()
        let key = String(decoding: head, as: UTF8.self).components(separatedBy: "\r\n").first { $0.hasPrefix("Sec-WebSocket-Key: ") }!.dropFirst(19)
        let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
        b.send(Data("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n".utf8))
        // No `ready()` ever runs again; the stream is closed anyway.
        for _ in 0 ..< 200 where !a.isClosed { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(a.isClosed)
    }

    func testACloseAfterTheDialFinishedButBeforeAnyReadClosesTheStream() async throws {
        let (a, b) = PipeEnd.pair()
        let socket = StreamWebSocket(url: URL(string: "ws://h:1/rpc")!, headers: [:], timeout: 5) { a }
        _ = try await WSServer.upgrade(b)
        try await Task.sleep(for: .milliseconds(50)) // the upgrade is done; nothing called ready()
        socket.close()
        for _ in 0 ..< 200 where !a.isClosed { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(a.isClosed)
    }
}

/// A dialer onto an in-memory Noise host that answers one HTTP request per connection.
final class PipeNoiseHost: StreamDialer, @unchecked Sendable {
    let hostStatic = X25519Private()
    let hostId = "host-1"
    let lock = NSLock()
    var allowed: Set<Data> = []
    private var _wires: [PipeEnd] = []
    var wires: [PipeEnd] { lock.withLock { _wires } }
    var answer: @Sendable (String) -> Data = { _ in Data("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".utf8) }

    func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        let (a, b) = PipeEnd.pair()
        lock.withLock { _wires.append(a) }
        let allowed = lock.withLock { self.allowed }
        let (s, id, answer) = (hostStatic, hostId, answer)
        Task {
            guard let noise = try? await NoiseStream.respond(b, prologue: Noise.prologue(hostId: id), s: s, authorize: { allowed.contains($0) }) else { return }
            let reader = StreamReader(noise)
            guard let head = try? await reader.until(Data("\r\n\r\n".utf8), max: 65536) else { return }
            noise.send(answer(String(decoding: head, as: UTF8.self)))
            noise.close()
        }
        return a
    }
}

final class NoiseHostTransportTests: XCTestCase {
    func testGetRunsInsideNoise() async throws {
        let host = PipeNoiseHost()
        let phoneStatic = X25519Private()
        host.allowed = [phoneStatic.publicKey.rawRepresentation]
        let t = NoiseHostTransport(dialer: host, hostId: host.hostId, s: phoneStatic, rs: host.hostStatic.publicKey.rawRepresentation)
        let (data, response) = try await t.get(URL(string: "http://10.0.0.2:52345/hello?c=marker-challenge")!, timeout: 5)
        XCTAssertEqual(response.statusCode, 200)
        XCTAssertEqual(data, Data("ok".utf8))
        let wire = try XCTUnwrap(host.wires.first).wire
        XCTAssertEqual(Array(wire.prefix(2)), [0x00, 0x60])
        XCTAssertNil(wire.range(of: Data("marker-challenge".utf8)))
        XCTAssertNil(wire.range(of: Data("HTTP/1.1".utf8)))
    }

    func testAnUnregisteredStaticIsRefused() async throws {
        let host = PipeNoiseHost()
        let t = NoiseHostTransport(dialer: host, hostId: host.hostId, s: X25519Private(), rs: host.hostStatic.publicKey.rawRepresentation)
        do {
            _ = try await t.get(URL(string: "http://h:1/hello?c=x")!, timeout: 5)
            XCTFail("refused")
        } catch is NoiseRefused {}
    }
}

/// Interop with the host's own Noise (`noise.ts`, `noise-duplex.ts`) and Node's HTTP server: run
/// only when `AFTERMATH_NOISE_INTEROP=<port>,<hostStaticHex>,<hostId>,<phonePrivHex>` names a
/// listening interop host. The host is `packages/server/src/test-support/noise-interop-host.ts`;
/// one command starts it and runs this test against it:
/// `cd packages/server && AFTERMATH_SWIFT_INTEROP=1 npx vp test run src/remote/noise-interop.test.ts`.
final class NoiseInteropTests: XCTestCase {
    func testAgainstTheHostsNoise() async throws {
        guard let spec = ProcessInfo.processInfo.environment["AFTERMATH_NOISE_INTEROP"] else { throw XCTSkip("no interop host") }
        let parts = spec.split(separator: ",").map(String.init)
        let port = parts[0], rs = hexData(parts[1]), hostId = parts[2]
        let s = try X25519Private(rawRepresentation: hexData(parts[3]))
        let t = NoiseHostTransport(dialer: TCPDialer(), hostId: hostId, s: s, rs: rs)

        let (small, r1) = try await t.get(URL(string: "http://127.0.0.1:\(port)/hello?n=5")!, timeout: 5)
        XCTAssertEqual(r1.statusCode, 200)
        XCTAssertEqual(small, Data("xxxxx".utf8))
        XCTAssertNotNil(r1.value(forHTTPHeaderField: "Date"))
        // Large enough for many frames and the host's rekeys (every 2 messages there).
        let (big, _) = try await t.get(URL(string: "http://127.0.0.1:\(port)/big?n=300000")!, timeout: 10)
        XCTAssertEqual(big.count, 300_000)

        var post = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/chunked")!, timeoutInterval: 5)
        post.httpMethod = "POST"
        post.httpBody = Data("secret-body-marker".utf8)
        let (chunked, _) = try await t.fetch(post)
        XCTAssertEqual(String(decoding: chunked, as: UTF8.self), "part-one;part-two:secret-body-marker")

        let ws = t.webSocket(URL(string: "ws://127.0.0.1:\(port)/rpc")!, headers: ["Aftermath-Sig": "sig-marker"], timeout: 5)
        let hello = try await ws.receive()
        XCTAssertEqual(hello, "hello sig-marker")
        for i in 0 ..< 5 {
            try await ws.send("ping-\(i)")
            let echo = try await ws.receive()
            XCTAssertEqual(echo, "echo ping-\(i)")
        }
        ws.close()

        // Another static: the host drops the handshake.
        let stranger = NoiseHostTransport(dialer: TCPDialer(), hostId: hostId, s: X25519Private(), rs: rs)
        do {
            _ = try await stranger.get(URL(string: "http://127.0.0.1:\(port)/hello")!, timeout: 5)
            XCTFail("refused")
        } catch is NoiseRefused {}
        // Another host id in the prologue: refused too.
        let wrongHost = NoiseHostTransport(dialer: TCPDialer(), hostId: "other-host", s: s, rs: rs)
        do {
            _ = try await wrongHost.get(URL(string: "http://127.0.0.1:\(port)/hello")!, timeout: 5)
            XCTFail("refused")
        } catch is NoiseRefused {}
    }
}
