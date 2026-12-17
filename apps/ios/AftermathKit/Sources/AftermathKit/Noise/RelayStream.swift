import Foundation

/// The host Mac's relay room (AFT-546; protocol in `packages/relay`): away from the LAN and the
/// tailnet, the phone reaches the Mac through it. The relay only forwards bytes: the phone runs
/// Noise IK over this stream with the Mac's pinned static, exactly as over TCP, so the relay sees
/// ciphertext only.
///
/// The route is a fixed placeholder (`RelayRoute.route`): the relay's address comes with each
/// one-minute ticket from the auth Worker, so moving the relay needs no app update.
public enum RelayRoute {
    public static let host = "relay.aftermath.invalid"
    public static let route = "\(host):443"
    /// AFT-551: what a connection shows when its relay dial punched a direct path (`RouteKind.direct`).
    public static let directHost = "direct.aftermath.invalid"
    public static let directRoute = "\(directHost):443"

    public static func isRelay(_ route: String) -> Bool { RouteKind.host(of: route).lowercased() == host }
}

/// A one-minute relay ticket and the relay origin to use it on (`POST /relay/ticket`).
public struct RelayTicket: Equatable, Sendable {
    public let ticket: String
    public let url: URL

    public init(ticket: String, url: URL) {
        self.ticket = ticket
        self.url = url
    }

    /// `{ ticket, url }`; nil for anything else.
    public static func parse(_ data: Data) -> RelayTicket? {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let ticket = m["ticket"] as? String, !ticket.isEmpty,
              let text = m["url"] as? String, let url = URL(string: text), url.scheme == "https" || url.scheme == "http"
        else { return nil }
        return RelayTicket(ticket: ticket, url: url)
    }

    /// The room's WebSocket URL: `wss://<relay>/relay/<hostId>?ticket=…` (`ws` for a plain-HTTP test relay).
    public func roomURL(hostId: String) -> URL? {
        guard var c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        c.scheme = c.scheme == "http" ? "ws" : "wss"
        let base = c.path.hasSuffix("/") ? String(c.path.dropLast()) : c.path
        guard let id = hostId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) else { return nil }
        c.percentEncodedPath = "\(base)/relay/\(id)"
        c.queryItems = [URLQueryItem(name: "ticket", value: ticket)]
        return c.url
    }
}

/// Where tickets come from: the signed-in account (`AccountService.relayTicket`); nil when refused.
public typealias RelayTickets = @Sendable (_ hostId: String) async throws -> RelayTicket?

/// Batches writes for `delay` into one message (the relay bills per message; the Noise stream frames
/// itself, so message boundaries carry no meaning). A batch reaching `maxBytes` goes at once.
public final class RelayCoalescer: @unchecked Sendable {
    public static let delay: TimeInterval = 0.04
    public static let maxBytes = 64 * 1024

    private let queue = DispatchQueue(label: "aftermath.relay.coalescer")
    private let delay: TimeInterval
    private let maxBytes: Int
    private let send: @Sendable (Data) -> Void
    private var pending = Data()
    private var scheduled = false
    private var stopped = false

    public init(delay: TimeInterval = RelayCoalescer.delay, maxBytes: Int = RelayCoalescer.maxBytes, send: @escaping @Sendable (Data) -> Void) {
        self.delay = delay
        self.maxBytes = maxBytes
        self.send = send
    }

    public func push(_ data: Data) {
        queue.async { [self] in
            guard !stopped, !data.isEmpty else { return }
            var rest = data[...]
            while !rest.isEmpty {
                let take = min(maxBytes - pending.count, rest.count)
                pending.append(rest.prefix(take))
                rest = rest.dropFirst(take)
                if pending.count >= maxBytes { flushLocked() }
            }
            if !pending.isEmpty, !scheduled {
                scheduled = true
                queue.asyncAfter(deadline: .now() + delay) { [self] in
                    scheduled = false
                    flushLocked()
                }
            }
        }
    }

    public func flush() { queue.sync { flushLocked() } }

    public func stop() {
        queue.sync {
            stopped = true
            pending = Data()
        }
    }

    private func flushLocked() {
        guard !pending.isEmpty, !stopped else { return }
        let batch = pending
        pending = Data()
        send(batch)
    }
}

public enum RelayError: Error, Equatable, Sendable {
    /// No ticket: not signed in, or the Worker does not let this account reach that Mac.
    case noTicket
    /// The room closed before the Mac paired (offline, refused, timed out).
    case notPaired
}

/// One relay session as a `ByteStream`: a client socket in the Mac's room, open once the room says
/// `ready`. URLSessionWebSocketTask is suspended with the app in the background; the connection's
/// own reconnect redials when the app comes back (as on every route).
public final class RelayByteStream: ByteStream, @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private var coalescer: RelayCoalescer?

    init(task: URLSessionWebSocketTask) {
        self.task = task
        coalescer = RelayCoalescer { [task] batch in
            task.send(.data(batch)) { _ in }
        }
    }

    /// Opens the room with a fresh ticket and waits for `ready` (at most `timeout`). With `paths`
    /// (AFT-551) and a room that offers signalling, it then tries the direct path through the NATs
    /// (`DirectPunch`, at most `DirectPunch.timeout`): a direct stream when the punch works (the relay
    /// session closes), this relay session otherwise.
    public static func connect(hostId: String, tickets: RelayTickets, timeout: TimeInterval, session: URLSession = .shared, paths: RelayPaths? = nil) async throws -> ByteStream {
        guard let ticket = try await tickets(hostId), let url = ticket.roomURL(hostId: hostId) else { throw RelayError.noTicket }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.networkServiceType = .responsiveData
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 128 * 1024
        task.resume()
        let signalling: Bool
        do {
            signalling = try await withTimeout(timeout) {
                while true {
                    let message = try await task.receive()
                    if case let .string(text) = message, let m = Self.json(text), m["t"] as? String == "ready" { return m["signal"] as? Bool == true }
                    // Nothing else comes before ready; anything that does is ignored.
                }
            }
        } catch {
            task.cancel(with: .goingAway, reason: nil)
            throw RelayError.notPaired
        }
        if let paths, signalling, paths.shouldPunch(hostId) {
            if let direct = await tryDirect(task: task, hostId: hostId, paths: paths) {
                task.cancel(with: .normalClosure, reason: nil)
                paths.record(hostId, direct: true)
                return direct
            }
        }
        paths?.record(hostId, direct: false)
        return RelayByteStream(task: task)
    }

    static func json(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }

    /// The punch, through the room: our candidates out as a `signal`, the Mac's back, then UDP.
    /// Nothing crosses the session's binary path meanwhile, so the relay stays usable when it fails.
    static func tryDirect(task: URLSessionWebSocketTask, hostId: String, paths: RelayPaths) async -> DirectUDPStream? {
        let started = Date()
        guard let punch = try? await DirectPunch.open() else { return nil }
        let left = { DirectPunch.timeout - Date().timeIntervalSince(started) }
        guard let body = try? JSONSerialization.data(withJSONObject: ["t": "signal", "d": punch.deviceSignal]), let text = String(data: body, encoding: .utf8) else {
            punch.cancel()
            return nil
        }
        do { try await task.send(.string(text)) } catch {
            punch.cancel()
            return nil
        }
        let host = try? await withTimeout(max(0.05, left())) {
            while true {
                let message = try await task.receive()
                if case let .string(text) = message, let m = Self.json(text), m["t"] as? String == "signal" { return DirectPunch.hostCandidates(m["d"]) }
            }
        }
        guard let candidates = host ?? nil else {
            punch.cancel()
            paths.punched(hostId, ok: false)
            return nil
        }
        let stream = await punch.connect(toward: candidates, within: left())
        paths.punched(hostId, ok: stream != nil)
        return stream
    }

    public func send(_ data: Data) { coalescer?.push(data) }

    public func receive() async throws -> Data {
        while true {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                // The room or the network ended the session: the stream ends, as TCP's does.
                return Data()
            }
            if case let .data(bytes) = message, !bytes.isEmpty { return bytes }
        }
    }

    public func close() {
        coalescer?.flush()
        coalescer?.stop()
        coalescer = nil
        task.cancel(with: .normalClosure, reason: nil)
    }
}

/// A dialer that reaches `RelayRoute.host` through the relay and everything else through `base`.
public struct RelayAwareDialer: StreamDialer {
    let base: StreamDialer
    let hostId: String
    let tickets: RelayTickets
    /// AFT-551: with it, a relay dial tries the direct path first.
    let paths: RelayPaths?

    public init(base: StreamDialer, hostId: String, tickets: @escaping RelayTickets, paths: RelayPaths? = nil) {
        self.base = base
        self.hostId = hostId
        self.tickets = tickets
        self.paths = paths
    }

    public func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        guard host.lowercased() == RelayRoute.host else { return try await base.connect(host: host, port: port, timeout: timeout) }
        return try await RelayByteStream.connect(hostId: hostId, tickets: tickets, timeout: timeout, paths: paths)
    }
}
