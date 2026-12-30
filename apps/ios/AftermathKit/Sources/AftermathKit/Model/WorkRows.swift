import Foundation

// All the work of a turn as its one line and the box under it, by the rules of the web's `work.ts`.

/// One kind of work, however often the agent went back to it.
public struct WorkRow: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable { case read, edit, search, command, checks, web, server, other, subagent, thought, said, decided }

    /// What stands at a row's far end.
    public struct End: Equatable, Sendable {
        public var text: String
        /// The checks did not pass.
        public var bad = false
        /// Lines an edit added; `text` then says those it removed.
        public var added = 0

        public init(_ text: String, bad: Bool = false, added: Int = 0) {
            self.text = text
            self.bad = bad
            self.added = added
        }
    }

    public let id: String
    public let kind: Kind
    public internal(set) var steps: [TurnStep]
    /// It runs now.
    public let live: Bool

    public var calls: [ToolPart] { steps.compactMap(\.tool) }
}

/// One task of the agent's own list.
public struct AgentTask: Equatable, Sendable {
    public var id: String?
    public var text: String
    /// What it says while it runs ("Adding the tax line").
    public var now: String
    public var status: String

    public var done: Bool { status == "completed" }
    public var running: Bool { status == "in_progress" }
}

private let taskCalls: Set<String> = ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList"]

public extension [TurnStep] {
    /// A row for each kind of work, in the order each first came; what runs now is last.
    func rows(running: Bool) -> [WorkRow] {
        var done: [WorkRow] = []
        var live: [WorkRow] = []
        for step in self {
            let kind: WorkRow.Kind
            let group: String
            var now = false
            switch step.kind {
            case .thought: kind = .thought; group = "thought"
            case .text: kind = .said; group = "said"
            case let .approval(a): kind = .decided; group = "decided:\(a.requestId)"
            case let .subagent(call, _): kind = .subagent; group = "subagent:\(call.toolCallId)"
            case let .tool(call):
                if taskCalls.contains(call.name) { continue }
                kind = call.workKind
                now = running && call.output == nil
                switch kind {
                case .other: group = call.toolCallId
                case .server: group = "server:\(call.server)"
                default: group = "\(kind)"
                }
            }
            let id = now ? "live:\(group)" : group
            func add(to rows: inout [WorkRow]) {
                if let i = rows.firstIndex(where: { $0.id == id }) { rows[i].steps.append(step) } else { rows.append(WorkRow(id: id, kind: kind, steps: [step], live: now)) }
            }
            if now { add(to: &live) } else { add(to: &done) }
        }
        return done + live
    }
}

public extension [AgentTask] {
    /// "3 of 4": the task it is on, else how many are done.
    var place: String { "\(filter(\.done).count + (contains(where: \.running) ? 1 : 0)) of \(count)" }
}

public extension TurnView {
    /// The agent's own task list in this turn; empty while it wrote none.
    var tasks: [AgentTask] {
        var list: [AgentTask] = []
        var made = 0
        func said(_ value: JSONValue?) -> String? {
            guard let text = value?.stringValue, !text.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
            return text
        }
        for part in parts {
            guard case let .tool(call) = part, call.parent == nil, !call.isError else { continue }
            switch call.name {
            case "TodoWrite":
                guard case let .array(todos)? = call.input["todos"] else { continue }
                list = todos.compactMap { todo in
                    guard let text = said(todo["content"]) else { return nil }
                    return AgentTask(id: nil, text: text, now: said(todo["activeForm"]) ?? text, status: todo["status"]?.stringValue ?? "pending")
                }
            case "TaskCreate":
                guard let text = said(call.input["subject"]) else { continue }
                made += 1
                let id = call.output.flatMap { matches(#"Task #([\w-]+)"#, in: $0).first } ?? "\(made)"
                list.append(AgentTask(id: id, text: text, now: said(call.input["activeForm"]) ?? text, status: "pending"))
            case "TaskUpdate":
                let id = call.input["taskId"]?.stringValue ?? call.input["taskId"]?.numberValue.map { "\(Int($0))" }
                guard let id, let i = list.firstIndex(where: { $0.id == id }) else { continue }
                let status = call.input["status"]?.stringValue
                if status == "deleted" {
                    list.remove(at: i)
                    continue
                }
                let before = list[i]
                let text = said(call.input["subject"]) ?? before.text
                list[i].text = text
                list[i].now = said(call.input["activeForm"]) ?? (before.now == before.text ? text : before.now)
                if let status { list[i].status = status }
            default: continue
            }
        }
        return list
    }

    /// What the turn does now, in plain words.
    var now: String {
        if !pendingApprovals.isEmpty { return "Waiting for you" }
        if let task = tasks.last(where: \.running) { return task.now }
        if case .text? = parts.last { return "Writing" }
        let calls = parts.compactMap { part -> ToolPart? in if case let .tool(t) = part { t } else { nil } }
        let at = calls.last { $0.output == nil && !taskCalls.contains($0.name) }
        if let at {
            if at.name == "Agent" || at.name == "Task" { return "Working with a helper" }
            if at.name == "Bash" || at.workKind == .other || at.workKind == .server { return at.plain }
        }
        // Its checks did not pass, and it has run nothing since.
        if let run = calls.last(where: { $0.name == "Bash" }), run.output != nil, run.workKind == .checks, run.checked.bad { return "Fixing what the checks found" }
        return at?.plain ?? "Thinking"
    }
}

public extension WorkRow {
    var label: String {
        let n = steps.count
        switch kind {
        case .thought: return n == 1 ? "Thought about it" : "Thought about it \(n) times"
        case .said: return n == 1 ? "Said one more thing" : "Said \(n) more things"
        case .decided:
            guard case let .approval(a)? = steps.last?.kind else { return "" }
            return a.decision?.hasPrefix("approve") == true ? "You allowed it" : "You didn't allow it"
        default: break
        }
        guard var last = calls.last else { return "" }
        if n == 1 || kind == .checks || kind == .other || kind == .subagent { return last.plain }
        let files = Set(calls.compactMap { $0.input["file_path"]?.stringValue ?? $0.input["notebook_path"]?.stringValue }).count
        switch kind {
        case .read, .edit:
            if files == 1 {
                last.isError = false
                return last.plain
            }
            let verb = kind == .read ? (live ? "Reading" : "Read") : (live ? "Editing" : "Edited")
            return "\(verb) \(max(files, 1)) files"
        case .search: return live ? "Searching the files" : "Searched the files \(n) times"
        case .command: return "\(live ? "Running" : "Ran") \(n) commands"
        case .server: return "\(live ? "Using" : "Used") \(last.server) \(n) times"
        default:
            let pages = Set(calls.filter { $0.name == "WebFetch" }.compactMap { $0.input["url"]?.stringValue }).count
            let read = pages == 1 ? "1 page" : "\(pages) pages"
            if !calls.contains(where: { $0.name == "WebSearch" }) { return "\(live ? "Reading" : "Read") \(read)" }
            return (live ? "Searching the web" : "Searched the web") + (pages == 0 ? "" : ", read \(read)")
        }
    }

    /// `over`: the turn ended, so how long it took is worth a look.
    func end(over: Bool) -> End? {
        let calls = self.calls
        guard !live, let last = calls.last else { return nil }
        if kind != .subagent || over, calls.contains(where: { $0.output == nil }) { return End("Stopped") }
        if kind == .checks {
            // The newest run counts: what failed before it was fixed.
            let c = last.checked
            if c.bad { return End(c.failed.map { "\($0) did not pass" } ?? "Did not pass", bad: true) }
            if let passed = c.passed { return End("\(passed) passed") }
        }
        let diffs = calls.compactMap(\.changedLines)
        if !diffs.isEmpty {
            let gone = diffs.reduce(0) { $0 + $1.removed }
            return End(gone == 0 ? "" : "−\(gone)", added: diffs.reduce(0) { $0 + $1.added })
        }
        let failed = calls.filter(\.isError).count
        if failed > 0, calls.count > 1 || kind == .command { return End(calls.count == 1 ? "Did not work" : "\(failed) did not work") }
        guard over else { return nil }
        // Without what went on between them; calls that ran side by side count once.
        var spent: TimeInterval = 0
        var until = Date.distantPast
        for call in calls {
            guard let from = call.startedAt, let to = call.endedAt else { continue }
            spent += max(0, to.timeIntervalSince(max(from, until)))
            until = max(until, to)
        }
        return spent < 1 ? nil : End(shortDuration(spent))
    }
}

// MARK: one call

public extension ToolPart {
    /// One call in plain words: never a raw command or a tool's own name.
    var plain: String {
        if let botWords { return botWords }
        let going = output == nil
        func about(_ now: String, _ done: String, _ verb: String, _ what: String) -> String {
            going ? "\(now) \(what)" : isError ? "Could not \(verb) \(what)" : "\(done) \(what)"
        }
        let path = input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue ?? input["path"]?.stringValue
        let file = path.flatMap { $0.split(separator: "/").last.map(String.init) } ?? "a file"
        switch name {
        case "Bash": return commandWords(going: going)
        case "Read", "NotebookRead": return about("Reading", "Read", "read", file)
        case "Edit", "MultiEdit", "NotebookEdit": return about("Editing", "Edited", "edit", file)
        case "Write": return about("Writing", "Wrote", "write", file)
        case "Grep", "Glob":
            return going ? "Searching the files" : about("", "Searched for", "search for", input["pattern"]?.stringValue.map { "“\($0.prefix(60))”" } ?? "the files")
        case "WebSearch": return going ? "Searching the web" : isError ? "Could not search the web" : "Searched the web"
        case "WebFetch":
            let host = input["url"]?.stringValue.flatMap { URL(string: $0)?.host() }.map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 }
            return about("Reading", "Read", "read", host ?? "a page")
        case "Agent", "Task": return input["description"]?.stringValue ?? "A helper"
        case "Skill": return about("Using", "Used", "use", input["skill"]?.stringValue.map { "the \($0) skill" } ?? "a skill")
        case "mcp__aftermath-consult__peer_list": return going ? "Checking other threads" : "Checked other threads"
        case "mcp__aftermath-consult__peer_ask": return about("Asking", "Asked", "ask", "another thread")
        case "mcp__aftermath-consult__agent_consult":
            return about("Asking", "Asked", "ask", input["agent"]?.stringValue.flatMap { $0 == "other" || $0.isEmpty ? nil : $0 } ?? "another agent")
        default:
            guard name.hasPrefix("mcp__") else { return about("Using", "Used", "use", sentence(name)) }
            return "\(server): \(name.components(separatedBy: "__").dropFirst(2).joined(separator: " ").replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression))"
        }
    }

    /// The command as it was typed, for a call that ran one.
    var command: String? { name == "Bash" ? input["command"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) : nil }
}

extension ToolPart {
    /// The connected server a call went to ("Linear").
    var server: String {
        let words = name.components(separatedBy: "__")
        guard words.count > 1 else { return "" }
        return sentence(words[1].hasPrefix("aftermath-") ? String(words[1].dropFirst(10)) : words[1])
    }

    var workKind: WorkRow.Kind {
        switch name {
        case "Bash": return isCheck(command ?? "") ? .checks : .command
        case "Read", "NotebookRead": return .read
        case "Edit", "MultiEdit", "NotebookEdit", "Write": return .edit
        case "Grep", "Glob": return .search
        case "WebSearch", "WebFetch": return .web
        default: return name.hasPrefix("mcp__") && !name.hasPrefix("mcp__aftermath-consult__") && botTool(name) == nil ? .server : .other
        }
    }

    var checked: (passed: Int?, failed: Int?, bad: Bool) {
        // The last count is the total: a runner prints files first, then tests.
        let passed = matches(#"(?i)\b(\d+) (?:passed|passing)\b"#, in: output ?? "").last.flatMap { Int($0) }
        let failed = matches(#"(?i)\b([1-9]\d*) (?:failed|failing|errors?)\b"#, in: output ?? "").last.flatMap { Int($0) }
        return (passed, failed, isError || failed != nil)
    }

    private func commandWords(going: Bool) -> String {
        let text = plainCommand(command ?? "")
        if var said = input["description"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !said.isEmpty, plainCommand(said) != text {
            if said.hasSuffix(".") { said.removeLast() }
            let first = said.prefix { $0 != " " }
            guard let (now, done) = verbs[first.lowercased()] else { return said }
            return (going ? now : done) + said.dropFirst(first.count)
        }
        if isCheck(text) { return going ? "Running the checks" : "Ran the checks" }
        if text.contains("git commit") { return going ? "Committing" : "Committed the changes" }
        if text.hasPrefix("git push") { return going ? "Pushing" : "Pushed the branch" }
        if has(#"^(?:pnpm|npm|yarn|bun|pip3?|brew|cargo|vp)\s+(?:install|add|i|ci)\b"#, text) { return going ? "Installing packages" : "Installed packages" }
        if has("^\(runner)build\\b", text) { return going ? "Building" : "Built the project" }
        if has(#"^(?:ls|cat|head|tail|find|grep|rg|sed -n|wc|tree|pwd|stat|file|du|which)\b"#, text) { return going ? "Looking through the files" : "Looked through the files" }
        return going ? "Running a command" : "Ran a command"
    }

    /// Lines an edit added and removed; nil when the call does not carry them.
    var changedLines: (added: Int, removed: Int)? {
        guard !isError else { return nil }
        func lines(_ value: JSONValue?) -> [Substring]? { value?.stringValue.map { $0.isEmpty ? [] : $0.split(separator: "\n", omittingEmptySubsequences: false) } }
        let edits: [JSONValue]
        switch name {
        case "Edit": edits = [input]
        case "MultiEdit": if case let .array(list)? = input["edits"] { edits = list } else { return nil }
        case "Write":
            guard var written = lines(input["content"]) else { return nil }
            if written.last == "" { written.removeLast() }
            return (written.count, 0)
        default: return nil
        }
        var added = 0
        var removed = 0
        for edit in edits {
            guard let a = lines(edit["old_string"]), let b = lines(edit["new_string"]) else { continue }
            var from = 0
            while from < a.count, from < b.count, a[from] == b[from] { from += 1 }
            var same = 0
            while same < a.count - from, same < b.count - from, a[a.count - 1 - same] == b[b.count - 1 - same] { same += 1 }
            added += b.count - from - same
            removed += a.count - from - same
        }
        return added + removed > 0 ? (added, removed) : nil
    }
}

private func sentence(_ words: String) -> String {
    let text = words.replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    return text.prefix(1).uppercased() + text.dropFirst()
}

private func has(_ pattern: String, _ text: String) -> Bool { text.range(of: pattern, options: .regularExpression) != nil }

/// The first group of every match.
private func matches(_ pattern: String, in text: String) -> [String] {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
    return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { Range($0.range(at: 1), in: text).map { String(text[$0]) } }
}

/// The command itself, without a shell around it, a `cd` or variables before it.
func plainCommand(_ command: String) -> String {
    var text = command.trimmingCharacters(in: .whitespacesAndNewlines)
    if has(#"^(?:/\S+/)?(?:ba|z)?sh\s+-l?c\s+(['"])[\s\S]*\1$"#, text), let quote = text.firstIndex(where: { $0 == "'" || $0 == "\"" }) {
        text = String(text[text.index(after: quote)...].dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let before = #"^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*|(?:export\s+)?[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:&&|;)?\s*)"#
    while let range = text.range(of: before, options: .regularExpression), !range.isEmpty { text.removeSubrange(range) }
    return text
}

private let runner = #"(?:(?:pnpm|npm|yarn|bun|npx|vp|deno|uv|poetry|make|just|cargo|go|swift|dotnet|mix|gradle|\./gradlew|mvn|bundle exec)\s+)(?:(?:run|exec|dlx|-\S+)\s+)*"#
private let checks = "^(?:\(runner)" + #"(?:test|tests|check|lint|typecheck|vitest|jest|tsc|eslint|clippy|vet|pytest|rspec)\b|(?:vitest|jest|pytest|tsc|eslint|rspec|ruff|mypy|playwright test)\b|(?:npx|pnpm|bunx)\s+playwright\s+test\b)"#

func isCheck(_ command: String) -> Bool {
    plainCommand(command)
        .replacingOccurrences(of: "&&", with: "\n")
        .split(whereSeparator: { $0 == "\n" || $0 == ";" })
        .contains { has(checks, $0.trimmingCharacters(in: .whitespaces)) }
}

/// What an agent's description opens with, as it goes on and once it is over.
private let verbs: [String: (now: String, done: String)] = {
    let words = """
    add Adding Added|apply Applying Applied|build Building Built|check Checking Checked|clean Cleaning Cleaned|commit Committing Committed|compare Comparing Compared
    |copy Copying Copied|count Counting Counted|create Creating Created|delete Deleting Deleted|download Downloading Downloaded|fetch Fetching Fetched|find Finding Found
    |fix Fixing Fixed|format Formatting Formatted|generate Generating Generated|get Getting Got|inspect Inspecting Inspected|install Installing Installed|kill Stopping Stopped
    |launch Launching Launched|list Listing Listed|look Looking Looked|move Moving Moved|open Opening Opened|print Printing Printed|push Pushing Pushed|read Reading Read
    |remove Removing Removed|rename Renaming Renamed|restart Restarting Restarted|run Running Ran|search Searching Searched|show Showing Showed|start Starting Started
    |stop Stopping Stopped|test Testing Tested|typecheck Typechecking Typechecked|update Updating Updated|view Viewing Viewed|wait Waiting Waited|write Writing Wrote
    """
    var out: [String: (now: String, done: String)] = [:]
    for entry in words.split(separator: "|") {
        let forms = entry.split(whereSeparator: \.isWhitespace).map(String.init)
        if forms.count == 3 { out[forms[0]] = (forms[1], forms[2]) }
    }
    return out
}()
