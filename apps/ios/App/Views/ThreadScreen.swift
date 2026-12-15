import AftermathDesign
import AftermathKit
import SwiftUI

/// A thread's live transcript and its controls (spec §7.3, §7.4): composer, queue, Stop, inline
/// approvals, subagent Stop.
struct ThreadScreen: View {
    let host: HostModel
    let threadId: String
    /// Card keys: the card's key ("AFT-12") when opened from a board card; shown above the title.
    let cardKey: String?
    @State private var model: ThreadModel
    @State private var toast: String?

    init(host: HostModel, threadId: String, cardKey: String? = nil, unsent: String? = nil, unsentError: String? = nil) {
        self.host = host
        self.threadId = threadId
        self.cardKey = cardKey
        let m = ThreadModel(threadId: threadId)
        if let unsent { m.restoreUnsent(unsent, error: unsentError) }
        _model = State(initialValue: m)
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.s6) {
                    if !model.loaded {
                        HStack { Spacer(); Spinner(tone: .running); Spacer() }.padding(.top, Theme.Space.s10)
                    } else if model.view.turns.isEmpty {
                        EmptyState(icon: .chat, title: "No messages yet", message: "Write the first one below.")
                    }
                    ForEach(model.view.turns) { turn in
                        TurnSection(turn: turn)
                    }
                    if let error = model.error {
                        InlineNotice(text: error)
                    }
                    Color.clear.frame(height: Theme.hairline).id("bottom")
                }
                .padding(Theme.Space.s4)
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: model.view.lastSeq) {
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
        .themedScreen()
        .navigationTitle(host.thread(threadId)?.title ?? "Thread")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let cardKey {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 0) {
                        Text(cardKey)
                            .font(Theme.Typeface.monoSmall)
                            .foregroundStyle(Theme.textMuted)
                            .accessibilityIdentifier("thread-card-key")
                        Text(host.thread(threadId)?.title ?? "Thread")
                            .font(Theme.Typeface.title)
                            .foregroundStyle(Theme.text)
                    }
                    .lineLimit(1)
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            ComposerBar(host: host, model: model)
        }
        .toast($toast)
        .environment(\.showToast) { toast = $0 }
        .environment(model)
        .environment(host)
        .onAppear { model.follow(host.connection) }
        .onDisappear { model.stop() }
        .accessibilityIdentifier("thread-screen")
    }
}

struct TurnSection: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            if !turn.userText.isEmpty || !turn.userAttachments.isEmpty {
                UserBubble(turn: turn)
            }
            ForEach(segmentParts(turn.parts), id: \.id) { segment in
                SegmentView(segment: segment)
            }
            footer
        }
        .environment(\.turnRunning, turn.state == .running)
    }

    @ViewBuilder var footer: some View {
        switch turn.state {
        case .running:
            if let activity = turn.activity {
                HStack(spacing: Theme.Space.s2) {
                    Spinner(tone: .running)
                    Text(activity)
                }
                .font(Theme.Typeface.base)
                .foregroundStyle(Theme.textMuted)
                .accessibilityIdentifier("turn-activity")
            }
        case .failed:
            InlineNotice(text: turn.error ?? "The turn failed.", tone: .danger)
        case .interrupted:
            HStack(spacing: Theme.Space.s1_5) {
                Icon(.stop, size: .sm)
                Text(interruptedText)
            }
            .font(Theme.Typeface.base)
            .foregroundStyle(Theme.textMuted)
        case .completed:
            EmptyView()
        }
    }

    var interruptedText: String {
        switch turn.interruptedBy {
        case "app-restart": return "Stopped: Aftermath restarted"
        case "watchdog-idle", "watchdog-total": return "Stopped: the turn ran too long"
        default:
            if let actor = turn.interruptActor { return "Stopped by \(actor.name) (remote)" }
            return "Stopped"
        }
    }
}

/// The owner's message: a bubble on the right, `surface-2`, the body size.
struct UserBubble: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        HStack {
            Spacer(minLength: Theme.Size.bubbleGutter)
            VStack(alignment: .trailing, spacing: Theme.Space.s1) {
                if !turn.userText.isEmpty {
                    Text(turn.userText)
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, Theme.Space.s3)
                        .padding(.vertical, Theme.Space.s2)
                        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                }
                ForEach(turn.userAttachments, id: \.id) { a in
                    if a.kind == "image" {
                        AttachmentImage(attachment: a)
                    } else {
                        // Any file attaches since 2026-12-10 (kinds "video", "pdf", "text", "file",
                        // or one added later): its kind's icon, name and size.
                        AttachmentFileRow(attachment: a)
                    }
                }
                if let actor = turn.userActor {
                    Text("by \(actor.name) (remote)").font(Theme.Typeface.xs).foregroundStyle(Theme.textMuted)
                }
            }
        }
    }
}

struct SegmentView: View {
    let segment: PartSegment

    var body: some View {
        switch segment {
        case let .part(part, _):
            PartRow(part: part)
        case let .commands(tools, _):
            Collapsible {
                CollapsibleTitle(icon: .terminal, text: "\(tools.count) commands")
            } content: {
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    ForEach(tools, id: \.toolCallId) { ToolRow(tool: $0) }
                }
            }
        case let .subagent(call, _, children, steps):
            Collapsible {
                HStack(spacing: Theme.Space.s2) {
                    CollapsibleTitle(icon: .agent, text: call.input["description"]?.stringValue ?? "Subagent")
                    Spacer(minLength: 0)
                    if call.output == nil { Spinner(tone: .running) }
                    Text(steps == 1 ? "1 step" : "\(steps) steps").font(Theme.Typeface.sm).foregroundStyle(Theme.textMuted)
                }
            } accessory: {
                SubagentStopButton(runId: call.toolCallId)
            } content: {
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    ForEach(children, id: \.id) { SegmentView(segment: $0) }
                    if let report = call.output, !report.isEmpty, !repeatsLastText(report, children) {
                        MarkdownView(text: report)
                    }
                }
            }
        }
    }

    /// The subagent's report is hidden when it repeats its last text (as the web's).
    func repeatsLastText(_ report: String, _ children: [PartSegment]) -> Bool {
        for child in children.reversed() {
            if case let .part(.text(_, text, _), _) = child {
                return text.trimmingCharacters(in: .whitespacesAndNewlines) == report.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return false
    }
}

/// A collapsible row's title: its icon and words, muted.
struct CollapsibleTitle: View {
    let icon: IconName
    let text: String
    var mono = false
    var tone: StatusTone?

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            Icon(icon, size: .sm)
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textMuted)
            Text(text)
                .font(mono ? Theme.Typeface.mono : Theme.Typeface.md)
                .foregroundStyle(Theme.text)
                .lineLimit(1)
        }
    }
}

struct PartRow: View {
    let part: PartView

    var body: some View {
        switch part {
        case let .text(_, text, _):
            MarkdownView(text: text)
        case let .reasoning(_, text, _):
            Collapsible {
                CollapsibleTitle(icon: .thinking, text: "Thinking")
            } content: {
                Text(text).font(Theme.Typeface.md).foregroundStyle(Theme.textMuted).textSelection(.enabled)
            }
        case let .tool(tool):
            ToolRow(tool: tool)
        case let .approval(approval):
            ApprovalCard(approval: approval)
        case let .notice(_, text):
            Text(text).font(Theme.Typeface.sm).foregroundStyle(Theme.textMuted).frame(maxWidth: .infinity)
        }
    }
}

/// A tool call: an icon for its kind, what it acted on; open, its output in mono with Copy.
struct ToolRow: View {
    let tool: ToolPart

    var body: some View {
        Collapsible {
            HStack(spacing: Theme.Space.s2) {
                CollapsibleTitle(icon: icon, text: summary, mono: tool.name == "Bash", tone: tool.isError ? .danger : nil)
                Spacer(minLength: 0)
                if tool.output == nil { Spinner(tone: .running) }
            }
        } content: {
            if let output = tool.output, !output.isEmpty {
                CodeBlock(text: String(output.prefix(4000)), language: nil, tone: tool.isError ? .danger : nil)
            } else {
                Text(tool.output == nil ? "Running…" : "No output").font(Theme.Typeface.sm).foregroundStyle(Theme.textMuted)
            }
        }
    }

    /// The tool's kind, as an icon.
    var icon: IconName {
        switch tool.name {
        case "Bash": return .terminal
        case "Read": return .fileText
        case "Edit", "Write", "MultiEdit", "NotebookEdit": return .edit
        case "Grep", "Glob": return .search
        case "WebFetch", "WebSearch": return .web
        case "Task", "Agent": return .agent
        case "TodoWrite": return .plan
        default: return .tool
        }
    }

    /// The tool and what it acts on: `$ command`, a file's name, a pattern.
    var summary: String {
        let input = tool.input
        if tool.name == "Bash", let c = input["command"]?.stringValue { return "$ \(c)" }
        if let path = input["file_path"]?.stringValue ?? input["path"]?.stringValue { return "\(tool.name) \((path as NSString).lastPathComponent)" }
        if let p = input["pattern"]?.stringValue { return "\(tool.name) \(p)" }
        if let u = input["url"]?.stringValue ?? input["query"]?.stringValue { return "\(tool.name) \(u)" }
        return tool.name
    }
}

/// Stop for one subagent, shown while the host lists it as running (`Thread.subagents`).
struct SubagentStopButton: View {
    let runId: String
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var body: some View {
        if host.thread(model.threadId)?.subagents.contains(where: { $0.id == runId && $0.isRunning }) == true {
            IconButton(.stop, label: "Stop subagent", size: .sm, tone: .danger) { model.stopSubagent(runId, on: host.connection) }
                .disabled(model.stoppingSubagents.contains(runId) || !host.isConnected)
                .accessibilityIdentifier("subagent-stop-\(runId)")
        }
    }
}

