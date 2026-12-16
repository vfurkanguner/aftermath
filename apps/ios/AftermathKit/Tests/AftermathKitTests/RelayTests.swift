@testable import AftermathKit
import Foundation
import XCTest

/// AFT-546: the phone's side of the relay (no network: the relay's own tests run against the
/// relay service; these cover what the phone decides).
final class RelayTests: XCTestCase {
    func testTheRelayRouteShowsAsRelayed() {
        XCTAssertEqual(RouteKind(route: RelayRoute.route), .relay)
        XCTAssertEqual(RouteKind.relay.label, "Relayed")
        XCTAssertEqual(RouteKind.lan.label, "LAN")
        XCTAssertEqual(RouteKind.tailnet.label, "Tailscale")
        XCTAssertTrue(RelayRoute.isRelay(RelayRoute.route))
        XCTAssertFalse(RelayRoute.isRelay("192.168.1.20:4870"))
        // A real Mac's address is never mistaken for the relay.
        XCTAssertEqual(RouteKind(route: "relay.local:4870"), .lan)
    }

    func testATicketAndTheRoomItOpens() throws {
        let body = #"{"ticket":"a.b.c","expiresIn":60,"url":"https://auth.getaftermath.co"}"#.data(using: .utf8)!
        let ticket = try XCTUnwrap(RelayTicket.parse(body))
        XCTAssertEqual(ticket.ticket, "a.b.c")
        XCTAssertEqual(ticket.roomURL(hostId: "host-0001-abcdef")?.absoluteString, "wss://auth.getaftermath.co/relay/host-0001-abcdef?ticket=a.b.c")
        // Our own relay elsewhere, under a path; a plain-HTTP test relay.
        XCTAssertEqual(RelayTicket(ticket: "t", url: URL(string: "https://relay.example/base/")!).roomURL(hostId: "h1234567")?.absoluteString, "wss://relay.example/base/relay/h1234567?ticket=t")
        XCTAssertEqual(RelayTicket(ticket: "t", url: URL(string: "http://127.0.0.1:8787")!).roomURL(hostId: "h1234567")?.absoluteString, "ws://127.0.0.1:8787/relay/h1234567?ticket=t")
        XCTAssertNil(RelayTicket.parse(#"{"ticket":"t","url":"ftp://x"}"#.data(using: .utf8)!))
        XCTAssertNil(RelayTicket.parse(#"{"url":"https://x"}"#.data(using: .utf8)!))
    }

    func testFramesWrittenTogetherGoOutAsOneMessage() {
        let sent = Box()
        let done = expectation(description: "flushed")
        let coalescer = RelayCoalescer(delay: 0.05) { batch in
            sent.append(batch)
            done.fulfill()
        }
        for i in 0 ..< 100 { coalescer.push(Data([UInt8(i)])) }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(sent.batches.count, 1)
        XCTAssertEqual(sent.batches.first, Data((0 ..< 100).map { UInt8($0) }))
    }

    func testABatchAtTheCapGoesAtOnceAndAStopDropsTheRest() {
        let sent = Box()
        let coalescer = RelayCoalescer(delay: 10, maxBytes: 10) { sent.append($0) }
        coalescer.push(Data(repeating: 1, count: 25))
        coalescer.flush()
        XCTAssertEqual(sent.batches.map(\.count), [10, 10, 5])
        coalescer.push(Data([9]))
        coalescer.stop()
        coalescer.flush()
        XCTAssertEqual(sent.batches.map(\.count), [10, 10, 5])
    }
}

private final class Box: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Data] = []
    var batches: [Data] { lock.withLock { items } }
    func append(_ d: Data) { lock.withLock { items.append(d) } }
}
