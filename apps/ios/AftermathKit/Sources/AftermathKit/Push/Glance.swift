import Foundation

/// What runs on a computer right now (`packages/contracts/src/glance.ts`), in the few lines the lock
/// screen, the Dynamic Island and the widgets have room for. It arrives sealed, in a notification or
/// in a Live Activity, or over the app's own connection. Tolerant: what a newer host adds is ignored.
public struct Glance: Codable, Equatable, Sendable {
    public let hostId: String
    public let hostName: String
    /// Epoch ms the host made it.
    public let at: Double
    /// The most urgent first; at most five.
    public let threads: [GlanceThread]
    /// Every thread that works or needs the owner, the ones not named included.
    public let working: Int
    public let needs: Int
    /// The phone asked not to be shown some of what runs, which this leaves out.
    public let part: Bool

    public init(hostId: String, hostName: String, at: Double, threads: [GlanceThread], working: Int, needs: Int, part: Bool = false) {
        self.hostId = hostId
        self.hostName = hostName
        self.at = at
        self.threads = threads
        self.working = working
        self.needs = needs
        self.part = part
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hostId = try c.decode(String.self, forKey: .hostId)
        hostName = try c.decode(String.self, forKey: .hostName)
        at = try c.decode(Double.self, forKey: .at)
        // One thread this build can't read never hides the others.
        threads = try c.decode([Readable<GlanceThread>].self, forKey: .threads).compactMap(\.value)
        working = try c.decode(Int.self, forKey: .working)
        needs = try c.decode(Int.self, forKey: .needs)
        part = try c.decodeIfPresent(Bool.self, forKey: .part) ?? false
    }

    public var date: Date { Date(timeIntervalSince1970: at / 1000) }
    /// Something works or waits.
    public var busy: Bool { working + needs > 0 }
}

/// A value, or nil where it can't be read.
struct Readable<Value: Decodable>: Decodable {
    let value: Value?
    init(from decoder: Decoder) { value = try? Value(from: decoder) }
}

public struct GlanceThread: Codable, Equatable, Identifiable, Sendable {
    public enum State: String, Codable, Sendable { case needs, working, failed, done }

    public struct Step: Codable, Equatable, Sendable {
        public let done: Int
        public let of: Int
        /// `step` of its own list, or `thread`: the ones it handed work to.
        public let unit: String

        public init(done: Int, of: Int, unit: String) {
            self.done = done
            self.of = of
            self.unit = unit
        }

        public var fraction: Double { of > 0 ? min(max(Double(done) / Double(of), 0), 1) : 0 }
        public var words: String { unit == "thread" ? "\(done) of \(of) threads done" : "Step \(min(done + 1, of)) of \(of)" }
    }

    /// What can be answered without opening it: a question's few answers, else allowed or not.
    public struct Ask: Codable, Equatable, Sendable {
        public let requestId: String
        public let choices: [String]?

        public init(requestId: String, choices: [String]? = nil) {
            self.requestId = requestId
            self.choices = choices
        }
    }

    public let id: String
    public let title: String
    public let state: State
    /// Epoch ms: when it began to work or to wait, or when it ended.
    public let since: Double
    public let line: String?
    public let step: Step?
    public let ask: Ask?
    /// Files a finished turn changed.
    public let files: Int?
    /// A failed turn that may be tried again.
    public let turnId: String?

    public init(id: String, title: String, state: State, since: Double, line: String? = nil, step: Step? = nil, ask: Ask? = nil, files: Int? = nil, turnId: String? = nil) {
        self.id = id
        self.title = title
        self.state = state
        self.since = since
        self.line = line
        self.step = step
        self.ask = ask
        self.files = files
        self.turnId = turnId
    }

    public var start: Date { Date(timeIntervalSince1970: since / 1000) }
    public var ended: Bool { state == .done || state == .failed }

    /// The line under its title.
    public var words: String {
        if let line, !line.isEmpty { return line }
        switch state {
        case .working: return step?.words ?? "Working"
        case .needs: return "Needs you"
        case .failed: return "It stopped before it was done"
        case .done: return "Done"
        }
    }
}

/// How long ago, as short as a row's edge ("now", "4m", "1h") and in a sentence ("12 min ago").
public enum Ago {
    public static func short(_ from: Date, now: Date) -> String {
        let minutes = Int(max(now.timeIntervalSince(from), 0) / 60)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 24 * 60 { return "\(minutes / 60)h" }
        return "\(minutes / (24 * 60))d"
    }

    public static func words(_ from: Date, now: Date) -> String {
        let minutes = Int(max(now.timeIntervalSince(from), 0) / 60)
        if minutes < 1 { return "just now" }
        return minutes < 60 ? "\(minutes) min ago" : "\(short(from, now: now)) ago"
    }
}

/// What this phone wants on its lock screen (`LivePrefs`); the host starts Live Activities by it.
public struct LivePrefs: Codable, Equatable, Sendable {
    public var on: Bool
    public var threads: Bool
    public var cards: Bool

    public init(on: Bool = true, threads: Bool = true, cards: Bool = false) {
        self.on = on
        self.threads = threads
        self.cards = cards
    }

    public var json: JSONValue { .object(["on": .bool(on), "threads": .bool(threads), "cards": .bool(cards)]) }
}

/// How the lock screen shows it: the phone's own business, no host hears of it.
public struct LockLook: Codable, Equatable, Sendable {
    /// Names and lines. Off: only that a thread runs or needs the owner.
    public var details: Bool
    /// Buttons that answer, stop or try again without opening the app.
    public var answers: Bool

    public init(details: Bool = true, answers: Bool = true) {
        self.details = details
        self.answers = answers
    }
}
