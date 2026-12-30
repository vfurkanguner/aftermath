import Foundation

/// What a Live Activity shows of a glance.
public struct LiveCard: Equatable, Sendable {
    public enum Body: Equatable, Sendable {
        /// Nothing to name: the content could not be opened, or nothing is left.
        case blank
        case one(GlanceThread)
        /// Several at once: the first of them, and how many there are.
        case list([GlanceThread], count: Int)
        /// "Details on the lock screen" is off.
        case hidden
    }

    public enum Buttons: Equatable, Sendable {
        case none, stop
        case allow(requestId: String)
        case choose(requestId: String, choices: [String])
        case review
        case retry(turnId: String)
        /// It needs more than a button.
        case open
    }

    public static let rows = 3
    /// What ended this long before is no longer part of it.
    static let endedFor: Double = 30 * 60 * 1000

    public let hostId: String
    public let hostName: String
    public let at: Date
    public let body: Body
    public let working: Int
    public let needs: Int
    /// The host stopped telling while something ran.
    public let offline: Bool
    let answers: Bool

    /// `lockScreen`: whether the lock screen (not the Dynamic Island) shows it.
    public init(hostId: String, glance: Glance?, stale: Bool, look: LockLook, lockScreen: Bool) {
        self.hostId = hostId
        hostName = glance?.hostName ?? "Your Mac"
        at = glance?.date ?? .distantPast
        working = glance?.working ?? 0
        needs = glance?.needs ?? 0
        offline = stale && glance?.busy == true
        answers = look.answers
        guard let glance else {
            body = .blank
            return
        }
        guard look.details || !lockScreen else {
            body = .hidden
            return
        }
        let active = glance.threads.filter { !$0.ended }
        let ended = glance.threads.filter { $0.ended && glance.at - $0.since < Self.endedFor }
        let running = glance.working + glance.needs
        if running > 1 {
            body = .list(Array((active + ended).prefix(Self.rows)), count: running + ended.count)
        } else if let only = active.first ?? ended.max(by: { $0.since < $1.since }) {
            body = .one(only)
        } else {
            body = .blank
        }
    }

    /// What can be done about the one thread it shows.
    public var buttons: Buttons {
        guard case let .one(thread) = body, !offline else { return .none }
        switch thread.state {
        case .working: return answers ? .stop : .none
        case .needs:
            guard answers, let ask = thread.ask else { return .open }
            if let choices = ask.choices, choices.count == 2 { return .choose(requestId: ask.requestId, choices: choices) }
            return ask.choices == nil ? .allow(requestId: ask.requestId) : .open
        case .done: return (thread.files ?? 0) > 0 ? .review : .open
        case .failed: return answers ? thread.turnId.map { .retry(turnId: $0) } ?? .open : .open
        }
    }

    public var title: String {
        switch body {
        case .blank: return "Aftermath"
        case let .one(thread): return thread.title
        case let .list(_, count): return "\(count) threads"
        case .hidden:
            if needs > 0 { return needs == 1 ? "A thread needs you" : "\(needs) threads need you" }
            if working > 0 { return working == 1 ? "A thread is running" : "\(working) threads are running" }
            return "Nothing is running"
        }
    }

    public var line: String {
        if offline { return "\(hostName) is not answering" }
        switch body {
        case .blank: return "Open it to see your threads"
        case let .one(thread): return thread.words
        case .list: return needsWords ?? ""
        case .hidden: return "Unlock to see it"
        }
    }

    /// "1 needs you".
    public var needsWords: String? { needs > 0 ? "\(needs) \(needs == 1 ? "needs" : "need") you" : nil }

    /// The one that has worked the longest, for the clock beside it.
    public var clock: Date? {
        switch body {
        case let .one(thread): return thread.state == .working ? thread.start : nil
        case let .list(threads, _): return threads.filter { $0.state == .working }.map(\.start).min()
        case .blank, .hidden: return nil
        }
    }
}

/// What a button on the lock screen or in a widget does, as the few plain values its intent carries.
public enum LockAct: Equatable, Sendable {
    case allow(requestId: String), deny(requestId: String)
    case choose(requestId: String, index: Int)
    case stop
    case retry(turnId: String)

    /// `allow`, `deny`, `stop`, `retry`, or an answer's place.
    public var verb: String {
        switch self {
        case .allow: return "allow"
        case .deny: return "deny"
        case let .choose(_, index): return String(index)
        case .stop: return "stop"
        case .retry: return "retry"
        }
    }

    /// The request or the turn it is about.
    public var ref: String {
        switch self {
        case let .allow(id), let .deny(id), let .choose(id, _), let .retry(id): return id
        case .stop: return ""
        }
    }

    public init?(verb: String, ref: String) {
        switch verb {
        case "allow": self = .allow(requestId: ref)
        case "deny": self = .deny(requestId: ref)
        case "stop": self = .stop
        case "retry": self = .retry(turnId: ref)
        default:
            guard let index = Int(verb), index >= 0 else { return nil }
            self = .choose(requestId: ref, index: index)
        }
    }

    public func call(threadId: String) -> RpcOnce.Call {
        switch self {
        case let .allow(id): return .respond(threadId: threadId, requestId: id, decision: .approve)
        case let .deny(id): return .respond(threadId: threadId, requestId: id, decision: .deny)
        case let .choose(id, index): return .answer(threadId: threadId, requestId: id, choice: index)
        case .stop: return .interrupt(threadId: threadId)
        case let .retry(turnId): return .tryAgain(threadId: threadId, turnId: turnId)
        }
    }
}

/// `aftermath://thread/…` and `aftermath://new`: what the lock screen and the widgets open.
public enum AppLink: Equatable, Sendable {
    /// `review`: with the files it changed.
    case thread(hostId: String, threadId: String, review: Bool)
    /// Without a host: on the one the app shows.
    case newThread(hostId: String?, projectId: String?)

    public var url: URL {
        var c = URLComponents()
        c.scheme = "aftermath"
        switch self {
        case let .thread(hostId, threadId, review):
            c.host = "thread"
            c.queryItems = [URLQueryItem(name: "h", value: hostId), URLQueryItem(name: "t", value: threadId)] + (review ? [URLQueryItem(name: "review", value: "1")] : [])
        case let .newThread(hostId, projectId):
            c.host = "new"
            c.queryItems = (hostId.map { [URLQueryItem(name: "h", value: $0)] } ?? []) + (projectId.map { [URLQueryItem(name: "p", value: $0)] } ?? [])
        }
        return c.url!
    }

    public init?(_ url: URL) {
        guard url.scheme == "aftermath", let c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        func value(_ name: String) -> String? {
            c.queryItems?.first { $0.name == name }?.value.flatMap { $0.isEmpty ? nil : $0 }
        }
        switch c.host {
        case "thread":
            guard let hostId = value("h"), let threadId = value("t") else { return nil }
            self = .thread(hostId: hostId, threadId: threadId, review: value("review") == "1")
        case "new": self = .newThread(hostId: value("h"), projectId: value("p"))
        default: return nil
        }
    }
}
