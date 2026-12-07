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
/// Once answered (or its turn ended) it shows what was decided.
struct ApprovalCard: View {
    let approval: ApprovalPart
    @Environment(\.turnRunning) private var turnRunning
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var answerable: Bool { approval.decision == nil && (turnRunning || approval.app) }
    var busy: Bool { model.answering.contains(approval.requestId) || !host.isConnected }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Image(systemName: icon).foregroundStyle(answerable ? .orange : .secondary)
                Text(title).font(.subheadline.weight(.semibold))
                Spacer()
                if model.answering.contains(approval.requestId) { ProgressView().controlSize(.mini) }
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
                Text(status).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(answerable ? 0.12 : 0.05), in: RoundedRectangle(cornerRadius: 10))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-\(approval.requestId)")
    }

    @ViewBuilder var summary: some View {
        if let path = approval.path {
            Text(path).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(3)
        } else if let command = approval.input["command"]?.stringValue {
            Text("$ \(command)").font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(4)
        }
        if approval.reason == "outside-cwd" {
            Text("Outside the project folder").font(.caption).foregroundStyle(.orange)
        }
        if approval.allowAlways == .folder, let folder = approval.folder {
            Text("Allow folder grants \(folder), writes included").font(.caption).foregroundStyle(.secondary).lineLimit(2)
        }
    }

    var icon: String {
        if approval.isQuestion { return "questionmark.bubble" }
        if approval.isPlan { return "list.clipboard" }
        return answerable ? "hand.raised" : "checkmark.shield"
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

struct ToolDecisionButtons: View {
    let approval: ApprovalPart
    let busy: Bool
    let decide: (ApprovalDecision) -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack { buttons }
            VStack(alignment: .leading) { buttons }
        }
        .disabled(busy)
    }

    @ViewBuilder var buttons: some View {
        ForEach(approval.offeredDecisions, id: \.self) { d in
            switch d {
            case .deny:
                Button(role: .destructive) { decide(.deny) } label: { Label("Deny", systemImage: "xmark") }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("approval-deny")
            case .approveFolder:
                Button { decide(.approveFolder) } label: { Label("Allow folder", systemImage: "folder.badge.checkmark") }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("approval-allow-folder")
            case .approveAlways:
                Button { decide(.approveAlways) } label: { Label("Always", systemImage: "checkmark.shield") }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("approval-approve-always")
            case .approve:
                Button { decide(.approve) } label: { Label("Approve", systemImage: "checkmark") }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("approval-approve")
            }
        }
        .controlSize(.small)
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
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(qs.enumerated()), id: \.offset) { i, q in
                VStack(alignment: .leading, spacing: 6) {
                    if !q.header.isEmpty { Text(q.header.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
                    Text(q.question).font(.callout)
                    if q.multiSelect { Text("Choose any").font(.caption2).foregroundStyle(.secondary) }
                    ForEach(q.options, id: \.label) { o in
                        optionRow(q, i, label: o.label, detail: o.description)
                    }
                    optionRow(q, i, label: nil, detail: "")
                    if choice(i).other {
                        TextField("Your answer", text: otherBinding(i), axis: .vertical)
                            .textFieldStyle(.roundedBorder)
                            .accessibilityIdentifier("question-other-\(i)")
                    }
                }
            }
            HStack {
                Button("Skip", role: .destructive) { answer(.skip) }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("question-skip")
                Spacer()
                Button {
                    if let a = Questions.answers(qs, choices) { answer(.answers(a)) }
                } label: { Label("Send", systemImage: "paperplane") }
                    .buttonStyle(.borderedProminent)
                    .disabled(Questions.answers(qs, choices) == nil)
                    .accessibilityIdentifier("question-send")
            }
            .controlSize(.small)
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
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: q.multiSelect ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .foregroundStyle(on ? Color.accentColor : .secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label ?? Questions.otherLabel).foregroundStyle(.primary)
                    if !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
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
        VStack(alignment: .leading, spacing: 10) {
            let plan = approval.planText
            if plan.isEmpty {
                Text("The plan is in the message above. Approve it to start, or say what to change.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                ScrollView {
                    MarkdownView(text: plan).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 320)
                .padding(8)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            }
            if revising {
                TextField("What should change?", text: $feedback, axis: .vertical)
                    .lineLimit(2 ... 6)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("plan-feedback-input")
                HStack {
                    Button("Cancel") { revising = false }.buttonStyle(.bordered)
                    Spacer()
                    Button { answer(.revisePlan(feedback: feedback)) } label: { Label("Send back", systemImage: "arrow.uturn.backward") }
                        .buttonStyle(.borderedProminent)
                        .disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("plan-feedback-send")
                }
                .controlSize(.small)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack { planButtons }
                    VStack(alignment: .leading) { planButtons }
                }
                .controlSize(.small)
            }
        }
        .disabled(busy)
    }

    @ViewBuilder var planButtons: some View {
        Button { revising = true } label: { Label("Revise", systemImage: "pencil") }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("plan-revise")
        Button { answer(.approvePlan(.ask)) } label: { Label("Start with Ask", systemImage: "hand.raised") }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("plan-approve-ask")
        Button { answer(.approvePlan(.auto)) } label: { Label("Start with Auto", systemImage: "checkmark") }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("plan-approve-auto")
    }
}
