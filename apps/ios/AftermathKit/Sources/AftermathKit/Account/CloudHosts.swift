import Foundation

/// A cloud host as the account's Worker lists it (`GET /cloud/hosts`): whether it is up, and where.
public struct CloudHost: Equatable, Sendable {
    public enum State: Equatable, Sendable {
        case asleep, waking, running, wakeFailed
        /// Not created, being removed, or a state newer than this app: nothing to say about it here.
        case other(String)

        init(_ text: String) {
            switch text {
            case "asleep": self = .asleep
            case "waking": self = .waking
            case "running": self = .running
            case "wake_failed": self = .wakeFailed
            default: self = .other(text)
            }
        }
    }

    /// Why it can't be woken now.
    public enum Held: Equatable, Sendable {
        case hours, package
        /// A reason newer than this app.
        case other
    }

    public let hostId: String
    public let state: State
    public let held: Held?
    /// Where it answers (as `CloudRoute` has it), while it runs. It may be another one after each wake.
    public let route: String?

    public init(hostId: String, state: State, held: Held? = nil, route: String? = nil) {
        self.hostId = hostId
        self.state = state
        self.held = held
        self.route = route
    }

    static func read(_ raw: Any?) -> CloudHost? {
        guard let r = raw as? [String: Any], let hostId = r["hostId"] as? String, !hostId.isEmpty, let state = r["state"] as? String else { return nil }
        let held: Held? = (r["held"] as? String).map { $0 == "hours" ? .hours : $0 == "package" ? .package : .other }
        return CloudHost(hostId: hostId, state: State(state), held: held, route: (r["endpoint"] as? String).flatMap(CloudRoute.parse))
    }

    /// `{ hosts: [...] }`; a row this app can't read is left out.
    static func list(_ data: Data) throws -> [CloudHost] {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let rows = m["hosts"] as? [Any] else { throw AccountError.badAnswer }
        return rows.compactMap(read)
    }

    /// `{ host: {...} }`.
    static func one(_ data: Data) throws -> CloudHost {
        guard let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let host = read(m["host"]) else { throw AccountError.badAnswer }
        return host
    }
}

/// Why a cloud host could not be woken.
public enum WakeFailure: Error, Equatable, Sendable {
    case held(CloudHost.Held)
    /// It was tried, and did not start.
    case failed
    /// It started, and this iPhone does not reach it.
    case noAnswer
    /// Not this account's, or no permission to use it.
    case notAllowed
    case signedOut
    /// The account's server could not be asked.
    case offline

    /// In a word or two, under the host's name.
    public var label: String {
        switch self {
        case .held(.hours): return "No hours left"
        case .held(.package): return "Package ended"
        case .held(.other): return "Asleep"
        default: return "Didn't wake"
        }
    }

    public var message: String {
        switch self {
        case .held(.hours): return "This month's hours are used up."
        case .held(.package): return "Its package ended."
        case .held(.other): return "It can't be woken now."
        case .failed: return "It didn't wake."
        case .noAnswer: return "It woke, but doesn't answer."
        case .notAllowed: return "You can't wake this host."
        case .signedOut: return "Sign in to wake it."
        case .offline: return "Can't reach Aftermath Cloud."
        }
    }
}

/// What the screens say about a cloud host this iPhone has no connection to; nil: nothing special
/// (it runs, or its state is not known), so it is shown like any other host.
public enum CloudPresence: Equatable, Sendable {
    case asleep
    case waking
    case problem(WakeFailure)

    public var label: String {
        switch self {
        case .asleep: return "Asleep"
        case .waking: return "Waking…"
        case let .problem(why): return why.label
        }
    }

    /// Whether what a person sends now may still reach it: not while it can't be woken.
    public var answersLater: Bool {
        switch self {
        case .problem(.held), .problem(.notAllowed): return false
        default: return true
        }
    }

    /// Whether to offer "Wake".
    public var offersWake: Bool { self != .waking && answersLater }
}

/// The two calls the control plane answers: the account's in the app, a script in tests.
public struct CloudControl: Sendable {
    let hosts: @Sendable () async throws -> [CloudHost]
    let wake: @Sendable (_ hostId: String) async throws -> CloudHost

    public init(hosts: @escaping @Sendable () async throws -> [CloudHost], wake: @escaping @Sendable (_ hostId: String) async throws -> CloudHost) {
        self.hosts = hosts
        self.wake = wake
    }

    public init(_ service: AccountService) {
        self.init(hosts: { try await service.cloudHosts() }, wake: { try await service.wakeCloudHost($0) })
    }
}

/// Knows whether the cloud hosts this iPhone can't reach are asleep, and wakes one. A host's time
/// awake is billed: only `wake` starts one, and only what a person does calls it. Looking never does.
public actor CloudWaker {
    public struct Pace: Sendable {
        /// Between two looks at a host that is waking.
        var waking: Duration = .seconds(3)
        /// At one that just left: the server says "asleep" only some seconds after it went.
        var away: Duration = .seconds(10)
        var asleep: Duration = .seconds(30)
        /// The server gives a wake up after 10 minutes and says so; this ends one it never does.
        var limit: Duration = .seconds(11 * 60)
        /// How long a host that runs may take to answer (its certificate may be new).
        var connect: Duration = .seconds(30)

        public init() {}
    }

    let control: CloudControl
    let pace: Pace
    private var known: [String: CloudHost] = [:]
    private var failures: [String: WakeFailure] = [:]
    private var wakes: [String: Task<Void, Error>] = [:]
    /// The hosts without a connection, looked at while there are any.
    private var away: [String: HostConnection] = [:]
    private var looking: Task<Void, Never>?
    private var watchers: [UUID: (hostId: String, feed: AsyncStream<CloudPresence?>.Continuation)] = [:]

    public init(control: CloudControl, pace: Pace = Pace()) {
        self.control = control
        self.pace = pace
    }

    // MARK: what is shown

    public func presence(of hostId: String) -> CloudPresence? {
        if let failure = failures[hostId] { return .problem(failure) }
        guard let host = known[hostId] else { return nil }
        switch host.state {
        case .waking: return .waking
        case .asleep, .wakeFailed:
            if wakes[hostId] != nil { return .waking }
            if let held = host.held { return .problem(.held(held)) }
            return host.state == .asleep ? .asleep : .problem(.failed)
        case .running, .other: return nil
        }
    }

    /// `presence`, now and whenever it is looked at again.
    public nonisolated func presences(of hostId: String) -> AsyncStream<CloudPresence?> {
        AsyncStream { feed in
            let id = UUID()
            Task { await self.watch(id, hostId, feed) }
            feed.onTermination = { _ in Task { await self.unwatch(id) } }
        }
    }

    private func watch(_ id: UUID, _ hostId: String, _ feed: AsyncStream<CloudPresence?>.Continuation) {
        watchers[id] = (hostId, feed)
        feed.yield(presence(of: hostId))
    }

    private func unwatch(_ id: UUID) { watchers[id] = nil }

    private func tell(_ hostId: String) {
        let now = presence(of: hostId)
        for w in watchers.values where w.hostId == hostId { w.feed.yield(now) }
    }

    // MARK: looking

    /// The connection to `hostId` is gone, or not there yet: its state is read until `back`.
    public func away(_ hostId: String, _ connection: HostConnection) {
        guard away[hostId] !== connection else { return }
        away[hostId] = connection
        looking?.cancel()
        looking = Task {
            while !Task.isCancelled {
                await self.look()
                try? await Task.sleep(for: self.pause)
            }
        }
    }

    /// `connection` is open, or ended for good. One that was replaced says nothing about the next.
    public func back(_ hostId: String, _ connection: HostConnection) {
        if let other = away[hostId], other !== connection { return }
        away[hostId] = nil
        known[hostId] = nil
        failures[hostId] = nil
        if away.isEmpty {
            looking?.cancel()
            looking = nil
        }
        tell(hostId)
    }

    private var pause: Duration {
        let states = away.keys.map { known[$0]?.state }
        if states.contains(.waking) { return pace.waking }
        return states.allSatisfy { $0 == .asleep || $0 == .wakeFailed } ? pace.asleep : pace.away
    }

    private func look() async {
        let hosts: [CloudHost]
        do { hosts = try await control.hosts() } catch AccountError.signedOut {
            hosts = []
        } catch { return }
        if Task.isCancelled { return }
        // A wake under way reads the state itself.
        for (id, connection) in away where wakes[id] == nil && away[id] === connection {
            let before = known[id]?.state
            let host = hosts.first { $0.hostId == id }
            known[id] = host
            // What went wrong stays said only while it is still so.
            switch failures[id] {
            case .failed?, .notAllowed?: if host?.state != .asleep, host?.state != .wakeFailed { failures[id] = nil }
            // Up, and still not reached: `back` ends it.
            case .noAnswer?: if host?.state != .running { failures[id] = nil }
            default: failures[id] = nil
            }
            tell(id)
            // Woken from elsewhere (the Mac, a schedule), maybe at a new address.
            guard let host, host.state == .running else { continue }
            let isNew = if let route = host.route { await !connection.host.routes.contains(route) } else { false }
            if isNew || (before != nil && before != .running) { await connection.dialNow(at: host.route) }
        }
    }

    // MARK: waking

    /// Wakes `hostId` for something a person did, and returns once `connection` is open. Calls while
    /// one is under way wait for that one. On a host that is up already it only dials.
    public func wake(_ hostId: String, on connection: HostConnection) async throws {
        if let wake = wakes[hostId] { return try await wake.value }
        failures[hostId] = nil
        let wake = Task { try await self.run(hostId, connection) }
        wakes[hostId] = wake
        tell(hostId)
        try await wake.value
    }

    private func run(_ hostId: String, _ connection: HostConnection) async throws {
        do {
            try await bring(hostId, connection)
            wakes[hostId] = nil
            tell(hostId)
        } catch {
            let failure: WakeFailure = switch error {
            case let e as WakeFailure: e
            case AccountError.signedOut, AccountError.unauthorized, AccountError.notConfigured: .signedOut
            case AccountError.offline: .offline
            default: .failed
            }
            wakes[hostId] = nil
            // Unpaired meanwhile: nobody asks about it any more.
            if await connection.mayConnect { failures[hostId] = failure }
            tell(hostId)
            throw failure
        }
    }

    private func bring(_ hostId: String, _ connection: HostConnection) async throws {
        // Asked while it was just going to sleep, it still says "running": then it is asked again.
        for _ in 0 ..< 3 {
            var host = try await control.wake(hostId)
            let began = ContinuousClock.now
            while host.state != .running {
                known[hostId] = host
                tell(hostId)
                switch host.state {
                case .asleep, .wakeFailed, .other("failed"), .other("removing"): throw WakeFailure.failed
                default: break
                }
                if await connection.isOpen { return }
                guard await connection.mayConnect, ContinuousClock.now - began < pace.limit else { throw WakeFailure.failed }
                try await Task.sleep(for: pace.waking)
                do {
                    guard let next = try await control.hosts().first(where: { $0.hostId == hostId }) else { throw WakeFailure.failed }
                    host = next
                } catch AccountError.offline {
                    // The phone's network, not the host: asked again.
                } catch AccountError.refused {}
            }
            known[hostId] = host
            tell(hostId)
            await connection.dialNow(at: host.route)
            if await connection.connects(within: pace.connect) { return }
            guard await connection.mayConnect else { break }
        }
        throw WakeFailure.noAnswer
    }
}

public extension HostConnection {
    /// The connected client for something a person did: a cloud host that is asleep is woken for it.
    func client(waking waker: CloudWaker?) async throws -> RpcClient {
        if !isOpen, host.isCloud, let waker { try await waker.wake(host.hostId, on: self) }
        return try connectedClient()
    }
}
