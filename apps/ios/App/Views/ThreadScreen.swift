import AftermathKit
import SwiftUI

/// A thread's live transcript, read-only in M2 (spec §7.3, §7.4).
struct ThreadScreen: View {
    let host: HostModel
    let threadId: String
    @State private var model: ThreadModel

    init(host: HostModel, threadId: String) {
        self.host = host
        self.threadId = threadId
        _model = State(initialValue: ThreadModel(threadId: threadId))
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
        .safeAreaInset(edge: .bottom) {
            if !host.isConnected {
                Text(host.stateText)
                    .font(.footnote)
                    .padding(8)
                    .frame(maxWidth: .infinity)
                    .background(.thinMaterial)
            }
        }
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
                    Label(a.name, systemImage: a.kind == "image" ? "photo" : "doc")
                        .font(.caption)
                        .foregroundStyle(.secondary)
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
            ApprovalRow(approval: approval)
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

/// An approval, read-only in M2 (answering comes with M3).
struct ApprovalRow: View {
    let approval: ApprovalPart

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: approval.decision == nil ? "hand.raised" : "checkmark.shield")
                    .foregroundStyle(approval.decision == nil ? .orange : .secondary)
                Text(title).font(.subheadline.weight(.semibold))
            }
            if let path = approval.path {
                Text(path).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(2)
            } else if let command = approval.input["command"]?.stringValue {
                Text("$ \(command)").font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(3)
            }
            Text(status).font(.caption).foregroundStyle(approval.decision == nil ? .orange : .secondary)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(approval.decision == nil ? 0.12 : 0.05), in: RoundedRectangle(cornerRadius: 10))
        .accessibilityIdentifier("approval-\(approval.requestId)")
    }

    var title: String {
        switch approval.toolName {
        case "AskUserQuestion": return "Question"
        case "ExitPlanMode": return "Plan to approve"
        default: return "\(approval.toolName) needs approval"
        }
    }

    var status: String {
        let by = approval.decidedBy.map { " by \($0.name) (remote)" } ?? ""
        switch approval.decision {
        case nil: return "Waiting — answer on the Mac"
        case "approve"?: return "Approved\(by)"
        case "approve-always"?: return "Always allowed\(by)"
        case "approve-folder"?: return "Allowed for this folder\(by)"
        case "deny"?: return approval.feedback.map { "Sent back\(by): \($0)" } ?? "Denied\(by)"
        case "cancelled"?: return "Cancelled"
        case let other?: return other
        }
    }
}
