import AftermathDesign
import AftermathKit
import SwiftUI

/// Whether the turn drawing a part still runs (an approval in it can be answered).
private struct TurnRunningKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var turnRunning: Bool {
        get { self[TurnRunningKey.self] }
        set { self[TurnRunningKey.self] = newValue }
    }
}

/// An approval inline in its turn (spec §7.3; Calm card 5, the consent pattern): a tool call to
/// allow, Claude's questions as choices, or a plan to run or send back. While it waits it is the
/// card (who, what, the command, then the actions); once answered (or its turn ended) it collapses
/// to one line saying what was decided.
struct ApprovalCard: View {
    let approval: ApprovalPart
    @Environment(\.turnRunning) private var turnRunning
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var answerable: Bool { approval.decision == nil && (turnRunning || approval.app) }
    var answering: Bool { model.answering.contains(approval.requestId) }
    var busy: Bool { answering || !host.isConnected }

    var body: some View {
        Group {
            if answerable {
                Card {
                    if approval.isQuestion {
                        QuestionForm(approval: approval, busy: busy, answering: answering) { model.respond(approval, $0, on: host.connection) }
                    } else if approval.isPlan {
                        PlanForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                    } else {
                        toolApproval
                    }
                }
            } else {
                AnsweredRow(icon: statusIcon, tone: statusTone, status: status, what: what)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-\(approval.requestId)")
    }

    // MARK: tool approval

    private var ask: ToolAsk { ToolAsk(approval) }
    private var thread: ThreadSummary? { host.thread(model.threadId) }

    private var toolApproval: some View {
        let ask = ask
        return VStack(alignment: .leading, spacing: Theme.Space.s5) {
            ToolHeader(icon: ask.icon, agent: AgentName.from(model: thread?.model), answering: answering)
            Text(ask.title)
                .font(Theme.Typeface.title3)
                .tracking(Theme.Tracking.title3)
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            if let subject = ask.subject {
                Text(subject)
                    .font(Theme.Typeface.mono)
                    .foregroundStyle(Theme.text)
                    .lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.vertical, Theme.Space.s4)
                    .background(Theme.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
            }
            if approval.reason == "outside-cwd" {
                HStack(spacing: Theme.Space.s1_5) {
                    Icon(.warning, size: .sm)
                    Text("Outside the project folder")
                }
                .font(Theme.Typeface.base.weight(.medium))
                .foregroundStyle(Theme.textSecondary)
            }
            ToolDecisionButtons(approval: approval, busy: busy) { model.respond(approval, .decide($0), on: host.connection) }
        }
    }

    // MARK: answered

    /// What the answered row names after its status: the tool's verb phrase, "Question" or "Plan".
    var what: String {
        if approval.isQuestion { return "Question" }
        if approval.isPlan { return "Plan" }
        return ask.title
    }

    var statusIcon: IconName {
        switch approval.decision {
        case "deny"?: return .deny
        case nil, "cancelled"?: return .close
        default: return .approve
        }
    }

    var statusTone: StatusTone? {
        switch approval.decision {
        case nil, "deny"?, "cancelled"?: return nil
        default: return .success
        }
    }

    var status: String {
        let by = approval.decidedBy.map { " by \($0.name) (remote)" } ?? ""
        switch approval.decision {
        case nil: return "Cancelled"
        case "approve"?:
            if approval.isQuestion { return "Answered\(by)" + (approval.answers.map { ": " + $0.values.sorted().joined(separator: "; ") } ?? "") }
            if approval.isPlan { return "Approved\(by)" + (approval.planMode.map { ", going on in \($0 == "ask" ? "Ask" : "Auto")" } ?? "") }
            return "Approved\(by)"
        case "approve-always"?: return "Always allowed\(by)"
        case "approve-folder"?: return "Allowed for this folder\(by)"
        case "deny"?:
            if let feedback = approval.feedback { return "Sent back\(by): \(feedback)" }
            return approval.isQuestion ? "Skipped\(by)" : "Denied\(by)"
        case "cancelled"?: return "Cancelled"
        case let other?: return other
        }
    }
}

/// What a tool approval asks for, in words built only from the tool and its input (nothing the
/// host doesn't send): the header's "Wants to …" line, the title-3 verb phrase and the icon.
struct ToolAsk {
    let icon: IconName
    let wants: String
    let title: String
    let file: String?
    /// What it acts on, shown in mono in the card's well: the command, the file, the page or the
    /// pattern; nil when the input names none.
    let subject: String?

    init(_ approval: ApprovalPart) {
        let input = approval.input
        let file = approval.path ?? input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue ?? input["path"]?.stringValue
        let name = file.map { ($0 as NSString).lastPathComponent }
        self.file = file
        if let command = input["command"]?.stringValue, approval.path == nil {
            subject = command
        } else {
            subject = file ?? input["url"]?.stringValue ?? input["pattern"]?.stringValue ?? input["query"]?.stringValue
        }
        switch approval.toolName {
        case "Bash":
            icon = .terminal; wants = "Wants to run a command"; title = "Run a command"
        case "Edit", "MultiEdit", "NotebookEdit":
            icon = .edit; wants = "Wants to edit a file"; title = name.map { "Edit \($0)" } ?? "Edit a file"
        case "Write":
            icon = .edit; wants = "Wants to write a file"; title = name.map { "Write \($0)" } ?? "Write a file"
        case "Read":
            icon = .fileText; wants = "Wants to read a file"; title = name.map { "Read \($0)" } ?? "Read a file"
        case "Grep", "Glob":
            icon = .search; wants = "Wants to search files"; title = "Search files"
        case "WebFetch":
            icon = .web; wants = "Wants to fetch a page"; title = "Fetch a page"
        case "WebSearch":
            icon = .web; wants = "Wants to search the web"; title = "Search the web"
        case "Task", "Agent":
            icon = .agent; wants = "Wants to start a subagent"; title = "Start a subagent"
        default:
            icon = .tool; wants = "Wants to use a tool"; title = "Use \(ToolAsk.shortName(approval.toolName))"
        }
    }

    /// An MCP tool's own name (`mcp__server__tool` → `tool`); others as they are.
    static func shortName(_ tool: String) -> String {
        guard tool.hasPrefix("mcp__"), let last = tool.components(separatedBy: "__").last, !last.isEmpty else { return tool }
        return last
    }
}

/// The agent a thread runs, named from its model id (the host sends no agent per thread): Claude's
/// models are Claude Code's, OpenAI's Codex's; "Agent" when it can't tell.
enum AgentName {
    static func from(model: String?) -> String {
        let m = (model ?? "").lowercased()
        if ["claude", "opus", "sonnet", "haiku", "fable"].contains(where: { m.contains($0) }) { return "Claude Code" }
        if m.contains("codex") || m.hasPrefix("gpt") || m.hasPrefix("o3") || m.hasPrefix("o4") { return "Codex" }
        return "Agent"
    }
}

/// The tool approval's header (Calm 5): the tool's tile, the agent, the neutral "Needs approval"
/// pill (it drops under the name when they don't fit, at large Dynamic Type).
private struct ToolHeader: View {
    let icon: IconName
    let agent: String
    let answering: Bool

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.s3) {
                who
                Spacer(minLength: Theme.Space.s2)
                NeedsPill(text: "Needs approval", answering: answering)
            }
            VStack(alignment: .leading, spacing: Theme.Space.s2) {
                who
                NeedsPill(text: "Needs approval", answering: answering)
            }
        }
    }

    private var who: some View {
        HStack(spacing: Theme.Space.s3) {
            RowTile(icon: icon)
            Text(agent)
                .font(Theme.Typeface.callout.weight(.medium))
                .foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// "Needs approval": the neutral needs-you pill, a spinner beside it while the answer is on its way.
private struct NeedsPill: View {
    let text: String
    let answering: Bool

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            if answering { Spinner(tone: .neutral) }
            StatusBadge(text: text, tone: .warning)
        }
    }
}

/// An answered (or ended) approval: one line on the `elevated` card, what was decided then what it
/// was about.
private struct AnsweredRow: View {
    let icon: IconName
    let tone: StatusTone?
    let status: String
    let what: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
            Icon(icon, size: .sm)
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textSecondary)
            (Text(status).foregroundStyle(Theme.text) + Text("  ·  \(what)").foregroundStyle(Theme.textTertiary))
                .font(Theme.Typeface.base)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .raisedSurface(in: CardShape())
    }
}

/// Approve (primary) and Deny (secondary) side by side, stacked when they don't fit (large Dynamic
/// Type); "Allow <folder>" and "Always allow this command" below as quiet text, when offered.
struct ToolDecisionButtons: View {
    let approval: ApprovalPart
    let busy: Bool
    let decide: (ApprovalDecision) -> Void

    private var offered: [ApprovalDecision] { approval.offeredDecisions }

    var body: some View {
        VStack(spacing: Theme.Space.s2) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Theme.Space.s3) { mainButtons }
                VStack(spacing: Theme.Space.s2) { mainButtons }
            }
            if offered.contains(.approveFolder) || offered.contains(.approveAlways) {
                VStack(spacing: 0) {
                    if offered.contains(.approveFolder) {
                        QuietAction(folderTitle) { decide(.approveFolder) }
                            .accessibilityIdentifier("approval-allow-folder")
                    }
                    if offered.contains(.approveAlways) {
                        QuietAction(approval.toolName == "Bash" ? "Always allow this command" : "Always allow this tool") { decide(.approveAlways) }
                            .accessibilityIdentifier("approval-approve-always")
                    }
                }
                .frame(maxWidth: .infinity)
            }
        }
        .disabled(busy)
    }

    /// "Allow <folder>": the folder it grants (writes included), by name.
    private var folderTitle: String {
        guard let folder = approval.folder else { return "Allow this folder" }
        let name = (folder as NSString).lastPathComponent
        return name.isEmpty ? "Allow this folder" : "Allow all of \(name)"
    }

    @ViewBuilder private var mainButtons: some View {
        PrimaryButton("Approve", fullWidth: true) { decide(.approve) }
            .accessibilityIdentifier("approval-approve")
        SecondaryButton("Deny", fullWidth: true) { decide(.deny) }
            .accessibilityIdentifier("approval-deny")
    }
}

/// A quiet text action under the approval's buttons (Calm tertiary): 15 pt words in
/// `textSecondary`, a 44 pt touch.
private struct QuietAction: View {
    let title: String
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    init(_ title: String, action: @escaping () -> Void) {
        self.title = title
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(Theme.Typeface.md)
                .foregroundStyle(isEnabled ? Theme.textSecondary : Theme.textDisabled)
                .multilineTextAlignment(.center)
                .padding(.horizontal, Theme.Space.s3)
                .frame(minHeight: Theme.Size.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// Calm's radio button and checkbox (20 pt, scaled): a ring (or rounded square) in the muted icon
/// colour; on, the primary fill with a dot (or a check) in the primary's text colour.
private struct ChoiceMark: View {
    let multi: Bool
    let on: Bool
    @ScaledMetric(relativeTo: .subheadline) private var side: CGFloat = 20

    var body: some View {
        ZStack {
            if multi {
                RoundedRectangle(cornerRadius: side * 0.3, style: .continuous)
                    .fill(on ? Theme.tint : Color.clear)
                RoundedRectangle(cornerRadius: side * 0.3, style: .continuous)
                    .strokeBorder(on ? Color.clear : Theme.iconMuted, lineWidth: Theme.hairline * 1.5)
                if on {
                    Icon(.check, size: .sm).foregroundStyle(Theme.onTint)
                }
            } else {
                Circle().fill(on ? Theme.tint : Color.clear)
                Circle().strokeBorder(on ? Color.clear : Theme.iconMuted, lineWidth: Theme.hairline * 1.5)
                if on {
                    Circle().fill(Theme.onTint).frame(width: side * 0.4, height: side * 0.4)
                }
            }
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}

/// `AskUserQuestion` (Calm 5): each question and its options (one or several; no descriptions),
/// "Other" with words, then Skip / Send.
struct QuestionForm: View {
    let approval: ApprovalPart
    let busy: Bool
    var answering = false
    let answer: (ApprovalAnswer) -> Void
    @State private var choices: [QuestionChoice] = []

    var questions: [Question] { Questions.parse(approval.input) }

    var body: some View {
        let qs = questions
        VStack(alignment: .leading, spacing: Theme.Space.s5) {
            ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    Text(q.question)
                        .font(Theme.Typeface.callout.weight(.medium))
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(q.options, id: \.label) { o in
                            optionRow(q, i, label: o.label)
                        }
                        optionRow(q, i, label: nil)
                    }
                    if choice(i).other {
                        TextField("Your answer", text: otherBinding(i), axis: .vertical)
                            .themedField()
                            .accessibilityIdentifier("question-other-\(i)")
                    }
                }
            }
            HStack(spacing: Theme.Space.s2) {
                SecondaryButton("Skip") { answer(.skip) }
                    .accessibilityIdentifier("question-skip")
                Spacer()
                if answering { Spinner(tone: .neutral) }
                PrimaryButton("Send") {
                    if let a = Questions.answers(qs, choices) { answer(.answers(a)) }
                }
                .disabled(Questions.answers(qs, choices) == nil)
                .accessibilityIdentifier("question-send")
            }
        }
        .disabled(busy)
        .onAppear { if choices.count != qs.count { choices = Array(repeating: QuestionChoice(), count: qs.count) } }
    }

    func choice(_ i: Int) -> QuestionChoice { i < choices.count ? choices[i] : QuestionChoice() }

    func otherBinding(_ i: Int) -> Binding<String> {
        Binding(get: { choice(i).otherText }, set: { v in
            guard i < choices.count else { return }
            choices[i].otherText = v
        })
    }

    func optionRow(_ q: Question, _ i: Int, label: String?) -> some View {
        let c = choice(i)
        let on = label.map { c.picked.contains($0) } ?? c.other
        return Button {
            guard i < choices.count else { return }
            choices[i] = Questions.toggle(q, choices[i], label)
        } label: {
            HStack(spacing: Theme.Space.s3) {
                ChoiceMark(multi: q.multiSelect, on: on)
                Text(label ?? Questions.otherLabel)
                    .font(Theme.Typeface.callout)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.vertical, Theme.Space.s1)
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("question-\(i)-\(label ?? "other")")
    }
}

/// `ExitPlanMode` (Calm 5): the plan's steps, Run (goes on in Auto), Change (asks what to change)
/// and the quiet "Run and ask before edits" (goes on in Ask).
struct PlanForm: View {
    let approval: ApprovalPart
    let busy: Bool
    let answer: (ApprovalAnswer) -> Void
    @State private var revising = false
    @State private var feedback = ""

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            let plan = approval.planText
            if !plan.isEmpty {
                ScrollView {
                    MarkdownView(text: plan).frame(maxWidth: .infinity, alignment: .leading)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: Theme.Size.planBox)
                .padding(Theme.Space.s4)
                .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .padding(.bottom, Theme.Space.s1)
            }
            if revising {
                TextField("What should change?", text: $feedback, axis: .vertical)
                    .lineLimit(2 ... 6)
                    .themedField()
                    .accessibilityIdentifier("plan-feedback-input")
                HStack(spacing: Theme.Space.s2) {
                    SecondaryButton("Cancel") { revising = false }
                    Spacer()
                    PrimaryButton("Send back") { answer(.revisePlan(feedback: feedback)) }
                        .disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("plan-feedback-send")
                }
            } else {
                VStack(spacing: Theme.Space.s3) {
                    PrimaryButton("Run", fullWidth: true) { answer(.approvePlan(.auto)) }
                        .accessibilityIdentifier("plan-approve-auto")
                    SecondaryButton("Change", fullWidth: true) { revising = true }
                        .accessibilityIdentifier("plan-revise")
                    Button("Run and ask before edits") { answer(.approvePlan(.ask)) }
                        .buttonStyle(.text)
                        .multilineTextAlignment(.center)
                        .frame(minHeight: Theme.Size.touch)
                        .accessibilityIdentifier("plan-approve-ask")
                }
                .frame(maxWidth: .infinity)
            }
        }
        .disabled(busy)
    }
}
