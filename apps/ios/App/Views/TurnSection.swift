import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// One turn: the owner's bubble, the agent's words, and between them the work, folded into one line
/// that opens to its steps.
struct TurnSection: View, Equatable {
    let turn: AftermathKit.TurnView
    /// The thread's last turn: how it ended, and what to do about it, show only there.
    var last = false
    /// The queue waits after a stop: its line says "Stopped", so the turn doesn't say it again.
    var queueStopped = false
    var agentName = "Claude"

    var body: some View {
        let running = turn.state == .running
        let blocks = turn.blocks
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            if !turn.userText.isEmpty || !turn.userAttachments.isEmpty { UserBubble(turn: turn) }
            ForEach(blocks) { block in
                switch block {
                case let .text(_, text):
                    MarkdownView(text: text, prose: true, streaming: running && block.id == blocks.last?.id)
                case let .steps(_, steps):
                    WorkFold(steps: steps, worked: turn.worked, live: running && block.id == blocks.last?.id)
                case let .approval(_, approval):
                    ApprovalCard(approval: approval)
                case let .notice(_, text):
                    Text(text).messageFont(.meta).foregroundStyle(Theme.textTertiary).frame(maxWidth: .infinity).multilineTextAlignment(.center)
                }
            }
            // A card that waits says so itself; one deeper in a step does not show.
            let waitsInCard = blocks.contains { if case let .approval(_, a) = $0 { a.decision == nil } else { false } }
            if !(running && waitsInCard) { ending }
            if !running, let answer = lastText { TurnFoot(turn: turn, text: answer, last: last) }
        }
        .environment(\.turnRunning, running)
    }

    @ViewBuilder private var ending: some View {
        switch turn.state {
        case .running:
            LiveLine(turn: turn)
        case .failed:
            if last { FailedCard(turn: turn, agentName: agentName) } else { endLine(.failed, turn.error ?? "The turn failed") }
        case .interrupted:
            if !(last && queueStopped) { endLine(.queued, interruptedText) }
        case .completed:
            EmptyView()
        }
    }

    private func endLine(_ state: WorkState, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
            StateShape(state, size: Theme.Size.pillShape)
            Text(text)
        }
        .messageFont(.worked)
        .foregroundStyle(Theme.textTertiary)
        .accessibilityElement(children: .combine)
    }

    /// The agent's last words in this turn, for Copy and Share.
    private var lastText: String? {
        for part in turn.parts.reversed() {
            if case let .text(_, text, nil) = part, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
        }
        return nil
    }

    private var interruptedText: String {
        switch turn.interruptedBy {
        case "app-restart": return "Stopped when Aftermath restarted"
        case "watchdog-idle", "watchdog-total": return "Stopped, the turn ran too long"
        default:
            if let actor = turn.interruptActor { return "Stopped by \(actor.name)" }
            return "Stopped"
        }
    }
}

/// What runs now, and for how long; a star when it waits for the owner.
private struct LiveLine: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        let waits = !turn.pendingApprovals.isEmpty
        HStack(spacing: Theme.Space.s3) {
            StateShape(waits ? .needsYou : .working)
            Text(words)
                .foregroundStyle(Theme.text)
                .lineLimit(1)
            if !waits, let start = since {
                TimelineView(.periodic(from: start, by: 1)) { context in
                    Text(shortDuration(context.date.timeIntervalSince(start)))
                        .monospacedDigit()
                        .foregroundStyle(Theme.textTertiary)
                }
                .messageFont(.meta)
            }
        }
        .messageFont(.step, weight: .medium)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("turn-activity")
    }

    private var now: ToolPart? {
        guard case let .tool(t)? = turn.parts.last(where: { if case let .tool(t) = $0 { t.output == nil && t.parent == nil } else { false } }) else { return nil }
        return t
    }

    private var since: Date? { now?.startedAt ?? turn.startedAt }

    private var words: String {
        if turn.pendingApprovals.isEmpty, let now { return ToolWords.now(now) }
        return (turn.activity ?? "Working").replacingOccurrences(of: "…", with: "")
    }
}

/// The footer/ending row of a turn, used directly by virtualized transcript cells as well as `TurnSection`.
struct TurnEndingView: View {
    let turn: AftermathKit.TurnView
    let last: Bool
    let queueStopped: Bool
    let agentName: String
    let answerText: String?

    var body: some View {
        let running = turn.state == .running
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            ending
            if !running, let answer = answerText { TurnFoot(turn: turn, text: answer, last: last) }
        }
        .environment(\.turnRunning, running)
    }

    @ViewBuilder private var ending: some View {
        switch turn.state {
        case .running:
            LiveLine(turn: turn)
        case .failed:
            if last { FailedCard(turn: turn, agentName: agentName) } else { endLine(.failed, turn.error ?? "The turn failed") }
        case .interrupted:
            if !(last && queueStopped) { endLine(.queued, interruptedText) }
        case .completed:
            EmptyView()
        }
    }

    private func endLine(_ state: WorkState, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
            StateShape(state, size: Theme.Size.pillShape)
            Text(text)
        }
        .messageFont(.worked)
        .foregroundStyle(Theme.textTertiary)
        .accessibilityElement(children: .combine)
    }

    private var interruptedText: String {
        switch turn.interruptedBy {
        case "app-restart": return "Stopped when Aftermath restarted"
        case "watchdog-idle", "watchdog-total": return "Stopped, the turn ran too long"
        default:
            if let actor = turn.interruptActor { return "Stopped by \(actor.name)" }
            return "Stopped"
        }
    }
}

/// The work of a turn. Ended: "Worked for 1m 12s ›". Running: its last steps, the rest folded.
struct WorkFold: View {
    let steps: [TurnStep]
    let worked: TimeInterval?
    let live: Bool
    var externalOpen: Binding<Bool>? = nil
    @State private var localOpen = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// While it runs, this many steps stay in view.
    private static let shown = 3

    private var open: Bool { externalOpen?.wrappedValue ?? localOpen }

    private func toggleOpen() {
        if let externalOpen {
            externalOpen.wrappedValue.toggle()
        } else {
            localOpen.toggle()
        }
    }

    var body: some View {
        // What runs now has its own line under the turn.
        let done = live ? steps.filter { step in
            if case let .tool(t) = step.kind { return t.output != nil }
            return true
        } : steps
        let folded = live ? done.dropLast(Self.shown) : done[...]
        VStack(alignment: .leading, spacing: 0) {
            if !folded.isEmpty {
                Button {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { toggleOpen() }
                } label: {
                    HStack(spacing: Theme.Space.s1_5) {
                        Text(title(folded.count))
                        Icon(.chevronRight, size: .sm).rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .messageFont(.worked)
                    .foregroundStyle(Theme.textTertiary)
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("turn-worked")
                // The 44 pt touch reaches into the gaps around the line.
                .padding(.vertical, -Theme.Space.s2)
                if open { StepList(steps: Array(folded)).transition(.opacity) }
            }
            if live, !done.isEmpty { StepList(steps: Array(done.suffix(Self.shown))) }
        }
    }

    private func title(_ count: Int) -> String {
        if live { return count == 1 ? "1 earlier step" : "\(count) earlier steps" }
        if let worked { return "Worked for \(shortDuration(worked))" }
        return count == 1 ? "1 step" : "\(count) steps"
    }
}

struct StepList: View {
    let steps: [TurnStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(steps) { StepRow(step: $0) }
        }
    }
}

/// One step: how it went, what it did, how long it took. A tap shows what came out of it.
private struct StepRow: View {
    let step: TurnStep
    @State private var open = false
    @Environment(\.turnRunning) private var turnRunning
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        switch step.kind {
        case let .tool(tool):
            line(ToolWords.done(tool), tool: tool) { ToolLog(tool: tool) }
        case let .subagent(call, steps):
            line(call.input["description"]?.stringValue ?? "Subagent", tool: call) {
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    if !steps.isEmpty { StepList(steps: steps) }
                    if let report = call.output, !report.isEmpty, !repeats(report, steps) {
                        MarkdownView(text: report, prose: true).foregroundStyle(Theme.textSecondary)
                    }
                }
            }
        case let .thought(text):
            row { Icon(.thinking, size: .sm).foregroundStyle(Theme.iconMuted) } title: { Text("Thought about it") } time: { EmptyView() } content: {
                SelectableWords(text: text, role: .sub, leading: MessageText.bubbleLeading, color: Theme.textTertiary)
            }
        case let .text(text):
            MarkdownView(text: text, prose: true)
                .foregroundStyle(Theme.textSecondary)
                .padding(.vertical, Theme.Space.s2)
        case let .approval(approval):
            ApprovalCard(approval: approval).padding(.vertical, Theme.Space.s2)
        }
    }

    private func line<C: View>(_ title: String, tool: ToolPart, @ViewBuilder content: @escaping () -> C) -> some View {
        row {
            if tool.output == nil {
                StateShape(turnRunning ? .working : .queued, size: Theme.Size.pillShape, label: turnRunning ? "Working" : "Not finished")
            } else if tool.isError {
                StateShape(.failed, size: Theme.Size.pillShape, label: "Failed")
            } else {
                Icon(.check).foregroundStyle(Theme.state(.done))
            }
        } title: {
            Text(title)
        } time: {
            HStack(spacing: 0) {
                if step.id >= 0, case .subagent = step.kind, tool.output == nil { SubagentStopButton(runId: tool.toolCallId) }
                if let a = tool.startedAt, let b = tool.endedAt, b.timeIntervalSince(a) >= 1 {
                    Text(shortDuration(b.timeIntervalSince(a))).messageFont(.meta).monospacedDigit().foregroundStyle(Theme.textTertiary)
                }
            }
        } content: { content() }
    }

    private func row<M: View, T: View, C: View>(@ViewBuilder mark: () -> M, @ViewBuilder title: () -> Text, @ViewBuilder time: () -> T, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            HStack(spacing: Theme.Space.s2) {
                Button {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { open.toggle() }
                } label: {
                    HStack(spacing: Theme.Space.s3) {
                        mark().frame(width: Theme.Size.stateColumn)
                        title()
                            .messageFont(.step)
                            .foregroundStyle(open ? Theme.text : Theme.textSecondary)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                time()
            }
            if open {
                content()
                    .padding(.leading, Theme.Size.stateColumn + Theme.Space.s3)
                    .padding(.bottom, Theme.Space.s2)
                    .transition(.opacity)
            }
        }
    }

    /// The subagent's report is hidden when it repeats its last words.
    private func repeats(_ report: String, _ steps: [TurnStep]) -> Bool {
        for step in steps.reversed() {
            if case let .text(text) = step.kind { return text.trimmingCharacters(in: .whitespacesAndNewlines) == report.trimmingCharacters(in: .whitespacesAndNewlines) }
        }
        return false
    }
}

/// Another chat asked about this one: one quiet line that opens to the question and the answer. Its
/// chat's name opens that chat while it is there.
struct PeerAskedRow: View {
    let asked: PeerAsked
    /// The asking chat's title now; nil once it is gone.
    let title: String?
    let open: Binding<Bool>
    let openThread: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            HStack(spacing: Theme.Space.s2) {
                toggle {
                    HStack(spacing: 0) {
                        badge(asked.agent)
                        Theme.hairlineStrong.frame(width: Theme.Space.s2, height: 1)
                        badge(asked.answeredBy)
                        Text("Asked by").lineLimit(1).padding(.leading, Theme.Space.s2)
                    }
                    .fixedSize()
                }
                .accessibilityLabel("Question from \(name)")
                .accessibilityValue(open.wrappedValue ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("peer-asked")
                if title == nil {
                    Text(name).lineLimit(1)
                } else {
                    Button(action: openThread) {
                        Text(name)
                            .foregroundStyle(ink)
                            .lineLimit(1)
                            .padding(.horizontal, Theme.Space.s2)
                            .padding(.vertical, Theme.Space.s0_5)
                            .background(ink.opacity(0.1), in: RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous))
                            .frame(minHeight: Theme.Size.touch)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the chat")
                    .accessibilityIdentifier("peer-asked-from")
                }
                toggle {
                    HStack {
                        Spacer(minLength: 0)
                        Icon(.chevronRight, size: .sm).rotationEffect(.degrees(open.wrappedValue ? 90 : 0))
                    }
                }
                .layoutPriority(-1)
                .accessibilityHidden(true)
            }
            .messageFont(.step)
            .foregroundStyle(Theme.textTertiary)
            if open.wrappedValue {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    said(asked.agent) {
                        SelectableWords(text: asked.question, role: .step, leading: MessageText.bubbleLeading, color: Theme.textTertiary)
                    }
                    said(asked.answeredBy) {
                        MarkdownView(text: asked.answer, prose: true)
                        if let why = asked.incomplete {
                            Text("It stopped before the end: \(why)").messageFont(.meta).foregroundStyle(Theme.textTertiary)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Theme.Space.s4)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
                .transition(.opacity)
            }
        }
    }

    private var name: String { title ?? asked.title }
    private var ink: Color { asked.agent == "claude" ? Theme.brandClaude : Theme.text }

    private func badge(_ agent: String) -> some View {
        AgentLogo(agent: agent, size: Theme.Space.s3)
            .padding(Theme.Space.s1_5)
            .background(Theme.hover, in: Circle())
    }

    /// Who said it, beside the words.
    private func said<C: View>(_ agent: String, @ViewBuilder words: () -> C) -> some View {
        HStack(alignment: .top, spacing: Theme.Space.s3) {
            badge(agent)
            VStack(alignment: .leading, spacing: Theme.Space.s2, content: words)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func toggle<L: View>(@ViewBuilder label: () -> L) -> some View {
        Button {
            withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { open.wrappedValue.toggle() }
        } label: {
            label().frame(minHeight: Theme.Size.touch).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// What a tool was asked and what it said, in mono, scrolling inside its box.
private struct ToolLog: View {
    let tool: ToolPart
    @Environment(\.showToast) private var showToast

    var body: some View {
        let command = tool.input["command"]?.stringValue ?? tool.input["file_path"]?.stringValue ?? tool.input["pattern"]?.stringValue ?? tool.input["url"]?.stringValue
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s1) {
                if let command { SelectableWords(text: command, role: .meta, mono: true) }
                SelectableWords(text: output, role: .meta, mono: true, color: tool.isError ? Theme.status(.danger).fg : Theme.textTertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Theme.Space.s4)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: Theme.Size.menuBox)
        .fixedSize(horizontal: false, vertical: true)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
        .overlay(alignment: .topTrailing) {
            if tool.output?.isEmpty == false {
                IconButton(.copy, label: "Copy output", size: .sm) {
                    UIPasteboard.general.string = tool.output
                    showToast("Copied")
                }
                .accessibilityIdentifier("code-copy")
            }
        }
    }

    private var output: String {
        guard let output = tool.output else { return "Running" }
        let text = output.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "No output" : String(text.prefix(4000))
    }
}

/// A tool call in words: what it does now, what it did.
enum ToolWords {
    static func now(_ t: ToolPart) -> String { words(t, running: true) }
    static func done(_ t: ToolPart) -> String { words(t, running: false) }

    private static func words(_ tool: ToolPart, running: Bool) -> String {
        let input = tool.input
        func says(_ now: String, _ done: String, _ what: String?) -> String { [running ? now : done, what].compactMap { $0 }.joined(separator: " ") }
        let file = (input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue ?? input["path"]?.stringValue).map { ($0 as NSString).lastPathComponent }
        switch tool.name {
        case "Bash":
            if let d = input["description"]?.stringValue, !d.isEmpty { return d }
            return says("Running", "Ran", input["command"]?.stringValue ?? "a command")
        case "Read": return says("Reading", "Read", file ?? "a file")
        case "Edit", "MultiEdit", "NotebookEdit": return says("Editing", "Edited", file ?? "a file")
        case "Write": return says("Writing", "Wrote", file ?? "a file")
        case "Grep", "Glob": return says("Looking for", "Looked for", input["pattern"]?.stringValue ?? "files")
        case "WebFetch": return says("Opening", "Opened", input["url"]?.stringValue.flatMap { URL(string: $0)?.host() } ?? "a page")
        case "WebSearch": return says("Searching for", "Searched for", input["query"]?.stringValue ?? "the web")
        case "Task", "Agent": return input["description"]?.stringValue ?? "Subagent"
        case "TodoWrite": return says("Updating", "Updated", "the plan")
        case "mcp__aftermath-consult__peer_list": return says("Checking", "Checked", "other threads")
        case "mcp__aftermath-consult__peer_ask": return says("Asking", "Asked", "another thread")
        case "mcp__aftermath-consult__agent_consult":
            let who = input["agent"]?.stringValue.flatMap { $0 == "other" || $0.isEmpty ? nil : $0 } ?? "another agent"
            return says("Consulting", "Consulted", who)
        default: return says("Using", "Used", ToolAsk.shortName(tool.name))
        }
    }
}

/// Stop for one subagent, shown while the host lists it as running (`Thread.subagents`).
struct SubagentStopButton: View {
    let runId: String
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var body: some View {
        if host.thread(model.threadId)?.subagents.contains(where: { $0.id == runId && $0.isRunning }) == true {
            IconButton(.stop, label: "Stop subagent", size: .sm) { model.stopSubagent(runId, on: host.connection) }
                .disabled(model.stoppingSubagents.contains(runId) || !host.isConnected)
                .accessibilityIdentifier("subagent-stop-\(runId)")
        }
    }
}

/// Under an answer: Copy, Share, once more, and when it came. When the turn changed files: which
/// ones, and Undo.
private struct TurnFoot: View {
    let turn: AftermathKit.TurnView
    let text: String
    let last: Bool
    @State private var reviewing = false
    @State private var undoing = false
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host
    @Environment(\.showToast) private var showToast

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            if let changes = turn.changes, changes.count > 0 {
                HStack(spacing: Theme.Space.s2) {
                    Button(changes.count == 1 ? "1 changed file" : "\(changes.count) changed files") { reviewing = true }
                        .buttonStyle(.secondary)
                        .accessibilityIdentifier("turn-changes")
                    if turn.undone {
                        Text("Undone").messageFont(.sub).foregroundStyle(Theme.textTertiary)
                    } else if changes.undo, last, host.paired.owner, turn.state != .running {
                        Button("Undo") { undoing = true }
                            .buttonStyle(.ghost)
                            .disabled(model.undoing || model.turnRunning || !host.isConnected)
                            .accessibilityIdentifier("turn-undo")
                    }
                }
            }
            HStack(spacing: 0) {
                IconButton(.copy, label: "Copy") {
                    UIPasteboard.general.string = text
                    showToast("Copied")
                }
                .accessibilityIdentifier("message-copy")
                if last, host.paired.owner, !turn.userText.isEmpty, host.thread(model.threadId)?.card == nil {
                    IconButton(.refresh, label: "Try again") { model.tryAgain(turn, on: host.connection) }
                        .disabled(model.turnRunning || !host.isConnected)
                        .accessibilityIdentifier("message-again")
                }
                ShareLink(item: text) {
                    Icon(.share)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Share")
                .accessibilityIdentifier("message-more")
                if let at = turn.endedAt {
                    Text(ThreadRow.ago(at))
                        .messageFont(.meta)
                        .foregroundStyle(Theme.textTertiary)
                        .padding(.leading, Theme.Space.s1)
                }
            }
            // The glyphs start where the words do.
            .padding(.leading, -Theme.Space.s3)
            .padding(.vertical, -Theme.Space.s2)
        }
        .onChange(of: turn.changes?.count, initial: true) { _, count in
            guard last, model.reviewFirst, let count, count > 0 else { return }
            model.reviewFirst = false
            reviewing = true
        }
        .sheet(isPresented: $reviewing) {
            if let changes = turn.changes { ChangedFilesSheet(changes: changes) }
        }
        .confirmationDialog("Put these files back as they were?", isPresented: $undoing, titleVisibility: .visible) {
            Button("Undo the changes", role: .destructive) { model.undo(turn, on: host.connection) }
        }
    }
}

/// The files a turn changed, with how many lines came and went. Their contents stay on the Mac.
private struct ChangedFilesSheet: View {
    let changes: TurnChanges
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            SheetHeader(changes.count == 1 ? "1 changed file" : "\(changes.count) changed files") { dismiss() }
            ScrollView {
                RowGroup(fill: Theme.hover) {
                    ForEach(Array(changes.files.enumerated()), id: \.element.id) { i, file in
                        if i > 0 { RowDivider() }
                        HStack(spacing: Theme.Space.s3) {
                            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                                Text((file.path as NSString).lastPathComponent)
                                    .font(Theme.Typeface.rowTitle)
                                    .foregroundStyle(Theme.text)
                                let folder = (file.path as NSString).deletingLastPathComponent
                                if !folder.isEmpty {
                                    Text(folder).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).truncationMode(.head)
                                }
                            }
                            .lineLimit(1)
                            Spacer(minLength: 0)
                            HStack(spacing: Theme.Space.s1_5) {
                                if file.status == "deleted" { Text("Deleted").foregroundStyle(Theme.textTertiary) } else {
                                    if let n = file.additions, n > 0 { Text("+\(n)").foregroundStyle(Theme.status(.success).fg) }
                                    if let n = file.deletions, n > 0 { Text("−\(n)").foregroundStyle(Theme.status(.danger).fg) }
                                }
                            }
                            .font(Theme.Typeface.md.weight(.semibold))
                            .monospacedDigit()
                        }
                        .padding(.horizontal, Theme.Layout.rowHorizontal)
                        .padding(.vertical, Theme.Space.s2)
                        .frame(minHeight: Theme.Layout.rowMin)
                        .accessibilityElement(children: .combine)
                    }
                }
                if let more = changes.more, more > 0 {
                    Text("And \(more) more").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).padding(Theme.Space.s4)
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
        }
        .appSheet([.medium, .large])
    }
}

/// The last turn failed: what happened, and going on from it.
private struct FailedCard: View {
    let turn: AftermathKit.TurnView
    let agentName: String
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    StateShape(.failed)
                    VStack(alignment: .leading, spacing: Theme.Space.s1) {
                        Text("\(agentName) stopped before finishing")
                            .messageFont(.step, weight: .bold)
                            .foregroundStyle(Theme.text)
                        if let error = turn.error, !error.isEmpty {
                            SelectableWords(text: error, role: .sub, color: Theme.textTertiary)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                if turn.failureReason == nil {
                    HStack(spacing: Theme.Space.s2) {
                        PrimaryButton("Continue", fullWidth: true, size: .small) {
                            model.say("Continue", on: host.connection, summary: host.thread(model.threadId))
                        }
                        .accessibilityIdentifier("failed-continue")
                        if host.paired.owner, !turn.userText.isEmpty, host.thread(model.threadId)?.card == nil {
                            SecondaryButton("Start over", fullWidth: true, size: .small) { model.tryAgain(turn, on: host.connection) }
                                .accessibilityIdentifier("failed-again")
                        }
                    }
                    .disabled(model.sending || model.turnRunning || !host.isConnected)
                }
            }
        }
    }
}

/// A message bubble's shape: round, with a small tail corner at the bottom trailing edge.
struct BubbleShape: Shape {
    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(
            topLeadingRadius: Theme.Radius.bubble,
            bottomLeadingRadius: Theme.Radius.bubble,
            bottomTrailingRadius: Theme.Radius.bubbleTail,
            topTrailingRadius: Theme.Radius.bubble,
            style: .continuous
        ).path(in: rect)
    }
}

/// Lays its one view at the trailing edge, at most `fraction` of the width it is offered (a bubble
/// that still wraps its words, whatever the text size).
struct TrailingFraction: Layout {
    var fraction: CGFloat = Theme.Size.bubbleMaxFraction

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let size = child.sizeThatFits(childProposal(proposal))
        return CGSize(width: proposal.width ?? size.width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let child = subviews.first else { return }
        let p = childProposal(ProposedViewSize(width: bounds.width, height: proposal.height))
        let size = child.sizeThatFits(p)
        child.place(at: CGPoint(x: bounds.maxX - size.width, y: bounds.minY), proposal: ProposedViewSize(size))
    }

    private func childProposal(_ proposal: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: proposal.width.map { $0 * fraction }, height: nil)
    }
}

/// The words of a bubble on their grey.
struct BubbleText: View {
    let text: String

    var body: some View {
        SelectableWords(text: text, leading: MessageText.bubbleLeading)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s3)
            .background(Theme.bubble, in: BubbleShape())
    }
}

/// The owner's message, on the right.
struct UserBubble: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        TrailingFraction {
            VStack(alignment: .trailing, spacing: Theme.Space.s1) {
                if !turn.userText.isEmpty { BubbleText(text: turn.userText) }
                ForEach(turn.userAttachments, id: \.id) { a in
                    if a.kind == "image" { AttachmentImage(attachment: a) } else { AttachmentFileRow(attachment: a) }
                }
                if let actor = turn.userActor {
                    Text(actor.name).messageFont(.meta).foregroundStyle(Theme.textTertiary)
                }
            }
        }
    }
}
