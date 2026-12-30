import Foundation

/// What the widgets show at one moment: every paired host's last glance, as one list.
public struct WidgetBoard: Equatable, Sendable {
    public struct Row: Equatable, Identifiable, Sendable {
        public let hostId: String
        public let thread: GlanceThread
        /// It ran when its host was last heard, too long ago to say it still does.
        public let quiet: Bool
        public let heard: Date

        public var id: String { "\(hostId):\(thread.id)" }
        public var link: URL { AppLink.thread(hostId: hostId, threadId: thread.id, review: false).url }
    }

    public struct Silence: Equatable, Sendable {
        public let hostName: String
        public let since: Date
    }

    /// Seconds without news after which what ran is no longer said to run.
    public static let quietAfter: Double = 10 * 60

    /// A Mac is paired: without one there is nothing to show yet.
    public let paired: Bool
    public let rows: [Row]
    public let needs: Int
    public let working: Int
    /// All that ran was on hosts not heard from since.
    public let silence: Silence?
    /// When the last thread ended.
    public let lastEnded: Date?

    public init(paired: Bool, glances: [Glance], now: Date) {
        self.paired = paired
        func quiet(_ g: Glance) -> Bool { now.timeIntervalSince(g.date) >= Self.quietAfter }
        let busy = glances.filter(\.busy)
        let heard = busy.filter { !quiet($0) }
        let silent = heard.isEmpty ? busy.max { $0.at < $1.at } : nil
        silence = silent.map { Silence(hostName: $0.hostName, since: $0.date) }
        let counted = heard.isEmpty ? busy : heard
        needs = counted.reduce(0) { $0 + $1.needs }
        working = counted.reduce(0) { $0 + $1.working }
        let all = glances.flatMap { g in g.threads.map { Row(hostId: g.hostId, thread: $0, quiet: !$0.ended && quiet(g), heard: g.date) } }
        func rank(_ r: Row) -> Int { r.thread.ended ? 3 : r.quiet ? 2 : r.thread.state == .needs ? 0 : 1 }
        rows = all.sorted { rank($0) != rank($1) ? rank($0) < rank($1) : $0.thread.since > $1.thread.since }
        lastEnded = all.filter(\.thread.ended).map(\.thread.start).max()
    }

    /// Nothing ran when it was last heard.
    public var idle: Bool { needs + working == 0 }

    /// The one to show alone, with its question first.
    public var lead: Row? { rows.first { !$0.thread.ended && !$0.quiet } }

    /// One that a button can answer, for the large widget.
    public var asking: Row? { rows.first { !$0.quiet && $0.thread.state == .needs } }

    /// When a widget drawn now has to be drawn again to stay true: ages move by the minute at first,
    /// then slower, and what ran goes quiet in between.
    public static func moments(from now: Date) -> [Date] {
        let minutes = Array(0 ..< 30) + stride(from: 30, to: 120, by: 5) + stride(from: 120, through: 24 * 60, by: 60)
        return minutes.map { now.addingTimeInterval(Double($0) * 60) }
    }
}
