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

/// An approval inline in its turn (spec §7.3; Calm "Approval card", the consent pattern): a tool
/// call to allow, Claude's questions as choices, or a plan to approve or send back. While it waits
/// it is the full card (who, what, where, what happens if you deny it, then the actions); once
/// answered (or its turn ended) it collapses to one line saying what was decided.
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
                    VStack(alignment: .leading, spacing: 14) {
                        if approval.isQuestion {
                            FormHeader(title: "Question", pill: "Needs your answer", answering: answering)
                            QuestionForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                        } else if approval.isPlan {
                            FormHeader(title: "Plan", pill: "Needs approval", answering: answering)
                            PlanForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                        } else {
                            toolApproval
                        }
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

    @ViewBuilder private var toolApproval: some View {
        let ask = ask
        ToolHeader(icon: ask.icon, agent: AgentName.from(model: thread?.model), wants: ask.wants, answering: answering)
        Text(ask.title)
            .font(Theme.Typeface.title3)
            .tracking(Theme.Tracking.title3)
            .foregroundStyle(Theme.text)
            .fixedSize(horizontal: false, vertical: true)
        DetailList(rows: detailRows)
        Text("If you deny it, the agent stops and asks what to do instead.")
            .font(Theme.Typeface.base)
            .foregroundStyle(Theme.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        ToolDecisionButtons(approval: approval, busy: busy) { model.respond(approval, .decide($0), on: host.connection) }
    }

    private var detailRows: [DetailRow] {
        var rows: [DetailRow] = []
        if let command = approval.input["command"]?.stringValue, approval.path == nil {
            rows.append(DetailRow(label: "Runs", value: command, mono: true, lines: 4))
        } else if let path = ask.file {
            rows.append(DetailRow(label: "File", value: path, mono: true, lines: 3))
        }
        if let project = host.projects.first(where: { $0.id == thread?.projectId })?.name {
            rows.append(DetailRow(label: "Where", value: project))
        }
        if let card = thread?.card {
            rows.append(DetailRow(label: "Card", value: card.title))
        }
        if approval.reason == "outside-cwd" {
            rows.append(DetailRow(label: nil, value: "Outside the project folder", warning: true))
        }
        return rows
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

    init(_ approval: ApprovalPart) {
        let input = approval.input
        let file = approval.path ?? input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue ?? input["path"]?.stringValue
        let name = file.map { ($0 as NSString).lastPathComponent }
        self.file = file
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

/// The tool approval's header: the tool's tile, the agent and what it wants, the "Needs approval"
/// pill (the pill drops under the words when they don't fit, at large Dynamic Type).
private struct ToolHeader: View {
    let icon: IconName
    let agent: String
    let wants: String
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
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(agent)
                    .font(Theme.Typeface.md.weight(.medium))
                    .foregroundStyle(Theme.text)
                Text(wants)
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// A question's or a plan's header: its word and the pill.
private struct FormHeader: View {
    let title: String
    let pill: String
    let answering: Bool

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            Text(title)
                .font(Theme.Typeface.callout.weight(.semibold))
                .foregroundStyle(Theme.text)
            Spacer(minLength: Theme.Space.s2)
            NeedsPill(text: pill, answering: answering)
        }
    }
}

/// "Needs approval" / "Needs your answer": the warning solid StatePill, a spinner beside it while
/// the answer is on its way.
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

/// One row of the approval's detail list: a label in `textSecondary`, then the value.
struct DetailRow: Identifiable {
    let label: String?
    let value: String
    var mono = false
    var lines = 2
    var warning = false
    var id: String { (label ?? "") + value }
}

/// The inset detail list on `subtle` (radius 14): 2–4 rows, hairlines between. A row's label sits
/// beside its value, or above it when they don't fit side by side.
private struct DetailList: View {
    let rows: [DetailRow]
    @ScaledMetric(relativeTo: .footnote) private var labelWidth: CGFloat = 52

    var body: some View {
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                    if i > 0 { Hairline() }
                    line(row).padding(.vertical, 9)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, Theme.Space.s1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.subtle, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
        }
    }

    @ViewBuilder private func line(_ row: DetailRow) -> some View {
        if row.warning {
            HStack(spacing: Theme.Space.s1_5) {
                Icon(.warning, size: .sm)
                Text(row.value).font(Theme.Typeface.base.weight(.medium))
            }
            .foregroundStyle(Theme.status(.warning).fg)
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
                    label(row).frame(width: labelWidth, alignment: .leading)
                    value(row)
                }
                VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                    label(row)
                    value(row)
                }
            }
        }
    }

    private func label(_ row: DetailRow) -> some View {
        Text(row.label ?? "").font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary).lineLimit(1)
    }

    private func value(_ row: DetailRow) -> some View {
        Text(row.value)
            .font(row.mono ? Theme.Typeface.mono : Theme.Typeface.base.weight(.medium))
            .foregroundStyle(Theme.text)
            .lineLimit(row.lines)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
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
        .background(Theme.elevated, in: CardShape())
        .overlay(CardShape().strokeBorder(Theme.border, lineWidth: Theme.hairline))
    }
}

/// Approve (primary) and Deny (secondary) side by side, stacked when they don't fit (large Dynamic
/// Type); "Allow this folder" and "Always allow" below as quiet text actions, when offered.
struct ToolDecisionButtons: View {
    let approval: ApprovalPart
    let busy: Bool
    let decide: (ApprovalDecision) -> Void

    private var offered: [ApprovalDecision] { approval.offeredDecisions }

    var body: some View {
        VStack(spacing: Theme.Space.s2) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Theme.Space.s2) { mainButtons }
                VStack(spacing: Theme.Space.s2) { mainButtons }
            }
            if offered.contains(.approveFolder) || offered.contains(.approveAlways) {
                VStack(spacing: 0) {
                    if offered.contains(.approveFolder) {
                        QuietAction("Allow this folder", icon: .approveFolder) { decide(.approveFolder) }
                            .accessibilityIdentifier("approval-allow-folder")
                        if let folder = approval.folder {
                            Text("Allow folder grants \(folder), writes included")
                                .font(Theme.Typeface.sm)
                                .foregroundStyle(Theme.textTertiary)
                                .multilineTextAlignment(.center)
                                .lineLimit(2)
                        }
                    }
                    if offered.contains(.approveAlways) {
                        QuietAction("Always allow", icon: .trusted) { decide(.approveAlways) }
                            .accessibilityIdentifier("approval-approve-always")
                    }
                }
                .frame(maxWidth: .infinity)
            }
        }
        .disabled(busy)
    }

    @ViewBuilder private var mainButtons: some View {
        PrimaryButton("Approve", fullWidth: true, size: .small) { decide(.approve) }
            .accessibilityIdentifier("approval-approve")
        SecondaryButton("Deny", fullWidth: true, size: .small) { decide(.deny) }
            .accessibilityIdentifier("approval-deny")
    }
}

/// A quiet text action under the approval's buttons (Calm tertiary): a small icon and 13 pt words in
/// `textSecondary`, a 44 pt touch.
private struct QuietAction: View {
    let title: String
    let icon: IconName
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    init(_ title: String, icon: IconName, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Space.s1_5) {
                Icon(icon, size: .sm)
                Text(title)
            }
            .font(Theme.Typeface.base)
            .foregroundStyle(isEnabled ? Theme.textSecondary : Theme.textDisabled)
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
                    .strokeBorder(on ? Color.clear : Theme.iconMuted, lineWidth: 1.5)
                if on {
                    Icon(.check, size: .sm).foregroundStyle(Theme.onTint)
                }
            } else {
                Circle().fill(on ? Theme.tint : Color.clear)
                Circle().strokeBorder(on ? Color.clear : Theme.iconMuted, lineWidth: 1.5)
                if on {
                    Circle().fill(Theme.onTint).frame(width: side * 0.4, height: side * 0.4)
                }
            }
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}

/// `AskUserQuestion`: each question's options (one or several), "Other" with words, then Send.
struct QuestionForm: View {
    let approval: ApprovalPart
    let busy: Bool
    let answer: (ApprovalAnswer) -> Void
    @State private var choices: [QuestionChoice] = []

    var questions: [Question] { Questions.parse(approval.input) }

    var body: some View {
        let qs = questions
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    if !q.header.isEmpty {
                        Text(q.header).font(Theme.Typeface.sm.weight(.medium)).foregroundStyle(Theme.textTertiary)
                    }
                    Text(q.question)
                        .font(Theme.Typeface.callout.weight(.medium))
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                    if q.multiSelect { Text("Choose any").font(Theme.Typeface.sm).foregroundStyle(Theme.textSecondary) }
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(q.options, id: \.label) { o in
                            optionRow(q, i, label: o.label, detail: o.description)
                        }
                        optionRow(q, i, label: nil, detail: "")
                    }
                    if choice(i).other {
                        TextField("Your answer", text: otherBinding(i), axis: .vertical)
                            .themedField()
                            .accessibilityIdentifier("question-other-\(i)")
                    }
                }
            }
            HStack(spacing: Theme.Space.s2) {
                SecondaryButton("Skip", tone: .danger) { answer(.skip) }
                    .accessibilityIdentifier("question-skip")
                Spacer()
                PrimaryButton("Send", icon: .send) {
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

    func optionRow(_ q: Question, _ i: Int, label: String?, detail: String) -> some View {
        let c = choice(i)
        let on = label.map { c.picked.contains($0) } ?? c.other
        return Button {
            guard i < choices.count else { return }
            choices[i] = Questions.toggle(q, choices[i], label)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
                ChoiceMark(multi: q.multiSelect, on: on)
                    .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 5 }
                VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                    Text(label ?? Questions.otherLabel).font(Theme.Typeface.callout).foregroundStyle(Theme.text)
                    if !detail.isEmpty { Text(detail).font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary) }
                }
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

/// `ExitPlanMode`: the plan, then "Revise", "Start with Ask" or "Start with Auto" (Revise asks what
/// to change).
struct PlanForm: View {
    let approval: ApprovalPart
    let busy: Bool
    let answer: (ApprovalAnswer) -> Void
    @State private var revising = false
    @State private var feedback = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            let plan = approval.planText
            if plan.isEmpty {
                Text("The plan is in the message above. Approve it to start, or say what to change.")
                    .font(Theme.Typeface.md).foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView {
                    MarkdownView(text: plan).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: Theme.Size.planBox)
                .padding(Theme.Space.s4)
                .background(Theme.subtle, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
            }
            if revising {
                TextField("What should change?", text: $feedback, axis: .vertical)
                    .lineLimit(2 ... 6)
                    .themedField()
                    .accessibilityIdentifier("plan-feedback-input")
                HStack(spacing: Theme.Space.s2) {
                    SecondaryButton("Cancel") { revising = false }
                    Spacer()
                    PrimaryButton("Send back", icon: .discard) { answer(.revisePlan(feedback: feedback)) }
                        .disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("plan-feedback-send")
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Theme.Space.s2) { planButtons(fullWidth: false) }
                    VStack(alignment: .leading, spacing: Theme.Space.s2) { planButtons(fullWidth: true) }
                }
            }
        }
        .disabled(busy)
    }

    @ViewBuilder func planButtons(fullWidth: Bool) -> some View {
        SecondaryButton("Revise", icon: .edit, fullWidth: fullWidth) { revising = true }
            .accessibilityIdentifier("plan-revise")
        SecondaryButton("Start with Ask", icon: .ask, fullWidth: fullWidth) { answer(.approvePlan(.ask)) }
            .accessibilityIdentifier("plan-approve-ask")
        PrimaryButton("Start with Auto", icon: .auto, fullWidth: fullWidth) { answer(.approvePlan(.auto)) }
            .accessibilityIdentifier("plan-approve-auto")
    }
}
