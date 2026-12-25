import Foundation

/// A thread in the list with the threads it started, and what the list needs worked out once: its
/// state and its latest activity. The rules are the desktop sidebar's (`sidebar-view.ts`).
public struct ThreadNode: Equatable, Sendable, Identifiable {
    public enum State: Equatable, Sendable { case working, needsYou, failed, quiet }

    public let thread: ThreadSummary
    public let project: Project
    /// The threads this one started, oldest first.
    public let children: [ThreadNode]
    public let updated: Date?

    public var id: String { thread.id }

    public init(thread: ThreadSummary, project: Project, children: [ThreadNode] = [], updated: Date?) {
        self.thread = thread
        self.project = project
        self.children = children
        self.updated = updated
    }

    /// The thread's own state.
    public var own: State {
        switch thread.status {
        case .awaitingApproval: return .needsYou
        case .running: return .working
        case .idle, .other: return thread.lastTurnErrored ? .failed : .quiet
        }
    }

    /// With the threads under it: what needs the owner first, then what runs.
    public var state: State {
        let all = [own] + children.map(\.state)
        if all.contains(.needsYou) { return .needsYou }
        if own == .failed { return .failed }
        return all.contains(.working) ? .working : own
    }

    /// The latest activity here or below.
    public var latest: Date { ([updated] + children.map { Optional($0.latest) }).compactMap { $0 }.max() ?? .distantPast }

    public func matches(_ query: String) -> Bool {
        query.isEmpty || thread.title.localizedCaseInsensitiveContains(query) || project.label.localizedCaseInsensitiveContains(query)
    }
}

/// How the Threads tab groups its list (`recent`: not at all).
public enum ThreadGrouping: String, CaseIterable, Codable, Sendable {
    case recent, project, status, date
}

public enum ThreadSort: String, CaseIterable, Codable, Sendable {
    /// What needs the owner first, then what runs, then the latest activity.
    case activity
    case created, name
}

public enum ThreadStatusGroup: String, CaseIterable, Codable, Sendable {
    case needsYou, working, toRead, later, done
}

public enum ThreadDateGroup: String, CaseIterable, Sendable {
    case today, yesterday, week, older
}

/// The Threads tab's view: how it is grouped and sorted, and what it leaves out.
public struct ThreadListOptions: Equatable, Codable, Sendable {
    public var grouping = ThreadGrouping.recent
    public var sort = ThreadSort.activity
    public var status: ThreadStatusGroup?
    public var projectId: String?
    public var agent: String?

    public init() {}

    public var filtered: Bool { status != nil || projectId != nil || agent != nil }
}

public struct ThreadListSection: Equatable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
        case pinned, threads
        case project(Project)
        case status(ThreadStatusGroup)
        case date(ThreadDateGroup)
    }

    public let kind: Kind
    public let nodes: [ThreadNode]
    public var id: Kind { kind }
}

public enum ThreadList {
    /// A thread nobody marked leaves "To read" on its own after this long without activity.
    static let toRead: TimeInterval = 7 * 86400

    /// The workspace's visible threads as a tree, in the list's order. A thread whose starter is
    /// hidden, or not shared with this person, stands on its own.
    public static func nodes(_ workspace: Workspace) -> [ThreadNode] {
        var projects: [String: Project] = [:]
        var visible: [ThreadSummary] = []
        for entry in workspace.projects {
            projects[entry.project.id] = entry.project
            visible += entry.threads.filter { !$0.hidden }
        }
        let ids = Set(visible.map(\.id))
        var under: [String: [ThreadSummary]] = [:]
        var roots: [ThreadSummary] = []
        for t in visible {
            if let p = t.parentThreadId, p != t.id, ids.contains(p) { under[p, default: []].append(t) } else { roots.append(t) }
        }
        var placed = Set<String>()
        func node(_ t: ThreadSummary) -> ThreadNode? {
            guard placed.insert(t.id).inserted, let project = projects[t.projectId] else { return nil }
            let children = (under[t.id] ?? []).sorted { ($0.createdAt ?? "") < ($1.createdAt ?? "") }.compactMap(node)
            return ThreadNode(thread: t, project: project, children: children, updated: date(t.updatedAt))
        }
        var out = roots.compactMap(node)
        // Threads that name each other as their starter would otherwise vanish.
        out += visible.filter { !placed.contains($0.id) }.compactMap(node)
        return ordered(out)
    }

    /// A thread anywhere in the tree.
    public static func find(_ id: String, in nodes: [ThreadNode]) -> ThreadNode? {
        for node in nodes {
            if node.id == id { return node }
            if let hit = find(id, in: node.children) { return hit }
        }
        return nil
    }

    static func ordered(_ nodes: [ThreadNode]) -> [ThreadNode] {
        func rank(_ s: ThreadNode.State) -> Int { s == .needsYou ? 0 : s == .working ? 1 : 2 }
        return nodes.enumerated().map { (offset: $0, rank: rank($1.state), latest: $1.latest, node: $1) }.sorted {
            if $0.rank != $1.rank { return $0.rank < $1.rank }
            if $0.latest != $1.latest { return $0.latest > $1.latest }
            return $0.offset < $1.offset
        }.map(\.node)
    }

    public static func group(_ node: ThreadNode, at now: Date) -> ThreadStatusGroup {
        switch node.state {
        case .needsYou, .failed: return .needsYou
        case .working: return .working
        case .quiet: break
        }
        if let mark = node.thread.mark(at: now) { return mark == "later" ? .later : .done }
        return now.timeIntervalSince(node.latest) > toRead ? .done : .toRead
    }

    /// The list as shown. A search looks through every thread, those under another one too.
    public static func sections(_ nodes: [ThreadNode], _ options: ThreadListOptions, query: String = "", now: Date) -> [ThreadListSection] {
        let query = query.trimmingCharacters(in: .whitespaces)
        var kept = nodes.filter { node in
            (options.status == nil || options.status == group(node, at: now))
                && (options.projectId == nil || options.projectId == node.project.id)
                && (options.agent == nil || ([node] + node.children).contains { $0.thread.agent == options.agent })
        }
        if !query.isEmpty {
            func flat(_ n: ThreadNode) -> [ThreadNode] { [n] + n.children.flatMap(flat) }
            let hits = kept.flatMap(flat).filter { $0.matches(query) }
            return hits.isEmpty ? [] : [ThreadListSection(kind: .threads, nodes: hits)]
        }
        switch options.sort {
        case .activity: break
        case .created: kept = kept.sorted { ($0.thread.createdAt ?? "") > ($1.thread.createdAt ?? "") }
        case .name: kept = kept.sorted { $0.thread.title.localizedStandardCompare($1.thread.title) == .orderedAscending }
        }
        var sections: [ThreadListSection]
        switch options.grouping {
        case .recent:
            sections = [
                ThreadListSection(kind: .pinned, nodes: kept.filter { $0.thread.pinnedAt != nil }),
                ThreadListSection(kind: .threads, nodes: kept.filter { $0.thread.pinnedAt == nil }),
            ]
        case .project:
            var order: [Project] = []
            for node in kept where !order.contains(where: { $0.id == node.project.id }) { order.append(node.project) }
            let by = Dictionary(grouping: kept) { $0.project.id }
            sections = order.map { ThreadListSection(kind: .project($0), nodes: by[$0.id] ?? []) }
        case .status:
            let by = Dictionary(grouping: kept) { group($0, at: now) }
            sections = ThreadStatusGroup.allCases.map { ThreadListSection(kind: .status($0), nodes: by[$0] ?? []) }
        case .date:
            let by = Dictionary(grouping: kept) { dateGroup($0.latest, now: now) }
            sections = ThreadDateGroup.allCases.map { ThreadListSection(kind: .date($0), nodes: by[$0] ?? []) }
        }
        sections.removeAll { $0.nodes.isEmpty }
        return sections
    }

    static func dateGroup(_ date: Date, now: Date, calendar: Calendar = .current) -> ThreadDateGroup {
        let today = calendar.startOfDay(for: now)
        if date >= today { return .today }
        if let y = calendar.date(byAdding: .day, value: -1, to: today), date >= y { return .yesterday }
        if let w = calendar.date(byAdding: .day, value: -7, to: today), date >= w { return .week }
        return .older
    }

    private static let precise: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let plain = ISO8601DateFormatter()

    public static func date(_ text: String) -> Date? { precise.date(from: text) ?? plain.date(from: text) }
}

public extension ThreadSummary {
    /// The owner's mark as it holds now: nil once activity or its time ended it (`triageOf`).
    func mark(at now: Date) -> String? {
        guard let triage else { return nil }
        if let until = triage.until { return (ThreadList.date(until) ?? .distantPast) > now ? triage.state : nil }
        guard let at = ThreadList.date(triage.at), let updated = ThreadList.date(updatedAt) else { return triage.state }
        return updated > at ? nil : triage.state
    }
}
