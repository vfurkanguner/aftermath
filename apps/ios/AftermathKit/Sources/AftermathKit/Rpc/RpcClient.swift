import Foundation

/// An Effect RPC client over one text socket (iPhone spec §7.2). Unary calls answer once; streams
/// yield each `Chunk`'s values as one batch and `Ack` it, as the server waits for that before the
/// next chunk. Cancelling a stream's consumer sends `Interrupt`. When the socket ends, every open
/// call fails with `RpcFailure.disconnected` and `closed()` returns.
public actor RpcClient {
    enum Pending {
        case unary(CheckedContinuation<JSONValue?, Error>)
        case stream(AsyncThrowingStream<[JSONValue], Error>.Continuation)
    }

    let socket: TextSocket
    let pingInterval: Duration?
    var nextId = 1
    var pending: [String: Pending] = [:]
    var isClosed = false
    var closeWaiters: [CheckedContinuation<Void, Never>] = []
    var lastHeard = ContinuousClock.now
    var readTask: Task<Void, Never>?
    var pingTask: Task<Void, Never>?

    /// Told while the host is quiet, well before the socket counts as dead.
    var whenQuiet: (@Sendable () async -> Void)?

    /// `pingInterval`: how often to `Ping`; a socket silent for five intervals is closed as dead.
    public init(socket: TextSocket, pingInterval: Duration? = .seconds(5)) {
        self.socket = socket
        self.pingInterval = pingInterval
    }

    /// Starts reading (and pinging). Call once.
    public func start() {
        guard readTask == nil else { return }
        readTask = Task { [weak self] in await self?.readLoop() }
        if let pingInterval {
            pingTask = Task { [weak self] in await self?.pingLoop(every: pingInterval) }
        }
    }

    public var closed: Bool { isClosed }

    func onQuiet(_ f: @escaping @Sendable () async -> Void) { whenQuiet = f }

    /// The host's last sign of life: a whole message, or bytes of one still coming (a long one over a
    /// slow network is not silence).
    var lastSign: ContinuousClock.Instant { max(lastHeard, socket.lastBytes ?? lastHeard) }

    func heard(since: ContinuousClock.Instant) -> Bool { !isClosed && lastSign > since }

    /// Why the socket ended, when reading failed (e.g. `SocketError.refused` for a refused upgrade).
    public private(set) var closeError: Error?

    /// Returns once the connection has ended.
    public func waitClosed() async {
        if isClosed { return }
        await withCheckedContinuation { closeWaiters.append($0) }
    }

    /// `silent`: the host stopped answering on it.
    public func close(silent: Bool = false) {
        if silent, !isClosed { endedSilent = true }
        finish()
    }

    /// It ended because nothing came back any more, not by a close or an error.
    private(set) var endedSilent = false
    /// When a unary call last began or ended.
    private var lastCall = ContinuousClock.now

    /// Closes unless a call waits for its answer or was just made (an upload is many calls in a
    /// row); whether it is closed now.
    func closeIfIdle(for calm: Duration = .seconds(1), silent: Bool = false) -> Bool {
        let waits = pending.values.contains { if case .unary = $0 { return true } else { return false } }
        if !waits, ContinuousClock.now - lastCall > calm { close(silent: silent) }
        return isClosed
    }

    /// Whether the host still answers: a `Ping` now, and any word back within `limit`.
    public func answers(within limit: Duration) async -> Bool {
        if isClosed { return false }
        let asked = ContinuousClock.now
        do { try await socket.send(RpcClientMessage.ping.text) } catch { return false }
        while ContinuousClock.now - asked < limit {
            if isClosed { return false }
            if lastSign > asked { return true }
            try? await Task.sleep(for: .milliseconds(20))
            if Task.isCancelled { return !isClosed }
        }
        return lastSign > asked && !isClosed
    }

    // MARK: calls

    /// A unary RPC's success value (`nil` for a void success).
    public func call(_ tag: String, _ payload: JSONValue = .object([:])) async throws -> JSONValue? {
        if isClosed { throw RpcFailure.disconnected }
        let id = takeId()
        return try await withCheckedThrowingContinuation { (c: CheckedContinuation<JSONValue?, Error>) in
            pending[id] = .unary(c)
            lastCall = .now
            Task { await self.send(.request(id: id, tag: tag, payload: payload), failing: id) }
        }
    }

    public func call<T: Decodable>(_ tag: String, _ payload: JSONValue = .object([:]), as type: T.Type) async throws -> T {
        let value = try await call(tag, payload) ?? .null
        do { return try value.decode(T.self) } catch { throw RpcFailure.badResponse("\(tag): \(error)") }
    }

    /// A streaming RPC: each element is one chunk's values. Finishes on the stream's success, throws
    /// its failure (or `disconnected`).
    public nonisolated func stream(_ tag: String, _ payload: JSONValue = .object([:])) -> AsyncThrowingStream<[JSONValue], Error> {
        AsyncThrowingStream { continuation in
            let opened = Task { await self.open(tag, payload, continuation) }
            continuation.onTermination = { reason in
                guard case .cancelled = reason else { return }
                Task {
                    guard let id = await opened.value else { return }
                    await self.cancel(id)
                }
            }
        }
    }

    /// A stream whose values decode as `T`; values that don't decode are skipped (spec §3: one odd
    /// event never fails the stream).
    public nonisolated func stream<T: Decodable & Sendable>(_ tag: String, _ payload: JSONValue = .object([:]), of type: T.Type) -> AsyncThrowingStream<[T], Error> {
        let raw = stream(tag, payload)
        return AsyncThrowingStream { continuation in
            let pump = Task {
                let decoder = JSONDecoder()
                do {
                    for try await batch in raw {
                        let decoded = batch.compactMap { try? $0.decode(T.self, using: decoder) }
                        if !decoded.isEmpty { continuation.yield(decoded) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in pump.cancel() }
        }
    }

    // MARK: internals

    func takeId() -> String {
        defer { nextId += 1 }
        return String(nextId)
    }

    func open(_ tag: String, _ payload: JSONValue, _ continuation: AsyncThrowingStream<[JSONValue], Error>.Continuation) async -> String? {
        if isClosed {
            continuation.finish(throwing: RpcFailure.disconnected)
            return nil
        }
        let id = takeId()
        pending[id] = .stream(continuation)
        await send(.request(id: id, tag: tag, payload: payload), failing: id)
        return id
    }

    func cancel(_ id: String) async {
        guard pending.removeValue(forKey: id) != nil, !isClosed else { return }
        try? await socket.send(RpcClientMessage.interrupt(requestId: id).text)
    }

    func send(_ message: RpcClientMessage, failing id: String) async {
        do {
            try await socket.send(message.text)
        } catch {
            resolve(id, with: .failure(.disconnected))
            finish()
        }
    }

    func readLoop() async {
        while !Task.isCancelled {
            let text: String
            do { text = try await socket.receive() } catch {
                if closeError == nil { closeError = error }
                break
            }
            lastHeard = .now
            for message in RpcServerMessage.decode(text) { await handle(message) }
        }
        finish()
    }

    func pingLoop(every interval: Duration) async {
        var awake = ContinuousClock.now
        while !Task.isCancelled, !isClosed {
            let slept = ContinuousClock.now
            try? await Task.sleep(for: interval)
            if isClosed { return }
            // iOS held the app: that time was not the host's silence.
            if ContinuousClock.now - slept > interval * 2 { awake = .now }
            let silence = ContinuousClock.now - max(lastSign, awake)
            if silence > interval * 5 {
                close(silent: true)
                return
            }
            if silence > interval * 1.5, let whenQuiet { Task { await whenQuiet() } }
            try? await socket.send(RpcClientMessage.ping.text)
        }
    }

    func handle(_ message: RpcServerMessage) async {
        switch message {
        case let .chunk(id, values):
            guard case let .stream(c)? = pending[id] else { return }
            if !values.isEmpty { c.yield(values) }
            try? await socket.send(RpcClientMessage.ack(requestId: id).text)
        case let .exit(id, exit):
            resolve(id, with: exit)
        case let .defect(value):
            for id in Array(pending.keys) { resolve(id, with: .failure(.defect(value))) }
        case .pong, .unknown:
            break
        }
    }

    func resolve(_ id: String, with exit: RpcExit) {
        guard let p = pending.removeValue(forKey: id) else { return }
        if case .unary = p { lastCall = .now }
        switch (p, exit) {
        case let (.unary(c), .success(v)): c.resume(returning: v)
        case let (.unary(c), .failure(f)): c.resume(throwing: f)
        case let (.stream(c), .success): c.finish()
        case let (.stream(c), .failure(f)): c.finish(throwing: f)
        }
    }

    func finish() {
        guard !isClosed else { return }
        isClosed = true
        for id in Array(pending.keys) { resolve(id, with: .failure(.disconnected)) }
        readTask?.cancel()
        pingTask?.cancel()
        socket.close()
        for w in closeWaiters { w.resume() }
        closeWaiters = []
    }
}
