import AftermathKit
import SwiftUI

/// A thread's live transcript and its controls (spec §7.3, §7.4): composer, queue, Stop, inline
/// approvals, subagent Stop.
struct ThreadScreen: View {
    let host: HostModel
    let threadId: String
    @State private var model: ThreadModel

    init(host: HostModel, threadId: String, unsent: String? = nil, unsentError: String? = nil) {
        self.host = host
        self.threadId = threadId
        let m = ThreadModel(threadId: threadId)
        if let unsent { m.restoreUnsent(unsent, error: unsentError) }
        _model = State(initialValue: m)
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if !model.loaded {
                        HStack { Spacer(); ProgressView(); Spacer() }.padding(.top, 40)
                    } else if model.view.turns.isEmpty {
                        Text("No messages yet.").foregroundStyle(.secondary).padding(.top, 40)
                    }
                    ForEach(model.view.turns) { turn in
                        TurnSection(turn: turn)
                    }
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.footnote)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding()
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: model.view.lastSeq) {
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
        .navigationTitle(host.thread(threadId)?.title ?? "Thread")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            ComposerBar(host: host, model: model)
        }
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
        VStack(alignment: .leading, spacing: 10) {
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
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text(activity)
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("turn-activity")
            }
        case .failed:
            Label(turn.error ?? "The turn failed.", systemImage: "xmark.octagon")
                .font(.footnote)
                .foregroundStyle(.red)
        case .interrupted:
            Label(interruptedText, systemImage: "stop.circle")
                .font(.footnote)
                .foregroundStyle(.secondary)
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

struct UserBubble: View {
    let turn: AftermathKit.TurnView

    var body: some View {
        HStack {
            Spacer(minLength: 40)
            VStack(alignment: .trailing, spacing: 4) {
                if !turn.userText.isEmpty {
                    Text(turn.userText)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Color.accentColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 14))
                }
                ForEach(turn.userAttachments, id: \.id) { a in
                    if a.kind == "image" {
                        AttachmentImage(attachment: a)
                    } else {
                        Label(a.name, systemImage: "doc")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if let actor = turn.userActor {
                    Text("by \(actor.name) (remote)").font(.caption2).foregroundStyle(.tertiary)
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
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(tools, id: \.toolCallId) { ToolRow(tool: $0) }
                }
            } label: {
                Label("\(tools.count) commands", systemImage: "terminal")
                    .font(.subheadline)
            }
        case let .subagent(call, _, children, steps):
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(children, id: \.id) { SegmentView(segment: $0) }
                    if let report = call.output, !report.isEmpty, !repeatsLastText(report, children) {
                        MarkdownView(text: report)
                    }
                }
                .padding(.leading, 8)
            } label: {
                HStack {
                    Label(call.input["description"]?.stringValue ?? "Subagent", systemImage: "person.2")
                        .font(.subheadline)
                    Spacer()
                    if call.output == nil { ProgressView().controlSize(.mini) }
                    Text(steps == 1 ? "1 step" : "\(steps) steps").font(.caption).foregroundStyle(.secondary)
                    SubagentStopButton(runId: call.toolCallId)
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

struct PartRow: View {
    let part: PartView

    var body: some View {
        switch part {
        case let .text(_, text, _):
            MarkdownView(text: text)
        case let .reasoning(_, text, _):
            DisclosureGroup {
                Text(text).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
            } label: {
                Label("Thinking", systemImage: "brain").font(.subheadline).foregroundStyle(.secondary)
            }
        case let .tool(tool):
            ToolRow(tool: tool)
        case let .approval(approval):
            ApprovalCard(approval: approval)
        case let .notice(_, text):
            Text(text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
        }
    }
}

struct ToolRow: View {
    let tool: ToolPart

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 6) {
                if let output = tool.output, !output.isEmpty {
                    ScrollView(.horizontal) {
                        Text(String(output.prefix(4000)))
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(tool.isError ? .red : .primary)
                            .textSelection(.enabled)
                    }
                } else if tool.output == nil {
                    Text("Running…").font(.caption).foregroundStyle(.secondary)
                } else {
                    Text("No output").font(.caption).foregroundStyle(.secondary)
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon).foregroundStyle(tool.isError ? .red : .secondary)
                Text(summary).font(.system(.subheadline, design: tool.name == "Bash" ? .monospaced : .default)).lineLimit(1)
                Spacer(minLength: 0)
                if tool.output == nil { ProgressView().controlSize(.mini) }
            }
        }
    }

    var icon: String {
        switch tool.name {
        case "Bash": return "terminal"
        case "Read": return "doc.text"
        case "Edit", "Write", "MultiEdit": return "pencil"
        case "Grep", "Glob": return "magnifyingglass"
        case "WebFetch", "WebSearch": return "globe"
        default: return "wrench.and.screwdriver"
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
            Button { model.stopSubagent(runId, on: host.connection) } label: {
                Image(systemName: "stop.circle")
            }
            .buttonStyle(.borderless)
            .tint(.red)
            .disabled(model.stoppingSubagents.contains(runId) || !host.isConnected)
            .accessibilityLabel("Stop subagent")
            .accessibilityIdentifier("subagent-stop-\(runId)")
        }
    }
}

