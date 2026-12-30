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
        let writing = turn.writing
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            if !turn.userText.isEmpty || !turn.userAttachments.isEmpty { UserBubble(turn: turn) }
            ForEach(blocks) { block in
                switch block {
                case let .text(_, text):
                    MarkdownView(text: text, prose: true, streaming: block.id == writing)
                case let .steps(_, steps):
                    WorkFold(turn: turn, steps: steps)
                case let .approval(_, approval):
                    ApprovalCard(approval: approval)
                case let .notice(_, text):
                    Text(text).messageFont(.meta).foregroundStyle(Theme.textTertiary).frame(maxWidth: .infinity).multilineTextAlignment(.center)
                }
            }
            ending
            if !running, let answer = lastText { TurnFoot(turn: turn, text: answer, last: last) }
        }
        .environment(\.turnRunning, running)
    }

    @ViewBuilder private var ending: some View {
        switch turn.state {
        case .running:
            // Its line of work says how it is.
            EmptyView()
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
            // Its line of work says how it is.
            EmptyView()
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

/// All the work of a turn, as one line. Running: what the agent does now, and for how long; a star
/// when it waits for the owner. Ended: "Worked for 1m 12s". It opens to a row for each kind of work.
struct WorkFold: View {
    let turn: AftermathKit.TurnView
    let steps: [TurnStep]
    var externalOpen: Binding<Bool>? = nil
    @State private var localOpen = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var open: Bool { externalOpen?.wrappedValue ?? localOpen }
    private var live: Bool { turn.state == .running }

    private func toggleOpen() {
        if let externalOpen {
            externalOpen.wrappedValue.toggle()
        } else {
            localOpen.toggle()
        }
    }

    var body: some View {
        let tasks = turn.tasks
        let rows = steps.rows(running: live)
        if rows.isEmpty, tasks.isEmpty {
            if live { line(tasks).frame(minHeight: Theme.Size.touch).accessibilityIdentifier("turn-activity") }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { toggleOpen() }
                } label: {
                    HStack(spacing: Theme.Space.s1_5) {
                        line(tasks)
                        Icon(.chevronRight, size: .sm)
                            .foregroundStyle(Theme.textTertiary)
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityIdentifier(live ? "turn-activity" : "turn-worked")
                // The 44 pt touch reaches into the gaps around the line.
                .padding(.vertical, -Theme.Space.s2)
                if open {
                    WorkBox(rows: rows, tasks: tasks)
                        .padding(.top, Theme.Space.s3)
                        .transition(.opacity)
                }
            }
        }
    }

    @ViewBuilder private func line(_ tasks: [AgentTask]) -> some View {
        if live {
            let waits = !turn.pendingApprovals.isEmpty
            HStack(spacing: Theme.Space.s3) {
                StateShape(waits ? .needsYou : .working)
                Text(turn.now).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: Theme.Space.s1_5) {
                    if !waits, !tasks.isEmpty { Text("\(tasks.place) ·") }
                    if let start = turn.startedAt {
                        TimelineView(.periodic(from: start, by: 1)) { context in
                            Text(shortDuration(context.date.timeIntervalSince(start)))
                        }
                    }
                }
                .messageFont(.meta)
                .monospacedDigit()
                .foregroundStyle(Theme.textTertiary)
                .fixedSize()
            }
            .messageFont(.step, weight: .medium)
            .accessibilityElement(children: .combine)
        } else {
            Text(turn.worked.map { "Worked for \(shortDuration($0))" } ?? "Worked")
                .messageFont(.worked)
                .foregroundStyle(Theme.textTertiary)
        }
    }
}

/// A quiet row for each kind of work, under the agent's own tasks.
private struct WorkBox: View {
    let rows: [WorkRow]
    var tasks: [AgentTask] = []
    @Environment(\.turnRunning) private var turnRunning

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.box, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(tasks.enumerated()), id: \.offset) { i, task in
                if i > 0 { divider }
                TaskLine(task: task, running: task.running && turnRunning)
            }
            ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                if i > 0 || !tasks.isEmpty { divider }
                WorkRowView(row: row)
            }
        }
        .clipShape(shape)
        .overlay { shape.stroke(Theme.hairlineStrong, lineWidth: Theme.hairline) }
    }

    private var divider: some View { Theme.hairlineStrong.frame(height: Theme.hairline) }
}

private struct TaskLine: View {
    let task: AgentTask
    let running: Bool

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            Group {
                if task.done { Icon(.check).foregroundStyle(Theme.state(.done)) } else { StateShape(running ? .working : .queued, size: Theme.Size.pillShape) }
            }
            .frame(width: Theme.Size.stateColumn)
            Text(running ? task.now : task.text)
                .messageFont(.step)
                .foregroundStyle(running ? Theme.text : Theme.textSecondary)
        }
        .padding(.vertical, Theme.Space.s2)
        .padding(.horizontal, Theme.Space.s4)
        .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// One kind of work; a tap shows what it was.
private struct WorkRowView: View {
    let row: WorkRow
    @State private var open = false
    @Environment(\.turnRunning) private var turnRunning
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Theme.Space.s2) {
                Button {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { open.toggle() }
                } label: {
                    HStack(spacing: Theme.Space.s1_5) {
                        Text(row.label)
                            .messageFont(.step)
                            .foregroundStyle(open || row.live ? Theme.text : Theme.textSecondary)
                            .lineLimit(1)
                        Icon(.chevronRight, size: .sm)
                            .foregroundStyle(Theme.iconMuted)
                            .rotationEffect(.degrees(open ? 90 : 0))
                        Spacer(minLength: 0)
                        if let end = row.end(over: !turnRunning) { ending(end) }
                    }
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("work-row")
                if row.kind == .subagent, let call = row.calls.first, call.output == nil { SubagentStopButton(runId: call.toolCallId) }
            }
            if open {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    if row.kind == .command || row.kind == .checks { ToolLog(calls: row.calls) } else { ForEach(row.steps) { detail($0) } }
                }
                .padding(.bottom, Theme.Space.s4)
                .transition(.opacity)
            }
        }
        .padding(.horizontal, Theme.Space.s4)
    }

    private func ending(_ end: WorkRow.End) -> some View {
        HStack(spacing: Theme.Space.s1) {
            if end.added > 0 { Text("+\(end.added)").foregroundStyle(Theme.status(.success).fg) }
            if !end.text.isEmpty { Text(end.text).foregroundStyle(end.bad ? Theme.status(.danger).fg : Theme.textTertiary) }
        }
        .messageFont(.meta)
        .monospacedDigit()
        .fixedSize()
    }

    @ViewBuilder private func detail(_ step: TurnStep) -> some View {
        switch step.kind {
        case let .tool(call):
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                if row.steps.count > 1 { Text(call.plain).messageFont(.sub).foregroundStyle(Theme.textSecondary) }
                ToolLog(calls: [call])
            }
        case let .subagent(call, steps):
            if !steps.isEmpty { WorkBox(rows: steps.rows(running: turnRunning && call.output == nil)) }
            if let report = call.output, !report.isEmpty, !repeats(report, steps) {
                MarkdownView(text: report, prose: true).foregroundStyle(Theme.textSecondary)
            }
        case let .thought(text):
            SelectableWords(text: text, role: .sub, leading: MessageText.bubbleLeading, color: Theme.textTertiary)
        case let .text(text):
            MarkdownView(text: text, prose: true).foregroundStyle(Theme.textSecondary)
        case let .approval(approval):
            ApprovalCard(approval: approval)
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

/// What calls were asked and what they said, in mono, scrolling inside their box.
private struct ToolLog: View {
    let calls: [ToolPart]
    @Environment(\.showToast) private var showToast

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s1) {
                ForEach(calls, id: \.toolCallId) { call in
                    if let asked = asked(call) { SelectableWords(text: asked, role: .meta, mono: true) }
                    SelectableWords(text: output(call), role: .meta, mono: true, color: call.isError && calls.count == 1 ? Theme.status(.danger).fg : Theme.textTertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Theme.Space.s4)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: Theme.Size.menuBox)
        .fixedSize(horizontal: false, vertical: true)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
        .overlay(alignment: .topTrailing) {
            if calls.count == 1, let output = calls[0].output, !output.isEmpty {
                IconButton(.copy, label: "Copy output", size: .sm) {
                    UIPasteboard.general.string = output
                    showToast("Copied")
                }
                .accessibilityIdentifier("code-copy")
            }
        }
    }

    private func asked(_ call: ToolPart) -> String? {
        call.command ?? call.input["file_path"]?.stringValue ?? call.input["pattern"]?.stringValue ?? call.input["url"]?.stringValue
    }

    /// Of several, how each ended.
    private func output(_ call: ToolPart) -> String {
        guard let output = call.output else { return "Running" }
        let text = output.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return "No output" }
        return calls.count == 1 ? String(text.prefix(4000)) : String(text.split(separator: "\n").suffix(2).joined(separator: "\n").suffix(400))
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
    /// Under it, who wrote it when that is not the owner.
    var named = true

    var body: some View {
        TrailingFraction {
            VStack(alignment: .trailing, spacing: Theme.Space.s1) {
                if !turn.userText.isEmpty { BubbleText(text: turn.userText) }
                ForEach(turn.userAttachments, id: \.id) { a in
                    if a.kind == "image" { AttachmentImage(attachment: a) } else { AttachmentFileRow(attachment: a) }
                }
                if named, let actor = turn.userActor {
                    Text(actor.name).messageFont(.meta).foregroundStyle(Theme.textTertiary)
                }
            }
        }
    }
}
