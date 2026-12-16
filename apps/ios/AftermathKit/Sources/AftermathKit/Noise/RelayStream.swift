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

    /// Opens the room with a fresh ticket and waits for `ready` (at most `timeout`).
    public static func connect(hostId: String, tickets: RelayTickets, timeout: TimeInterval, session: URLSession = .shared) async throws -> RelayByteStream {
        guard let ticket = try await tickets(hostId), let url = ticket.roomURL(hostId: hostId) else { throw RelayError.noTicket }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.networkServiceType = .responsiveData
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 128 * 1024
        task.resume()
        let stream = RelayByteStream(task: task)
        do {
            try await withTimeout(timeout) {
                while true {
                    let message = try await task.receive()
                    if case let .string(text) = message, text.contains("\"ready\"") { return }
                    // Nothing else comes before ready; anything that does is ignored.
                }
            }
        } catch {
            task.cancel(with: .goingAway, reason: nil)
            throw RelayError.notPaired
        }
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

    public init(base: StreamDialer, hostId: String, tickets: @escaping RelayTickets) {
        self.base = base
        self.hostId = hostId
        self.tickets = tickets
    }

    public func connect(host: String, port: UInt16, timeout: TimeInterval) async throws -> ByteStream {
        guard host.lowercased() == RelayRoute.host else { return try await base.connect(host: host, port: port, timeout: timeout) }
        return try await RelayByteStream.connect(hostId: hostId, tickets: tickets, timeout: timeout)
    }
}
