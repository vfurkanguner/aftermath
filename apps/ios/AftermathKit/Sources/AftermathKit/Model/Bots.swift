import Foundation

// Bots (`packages/contracts/src/bots.ts`): what one is, and what its rows and cards say, by the desktop's `bot-words.ts`.

public struct BotStart: Equatable, Sendable, Identifiable {
    public let id: String
    /// nil: at a time.
    public let event: String?
    public let words: String
    public let nextRunAt: Date?
    /// It cannot see what should start it.
    public let blind: Bool
}

public struct BotMemory: Equatable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let who: String
    public let at: Date
    public let proposed: Bool
    public let replaces: [String]
}

public struct BotPerson: Equatable, Sendable, Identifiable {
    public let accountId: String
    public let name: String
    /// `ask` or `work`; nil: it is not shared with them.
    public let can: String?
    public var id: String { accountId }

    public init(accountId: String, name: String, can: String?) {
        self.accountId = accountId
        self.name = name
        self.can = can
    }
}

public struct BotKey: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let host: String
}

public struct KeyWish: Equatable, Sendable {
    public let name: String
    public let host: String
    public let why: String
    /// The owner has one for that address, which only has to be switched on.
    public let keyId: String?
}

/// What starts it, as it is sent back; `words` as the person reads it.
public struct BotWish: Hashable, Sendable {
    public let kind: String
    /// When, for a pull request; the words of a time.
    public let on: String?

    public init(_ kind: String, _ on: String? = nil) {
        self.kind = kind
        self.on = on
    }

    /// What can be ticked; a time is written.
    public static let choices = [BotWish("issue"), BotWish("pull-request", "opened"), BotWish("pull-request", "check-fails")]

    public var short: String { kind == "issue" ? "New issues" : words }
    public var words: String {
        if kind == "time" { return on ?? "" }
        if kind == "issue" { return "A new issue comes in" }
        switch on {
        case "check-fails": return "A check fails"
        case "opened": return "A pull request opens"
        case "changes-requested": return "Changes are asked for"
        default: return "A pull request changes"
        }
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["kind": .string(kind)]
        if kind == "pull-request" { o["when"] = on.map { .string($0) } ?? .null }
        if kind == "time" { o["text"] = .string(on ?? "") }
        return .object(o)
    }
}

/// What it asks about first; the rest it does by itself.
public struct BotAsks: Equatable, Sendable {
    public var code: Bool
    public var issues: Bool
    public var people: Bool
    public var keys: Bool

    public init(code: Bool = true, issues: Bool = true, people: Bool = true, keys: Bool = true) {
        self.code = code
        self.issues = issues
        self.people = people
        self.keys = keys
    }

    /// "Code, People".
    public func short(hasKeys: Bool) -> String {
        let all = [code ? "Code" : nil, issues ? "Issues" : nil, people ? "People" : nil, keys && hasKeys ? "Keys" : nil].compactMap { $0 }
        return all.isEmpty ? "Never" : all.joined(separator: ", ")
    }

    var json: JSONValue { .object(["code": .bool(code), "issues": .bool(issues), "people": .bool(people), "keys": .bool(keys)]) }
}

/// What it still asks before it is on. `job`: what to do; `reading`: it answers that; `done`: nothing.
public enum BotStep: String, CaseIterable, Equatable, Sendable, Comparable {
    case name, look, job, reading, connect, trying, tried, hello, done

    public static func < (a: BotStep, b: BotStep) -> Bool { allCases.firstIndex(of: a)! < allCases.firstIndex(of: b)! }
}

public struct BotLine: Equatable, Sendable {
    public let text: String
    public let state: ThreadNode.State

    init(_ text: String, _ state: ThreadNode.State = .quiet) {
        self.text = text
        self.state = state
    }
}

public struct Bot: Equatable, Sendable, Identifiable {
    public let id: String
    public let projectId: String
    public let threadId: String
    /// Empty until it has one.
    public let name: String
    public let role: String
    public let look: BotLook
    public let job: String
    public let asks: BotAsks
    public let on: Bool
    public let github: Bool
    public let keys: [BotKey]
    public let keyWish: KeyWish?
    public let step: BotStep
    public let wishes: [BotWish]
    /// Open issues from before it started.
    public let backlog: Int
    public let problem: String?
    public let starts: [BotStart]
    public let memory: [BotMemory]
    public let last: String
    public let lastAt: Date
    public let people: [BotPerson]
    /// Whose it is, for someone it is shared with; nil: this person's own.
    public let owner: String?

    public var title: String { name.isEmpty ? "New bot" : name }
    public var isSetUp: Bool { step >= .hello }
    public var grey: Bool { name.isEmpty || isSetUp && !on }
    public var shared: Bool { owner != nil || !people.isEmpty }
    public var kept: [BotMemory] { memory.filter { !$0.proposed } }
    public var proposed: BotMemory? { memory.first { $0.proposed } }
    public var ownerFirst: String { owner.flatMap { $0.isEmpty ? nil : firstName($0) } ?? "the owner" }
    /// "GitHub, 1 key".
    public var uses: String {
        let all = [github ? "GitHub" : nil, keys.isEmpty ? nil : keys.count == 1 ? "1 key" : "\(keys.count) keys"].compactMap { $0 }
        return all.isEmpty ? "Only the project" : all.joined(separator: ", ")
    }
    public var startsShort: String { starts.isEmpty ? "Nothing yet" : starts.map { $0.event.flatMap { Self.short[$0] } ?? $0.words }.joined(separator: ", ") }

    /// Under its name: who has it, or what it does.
    public var under: String {
        if !isSetUp { return line(nil).text }
        if let owner { return owner.isEmpty ? "Shared with you" : "\(ownerFirst)'s bot" }
        return people.isEmpty ? role : nameList(["You"] + people.map { firstName($0.name) })
    }

    /// Its second line in the list: what it needs, what it does, or what it did last.
    public func line(_ thread: ThreadSummary?) -> BotLine {
        if thread?.status == .awaitingApproval {
            if owner != nil { return BotLine("Waiting for \(ownerFirst)") }
            guard let waiting = thread?.waiting, let by = waiting.by else { return BotLine("Needs your answer", .needsYou) }
            return BotLine("\(firstName(by)) \(lowered(waiting.text))", .needsYou)
        }
        if step == .connect { return BotLine("Needs GitHub", .needsYou) }
        if problem != nil, !isSetUp { return BotLine("Could not go on", .needsYou) }
        switch step {
        case .reading: return BotLine("Thinking", .working)
        case .trying: return BotLine("Trying it out", .working)
        case .name: return BotLine("Needs a name")
        case .look: return BotLine("Choosing a look")
        case .job: return BotLine("Needs a job")
        case .tried: return BotLine("Waiting for your yes")
        case .connect, .hello, .done: break
        }
        if thread?.status == .running { return BotLine("Working", .working) }
        if !on { return BotLine("Off") }
        if starts.contains(where: \.blind) { return BotLine("Cannot see what starts it", .needsYou) }
        if let keyWish { return BotLine(keyWish.keyId == nil ? "Needs a \(keyWish.name) key" : "Asks for your \(keyWish.name) key", .needsYou) }
        if proposed != nil { return BotLine("Wants to remember something", .needsYou) }
        if !last.isEmpty { return BotLine(last) }
        if owner != nil { return BotLine(role) }
        return BotLine(starts.lazy.compactMap(\.event).first.flatMap { Self.waits[$0] } ?? starts.first?.words ?? "Waiting for you")
    }

    private static let short = ["issue": "New issues", "pull-request": "Pull requests", "slack": "Slack", "webhook": "Another app"]
    private static let waits = ["issue": "Waiting for new issues", "pull-request": "Waiting for pull requests", "slack": "Waiting for a message", "webhook": "Waiting for a call"]

    /// nil for one this app cannot read: a newer Mac's.
    public init?(_ o: JSONValue) {
        guard let id = o["id"]?.stringValue, let projectId = o["projectId"]?.stringValue, let threadId = o["threadId"]?.stringValue,
              let setup = o["setup"], let step = setup["step"]?.stringValue.flatMap(BotStep.init) else { return nil }
        func text(_ field: String) -> String { o[field]?.stringValue ?? "" }
        func asks(_ field: String) -> Bool { o["asks"]?[field]?.boolValue ?? true }
        self.id = id
        self.projectId = projectId
        self.threadId = threadId
        self.step = step
        name = text("name")
        role = text("role")
        look = BotLook(shape: o["look"]?["shape"]?.stringValue ?? "bowls", hue: o["look"]?["hue"]?.int ?? 162)
        job = text("job")
        self.asks = BotAsks(code: asks("code"), issues: asks("issues"), people: asks("people"), keys: asks("keys"))
        on = o["on"]?.boolValue ?? true
        github = o["github"]?.boolValue ?? false
        keys = BotKey.all(o["keys"])
        keyWish = o["keyWish"].flatMap { w in
            w["host"]?.stringValue.map { KeyWish(name: w["name"]?.stringValue ?? "", host: $0, why: w["why"]?.stringValue ?? "", keyId: w["keyId"]?.stringValue) }
        }
        wishes = items(setup["wishes"]).compactMap { w in w["kind"]?.stringValue.map { BotWish($0, w["when"]?.stringValue ?? w["text"]?.stringValue) } }
        backlog = setup["backlog"]?.int ?? 0
        problem = setup["problem"]?.stringValue
        starts = items(o["starts"]).compactMap { s in
            s["id"]?.stringValue.map { BotStart(id: $0, event: s["event"]?["kind"]?.stringValue, words: s["words"]?.stringValue ?? "", nextRunAt: s["nextRunAt"]?.date, blind: s["problem"]?.stringValue != nil) }
        }
        memory = items(o["memory"]).compactMap { m in
            m["id"]?.stringValue.map {
                BotMemory(id: $0, text: m["text"]?.stringValue ?? "", who: m["who"]?.stringValue ?? "", at: m["at"]?.date ?? .distantPast, proposed: m["proposed"]?.boolValue ?? false, replaces: items(m["replaces"]).compactMap(\.stringValue))
            }
        }
        last = text("last")
        lastAt = o["lastAt"]?.date ?? .distantPast
        people = BotPerson.all(o["people"])
        if case .object? = o["owner"] { owner = o["owner"]?["name"]?.stringValue ?? "" } else { owner = nil }
    }

    /// `WatchBots`.
    public static func all(_ value: JSONValue?) -> [Bot] { items(value).compactMap(Bot.init) }
}

extension BotPerson {
    static func all(_ value: JSONValue?) -> [BotPerson] {
        items(value).compactMap { p in p["accountId"]?.stringValue.map { BotPerson(accountId: $0, name: p["name"]?.stringValue ?? "", can: p["can"]?.stringValue) } }
    }
}

public extension BotKey {
    /// `WatchVaultKeys`: the keys as they are named, never what they open with.
    static func all(_ value: JSONValue?) -> [BotKey] {
        items(value).compactMap { k in k["id"]?.stringValue.map { BotKey(id: $0, name: k["name"]?.stringValue ?? "", host: k["host"]?.stringValue ?? "") } }
    }
}

private func items(_ value: JSONValue?) -> [JSONValue] {
    if case let .array(all)? = value { return all }
    return []
}

private extension JSONValue {
    var int: Int? { numberValue.flatMap { Int(exactly: $0.rounded()) } }
    var date: Date? { numberValue.map { Date(timeIntervalSince1970: $0 / 1000) } }
    /// A number the agent wrote, perhaps as text.
    func number(_ field: String) -> Int? {
        let n = self[field]?.int ?? self[field]?.stringValue.flatMap { Int($0) }
        return n.flatMap { $0 > 0 ? $0 : nil }
    }
    /// Its words on one line; nil for none.
    func said(_ field: String) -> String? {
        let words = self[field]?.stringValue?.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return words?.isEmpty == false ? words : nil
    }
}

private func lowered(_ text: String) -> String { text.prefix(1).lowercased() + text.dropFirst() }
/// "You, Mina and Tom".
public func nameList(_ names: [String]) -> String {
    names.count < 2 ? names.joined() : "\(names.dropLast().joined(separator: ", ")) and \(names[names.count - 1])"
}
/// "Ada Lin" → "Ada".
public func firstName(_ name: String) -> String { name.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? "" }

private let names = [
    "Otto", "Milo", "Pip", "Iris", "Juno", "Luna", "Echo", "Remy", "Nico", "Wren", "Hugo", "Cleo",
    "Finn", "Maya", "Theo", "Ruby", "Arlo", "Nova", "Bruno", "Lila", "Ozzy", "Tess", "Rio", "Vera",
]
/// Three names, none of them taken.
public func botNames(taken: [String]) -> [String] {
    let used = Set(taken.map { $0.lowercased() })
    let free = names.filter { !used.contains($0.lowercased()) }
    return Array((free.isEmpty ? names : free).prefix(3))
}

/// What started a turn of a bot, in place of a message.
public struct BotCause: Codable, Equatable, Sendable {
    public let kind: String
    public let title: String
    public let number: Int?
    public let more: Int?
    public let threadId: String?
    public let botId: String?

    public init(kind: String, title: String = "", number: Int? = nil, more: Int? = nil, threadId: String? = nil, botId: String? = nil) {
        self.kind = kind
        self.title = title
        self.number = number
        self.more = more
        self.threadId = threadId
        self.botId = botId
    }

    init?(_ o: JSONValue?) {
        guard let o, let kind = o["kind"]?.stringValue else { return nil }
        self.init(kind: kind, title: o["title"]?.stringValue ?? "", number: o["number"]?.int, more: o["more"]?.int, threadId: o["threadId"]?.stringValue, botId: o["botId"]?.stringValue)
    }

    /// `from`: the bot it came from, by name.
    public func words(from: String?) -> String {
        let before = kind == "bot" ? "From \(from ?? "another bot"): " : kind == "work" ? "Finished: " : ""
        return before + (number.map { "#\($0) " } ?? "") + title + (more.map { " and \($0) more" } ?? "")
    }
}

/// One row of what it shows: an issue it sorted, a package it updated.
public struct BotItem: Equatable, Sendable {
    public let title: String
    public let kind: String
    public let number: Int?
    public let note: String?
    public let level: String?

    public var bad: Bool { kind == "bug" || kind == "problem" }
    /// What stands under it; "Bug" is said once.
    public var end: String { [level, note ?? (kind == "bug" ? "Bug" : nil)].compactMap { $0 }.joined(separator: " · ") }
}

private let own = "mcp__aftermath-bot__"
/// One of a bot's own tools, by its short name.
func botTool(_ name: String) -> String? { name.hasPrefix(own) ? String(name.dropFirst(own.count)) : nil }

extension ToolPart {
    /// Its list is shown as one, and its last word is for the bots' list.
    var isShownElsewhere: Bool { !isError && ["show_items", "say_done"].contains(botTool(name)) }

    /// One of a bot's own calls in plain words; nil for any other tool.
    var botWords: String? {
        guard let tool = botTool(name) else { return nil }
        func say(_ running: String, _ done: String, _ failed: String) -> String { output == nil ? running : isError ? failed : done }
        let issue = input.number("number").map { "#\($0)" } ?? "an issue"
        switch tool {
        case "plan_job": return say("Working out the job", "Worked out the job", "Could not work out the job")
        case "show_items": return say("Making a list", "Made a list", "Could not make a list")
        case "remember": return say("Asking to remember", "Asked to remember", "Could not ask to remember")
        case "say_done": return output == nil ? "Finishing" : "Finished"
        case "list_issues": return say("Reading the open issues", "Read the open issues", "Could not read the issues")
        case "list_pull_requests": return say("Reading the pull requests", "Read the pull requests", "Could not read the pull requests")
        case "read_issue", "read_pull_request": return say("Reading \(issue)", "Read \(issue)", "Could not read \(issue)")
        case "label_issue": return say("Labelling \(issue)", "Labelled \(issue)", "Did not label \(issue)")
        case "close_issue": return say("Closing \(issue)", "Closed \(issue)", "Did not close \(issue)")
        case "comment_on_issue": return say("Writing on \(issue)", "Wrote on \(issue)", "Did not write on \(issue)")
        case "answer_in_slack": return say("Answering in Slack", "Answered in Slack", "Did not answer in Slack")
        case "start_work": return say("Opening a thread", "Opened a thread", "Did not open a thread")
        case "hand_over": return say("Handing over", "Handed over", "Could not hand over")
        case "need_key": return say("Asking for a key", "Asked for a key", "Could not ask for a key")
        case "use_key":
            let key = input.said("key") ?? "a key"
            return input["method"]?.stringValue == "GET"
                ? say("Looking in \(key)", "Looked in \(key)", "Could not look in \(key)")
                : say("Changing something in \(key)", "Changed something in \(key)", "Changed nothing in \(key)")
        default: return "Used one of its own tools"
        }
    }
}

/// Where a turn stands in the bot's set-up, for what follows it.
public struct BotPlace: Equatable, Sendable {
    /// The owner and the bot talk its job over.
    public let talk: Bool
    /// The job was settled here, last.
    public let settled: Bool
    /// The last thing before the owner's yes: the job settled, or tried out.
    public let ready: Bool
    public let last: Bool
}

public extension Bot {
    /// Whether something stands under a turn while it is set up, or stays of it afterwards.
    func follows(_ turn: TurnView, _ place: BotPlace) -> Bool {
        guard owner == nil, turn.state != .running else { return false }
        if place.settled, !job.isEmpty { return true }
        if place.ready, isSetUp { return true }
        guard place.last else { return false }
        return step == .connect || step == .tried || problem != nil && (step == .reading || step == .trying) || step == .trying && turn.cause?.kind != "try"
    }
}

/// What a bot gave to another one.
public struct BotGift: Equatable, Sendable {
    public let to: String
    public let title: String
}

public extension TurnView {
    private func did(_ tool: String) -> [ToolPart] { parts.compactMap(\.tool).filter { botTool($0.name) == tool && $0.output != nil && !$0.isError } }

    /// The list a turn shows: its last.
    var botItems: [BotItem] {
        guard var rows = did("show_items").last?.input["items"] else { return [] }
        if let text = rows.stringValue { rows = JSONValue.decodeData(Data(text.utf8)) ?? .null }
        return items(rows).prefix(20).compactMap { r in
            r.said("title").map { BotItem(title: String($0.prefix(200)), kind: r["kind"]?.stringValue ?? "other", number: r.number("number"), note: r.said("note").map { String($0.prefix(60)) }, level: r.said("level").map { String($0.prefix(20)) }) }
        }
    }

    /// The keys it has used, by name, each once.
    var keysUsed: [String] { unique(did("use_key").compactMap { $0.input.said("key") }) }
    var handed: [BotGift] { did("hand_over").map { BotGift(to: $0.input.said("to") ?? "another bot", title: $0.input.said("title") ?? "") } }

    /// The job was settled in it.
    fileprivate var settles: Bool { !did("plan_job").isEmpty }
}

public extension [TurnView] {
    func botPlaces(setUp: Bool, stands: Bool = false) -> [BotPlace] {
        // The message that settled it was taken back: a job that waits for the owner is shown at the end.
        let plan = lastIndex(where: \.settles) ?? (stands ? count - 1 : -1)
        let ready = plan < 0 ? -1 : Swift.max(plan, lastIndex { $0.cause?.kind == "try" } ?? -1)
        return indices.map { BotPlace(talk: self[$0].cause == nil && ($0 <= plan || !setUp), settled: $0 == plan, ready: $0 == ready, last: $0 == count - 1) }
    }

    /// An issue's title, from what the conversation has shown or read of it.
    func issueTitle(_ number: Int) -> String? {
        for turn in reversed() {
            if let cause = turn.cause, cause.number == number { return cause.title }
            if let item = turn.botItems.first(where: { $0.number == number }) { return item.title }
            for tool in turn.parts.compactMap(\.tool) where botTool(tool.name) != nil {
                let start = "#\(number) "
                guard let line = tool.output?.split(separator: "\n").first(where: { $0.hasPrefix(start) }) else { continue }
                return line.dropFirst(start.count).replacingOccurrences(of: #" \([^)]*, by [^)]*\)$"#, with: "", options: .regularExpression)
            }
        }
        return nil
    }
}

/// What a bot asks before one of its own tools runs.
public struct BotQuestion: Equatable, Sendable {
    public var title: String
    public var line: String?
    public var yes: String
    /// With a key: its name, and the request as it is. The bot's own words are never all there is to go by.
    public var key: String?
    public var request: String?
    public var body: String?
    public var number: Int?
    /// For someone who waits for the owner: "Closing an issue".
    public var needs: String

    /// "Mina wants to close #483".
    public func by(_ person: String) -> String { "\(firstName(person)) wants to \(lowered(title.hasSuffix("?") ? String(title.dropLast()) : title))" }
}

public extension ApprovalPart {
    var botQuestion: BotQuestion? {
        let n = input.number("number")
        let issue = n.map { "#\($0)" } ?? "an issue"
        let about = input.said("title") ?? "this"
        switch botTool(toolName) {
        case "label_issue": return BotQuestion(title: "Label \(issue)?", line: input.said("labels"), yes: "Label it", number: n, needs: "Labelling an issue")
        case "close_issue": return BotQuestion(title: "Close \(issue)?", line: input.number("repeat_of").map { "Repeat of #\($0)" }, yes: "Close it", number: n, needs: "Closing an issue")
        case "comment_on_issue": return BotQuestion(title: "Write on \(issue)?", line: input["text"]?.stringValue, yes: "Send it", number: n, needs: "Writing on an issue")
        case "answer_in_slack": return BotQuestion(title: "Send this answer in Slack?", line: input["text"]?.stringValue, yes: "Send it", needs: "Answering in Slack")
        case "start_work": return BotQuestion(title: "Start on “\(about)”?", line: "In its own copy of the project. You merge it.", yes: "Start it", needs: "Starting work")
        case "hand_over": return BotQuestion(title: "Give “\(about)” to \(input.said("to") ?? "another bot")?", yes: "Hand it over", needs: "Giving work to another bot")
        case "use_key":
            let key = input.said("key") ?? "a key"
            // What cannot be read counts as a change.
            let method = input["method"]?.stringValue.flatMap { ["GET", "POST", "PUT", "PATCH", "DELETE"].contains($0) ? $0 : nil }
            let reads = method == "GET"
            let said = input.said("what").map { String($0.replacingOccurrences(of: #"[? ]+$"#, with: "", options: .regularExpression).prefix(200)) }
            let sent = ["body", "headers", "auth"].compactMap { input[$0]?.stringValue }.joined(separator: "\n\n")
            return BotQuestion(
                title: said.flatMap { $0.isEmpty ? nil : "\($0)?" } ?? (reads ? "Look something up with your \(key) key?" : "Change something with your \(key) key?"),
                yes: reads ? "Allow" : input.said("yes").map { String($0.prefix(20)) } ?? "Allow",
                key: key,
                request: "\(method ?? "?") \(input["path"]?.stringValue ?? "")",
                body: sent.isEmpty ? nil : sent,
                needs: reads ? "Looking there" : "Changing something there"
            )
        default: return nil
        }
    }
}

public struct BotUsage: Equatable, Sendable {
    public let runs: Int
    /// This month's days so far: runs of each.
    public let days: [Int]
    /// The days of the month.
    public let length: Int
    /// Empty places before the 1st, Monday first.
    public let before: Int
    public let month: String

    /// `ReadBotUsage`: a row a day, the last of them today.
    public init(_ value: JSONValue?, now: Date = Date()) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let format = DateFormatter()
        format.calendar = calendar
        format.timeZone = calendar.timeZone
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd"
        let rows = items(value)
        let today = rows.last?["day"]?.stringValue.flatMap(format.date) ?? now
        let start = calendar.date(from: calendar.dateComponents([.year, .month], from: today))!
        let ran = Dictionary(rows.compactMap { r in r["day"]?.stringValue.map { ($0, r["runs"]?.int ?? 0) } }, uniquingKeysWith: +)
        days = (0 ..< calendar.component(.day, from: today)).map { ran[format.string(from: calendar.date(byAdding: .day, value: $0, to: start)!)] ?? 0 }
        runs = days.reduce(0, +)
        length = calendar.range(of: .day, in: .month, for: start)!.count
        before = (calendar.component(.weekday, from: start) + 5) % 7
        format.dateFormat = "LLLL"
        month = format.string(from: start)
    }

    /// 0 for none, else 1 to 4 against the busiest day.
    public func level(_ day: Int) -> Int {
        guard days.indices.contains(day), days[day] > 0, let most = days.max() else { return 0 }
        return (days[day] * 4 + most - 1) / most
    }
}

// MARK: calls

/// One call about a bot. Each answers with it as it is now; the list follows by itself.
public enum BotCall: Equatable, Sendable {
    case wishes([BotWish])
    case name(String)
    case look(BotLook, keep: Bool)
    case checkGithub
    /// Empty: it only tries again.
    case tell(String)
    /// It shows what it would do, and changes nothing.
    case tryOut
    case start
    case backlog(sort: Bool)
    case fix(Int)
    case rename(String)
    case job(String)
    case asks(BotAsks)
    case on(Bool)
    case delete
    case github(Bool)
    case addTime(String)
    case removeStart(String)
    case remember(String)
    case forget(String)
    case answerMemory(String, keep: Bool)
    case person(String, can: String?)
    case key(String, on: Bool)
    case dropWish
    /// The Mac keeps it locked; it never comes back here.
    case addKey(KeyWish, secret: String)
    case people
    case usage

    public func request(_ botId: String, timezone: String = TimeZone.current.identifier) -> (tag: String, payload: JSONValue) {
        func ask(_ tag: String, _ more: [String: JSONValue] = [:]) -> (String, JSONValue) { (tag, .object(more.merging(["botId": .string(botId)]) { a, _ in a })) }
        func text(_ words: String) -> JSONValue { .string(words.trimmingCharacters(in: .whitespacesAndNewlines)) }
        switch self {
        case let .wishes(all): return ask("SetBotWishes", ["wishes": .array(all.map(\.json))])
        case let .name(name): return ask("NameBot", ["name": text(name)])
        case let .look(look, keep): return ask("SetBotLook", ["look": .object(["shape": .string(look.shape), "hue": .number(Double(look.hue))]), "keep": .bool(keep)])
        case .checkGithub: return ask("CheckBotGithub")
        case let .tell(words): return ask("TellBot", ["text": text(words)])
        case .tryOut: return ask("TryBot")
        case .start: return ask("StartBot")
        case let .backlog(sort): return ask("AnswerBotBacklog", ["sort": .bool(sort)])
        case let .fix(number): return ask("StartBotWork", ["number": .number(Double(number))])
        case let .rename(name): return ask("UpdateBot", ["name": text(name)])
        case let .job(job): return ask("UpdateBot", ["job": text(job)])
        case let .asks(asks): return ask("UpdateBot", ["asks": asks.json])
        case let .on(on): return ask("UpdateBot", ["on": .bool(on)])
        case .delete: return ask("DeleteBot")
        case let .github(on): return ask("UpdateBot", ["github": .bool(on)])
        case let .addTime(words): return ask("AddBotStart", ["timezone": .string(timezone), "start": .object(["text": text(words)])])
        case let .removeStart(id): return ask("RemoveBotStart", ["startId": .string(id)])
        case let .remember(words): return ask("AddBotMemory", ["text": text(words)])
        case let .forget(id): return ask("RemoveBotMemory", ["memoryId": .string(id)])
        case let .answerMemory(id, keep): return ask("AnswerBotMemory", ["memoryId": .string(id), "keep": .bool(keep)])
        case let .person(id, can): return ask("SetBotPerson", ["accountId": .string(id), "can": can.map { .string($0) } ?? .null])
        case let .key(id, on): return ask("SetBotKey", ["keyId": .string(id), "on": .bool(on)])
        case .dropWish: return ask("DropBotKeyWish")
        case let .addKey(wish, secret): return ask("AddVaultKey", ["name": .string(wish.name), "host": .string(wish.host), "secret": text(secret)])
        case .people: return ask("ListBotPeople")
        case .usage: return ask("ReadBotUsage", ["timezone": .string(timezone)])
        }
    }
}

public extension RpcClient {
    @discardableResult
    func bot(_ id: String, _ what: BotCall) async throws -> JSONValue? {
        let (tag, payload) = what.request(id)
        do { return try await call(tag, payload) } catch { throw plain(error) }
    }

    func botPeople(_ id: String) async throws -> [BotPerson] { BotPerson.all(try await bot(id, .people)) }
    func botUsage(_ id: String) async throws -> BotUsage { BotUsage(try await bot(id, .usage)) }

    /// Makes one from its job; its conversation, where the rest is worked out.
    func createBot(projectId: String, choice: ChatChoice) async throws -> String {
        var o: [String: JSONValue] = [
            "projectId": .string(projectId), "agent": .string(choice.agent), "model": .string(choice.model), "timezone": .string(TimeZone.current.identifier),
        ]
        if let account = choice.accountId { o["accountId"] = .string(account) }
        do {
            guard let threadId = try await call("CreateBot", .object(o))?["threadId"]?.stringValue else { throw RpcFailure.badResponse("no thread id") }
            return threadId
        } catch { throw plain(error) }
    }

    private nonisolated func plain(_ error: Error) -> Error {
        guard case let .fail(tag, value)? = error as? RpcFailure, tag == "BotFailed", value["message"]?.stringValue?.hasPrefix("The computer refused") == true else { return error }
        return RpcFailure.fail(tag: tag, error: .object(["message": .string("It did not work. Try again.")]))
    }
}
