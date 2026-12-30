import CryptoKit
import Foundation

/// Opens a plain byte stream to `host:port`: TCP in the app (a WebSocket to a cloud host), an in-memory host in tests.
public protocol StreamDialer: Sendable {
    func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream
    /// AFT-551: `longLived` marks the RPC socket, the one session worth a direct-path attempt; a
    /// one-shot request (`/hello`, `/noise-key`, a file) never spends its budget on a punch.
    func connect(host: String, port: UInt16, timeout: TimeInterval, longLived: Bool) async throws -> ByteStream
}

public extension StreamDialer {
    func connect(host: String, port: UInt16, timeout: TimeInterval, longLived _: Bool) async throws -> ByteStream {
        try await connect(host: host, port: port, timeout: timeout)
    }
}

public struct TCPDialer: StreamDialer {
    public init() {}

    public func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        if CloudRoute.isCloud("\(host):\(port)"), let url = CloudRoute.url(host: host) {
            return try await CloudByteStream.connect(url, timeout: timeout)
        }
        return try await TCPByteStream.connect(host: host, port: port, timeout: timeout)
    }
}

/// A `HostTransport` whose every request runs in a fresh Noise session with one host (Noise spec):
/// `/hello`, `/rpc`, `/files`, `/unpair`, `/rpc-once`. A TCP connection that the host drops during
/// the handshake throws `NoiseRefused` (from `get` and `fetch`; a WebSocket's shows as closed).
public struct NoiseHostTransport: HostTransport {
    public static let handshakeTimeout: TimeInterval = 8

    let dialer: StreamDialer
    let hostId: String
    let s: Curve25519.KeyAgreement.PrivateKey
    let rs: Data

    public init(dialer: StreamDialer, hostId: String, s: Curve25519.KeyAgreement.PrivateKey, rs: Data) {
        self.dialer = dialer
        self.hostId = hostId
        self.s = s
        self.rs = rs
    }

    func open(_ url: URL, timeout: TimeInterval, longLived: Bool = false) async throws -> ByteStream {
        guard let host = url.host, let port = url.port, let p = UInt16(exactly: port) else { throw StreamHTTPError.malformed }
        let tcp = try await dialer.connect(host: host, port: p, timeout: timeout, longLived: longLived)
        return try await NoiseStream.initiate(tcp, prologue: Noise.prologue(hostId: hostId), s: s, rs: rs, timeout: min(timeout, Self.handshakeTimeout))
    }

    public func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        try await withTimeout(timeout) {
            let stream = try await open(url, timeout: timeout)
            return try await StreamHTTP.exchange(stream, url: url, method: "GET", headers: [:], body: nil)
        }
    }

    public func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { throw StreamHTTPError.malformed }
        let method = request.httpMethod ?? "GET"
        let headers = request.allHTTPHeaderFields ?? [:]
        let body = request.httpBody ?? (method == "GET" ? nil : Data())
        let timeout = request.timeoutInterval
        return try await withTimeout(timeout) {
            let stream = try await open(url, timeout: timeout)
            return try await StreamHTTP.exchange(stream, url: url, method: method, headers: headers, body: body)
        }
    }

    public func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket {
        StreamWebSocket(url: url, headers: headers, timeout: timeout) { try await open(url, timeout: timeout, longLived: true) }
    }
}

/// How a `HostConnection` speaks Noise: where the statics live and what carries a session.
public struct NoiseSetup: Sendable {
    public let statics: NoiseStatics
    /// The transport for one host's sessions (`NoiseHostTransport` over TCP in the app).
    public let makeTransport: @Sendable (_ hostId: String, _ s: Curve25519.KeyAgreement.PrivateKey, _ rs: Data) -> HostTransport

    /// AFT-546: whether the host's relay room is dialed after every other route (signed in).
    public let relay: Bool
    /// AFT-551: what the relay dials learned (a direct path or not), for the route the connection shows.
    public let relayPaths: RelayPaths?

    public init(statics: NoiseStatics, relay: Bool = false, relayPaths: RelayPaths? = nil, makeTransport: @escaping @Sendable (_ hostId: String, _ s: Curve25519.KeyAgreement.PrivateKey, _ rs: Data) -> HostTransport) {
        self.statics = statics
        self.relay = relay
        self.relayPaths = relayPaths
        self.makeTransport = makeTransport
    }

    /// The app's: Noise over TCP and, with `relayTickets` (signed in), over the host's relay room,
    /// or the direct path through the NATs when it punches (AFT-551; `direct: false` keeps the relay).
    public static func tcp(statics: NoiseStatics, dialer: StreamDialer = TCPDialer(), relayTickets: RelayTickets? = nil, direct: Bool = true) -> NoiseSetup {
        let paths = relayTickets != nil && direct ? RelayPaths() : nil
        return NoiseSetup(statics: statics, relay: relayTickets != nil, relayPaths: paths) { hostId, s, rs in
            let d: StreamDialer = relayTickets.map { RelayAwareDialer(base: dialer, hostId: hostId, tickets: $0, paths: paths) } ?? dialer
            return NoiseHostTransport(dialer: d, hostId: hostId, s: s, rs: rs)
        }
    }

    /// The transport for `host` once it registered (its static and ours known); nil before.
    public func transport(for host: PairedHost) -> HostTransport? {
        guard let pub = host.hostNoisePub, let rs = NoiseKeys.pubBytes(pub), let s = statics.existingNoiseStatic(hostId: host.hostId) else { return nil }
        return makeTransport(host.hostId, s, rs)
    }
}
