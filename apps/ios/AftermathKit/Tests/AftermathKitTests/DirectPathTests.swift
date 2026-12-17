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
