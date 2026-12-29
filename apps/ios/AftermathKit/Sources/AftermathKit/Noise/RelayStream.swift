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

    /// AFT-554: atomically flushes pending bytes and stops accepting further pushes.
    public func flushAndStop() {
        queue.sync {
            flushLocked()
            stopped = true
            pending = Data()
        }
    }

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

/// One frame off the room's WebSocket.
enum RelayFrame: Equatable, Sendable {
    case text(String)
    case data(Data)
}

/// The only reader of a relay session's socket (AFT-551 review): one `receive` outstanding at a
/// time, and `next(within:)` gives up on time even though the bridged `URLSessionWebSocketTask.receive`
/// never wakes on cancellation. A frame that arrives after a wait gave up is kept for the next
/// `next`, so nothing the room sends is lost between the punch and the relay stream.
final class RelayInbox: @unchecked Sendable {
    typealias Receive = (@escaping @Sendable (Result<RelayFrame, Error>) -> Void) -> Void

    private let receiveOne: Receive
    private let lock = NSLock()
    private var buffered: [Result<RelayFrame, Error>] = []
    private var reading = false
    private var waiter: (id: Int, resume: (Result<RelayFrame, Error>?) -> Void)?
    private var nextId = 0

    init(receive: @escaping Receive) { receiveOne = receive }

    convenience init(task: URLSessionWebSocketTask) {
        self.init { done in
            task.receive { result in
                done(result.map { message in
                    switch message {
                    case let .string(text): return .text(text)
                    case let .data(bytes): return .data(bytes)
                    @unknown default: return .data(Data())
                    }
                })
            }
        }
    }

    /// The next frame (or the socket's error); nil when `within` passed first.
    func next(within: TimeInterval? = nil) async -> Result<RelayFrame, Error>? {
        await withCheckedContinuation { (c: CheckedContinuation<Result<RelayFrame, Error>?, Never>) in
            lock.lock()
            if !buffered.isEmpty {
                let first = buffered.removeFirst()
                lock.unlock()
                c.resume(returning: first)
                return
            }
            nextId += 1
            let id = nextId
            waiter = (id, { c.resume(returning: $0) })
            let start = !reading
            reading = true
            lock.unlock()
            if start { receiveOne { [self] in deliver($0) } }
            if let within {
                DispatchQueue.global().asyncAfter(deadline: .now() + max(0, within)) { [self] in
                    lock.lock()
                    guard let w = waiter, w.id == id else { return lock.unlock() }
                    waiter = nil
                    lock.unlock()
                    w.resume(nil)
                }
            }
        }
    }

    private func deliver(_ result: Result<RelayFrame, Error>) {
        lock.lock()
        reading = false
        if let w = waiter {
            waiter = nil
            lock.unlock()
            w.resume(result)
        } else {
            buffered.append(result)
            lock.unlock()
        }
    }
}

/// One relay session as a `ByteStream`: a client socket in the Mac's room, open once the room says
/// `ready`. URLSessionWebSocketTask is suspended with the app in the background; the connection's
/// own reconnect redials when the app comes back (as on every route).
public final class RelayByteStream: ByteStream, @unchecked Sendable {
    private let inbox: RelayInbox
    private let cancel: @Sendable () -> Void
    private let coalescer: RelayCoalescer
    private let closeLock = NSLock()
    private var closed = false

    init(inbox: RelayInbox, delay: TimeInterval = RelayCoalescer.delay, sendData: @escaping @Sendable (Data) -> Void, cancel: @escaping @Sendable () -> Void) {
        self.inbox = inbox
        self.cancel = cancel
        coalescer = RelayCoalescer(delay: delay, send: sendData)
    }

    convenience init(task: URLSessionWebSocketTask, inbox: RelayInbox, delay: TimeInterval = RelayCoalescer.delay) {
        // AFT-554: wait for in-flight flushed sends to finish (bounded) before cancelling the task
        // so final Noise frames are not dropped on close.
        final class CancelOnce: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            func run(_ body: () -> Void) {
                lock.lock()
                guard !done else { return lock.unlock() }
                done = true
                lock.unlock()
                body()
            }
        }
        let inflight = DispatchGroup()
        let once = CancelOnce()
        let cancelTask: @Sendable () -> Void = {
            once.run { task.cancel(with: .normalClosure, reason: nil) }
        }
        self.init(
            inbox: inbox,
            delay: delay,
            sendData: { batch in
                inflight.enter()
                task.send(.data(batch)) { _ in inflight.leave() }
            },
            cancel: {
                let q = DispatchQueue.global(qos: .utility)
                inflight.notify(queue: q) { cancelTask() }
                q.asyncAfter(deadline: .now() + 1.0) { cancelTask() }
            }
        )
    }

    /// Opens the room with a fresh ticket and waits for `ready` (at most `timeout`). With `paths`
    /// (AFT-551) and a room that offers signalling, it then tries the direct path through the NATs
    /// (`DirectPunch`, at most `DirectPunch.timeout`): a direct stream when the punch works (the relay
    /// session closes), this relay session otherwise.
    public static func connect(hostId: String, tickets: RelayTickets, timeout: TimeInterval, session: URLSession = .shared, paths: RelayPaths? = nil) async throws -> ByteStream {
        // AFT-575: capture start before the ticket fetch so `punchBudget` accounts for ticket latency too.
        let started = Date()
        guard let ticket = try await tickets(hostId), let url = ticket.roomURL(hostId: hostId) else { throw RelayError.noTicket }
        let remaining = max(0.5, timeout - Date().timeIntervalSince(started))
        var request = URLRequest(url: url, timeoutInterval: remaining)
        request.networkServiceType = .responsiveData
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 128 * 1024
        task.resume()
        let inbox = RelayInbox(task: task)
        guard let signalling = await waitForReady(inbox, within: remaining) else {
            task.cancel(with: .goingAway, reason: nil)
            throw RelayError.notPaired
        }
        let budget = punchBudget(timeout: timeout, elapsed: Date().timeIntervalSince(started))
        if let paths, signalling, budget > 0, paths.shouldPunch(hostId) {
            let send: @Sendable (String) async -> Bool = { text in (try? await task.send(.string(text))) != nil }
            if let direct = await tryDirect(inbox: inbox, send: send, hostId: hostId, paths: paths, budget: budget) {
                task.cancel(with: .normalClosure, reason: nil)
                paths.record(hostId, direct: true)
                return direct
            }
        }
        paths?.record(hostId, direct: false)
        return RelayByteStream(task: task, inbox: inbox)
    }

    /// What the Noise handshake and the first exchange over the relay are left after a failed punch.
    static let fallbackReserve: TimeInterval = 2.5

    /// How long the punch may take within the caller's `timeout` (`elapsed` already spent on the
    /// ticket and the room): at most `DirectPunch.timeout`, and never into `fallbackReserve`, so a
    /// failed punch still leaves the relay session its time. Zero (no punch) under half a second.
    static func punchBudget(timeout: TimeInterval, elapsed: TimeInterval) -> TimeInterval {
        let budget = min(DirectPunch.timeout, timeout - elapsed - fallbackReserve)
        return budget >= 0.5 ? budget : 0
    }

    /// The room's `ready` within `within`: whether it offers signalling; nil if it closed or took too long.
    static func waitForReady(_ inbox: RelayInbox, within: TimeInterval) async -> Bool? {
        let deadline = Date().addingTimeInterval(within)
        while true {
            guard case let .success(frame)? = await inbox.next(within: deadline.timeIntervalSinceNow) else { return nil }
            // Nothing else comes before ready; anything that does is ignored.
            if case let .text(text) = frame, let m = json(text), m["t"] as? String == "ready" { return m["signal"] as? Bool == true }
        }
    }

    static func json(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }

    /// The Mac's `signal` answer within `within`; nil when none came (an older Mac, one with no direct
    /// path, a failed answer) or the socket ended. A frame after that stays in `inbox` for the relay stream.
    static func waitForHostSignal(_ inbox: RelayInbox, within: TimeInterval) async -> [DirectCandidate]? {
        let deadline = Date().addingTimeInterval(within)
        while deadline.timeIntervalSinceNow > 0 {
            guard case let .success(frame)? = await inbox.next(within: deadline.timeIntervalSinceNow) else { return nil }
            if case let .text(text) = frame, let m = json(text), m["t"] as? String == "signal" { return DirectPunch.hostCandidates(m["d"]) }
        }
        return nil
    }

    /// The punch, through the room: our candidates out as a `signal`, the Mac's back, then UDP.
    /// Nothing crosses the session's binary path meanwhile, so the relay stays usable when it fails.
    static func tryDirect(inbox: RelayInbox, send: @Sendable (String) async -> Bool, hostId: String, paths: RelayPaths, budget: TimeInterval = DirectPunch.timeout) async -> DirectUDPStream? {
        let started = Date()
        guard let punch = try? await DirectPunch.open() else { return nil }
        let left = { budget - Date().timeIntervalSince(started) }
        guard let body = try? JSONSerialization.data(withJSONObject: ["t": "signal", "d": punch.deviceSignal]), let text = String(data: body, encoding: .utf8),
              await send(text)
        else {
            punch.cancel()
            return nil
        }
        guard let candidates = await waitForHostSignal(inbox, within: max(0.05, left())) else {
            punch.cancel()
            if !Task.isCancelled { paths.punched(hostId, ok: false) }
            return nil
        }
        let stream = await punch.connect(toward: candidates, within: left())
        if stream != nil || !Task.isCancelled { paths.punched(hostId, ok: stream != nil) }
        return stream
    }

    public func send(_ data: Data) { coalescer.push(data) }

    public func receive() async throws -> Data {
        while true {
            switch await inbox.next() {
            case let .success(.data(bytes))? where !bytes.isEmpty: return bytes
            case .success?: continue
            // The room or the network ended the session: the stream ends, as TCP's does.
            case .failure?, nil: return Data()
            }
        }
    }

    public func close() {
        closeLock.lock()
        guard !closed else { return closeLock.unlock() }
        closed = true
        closeLock.unlock()
        coalescer.flushAndStop()
        cancel()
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
        try await connect(host: host, port: port, timeout: timeout, longLived: false)
    }

    /// Only the long-lived RPC socket tries the direct path (AFT-551 review): a one-shot request's
    /// relay session goes straight to the relay, within its own budget.
    public func connect(host: String, port: UInt16, timeout: TimeInterval, longLived: Bool) async throws -> ByteStream {
        guard host.lowercased() == RelayRoute.host else { return try await base.connect(host: host, port: port, timeout: timeout, longLived: longLived) }
        return try await RelayByteStream.connect(hostId: hostId, tickets: tickets, timeout: timeout, paths: longLived ? paths : nil)
    }
}
