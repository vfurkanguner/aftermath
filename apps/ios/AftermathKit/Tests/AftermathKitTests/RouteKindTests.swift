@testable import AftermathKit
import XCTest

final class RouteKindTests: XCTestCase {
    func testTailnetAddressesAndNames() {
        XCTAssertEqual(RouteKind(route: "100.101.102.103:4870"), .tailnet)
        XCTAssertEqual(RouteKind(route: "100.64.0.1:4870"), .tailnet)
        XCTAssertEqual(RouteKind(route: "100.127.255.254:4870"), .tailnet)
        XCTAssertEqual(RouteKind(route: "mac.tail1234.ts.net:4870"), .tailnet)
        XCTAssertEqual(RouteKind(route: "[fd7a:115c:a1e0::1]:4870"), .tailnet)
    }

    func testEverythingElseIsTheLan() {
        XCTAssertEqual(RouteKind(route: "192.168.1.20:4870"), .lan)
        XCTAssertEqual(RouteKind(route: "100.128.0.1:4870"), .lan, "outside 100.64/10")
        XCTAssertEqual(RouteKind(route: "100.63.0.1:4870"), .lan)
        XCTAssertEqual(RouteKind(route: "127.0.0.1:4870"), .lan)
        XCTAssertEqual(RouteKind(route: "mac.local:4870"), .lan)
        XCTAssertEqual(RouteKind(route: "[fe80::1]:4870"), .lan)
    }

    func testHostPart() {
        XCTAssertEqual(RouteKind.host(of: "10.0.0.2:80"), "10.0.0.2")
        XCTAssertEqual(RouteKind.host(of: "[::1]:80"), "::1")
        XCTAssertEqual(RouteKind.host(of: "mac.local"), "mac.local")
    }
}
