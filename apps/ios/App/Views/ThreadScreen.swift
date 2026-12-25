import AftermathDesign
import AftermathKit
import SwiftUI
import UIKit

/// A thread's live transcript and its controls (spec §7.3, §7.4): composer, queue, Stop, inline
/// approvals, subagent Stop.
struct ThreadScreen: View {
    let host: HostModel
    let threadId: String
    /// Card keys: the card's key ("AFT-12") when opened from a board card; shown above the title.
    let cardKey: String?
    @State private var model: ThreadModel
    @State private var toast: String?
    /// The host's agents and models (`GetNewChatOptions`): the labels of the thread's agent and model.
    @State private var options = ChatOptionsLoader()
    /// Voice mode covers the screen (a full-screen cover fires onDisappear): the thread stays
    /// followed meanwhile, or its answer would never arrive to be spoken.
    @State private var voiceOpen = false
    /// The transcript is scrolled to (near) its end, so new events keep it there. Scrolled up to
    /// read, it stays put instead of being pulled back down on every streamed event.
    @State private var atBottom = true

    init(host: HostModel, threadId: String, cardKey: String? = nil, unsent: String? = nil, unsentError: String? = nil) {
        self.host = host
        self.threadId = threadId
        self.cardKey = cardKey
        let m = ThreadModel(threadId: threadId)
        if let unsent { m.restoreUnsent(unsent, error: unsentError) }
        _model = State(initialValue: m)
    }

    var body: some View {
        let currentSummary = summary
        let currentProjectName = host.project(for: currentSummary?.projectId)?.name
        let currentSubtitle = subtitle(summary: currentSummary, projectName: currentProjectName)
        let lastTurnId = model.view.turns.last?.id
        let queueStopped = currentSummary?.queuePaused != nil && currentSummary?.queue.isEmpty == false
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Space.s4) {
                    if !model.loaded {
                        HStack { Spacer(); Spinner(tone: .running); Spacer() }.padding(.top, Theme.Space.s10)
                    } else if model.view.turns.isEmpty {
                        EmptyState(icon: .chat, title: "No messages yet")
                    }
                    ForEach(model.view.turns) { turn in
                        // Equatable: a streamed event redraws only the turn it changed, not every
                        // turn's markdown.
                        TurnSection(turn: turn, last: turn.id == lastTurnId, queueStopped: queueStopped)
                            .equatable()
                    }
                    if let error = model.error {
                        InlineNotice(text: error)
                    }
                    Color.clear.frame(height: Theme.hairline).id("bottom")
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s4)
            }
            .defaultScrollAnchor(.bottom)
            .modifier(TracksBottom(atBottom: $atBottom))
            .onChange(of: model.view.lastSeq) {
                if atBottom { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            // A new turn (a message sent) shows wherever the transcript was.
            .onChange(of: model.view.turns.count) {
                proxy.scrollTo("bottom", anchor: .bottom)
            }
            // On the transcript only: set on the whole screen, it also replaced the composer's own
            // identifiers (`composer-input`, `composer-send`) in the bottom inset.
            .accessibilityIdentifier("thread-screen")
        }
        .themedScreen()
        .navigationTitle(currentSummary?.title ?? "Thread")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // The title, then "<project> · <agent>" (Calm 4).
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    if let cardKey {
                        Text(cardKey)
                            .font(Theme.Typeface.monoSmall)
                            .foregroundStyle(Theme.textMuted)
                            .accessibilityIdentifier("thread-card-key")
                    }
                    Text(currentSummary?.title ?? "Thread")
                        .font(Theme.Typeface.title)
                        .foregroundStyle(Theme.text)
                    if !currentSubtitle.isEmpty {
                        Text(currentSubtitle)
                            .font(Theme.Typeface.sm)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
                .lineLimit(1)
                .accessibilityElement(children: .combine)
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            ComposerBar(host: host, model: model, options: options.options, projectName: currentProjectName, voiceOpen: $voiceOpen)
        }
        .toast($toast)
        .environment(\.showToast) { toast = $0 }
        .environment(model)
        .environment(host)
        .onAppear {
            model.follow(host)
            if host.offersNewChat, options.options == nil { options.load(host) }
        }
        .onChange(of: host.workspaceAt) { model.check(against: summary, on: host) }
        .onDisappear {
            guard !voiceOpen else { return }
            model.stop()
        }
    }

    private var summary: ThreadSummary? { host.thread(threadId) }

    private func subtitle(summary: ThreadSummary?, projectName: String?) -> String {
        let agent = ThreadAgent(summary: summary, options: options.options, mode: nil).name
        return [projectName, summary == nil ? nil : agent].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Whether a scroll view shows (near) the end of its content (iOS 18; earlier, always true, as before).
private struct TracksBottom: ViewModifier {
    @Binding var atBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height - Theme.Space.s10 * 2
            } action: { _, near in
                atBottom = near
            }
        } else {
            content
        }
    }
}

struct TurnSection: View, Equatable {
    let turn: AftermathKit.TurnView
    /// The thread's last turn: its finished answer gets the message actions.
    var last = false
    /// The queue waits after a stop: its line says "Stopped", so the turn doesn't say it again.
    var queueStopped = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            if !turn.userText.isEmpty || !turn.userAttachments.isEmpty {
                UserBubble(turn: turn)
                    .padding(.bottom, Theme.Space.s2)
            }
            let segments = segmentParts(turn.parts)
            let lastSegmentId = segments.last?.id
            let turnIsRunning = turn.state == .running
            ForEach(segments, id: \.id) { segment in
                SegmentView(segment: segment, streaming: turnIsRunning && segment.id == lastSegmentId)
            }
            if last, turn.state != .running, let answer = lastText {
                MessageActions(text: answer)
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
                .foregroundStyle(Theme.textTertiary)
                .accessibilityIdentifier("turn-activity")
            }
        case .failed:
            InlineNotice(text: turn.error ?? "The turn failed.", tone: .danger)
        case .interrupted where last && queueStopped:
            EmptyView()
        case .interrupted:
            // One quiet line, as a tool row (Calm `.trow`).
            HStack(spacing: Theme.Space.s3) {
                Icon(.stop, size: .sm)
                Text(interruptedText)
            }
            .font(Theme.Typeface.base)
            .foregroundStyle(Theme.textTertiary)
        case .completed:
            EmptyView()
        }
    }

    /// The agent's last words in this turn, for Copy and Share.
    var lastText: String? {
        for part in turn.parts.reversed() {
            if case let .text(_, text, _) = part, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
        }
        return nil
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

/// A message bubble's shape (Calm `.bub`, `.qmsg`): radius 22 with a 6 pt tail corner at the bottom
/// trailing edge.
struct BubbleShape: Shape {
    func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(
            topLeadingRadius: Theme.Radius.xl,
            bottomLeadingRadius: Theme.Radius.xl,
            bottomTrailingRadius: Theme.Radius.bubbleTail,
            topTrailingRadius: Theme.Radius.xl,
            style: .continuous
        ).path(in: rect)
    }
}

/// Lays its one view at the trailing edge, at most `fraction` of the width it is offered (a bubble
/// at most 72% wide that still wraps its words, whatever the Dynamic Type size).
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

/// The owner's message (Calm `.bub`): a soft `hover` bubble on the right, 15/21, radius 22 with its
/// tail corner, at most 72% of the width.
struct UserBubble: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        TrailingFraction {
            VStack(alignment: .trailing, spacing: Theme.Space.s1) {
                if !turn.userText.isEmpty {
                    Text(turn.userText)
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, Theme.Space.s4)
                        .padding(.vertical, Theme.Space.s3)
                        .background(Theme.hover, in: BubbleShape())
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
                    Text("by \(actor.name) (remote)").font(Theme.Typeface.xs).foregroundStyle(Theme.textTertiary)
                }
            }
        }
    }
}

struct SegmentView: View {
    let segment: PartSegment
    var streaming = false

    var body: some View {
        switch segment {
        case let .part(part, _):
            PartRow(part: part, streaming: streaming)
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
                    Text(steps == 1 ? "1 step" : "\(steps) steps").font(Theme.Typeface.sm).monospacedDigit().foregroundStyle(Theme.textTertiary)
                }
            } accessory: {
                SubagentStopButton(runId: call.toolCallId)
            } content: {
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    ForEach(children, id: \.id) { SegmentView(segment: $0) }
                    if let report = call.output, !report.isEmpty, !repeatsLastText(report, children) {
                        MarkdownView(text: report, prose: true)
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

/// A collapsible row's title (Calm `.trow`): its icon and words on one quiet line, 13 pt in
/// `textTertiary` (a tone's colour for a failed tool).
struct CollapsibleTitle: View {
    let icon: IconName
    let text: String
    var mono = false
    var tone: StatusTone?

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            Icon(icon, size: .sm)
            Text(text)
                .font(mono ? Theme.Typeface.mono : Theme.Typeface.base)
                .lineLimit(1)
        }
        .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textTertiary)
    }
}

struct PartRow: View {
    let part: PartView
    var streaming = false

    var body: some View {
        switch part {
        case let .text(_, text, _):
            // The agent's words: plain on the canvas, 16/24, no bubble (Calm `.prose`).
            MarkdownView(text: text, prose: true, streaming: streaming)
        case let .reasoning(_, text, _):
            Collapsible {
                CollapsibleTitle(icon: .thinking, text: "Thinking")
            } content: {
                Text(text).font(Theme.Typeface.md).foregroundStyle(Theme.textSecondary).textSelection(.enabled)
            }
        case let .tool(tool):
            ToolRow(tool: tool)
        case let .approval(approval):
            ApprovalCard(approval: approval)
        case let .notice(_, text):
            Text(text).font(Theme.Typeface.sm).foregroundStyle(Theme.textTertiary).frame(maxWidth: .infinity)
        }
    }
}

/// A tool call: an icon for its kind, what it acted on; open, its output in mono with Copy.
struct ToolRow: View {
    let tool: ToolPart

    var body: some View {
        Collapsible {
            HStack(spacing: Theme.Space.s2) {
                CollapsibleTitle(icon: icon, text: summary, mono: summary.hasPrefix("$ "), tone: tool.isError ? .danger : nil)
                Spacer(minLength: 0)
                if tool.output == nil { Spinner(tone: .running) }
            }
        } content: {
            if let output = tool.output, !output.isEmpty {
                CodeBlock(text: String(output.prefix(4000)), language: nil, tone: tool.isError ? .danger : nil)
            } else {
                Text(tool.output == nil ? "Running…" : "No output").font(Theme.Typeface.sm).foregroundStyle(Theme.textTertiary)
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
        // A command's own description ("Write the lane-drop e2e") reads better than the command.
        if tool.name == "Bash", let d = input["description"]?.stringValue, !d.isEmpty { return d }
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


/// Quiet actions under the agent's last answer (Calm 4): Copy, and More (Share). No Retry: the host
/// has no call to run a turn again.
struct MessageActions: View {
    let text: String
    @Environment(\.showToast) private var showToast

    var body: some View {
        HStack(spacing: 0) {
            IconButton(.copy, label: "Copy", size: .md) {
                UIPasteboard.general.string = text
                showToast("Copied")
            }
            .accessibilityIdentifier("message-copy")
            Menu {
                ShareLink(item: text) { Text("Share") }
            } label: {
                Icon(.more)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("More")
            .accessibilityIdentifier("message-more")
        }
        .padding(.leading, -Theme.Space.s3)
    }
}
