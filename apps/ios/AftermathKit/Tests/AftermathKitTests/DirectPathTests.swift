@testable import AftermathKit
import CryptoKit
import Foundation
import XCTest

/// AFT-551: the phone's direct path. The wire vectors are the Mac's (`packages/server/src/remote/direct/`
/// printed them), so both ends agree byte for byte; the punch and the stream run over loopback UDP.
final class DirectPathTests: XCTestCase {
    private func hex(_ s: String) -> Data {
        var d = Data()
        var i = s.startIndex
        while i < s.endIndex {
            let j = s.index(i, offsetBy: 2)
            d.append(UInt8(s[i ..< j], radix: 16)!)
            i = j
        }
        return d
    }

    func testTheWireMatchesTheMacs() {
        let token = Data([1, 2, 3, 4, 5, 6, 7, 8])
        XCTAssertEqual(DirectWire.segment(DirectWire.data, token, seq: 5, payload: Data("hi".utf8)), hex("af030102030405060708000000056869"))
        XCTAssertEqual(DirectWire.packet(DirectWire.probe, token, Data([DirectWire.roleDevice])), hex("af01010203040506070800"))
        let request = hex("000100002112a442a0a1a2a3a4a5a6a7a8a9aaab")
        let answer = hex("0101000c2112a442a0a1a2a3a4a5a6a7a8a9aaab002000080001cf5ae721c055")
        XCTAssertEqual(Stun.bindingResponse(request, from: DirectCandidate(ip: "198.51.100.23", port: 61000)), answer)
        XCTAssertEqual(Stun.parseBindingResponse(answer, txid: Data(request[8 ..< 20])), DirectCandidate(ip: "198.51.100.23", port: 61000))
        XCTAssertNil(Stun.parseBindingResponse(answer, txid: Stun.bindingRequest().txid))
        XCTAssertNil(DirectWire.read(hex("af030909090909090909000000056869"), token: token))
    }

    func testTheMacsSignalIsReadAndBadCandidatesAreDropped() {
        let d: [String: Any] = ["v": 1, "candidates": [["ip": "203.0.113.9", "port": 40000], ["ip": "not-an-ip", "port": 1], ["ip": "10.0.0.2", "port": 70000]]]
        XCTAssertEqual(DirectPunch.hostCandidates(d), [DirectCandidate(ip: "203.0.113.9", port: 40000)])
        XCTAssertNil(DirectPunch.hostCandidates(["v": 2, "candidates": []]))
    }

    func testTheDirectRouteShowsAsDirect() {
        XCTAssertEqual(RouteKind(route: RelayRoute.directRoute), .direct)
        XCTAssertEqual(RouteKind.direct.label, "Direct")
        XCTAssertFalse(RelayRoute.isRelay(RelayRoute.directRoute))
    }

    func testAFailedPunchIsNotTriedAgainForAWhile() {
        let paths = RelayPaths()
        let t0 = Date()
        XCTAssertTrue(paths.shouldPunch("h1", now: t0))
        paths.punched("h1", ok: false, now: t0)
        XCTAssertFalse(paths.shouldPunch("h1", now: t0.addingTimeInterval(60)))
        XCTAssertTrue(paths.shouldPunch("h1", now: t0.addingTimeInterval(RelayPaths.retryAfter + 1)))
        XCTAssertTrue(paths.shouldPunch("h2", now: t0))
        paths.record("h1", direct: true)
        XCTAssertTrue(paths.wentDirect("h1"))
    }

    /// A phone and a "Mac" punch toward each other over loopback (no STUN: the interface address only).
    private func punchedPair() async throws -> (device: DirectUDPStream, host: DirectUDPStream) {
        let token = Data((0 ..< 8).map { _ in UInt8.random(in: 0 ... 255) })
        let device = try await DirectPunch.open(token: token, stunServers: [], localAddresses: ["127.0.0.1"])
        let host = try await DirectPunch.open(token: token, stunServers: [], localAddresses: ["127.0.0.1"])
        let deviceCandidates = device.candidates
        let hostCandidates = host.candidates
        async let hostSide = host.connect(toward: deviceCandidates, asHost: true, within: 3)
        async let deviceSide = device.connect(toward: hostCandidates, within: 2.5)
        let d = await deviceSide
        let h = await hostSide
        return (try XCTUnwrap(d), try XCTUnwrap(h))
    }

    private func read(_ s: ByteStream, count: Int) async throws -> Data {
        var got = Data()
        while got.count < count {
            let chunk = try await s.receive()
            if chunk.isEmpty { break }
            got.append(chunk)
        }
        return got
    }

    func testThePunchFindsTheOtherEndAndTheStreamCarriesBytesBothWays() async throws {
        let (device, host) = try await punchedPair()
        let big = Data((0 ..< 150_000).map { UInt8($0 % 251) })
        device.send(big)
        host.send(Data("hello".utf8))
        let atHost = try await read(host, count: big.count)
        XCTAssertEqual(atHost, big)
        let atDevice = try await read(device, count: 5)
        XCTAssertEqual(String(data: atDevice, encoding: .utf8), "hello")
        device.close()
        // The RST ends the other side's stream.
        let after = try await host.receive()
        XCTAssertTrue(after.isEmpty)
    }

    func testNoTimelyAnswerKeepsTheRelay() async throws {
        let device = try await DirectPunch.open(stunServers: [], localAddresses: ["127.0.0.1"])
        // A port nobody answers on.
        let started = Date()
        let stream = await device.connect(toward: [DirectCandidate(ip: "127.0.0.1", port: 9)], within: 0.5)
        XCTAssertNil(stream)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    }

    /// The room offers signalling but the Mac never answers (an older app, no direct path, a failed
    /// answer): the wait gives up on time, though the socket's read never wakes, and the same relay
    /// session still carries bytes both ways, including a frame that came after the wait gave up.
    func testAHostThatNeverAnswersKeepsTheRelayWorking() async throws {
        let room = FakeRoomSocket()
        let inbox = RelayInbox(receive: room.receive)
        room.push(.text(#"{"t":"ready","signal":true}"#))
        let signalling = await RelayByteStream.waitForReady(inbox, within: 1)
        XCTAssertEqual(signalling, true)
        let started = Date()
        let answer = await RelayByteStream.waitForHostSignal(inbox, within: 0.3)
        XCTAssertNil(answer)
        XCTAssertLessThan(Date().timeIntervalSince(started), 1.5)
        // The Mac's first Noise bytes arrive late, on the read the wait left outstanding.
        room.push(.data(Data([1, 2, 3])))
        let sent = SentBox()
        let relay = RelayByteStream(inbox: inbox, sendData: { sent.append($0) }, cancel: {})
        let first = try await relay.receive()
        XCTAssertEqual(first, Data([1, 2, 3]))
        room.push(.text(#"{"t":"signal","d":{"v":1,"candidates":[]}}"#))
        room.push(.data(Data([4])))
        let second = try await relay.receive()
        XCTAssertEqual(second, Data([4]))
        relay.send(Data([9, 9]))
        relay.close()
        XCTAssertEqual(sent.all, [Data([9, 9])])
    }

    /// AFT-551 review: a failed punch never eats the relay's time. A hello's 4 s (after about 1.5 s of
    /// ticket and room) leaves no room for a punch; the RPC socket's 8 s does, and the punch stops
    /// with `fallbackReserve` left for Noise and the first exchange over the relay.
    func testThePunchOnlySpendsWhatTheCallerCanSpare() {
        XCTAssertEqual(RelayByteStream.punchBudget(timeout: 4, elapsed: 1.5), 0)
        XCTAssertEqual(RelayByteStream.punchBudget(timeout: 8, elapsed: 1.5), DirectPunch.timeout)
        let tight = RelayByteStream.punchBudget(timeout: 8, elapsed: 4)
        XCTAssertEqual(tight, 8 - 4 - RelayByteStream.fallbackReserve, accuracy: 0.001)
        XCTAssertLessThanOrEqual(4 + tight + RelayByteStream.fallbackReserve, 8)
        XCTAssertEqual(RelayByteStream.punchBudget(timeout: 8, elapsed: 7), 0)
    }

    /// Only the long-lived RPC socket asks its dialer for a session worth punching; `/hello` and
    /// the other one-shot requests never do (they would spend their budget on it).
    func testOnlyTheRpcSocketAsksForADirectPath() async throws {
        let dialer = RecordingDialer()
        let transport = NoiseHostTransport(dialer: dialer, hostId: "host-direct-0001", s: Curve25519.KeyAgreement.PrivateKey(), rs: Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation)
        let url = URL(string: "http://\(RelayRoute.route)/hello")!
        _ = try? await transport.get(url, timeout: 1)
        let socket = transport.webSocket(URL(string: "ws://\(RelayRoute.route)/rpc")!, headers: [:], timeout: 1)
        _ = try? await socket.receive()
        socket.close()
        XCTAssertEqual(dialer.calls, [false, true])
    }

    func testNoiseIKRunsEndToEndOverTheDirectPath() async throws {
        let (device, host) = try await punchedPair()
        let hostKey = Curve25519.KeyAgreement.PrivateKey()
        let deviceKey = Curve25519.KeyAgreement.PrivateKey()
        let prologue = Data("aftermath-noise-v1\nhost-direct-0001".utf8)
        let devicePub = deviceKey.publicKey.rawRepresentation
        async let responder = NoiseStream.respond(host, prologue: prologue, s: hostKey, authorize: { $0 == devicePub })
        let secure = try await NoiseStream.initiate(device, prologue: prologue, s: deviceKey, rs: hostKey.publicKey.rawRepresentation, timeout: 3)
        let hostSide = try await responder
        secure.send(Data("over the direct path".utf8))
        let got = try await read(hostSide, count: 20)
        XCTAssertEqual(String(data: got, encoding: .utf8), "over the direct path")
        secure.close()
        hostSide.close()
    }
}

/// A room socket whose reads wait until a frame is pushed (and never wake otherwise, like the real one).
private final class FakeRoomSocket: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [RelayFrame] = []
    private var pending: (@Sendable (Result<RelayFrame, Error>) -> Void)?

    func receive(_ done: @escaping @Sendable (Result<RelayFrame, Error>) -> Void) {
        lock.lock()
        if !frames.isEmpty {
            let f = frames.removeFirst()
            lock.unlock()
            done(.success(f))
        } else {
            pending = done
            lock.unlock()
        }
    }

    func push(_ frame: RelayFrame) {
        lock.lock()
        if let p = pending {
            pending = nil
            lock.unlock()
            p(.success(frame))
        } else {
            frames.append(frame)
            lock.unlock()
        }
    }
}

private final class SentBox: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Data] = []
    var all: [Data] { lock.withLock { items } }
    func append(_ d: Data) { lock.withLock { items.append(d) } }
}

/// Records whether each dial asked for a long-lived session, then refuses it.
private final class RecordingDialer: StreamDialer, @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [Bool] = []
    var calls: [Bool] { lock.withLock { seen } }

    func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        try await connect(host: host, port: port, timeout: timeout, longLived: false)
    }

    func connect(host _: String, port _: UInt16, timeout _: TimeInterval, longLived: Bool) async throws -> ByteStream {
        lock.withLock { seen.append(longLived) }
        throw StreamError.closed
    }
}
