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

/// An approval inline in its turn (spec §7.3): a tool call to allow (Deny / Allow folder / Always /
/// Approve, as the host offers), Claude's questions as choices, or a plan to approve or send back.
/// Once answered (or its turn ended) it shows what was decided. While it waits it is a warning-toned
/// card; answered, a plain one.
struct ApprovalCard: View {
    let approval: ApprovalPart
    @Environment(\.turnRunning) private var turnRunning
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var answerable: Bool { approval.decision == nil && (turnRunning || approval.app) }
    var busy: Bool { model.answering.contains(approval.requestId) || !host.isConnected }

    var body: some View {
        Card(tone: answerable ? .warning : nil, inset: Theme.Space.s3) {
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                HStack(spacing: Theme.Space.s2) {
                    Icon(icon, weight: answerable ? .fill : .regular)
                        .foregroundStyle(answerable ? Theme.status(.warning).fg : Theme.textMuted)
                    Text(title)
                        .font(Theme.Typeface.title)
                        .foregroundStyle(Theme.text)
                    Spacer(minLength: 0)
                    if model.answering.contains(approval.requestId) { Spinner(tone: .warning) }
                }
                if answerable {
                    if approval.isQuestion {
                        QuestionForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                    } else if approval.isPlan {
                        PlanForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                    } else {
                        summary
                        ToolDecisionButtons(approval: approval, busy: busy) { model.respond(approval, .decide($0), on: host.connection) }
                    }
                } else {
                    if !approval.isQuestion, !approval.isPlan { summary }
                    HStack(spacing: Theme.Space.s1) {
                        Icon(statusIcon, size: .sm)
                        Text(status)
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-\(approval.requestId)")
    }

    @ViewBuilder var summary: some View {
        if let path = approval.path {
            Text(path).font(Theme.Typeface.mono).foregroundStyle(Theme.text).lineLimit(3)
        } else if let command = approval.input["command"]?.stringValue {
            Text("$ \(command)").font(Theme.Typeface.mono).foregroundStyle(Theme.text).lineLimit(4)
        }
        if approval.reason == "outside-cwd" {
            HStack(spacing: Theme.Space.s1) {
                Icon(.warning, size: .sm)
                Text("Outside the project folder")
            }
            .font(Theme.Typeface.sm)
            .foregroundStyle(Theme.status(.warning).fg)
        }
        if approval.allowAlways == .folder, let folder = approval.folder {
            Text("Allow folder grants \(folder), writes included").font(Theme.Typeface.sm).foregroundStyle(Theme.textMuted).lineLimit(2)
        }
    }

    var icon: IconName {
        if approval.isQuestion { return .question }
        if approval.isPlan { return .plan }
        return answerable ? .ask : .trusted
    }

    var statusIcon: IconName {
        switch approval.decision {
        case "deny"?: return .deny
        case nil, "cancelled"?: return .close
        default: return .approve
        }
    }

    var title: String {
        if approval.isQuestion { return "Question" }
        if approval.isPlan { return "Plan to approve" }
        return "\(approval.toolName) needs approval"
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

/// Deny (danger, secondary) and Approve (primary) side by side, the extra grants between; stacked
/// when they don't fit (large Dynamic Type).
struct ToolDecisionButtons: View {
    let approval: ApprovalPart
    let busy: Bool
    let decide: (ApprovalDecision) -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.s2) { buttons(fullWidth: false) }
            VStack(alignment: .leading, spacing: Theme.Space.s2) { buttons(fullWidth: true) }
        }
        .disabled(busy)
    }

    @ViewBuilder func buttons(fullWidth: Bool) -> some View {
        ForEach(approval.offeredDecisions, id: \.self) { d in
            switch d {
            case .deny:
                SecondaryButton("Deny", icon: .deny, tone: .danger, fullWidth: fullWidth) { decide(.deny) }
                    .accessibilityIdentifier("approval-deny")
            case .approveFolder:
                SecondaryButton("Allow folder", icon: .approveFolder, fullWidth: fullWidth) { decide(.approveFolder) }
                    .accessibilityIdentifier("approval-allow-folder")
            case .approveAlways:
                SecondaryButton("Always", icon: .trusted, fullWidth: fullWidth) { decide(.approveAlways) }
                    .accessibilityIdentifier("approval-approve-always")
            case .approve:
                PrimaryButton("Approve", icon: .approve, fullWidth: fullWidth) { decide(.approve) }
                    .accessibilityIdentifier("approval-approve")
            }
        }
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
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                VStack(alignment: .leading, spacing: Theme.Space.s1_5) {
                    if !q.header.isEmpty { Text(q.header).font(Theme.Typeface.sm.weight(.semibold)).foregroundStyle(Theme.textMuted) }
                    Text(q.question).font(Theme.Typeface.body).foregroundStyle(Theme.text)
                    if q.multiSelect { Text("Choose any").font(Theme.Typeface.xs).foregroundStyle(Theme.textMuted) }
                    ForEach(q.options, id: \.label) { o in
                        optionRow(q, i, label: o.label, detail: o.description)
                    }
                    optionRow(q, i, label: nil, detail: "")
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
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                Icon(q.multiSelect ? (on ? .checkboxOn : .checkbox) : (on ? .radioOn : .radio), weight: on ? .fill : .regular)
                    .foregroundStyle(on ? Theme.tint : Theme.textMuted)
                VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                    Text(label ?? Questions.otherLabel).font(Theme.Typeface.body).foregroundStyle(Theme.text)
                    if !detail.isEmpty { Text(detail).font(Theme.Typeface.sm).foregroundStyle(Theme.textMuted) }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("question-\(i)-\(label ?? "other")")
    }
}

/// `ExitPlanMode`: the plan, then "Start with Auto", "Start with Ask", or "Revise" with what to change.
struct PlanForm: View {
    let approval: ApprovalPart
    let busy: Bool
    let answer: (ApprovalAnswer) -> Void
    @State private var revising = false
    @State private var feedback = ""

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            let plan = approval.planText
            if plan.isEmpty {
                Text("The plan is in the message above. Approve it to start, or say what to change.")
                    .font(Theme.Typeface.md).foregroundStyle(Theme.textMuted)
            } else {
                ScrollView {
                    MarkdownView(text: plan).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: Theme.Size.planBox)
                .padding(Theme.Space.s2)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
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
