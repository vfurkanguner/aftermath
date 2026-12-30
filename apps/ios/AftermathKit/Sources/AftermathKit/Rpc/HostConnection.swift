import Foundation

/// How the phone reaches a host: plain HTTP for `/hello`, WebSockets for `/rpc` and `/pair`.
/// The app's is `URLSessionTransport`; tests script their own host.
public protocol HostTransport: Sendable {
    func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse)
    func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket
    /// A plain HTTP request (a signed `/files?cap=` GET).
    func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public final class URLSessionTransport: HostTransport, @unchecked Sendable {
    let session: URLSession

    public init(session: URLSession = URLSession(configuration: .ephemeral)) {
        self.session = session
    }

    public func get(_ url: URL, timeout: TimeInterval) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw HostError.badAnswer }
        return (data, http)
    }

    public func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw HostError.badAnswer }
        return (data, http)
    }

    public func webSocket(_ url: URL, headers: [String: String], timeout: TimeInterval) -> TextSocket {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        return URLSessionTextSocket(task: session.webSocketTask(with: request))
    }
}

public enum HostError: Error, Equatable, Sendable {
    case unreachable(String)
    /// `/hello` answered, but not as the pinned host (another id, or a bad proof).
    case notThisHost
    case badAnswer
    case contract(ContractCheck)
    /// The host says this device's pairing ended.
    case unpaired
    case timeout

    public var message: String {
        switch self {
        case let .unreachable(why): return why
        case .notThisHost: return "Another computer answered at this address."
        case .badAnswer: return "Unexpected answer from the Mac."
        case let .contract(check): return check == .appTooOld ? "Update this app" : "Update Aftermath on the Mac"
        case .unpaired: return "This iPhone is no longer paired."
        case .timeout: return "The Mac didn't answer in time."
        }
    }
}

/// `GET /hello?c=` checked against the pinned host key (spec §5.3, §7.2).
public struct HelloResult: Equatable, Sendable {
    public let contract: String?
    /// Host clock minus ours, from the answer's `Date` header (0 without one).
    public let clockOffsetMs: Int64
}

public enum Hello {
    public static func url(route: String, challenge: String) -> URL? {
        URL(string: "http://\(route)\(Wire.helloPath)?c=\(challenge)")
    }

    /// Reads an answer: the proof must verify against the pinned key for the pinned id. A nil
    /// `hostPub` (a host the account admitted, whose signing key is not known) skips the proof:
    /// only ever over a Noise session pinned to the host's static, which already proved the host.
    public static func read(_ data: Data, date: String?, hostId: String, hostPub: String?, challenge: String, now: Date = Date()) throws -> HelloResult {
        guard let v = try? JSONDecoder().decode(JSONValue.self, from: data),
              let id = v["hostId"]?.stringValue, let sig = v["sig"]?.stringValue
        else { throw HostError.badAnswer }
        guard id == hostId else { throw HostError.notThisHost }
        if let hostPub, !HostProof.verify(hostPub: hostPub, hostId: hostId, challenge: challenge, sig: sig) { throw HostError.notThisHost }
        var offset: Int64 = 0
        if let date, let hostDate = httpDate(date) {
            offset = Int64(((hostDate.timeIntervalSince1970 - now.timeIntervalSince1970) * 1000).rounded())
        }
        return HelloResult(contract: v["contract"]?.stringValue, clockOffsetMs: offset)
    }

    public static func check(route: String, hostId: String, hostPub: String?, transport: HostTransport, timeout: TimeInterval = 4) async throws -> HelloResult {
        let challenge = Base64URL.encode(Random.bytes(16))
        guard let url = url(route: route, challenge: challenge) else { throw HostError.unreachable("Bad address \(route)") }
        let (data, response): (Data, HTTPURLResponse)
        do { (data, response) = try await transport.get(url, timeout: timeout) } catch let refused as NoiseRefused {
            // Noise spec: TCP connected, the handshake was refused (the caller re-registers once).
            throw refused
        } catch {
            throw HostError.unreachable("Can't reach \(route)")
        }
        guard response.statusCode == 200 else { throw HostError.unreachable("\(route) answered \(response.statusCode)") }
        return try read(data, date: response.value(forHTTPHeaderField: "Date"), hostId: hostId, hostPub: hostPub, challenge: challenge)
    }

    static func httpDate(_ text: String) -> Date? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f.date(from: text)
    }
}

/// Redial delays: 0.5 s doubling to 10 s (the owner is looking at the screen), each with ±20% jitter (spec §7.2).
public struct Backoff: Sendable {
    public let base: Double
    public let cap: Double
    public private(set) var attempt = 0
    let jitter: @Sendable () -> Double

    public init(base: Double = 0.5, cap: Double = 10, jitter: @escaping @Sendable () -> Double = { Double.random(in: 0.8 ... 1.2) }) {
        self.base = base
        self.cap = cap
        self.jitter = jitter
    }

    public mutating func next() -> Double {
        let raw = min(cap, base * pow(2, Double(min(attempt, 16))))
        attempt += 1
        return min(cap, raw * jitter())
    }

    public mutating func reset() { attempt = 0 }
}

public enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected(route: String)
    /// Retrying; the last failure's words.
    case unreachable(String)
    /// Asked again now and then, and on "Try again": the host may have been updated meanwhile.
    case updateNeeded(ContractCheck)
    case unpaired
    case stopped
}

/// Runs with a deadline; `HostError.timeout` when it passes.
public func withTimeout<T: Sendable>(_ seconds: TimeInterval, _ op: @escaping @Sendable () async throws -> T) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await op() }
        group.addTask {
            try await Task.sleep(for: .seconds(seconds))
            throw HostError.timeout
        }
        defer { group.cancelAll() }
        return try await group.next()!
    }
}

/// One paired host's connection (spec §7.2): dials its routes side by side (`dialAny`),
/// checks `/hello` against the pinned key and the contract major, upgrades `/rpc` signed, then
/// re-checks with `GetHostInfo`. A connection that goes quiet, or could go a better way, is replaced
/// only once the next one is open (`beside`). Redials with backoff; `checkNow()` (app active, network change)
/// skips the wait and keeps a live socket that still answers; `reconnectNow()` always redials.
///
/// With `noise` (the app), every connection is a Noise session (Noise spec, iPhone follow-up): the
/// first dial registers this pairing's static (`POST /noise-key`, the only signed plaintext
/// request), then `/hello`, `/rpc`, `/files` and `/unpair` run inside Noise. A refused handshake
/// re-registers once, then the route fails like an unreachable one. Without `noise` (tests of the
/// layers above), plain HTTP as before.
public actor HostConnection {
    public private(set) var host: PairedHost
    let key: any DeviceKey
    /// Plain HTTP: `/hello` and `/noise-key` while registering, everything without `noise`.
    let transport: HostTransport
    let noise: NoiseSetup?
    let pingInterval: Duration?
    /// Seconds between two looks at a host that needs an update.
    let updateWait: Double
    var backoff: Backoff
    var runTask: Task<Void, Never>?
    var wake: CheckedContinuation<Void, Never>?
    var sleepCount = 0
    /// The dial in progress, and whether `restartDial` ended it to begin again at once.
    var dialTask: Task<(RpcClient, String), Error>?
    var dialRestarted = false
    var dialBegan = ContinuousClock.now
    /// The last connection went through the relay: its turn comes sooner next time.
    var lastWasRelay = false
    var client: RpcClient?
    typealias Live = (route: String, signer: RequestSigner, transport: HostTransport)
    /// A connection opened beside the current one, to go on with when that closes.
    var replacement: (client: RpcClient, route: String, live: Live?)?
    /// The dial beside the current connection, and its number (only the latest one's end counts).
    var spare: Task<Void, Never>?
    var spareCount = 0
    var spareBegan = ContinuousClock.now
    /// It also looks for a better way than a relay connection that works.
    var spareBetter = false
    /// When the iPhone last changed networks.
    var movedAt: ContinuousClock.Instant?
    /// Only mobile data: the relay is kept (carriers drop the direct path's UDP).
    var cellular = false
    /// The live connection's route, signer (its clock offset) and transport, for signed `/files` requests.
    var live: (route: String, signer: RequestSigner, transport: HostTransport)?
    var dialed: [String: (signer: RequestSigner, transport: HostTransport)] = [:]
    var subscribers: [UUID: AsyncStream<RpcClient>.Continuation] = [:]
    var stateWatchers: [UUID: AsyncStream<ConnectionState>.Continuation] = [:]
    public private(set) var state: ConnectionState = .stopped
    var onHostChange: (@Sendable (PairedHost) -> Void)?

    public init(host: PairedHost, key: any DeviceKey, transport: HostTransport, noise: NoiseSetup? = nil, backoff: Backoff = Backoff(), pingInterval: Duration? = .seconds(5), updateWait: Double = 30) {
        self.host = host
        self.key = key
        self.transport = transport
        self.noise = noise
        self.backoff = backoff
        self.pingInterval = pingInterval
        self.updateWait = updateWait
    }

    /// Called when what we know of the host changes (last good route, learned routes, name).
    public func onHostChange(_ f: @escaping @Sendable (PairedHost) -> Void) { onHostChange = f }

    public func start() {
        guard runTask == nil else { return }
        runTask = Task { await self.run() }
    }

    public func stop() async {
        runTask?.cancel()
        runTask = nil
        dialTask?.cancel()
        spare?.cancel()
        wake?.resume()
        wake = nil
        await client?.close()
        client = nil
        await dropReplacement()
        set(.stopped)
    }

    /// Dial now (the owner asked): skips the backoff wait, replaces a live socket, and starts a dial
    /// in progress over.
    public func reconnectNow() async {
        backoff.reset()
        if wakeUp() { return }
        spare?.cancel()
        if let client { await client.close() } else { restartDial() }
    }

    /// A cloud host is up, at `route`: dialed there now, not when the backoff wait ends. The server
    /// behind it may be a new one, so its earlier addresses go.
    func dialNow(at route: String?) {
        var moved = false
        if let route, CloudRoute.isCloud(route) {
            moved = host.dialOrder.first != route
            let routes = [route] + host.routes.filter { !CloudRoute.isCloud($0) }
            if moved || host.routes != routes {
                host.routes = routes
                host.lastGoodRoute = route
                onHostChange?(host)
            }
        }
        guard client == nil else { return }
        backoff.reset()
        if wakeUp() { return }
        spare?.cancel()
        // One begun before it was up may wait for an answer that never comes.
        if moved || ContinuousClock.now - dialBegan > .seconds(1) { restartDial() }
    }

    var isOpen: Bool { client != nil }

    /// Still dialing: not stopped, unpaired or waiting for an update.
    var mayConnect: Bool {
        switch state {
        case .connecting, .connected, .unreachable: return true
        case .updateNeeded, .unpaired, .stopped: return false
        }
    }

    /// Whether a connection is open within `limit`.
    func connects(within limit: Duration) async -> Bool {
        let began = ContinuousClock.now
        while client == nil {
            guard mayConnect, ContinuousClock.now - began < limit, !Task.isCancelled else { return false }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return true
    }

    /// The app came back or the network changed: skips the backoff wait. A live connection stays while
    /// the host answers on it; one that does not within `limit` stays too until another is open.
    /// Away from mobile data a relay connection also looks for a direct way: the Mac may be nearby now.
    public func checkNow(networkChanged: Bool = false, cellular: Bool? = nil, within limit: Duration = .milliseconds(700)) async {
        if let cellular { self.cellular = cellular }
        backoff.reset()
        if networkChanged {
            movedAt = .now
            lastWasRelay = true
            noise?.relayPaths?.forget(host.hostId)
        }
        if wakeUp() { return }
        // The dial `run()` waits for began on the network before.
        if client == nil, let spare, networkChanged || ContinuousClock.now - spareBegan > .seconds(1) { spare.cancel() }
        guard let client else {
            // One begun a moment ago already runs on this network.
            if ContinuousClock.now - dialBegan > .seconds(1) { restartDial() }
            return
        }
        // Several changes come at once; a dial begun a moment ago already runs on this network.
        if spare != nil, spareBetter || !networkChanged, ContinuousClock.now - spareBegan < .seconds(1) { return }
        beside(client, quietFor: limit, better: networkChanged)
    }

    /// What this network is, before anything changes on it.
    public func network(cellular: Bool) { self.cellular = cellular }

    /// Dials beside `old`: when it does not answer within `quietFor` (nil: it was just seen silent), or
    /// `better`, when it goes through the relay and a direct way may exist. The connection changes
    /// hands only when the next one is open, so nothing stops meanwhile.
    func beside(_ old: RpcClient, quietFor: Duration?, better: Bool) {
        spare?.cancel()
        spareCount += 1
        spareBegan = .now
        spareBetter = better
        let count = spareCount
        spare = Task {
            var wait = quietFor
            // No way out just now: the old one may still come back, so both are tried until it ends.
            while await self.dialBeside(old, quietFor: wait, better: better) {
                try? await Task.sleep(for: .seconds(1))
                if Task.isCancelled { break }
                wait = .seconds(1)
            }
            if self.spareCount == count { self.spare = nil }
        }
    }

    /// The relay answered first: once things are calm, a direct way is tried beside it.
    private func lookForBetter(than relayed: RpcClient) {
        Task { [weak self, weak relayed] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, let relayed else { return }
            await self.tryBetter(than: relayed)
        }
    }

    private func tryBetter(than relayed: RpcClient) {
        guard client === relayed, spare == nil, !cellular else { return }
        beside(relayed, quietFor: .seconds(2), better: true)
    }

    private func dialBeside(_ old: RpcClient, quietFor: Duration?, better: Bool) async -> Bool {
        let asked = ContinuousClock.now
        var answers = false
        if let quietFor { answers = await old.answers(within: quietFor) }
        if Task.isCancelled || client !== old { return false }
        let upgrade = answers && better && !cellular && onRelay
        if answers, !upgrade { return false }
        noise?.relayPaths?.hold(host.hostId, !upgrade)
        let opened: (RpcClient, String)
        do { opened = try await dialAny() } catch {
            noise?.relayPaths?.hold(host.hostId, true)
            if Task.isCancelled || upgrade || client !== old { return false }
            return await !old.heard(since: asked)
        }
        noise?.relayPaths?.hold(host.hostId, true)
        let (next, route) = opened
        let direct = !RelayRoute.isRelay(route) || (upgrade && noise?.relayPaths?.wentDirect(host.hostId) == true)
        // Asked again: it may have died, or come back, during the dial.
        let swapAt = ContinuousClock.now
        let alive = await old.answers(within: .seconds(1))
        // The old one closing leaves this one to go on with; otherwise it must be worth the change.
        let gone = await old.closed
        guard !Task.isCancelled, state != .stopped, replacement == nil, client === old || client == nil, gone || !alive || (upgrade && direct) else {
            await next.close()
            return false
        }
        let live = dialed[route].map { (route: route, signer: $0.signer, transport: $0.transport) }
        replacement = (next, route, live)
        // It goes once nothing sent on it waits for its answer: a long upload over a slow network is
        // silent too. After a change of network that is unlikely, so it waits less.
        let moved = movedAt.map { ContinuousClock.now - $0 < .seconds(15) } ?? false
        let patience: Duration = alive ? .seconds(10) : moved ? .seconds(3) : .seconds(12)
        while !Task.isCancelled, ContinuousClock.now - swapAt < patience {
            if await old.closeIfIdle(for: alive ? .seconds(1) : .zero, silent: !alive) { return false }
            if !alive, await old.heard(since: swapAt) { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        if !alive, !Task.isCancelled, await !old.heard(since: swapAt) {
            await old.close(silent: true)
            return false
        }
        if client === old, replacement?.client === next { await dropReplacement() }
        return false
    }

    /// The current connection goes through the relay room itself, not the direct path found there.
    private var onRelay: Bool {
        guard case let .connected(route) = state else { return false }
        return RelayRoute.isRelay(route)
    }

    private func dropReplacement() async {
        guard let next = replacement else { return }
        replacement = nil
        await next.client.close()
    }

    func wakeUp() -> Bool {
        guard let wake else { return false }
        self.wake = nil
        wake.resume()
        return true
    }

    func restartDial() {
        guard let dialTask else { return }
        dialRestarted = true
        dialTask.cancel()
    }

    /// Each connected client, as it comes (the current one first, if any). For streams that must
    /// follow the host across reconnects.
    public nonisolated func clients() -> AsyncStream<RpcClient> {
        AsyncStream { continuation in
            let id = UUID()
            Task { await self.subscribe(id, continuation) }
            continuation.onTermination = { _ in Task { await self.unsubscribe(id) } }
        }
    }

    public nonisolated func states() -> AsyncStream<ConnectionState> {
        AsyncStream { continuation in
            let id = UUID()
            Task { await self.watch(id, continuation) }
            continuation.onTermination = { _ in Task { await self.unwatch(id) } }
        }
    }

    func subscribe(_ id: UUID, _ c: AsyncStream<RpcClient>.Continuation) {
        subscribers[id] = c
        if let client { c.yield(client) }
    }

    func unsubscribe(_ id: UUID) { subscribers[id] = nil }

    func watch(_ id: UUID, _ c: AsyncStream<ConnectionState>.Continuation) {
        stateWatchers[id] = c
        c.yield(state)
    }

    func unwatch(_ id: UUID) { stateWatchers[id] = nil }

    func set(_ s: ConnectionState) {
        guard s != state else { return }
        state = s
        for c in stateWatchers.values { c.yield(s) }
    }

    func run() async {
        while !Task.isCancelled {
            // These words stay while it tries again; going on with an open connection says nothing.
            switch state {
            case .unreachable, .updateNeeded: break
            case _ where replacement != nil: break
            default: set(.connecting)
            }
            do {
                dialBegan = .now
                dialRestarted = false
                let connected: RpcClient, route: String
                if let next = replacement {
                    (connected, route, live) = next
                    replacement = nil
                } else {
                    // A quick way first; a better one is looked for beside it.
                    noise?.relayPaths?.hold(host.hostId, true)
                    let dialing = Task { try await self.dialAny() }
                    dialTask = dialing
                    defer { dialTask = nil }
                    (connected, route) = try await dialing.value
                    live = dialed[route].map { (route, $0.signer, $0.transport) }
                }
                if Task.isCancelled { await connected.close(); return }
                lastWasRelay = RelayRoute.isRelay(route)
                client = connected
                dialed = [:]
                // AFT-551: a relay dial that went direct through the NATs shows as Direct.
                let shown = RelayRoute.isRelay(route) && noise?.relayPaths?.wentDirect(host.hostId) == true ? RelayRoute.directRoute : route
                set(.connected(route: shown))
                let began = ContinuousClock.now
                for c in subscribers.values { c.yield(connected) }
                await connected.onQuiet { [weak self, weak connected] in
                    guard let self, let connected else { return }
                    await self.wentQuiet(connected)
                }
                if shown == RelayRoute.route, noise?.relayPaths != nil { lookForBetter(than: connected) }
                await connected.waitClosed()
                let lived = ContinuousClock.now - began
                // A direct path that went silent on the same network: the relay, for a while.
                if shown == RelayRoute.directRoute, lived < .seconds(120), movedAt.map({ $0 < began }) ?? true, await connected.endedSilent { noise?.relayPaths?.punched(host.hostId, ok: false) }
                if replacement == nil {
                    client = nil
                    live = nil
                    if Task.isCancelled { return }
                    // One on its way already is quicker than another dial.
                    if spare != nil { set(.connecting) }
                    while replacement == nil, let spare, !Task.isCancelled { await spare.value }
                }
                if Task.isCancelled { await dropReplacement(); return }
                if replacement != nil { continue }
                set(.connecting)
                // A link that dropped at once is not dialed again at once.
                if lived < .seconds(2) { await sleep(backoff.next()) } else { backoff.reset() }
            } catch let HostError.contract(check) {
                if Task.isCancelled { return }
                if dialRestarted { continue }
                set(.updateNeeded(check))
                await sleep(updateWait)
            } catch HostError.unpaired {
                set(.unpaired)
                return
            } catch {
                if Task.isCancelled { return }
                if dialRestarted { continue }
                set(.unreachable((error as? HostError)?.message ?? "Can't reach \(host.hostName)"))
                await sleep(backoff.next())
            }
        }
    }

    func wentQuiet(_ quiet: RpcClient) {
        guard client === quiet, replacement == nil, spare == nil || ContinuousClock.now - spareBegan > .seconds(10) else { return }
        beside(quiet, quietFor: nil, better: false)
    }

    func sleep(_ seconds: Double) async {
        if Task.isCancelled { return }
        sleepCount += 1
        let token = sleepCount
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            wake = c
            Task {
                try? await Task.sleep(for: .seconds(seconds))
                self.fire(token)
            }
        }
    }

    /// Ends sleep `token` if it is still the one waiting (`reconnectNow` or `stop` may have ended it).
    func fire(_ token: Int) {
        guard token == sleepCount, let c = wake else { return }
        wake = nil
        c.resume()
    }

    /// When each route gets its turn: an address of a network this iPhone left answers nothing at all,
    /// so the next one starts beside it instead of after its timeout.
    enum DialPace {
        static let next: Duration = .milliseconds(250)
        /// The relay, after the direct routes; sooner when the last connection needed it.
        static let relay: Duration = .milliseconds(1200)
        static let relayAgain: Duration = .milliseconds(300)
        /// A relay that answered first waits this long for a direct route still being dialed.
        static let directGrace: Duration = .milliseconds(500)
    }

    enum DialEvent: Sendable {
        case next, relayTurn, graceOver, cancelled
        case open(RpcClient, String)
        case failed(Error)
    }

    /// Dials the routes side by side, each a moment after the one before (last good first), the
    /// host's relay room last (AFT-546); the first that proves and upgrades wins, and the others are
    /// closed. A contract or unpaired answer ends the attempt at once (another route would say the same).
    func dialAny() async throws -> (RpcClient, String) {
        let direct = host.dialOrder.filter { !RelayRoute.isRelay($0) }
        let relay = noise?.relay == true && host.hostNoisePub != nil && !host.isCloud ? RelayRoute.route : nil
        // The first connection registers this iPhone's key: one route at a time.
        let oneByOne = noise != nil && host.hostNoisePub == nil && !host.viaAccount
        let (client, route) = try await race(direct, relay: relay, oneByOne: oneByOne)
        if host.lastGoodRoute != route, !RelayRoute.isRelay(route) {
            host.lastGoodRoute = route
            onHostChange?(host)
        }
        return (client, route)
    }

    func race(_ direct: [String], relay: String?, oneByOne: Bool) async throws -> (RpcClient, String) {
        let (events, feed) = AsyncStream.makeStream(of: DialEvent.self)
        var tasks: [Task<Void, Never>] = []
        defer {
            for t in tasks { t.cancel() }
            feed.finish()
            // One that opened after the choice was made.
            Task { for await case let .open(late, _) in events { await late.close() } }
        }
        func after(_ wait: Duration, _ event: DialEvent) {
            tasks.append(Task {
                try? await Task.sleep(for: wait)
                if !Task.isCancelled { feed.yield(event) }
            })
        }
        func launch(_ route: String) {
            tasks.append(Task {
                do {
                    let client = try await self.dial(route)
                    if case .enqueued = feed.yield(.open(client, route)) {} else { await client.close() }
                } catch {
                    feed.yield(.failed(error))
                }
            })
        }
        var waiting = direct[...]
        var waitingRelay = relay
        var inFlight = 0
        var held: (RpcClient, String)?
        var last: Error = HostError.unreachable("No address for \(host.hostName)")

        func launchNext() {
            if let route = waiting.popFirst() {
                inFlight += 1
                launch(route)
                if !waiting.isEmpty, !oneByOne { after(DialPace.next, .next) }
            }
        }
        func launchRelay() {
            guard let route = waitingRelay else { return }
            waitingRelay = nil
            inFlight += 1
            launch(route)
        }
        launchNext()
        if inFlight == 0 { launchRelay() } else if waitingRelay != nil { after(lastWasRelay ? DialPace.relayAgain : DialPace.relay, .relayTurn) }
        if inFlight == 0 { throw last }

        return try await withTaskCancellationHandler {
            for await event in events {
                switch event {
                case .next:
                    launchNext()
                case .relayTurn:
                    launchRelay()
                case let .open(client, route):
                    inFlight -= 1
                    if RelayRoute.isRelay(route), inFlight > 0 || !waiting.isEmpty {
                        held = (client, route)
                        after(DialPace.directGrace, .graceOver)
                    } else {
                        if let held { await held.0.close() }
                        return (client, route)
                    }
                case .graceOver:
                    if let held { return held }
                case .cancelled:
                    if let held { await held.0.close() }
                    throw CancellationError()
                case let .failed(error):
                    inFlight -= 1
                    if let e = error as? HostError {
                        switch e {
                        case .contract, .unpaired:
                            if let held { await held.0.close() }
                            throw e
                        default: break
                        }
                    }
                    last = error
                    if !waiting.isEmpty {
                        launchNext()
                    } else if inFlight == 0 {
                        if let held { return held }
                        if waitingRelay == nil { throw last }
                        launchRelay()
                    }
                }
            }
            // Cancelled: the stream may end before it says so.
            if let held { await held.0.close() }
            throw CancellationError()
        } onCancel: {
            feed.yield(.cancelled)
        }
    }

    func dial(_ route: String) async throws -> RpcClient {
        if host.viaAccount { return try await dialAccountHost(route) }
        guard let noise else { return try await dial(route, over: transport) }
        let fresh = host.hostNoisePub == nil
        // Nothing crosses the relay in plaintext: no registration there, and no retry that would register.
        if RelayRoute.isRelay(route) {
            guard !fresh else { throw HostError.unreachable("\(host.hostName) isn't reachable away from its network yet") }
            do { return try await dial(route, over: try secureTransport(noise)) } catch is NoiseRefused {
                throw HostError.unreachable("\(host.hostName) refused the encrypted connection")
            }
        }
        if fresh { try await register(route, noise) }
        do {
            return try await dial(route, over: try secureTransport(noise))
        } catch is NoiseRefused {
            // Noise spec: the host no longer knows this static (or another host answered with
            // its proof unproven yet): register again once, then give up like an unreachable host.
            if !fresh {
                try await register(route, noise)
                do { return try await dial(route, over: try secureTransport(noise)) } catch is NoiseRefused {}
            }
            throw HostError.unreachable("\(route) refused the encrypted connection")
        }
    }

    /// A host the account admitted: Noise with the static it admitted, or nothing. There is no
    /// signing key to register a new static with, and plaintext would be a downgrade.
    func dialAccountHost(_ route: String) async throws -> RpcClient {
        guard let noise, let secure = noise.transport(for: host) else {
            throw HostError.unreachable("This iPhone's key for \(host.hostName) is gone. Unpair it here, then connect to it again from your account's Macs.")
        }
        do {
            return try await dial(route, over: secure)
        } catch is NoiseRefused {
            // An added Mac is not offered again in the account's list: re-admission starts with Unpair.
            throw HostError.unreachable("\(host.hostName) didn't accept this iPhone. Check it is signed in with your account. If it was removed or reinstalled, unpair it here, then connect again from your account's Macs.")
        }
    }

    /// The Noise transport for this host (its registered static and ours).
    func secureTransport(_ noise: NoiseSetup) throws -> HostTransport {
        guard let pub = host.hostNoisePub, let rs = NoiseKeys.pubBytes(pub) else { throw HostError.badAnswer }
        return noise.makeTransport(host.hostId, try noise.statics.noiseStatic(hostId: host.hostId), rs)
    }

    /// The transport every request to this host uses: Noise once registered.
    func sessionTransport() -> HostTransport {
        guard let noise, host.hostNoisePub != nil, let t = try? secureTransport(noise) else { return transport }
        return t
    }

    /// Noise spec "Keys": registers this pairing's static with a signed plaintext `POST /noise-key`
    /// (after an unsigned `/hello` proof on the same route, which also gives the host's clock), and
    /// keeps the host's binding once it verifies against the pinned host key.
    func register(_ route: String, _ noise: NoiseSetup) async throws {
        let hello = try await Hello.check(route: route, hostId: host.hostId, hostPub: host.hostPub, transport: transport)
        noteContract(hello.contract)
        let hint = ContractCheck(contract: hello.contract)
        if hint != .ok { throw HostError.contract(hint) }
        let s = try noise.statics.noiseStatic(hostId: host.hostId)
        let binding = try NoiseKeys.sign(deviceKey: key, deviceId: host.deviceId, pub: s.publicKey.rawRepresentation)
        let signer = RequestSigner(hostId: host.hostId, deviceId: host.deviceId, key: key, clockOffsetMs: hello.clockOffsetMs)
        guard let url = URL(string: "http://\(route)\(NoiseKeys.path)") else { throw HostError.unreachable("Bad address \(route)") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(binding)
        for (name, value) in try signer.headers(method: "POST", pathAndQuery: NoiseKeys.path) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        let (data, response): (Data, HTTPURLResponse)
        do { (data, response) = try await transport.fetch(request) } catch {
            throw HostError.unreachable("Can't reach \(route)")
        }
        switch response.statusCode {
        case 200:
            guard let answer = try? JSONDecoder().decode(NoiseBinding.self, from: data),
                  NoiseKeys.verifyHost(hostPub: host.hostPub, hostId: host.hostId, binding: answer) != nil
            else { throw HostError.notThisHost }
            if host.hostNoisePub != answer.pub {
                host.hostNoisePub = answer.pub
                onHostChange?(host)
            }
        case 401 where response.value(forHTTPHeaderField: Wire.headerRefusal) == Wire.refusalUnpaired:
            throw HostError.unpaired
        case 409:
            // Another live device holds this key (never by chance): make a new one for next time.
            noise.statics.forgetNoiseStatic(hostId: host.hostId)
            throw HostError.unreachable("\(route) refused this iPhone's encryption key")
        case 404:
            // A host without Noise. Never fall back to plaintext: that would be a downgrade anyone
            // on the network could force.
            throw HostError.unreachable("Update Aftermath on \(host.hostName) to connect")
        default:
            throw HostError.unreachable("\(route) answered \(response.statusCode)")
        }
    }

    func dial(_ route: String, over transport: HostTransport) async throws -> RpcClient {
        let hello = try await Hello.check(route: route, hostId: host.hostId, hostPub: host.helloPub, transport: transport)
        noteContract(hello.contract)
        let hint = ContractCheck(contract: hello.contract)
        if hint != .ok { throw HostError.contract(hint) }
        let signer = RequestSigner(hostId: host.hostId, deviceId: host.deviceId, key: key, clockOffsetMs: hello.clockOffsetMs)
        dialed[route] = (signer, transport)
        guard let url = URL(string: "ws://\(route)\(Wire.rpcPath)") else { throw HostError.unreachable("Bad address \(route)") }
        let headers = try signer.headers(method: "GET", pathAndQuery: Wire.rpcPath)
        let socket = transport.webSocket(url, headers: headers, timeout: 8)
        let client = RpcClient(socket: socket, pingInterval: pingInterval)
        await client.start()
        // The signed re-check (spec §3). A host without `GetHostInfo` (contract 1.0) keeps the hint.
        do {
            let info = try await withTimeout(8) {
                // A call does not hear a cancel by itself; closing its connection ends it.
                try await withTaskCancellationHandler { try await client.call(RpcTag.getHostInfo, as: HostInfo.self) } onCancel: { Task { await client.close() } }
            }
            noteContract(info.contract)
            let check = ContractCheck(contract: info.contract)
            if check != .ok {
                await client.close()
                throw HostError.contract(check)
            }
            if info.hostName != host.hostName, !info.hostName.isEmpty {
                host.hostName = info.hostName
                onHostChange?(host)
            }
        } catch RpcFailure.disconnected {
            if case let SocketError.refused(_, refusal)? = await client.closeError, refusal == "unpaired" { throw HostError.unpaired }
            throw HostError.unreachable("\(route) closed the connection")
        } catch HostError.timeout {
            await client.close()
            throw HostError.timeout
        } catch let e as HostError {
            throw e
        } catch {
            // An older host refusing the unknown tag: the `/hello` hint stands.
        }
        learnRoutes(client)
        return client
    }

    /// The tailnet routes the host hands its devices, kept for later (dialed after the LAN).
    nonisolated func learnRoutes(_ client: RpcClient) {
        Task {
            guard let routes = try? await client.call(RpcTag.getHostRoutes, as: [HostRoute].self), !routes.isEmpty else { return }
            await self.learn(routes)
        }
    }

    func learn(_ routes: [HostRoute]) {
        learn(routes: routes.map(\.text))
    }

    /// Routes from elsewhere (the account's directory), after the ones already known.
    public func learn(routes: [String]) {
        let before = host.routes
        host.learn(routes: routes)
        if host.routes != before { onHostChange?(host) }
    }

    /// Keeps the contract the host last said (Settings shows it, also when it is another major).
    func noteContract(_ contract: String?) {
        guard let contract, contract != host.contract else { return }
        host.contract = contract
        onHostChange?(host)
    }
}

// MARK: unpairing

public extension HostConnection {
    /// "Unpair this iPhone" (spec §7.3): a signed `POST /unpair` ends this device on the host,
    /// then the connection stops. Tried on the live route first, then each route in dial order
    /// (each after a `/hello` for the host's clock). A `401` that says the pairing already ended
    /// counts as done. Throws when no route took it; the connection is left as it was.
    func unpair() async throws {
        var order: [String] = []
        for r in [live?.route].compactMap({ $0 }) + host.dialOrder where !order.contains(r) { order.append(r) }
        var last: Error = HostError.unreachable("No address for \(host.hostName)")
        for route in order {
            if Task.isCancelled { throw CancellationError() }
            do {
                let signer: RequestSigner
                let transport: HostTransport
                if let live, live.route == route {
                    signer = live.signer
                    transport = live.transport
                } else {
                    // An account host is reached over Noise or not at all.
                    if host.viaAccount, noise?.transport(for: host) == nil {
                        throw HostError.unreachable("This iPhone's key for \(host.hostName) is gone")
                    }
                    transport = sessionTransport()
                    let hello: HelloResult
                    do { hello = try await Hello.check(route: route, hostId: host.hostId, hostPub: host.helloPub, transport: transport) } catch is NoiseRefused {
                        throw HostError.unreachable("\(route) refused the encrypted connection")
                    }
                    signer = RequestSigner(hostId: host.hostId, deviceId: host.deviceId, key: key, clockOffsetMs: hello.clockOffsetMs)
                }
                guard let url = URL(string: "http://\(route)\(Wire.unpairPath)") else { continue }
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
                request.httpMethod = "POST"
                request.httpBody = Data()
                for (name, value) in try signer.headers(method: "POST", pathAndQuery: Wire.unpairPath) {
                    request.setValue(value, forHTTPHeaderField: name)
                }
                let response: HTTPURLResponse
                do { (_, response) = try await transport.fetch(request) } catch {
                    throw HostError.unreachable("Can't reach \(route)")
                }
                if Self.unpairDone(status: response.statusCode, refusal: response.value(forHTTPHeaderField: Wire.headerRefusal)) {
                    await stop()
                    set(.unpaired)
                    return
                }
                last = HostError.unreachable("\(route) answered \(response.statusCode)")
            } catch let e as HostError {
                last = e
            }
        }
        throw last
    }

    /// `204` (ended now) or `401 unpaired` (ended before): either way this device is no longer paired.
    static func unpairDone(status: Int, refusal: String?) -> Bool {
        (200 ..< 300).contains(status) || (status == 401 && refusal == Wire.refusalUnpaired)
    }
}

// MARK: steering and files

public extension HostConnection {
    /// The connected client, or `RpcFailure.disconnected` while there is none.
    func connectedClient() throws -> RpcClient {
        guard let client else { throw RpcFailure.disconnected }
        return client
    }

    /// Runs a steering call on the live connection.
    @discardableResult
    func perform(_ call: SteerCall) async throws -> JSONValue? {
        try await connectedClient().perform(call)
    }

    /// A GET for `pathAndQuery` (a grant's `/files?cap=…`) on the live route, signed now: each
    /// fetch carries its own signature (spec §7.4), as `/files` sits behind the same guard as `/rpc`.
    func signedRequest(_ pathAndQuery: String, timeout: TimeInterval = 30) throws -> URLRequest {
        guard let live else { throw RpcFailure.disconnected }
        guard pathAndQuery.hasPrefix("/"), let url = URL(string: "http://\(live.route)\(pathAndQuery)") else { throw HostError.badAnswer }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        for (name, value) in try live.signer.headers(method: "GET", pathAndQuery: pathAndQuery) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        return request
    }

    /// Fetches a signed file.
    func fetchFile(_ pathAndQuery: String) async throws -> Data {
        let request = try signedRequest(pathAndQuery)
        guard let live else { throw RpcFailure.disconnected }
        let (data, response) = try await live.transport.fetch(request)
        guard response.statusCode == 200 else { throw FileLoadError.status(response.statusCode) }
        return data
    }
}

// MARK: following streams across reconnects

public extension HostConnection {
    /// Follows a thread (spec §7.2): on every connection, `SubscribeThread` from the last applied
    /// seq, so a reconnect neither repeats nor misses an event. Returns when cancelled.
    nonisolated func followThread(_ threadId: String, lastSeq: @escaping @Sendable () async -> Int, apply: @escaping @Sendable ([ThreadEvent]) async -> Void, failed: @escaping @Sendable (RpcFailure) async -> Void = { _ in }) async {
        for await client in clients() {
            if Task.isCancelled { return }
            let after = await lastSeq()
            let payload: JSONValue = .object(["threadId": .string(threadId), "afterSeq": .number(Double(after))])
            do {
                for try await batch in client.stream(RpcTag.subscribeThread, payload, of: ThreadEvent.self) {
                    await apply(batch)
                }
            } catch let f as RpcFailure {
                if f != .disconnected { await failed(f) }
            } catch {}
        }
    }

    /// Follows one project's board (`WatchBoard`): each snapshot as it comes, on every connection.
    nonisolated func followBoard(_ projectId: String, apply: @escaping @Sendable (BoardSnapshot) async -> Void, failed: @escaping @Sendable (RpcFailure) async -> Void = { _ in }) async {
        for await client in clients() {
            if Task.isCancelled { return }
            do {
                for try await batch in client.stream(RpcTag.watchBoard, .object(["projectId": .string(projectId)]), of: BoardSnapshot.self) {
                    if let last = batch.last { await apply(last) }
                }
            } catch let f as RpcFailure {
                if f != .disconnected { await failed(f) }
            } catch {}
        }
    }

    /// Follows the host's Settings › Chat (`WatchSettings`, AFT-539): each change as it comes, on
    /// every connection. A host that refuses it (an older one, a caller who isn't the owner) gives
    /// nothing, and the caller keeps its default.
    nonisolated func followChatPrefs(apply: @escaping @Sendable (ChatPrefs) async -> Void) async {
        for await client in clients() {
            if Task.isCancelled { return }
            do {
                for try await batch in client.stream(RpcTag.watchSettings, of: ChatPrefs.self) {
                    if let last = batch.last { await apply(last) }
                }
            } catch {}
        }
    }

    /// Its bots, or those shared with this person, on every connection. A Mac from before the bots refuses: it has none.
    nonisolated func followBots(apply: @escaping @Sendable ([Bot]) async -> Void) async {
        for await client in clients() {
            if Task.isCancelled { return }
            do {
                for try await batch in client.stream(RpcTag.watchBots) {
                    if let last = batch.last { await apply(Bot.all(last)) }
                }
            } catch {}
        }
    }

    /// The owner's keys while a screen shows them.
    nonisolated func followKeys(apply: @escaping @Sendable ([BotKey]) async -> Void) async {
        for await client in clients() {
            if Task.isCancelled { return }
            do {
                for try await batch in client.stream(RpcTag.watchVaultKeys) {
                    if let last = batch.last { await apply(BotKey.all(last)) }
                }
            } catch {}
        }
    }

    @discardableResult
    func bot(_ id: String, _ what: BotCall) async throws -> JSONValue? { try await connectedClient().bot(id, what) }

    /// Follows the workspace: each snapshot as it comes, on every connection.
    nonisolated func followWorkspace(apply: @escaping @Sendable (Workspace) async -> Void, failed: @escaping @Sendable (RpcFailure) async -> Void = { _ in }) async {
        for await client in clients() {
            if Task.isCancelled { return }
            do {
                for try await batch in client.stream(RpcTag.watchWorkspace, of: Workspace.self) {
                    if let last = batch.last { await apply(last) }
                }
            } catch let f as RpcFailure {
                if f != .disconnected { await failed(f) }
            } catch {}
        }
    }
}
