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

/// An approval inline in its turn (spec §7.3): a tool call to allow, the agent's questions one at a
/// time, or a plan to start or send back. While it waits it is the card; once answered (or its turn
/// ended) it is one line saying what was decided.
struct ApprovalCard: View {
    let approval: ApprovalPart
    @State private var expanded = false
    @State private var long = false
    @Environment(\.turnRunning) private var turnRunning
    @Environment(ThreadModel.self) private var model
    @Environment(HostModel.self) private var host

    var answerable: Bool { approval.decision == nil && (turnRunning || approval.app) }
    var answering: Bool { model.answering.contains(approval.requestId) }
    var busy: Bool { answering || !host.isConnected }

    var body: some View {
        Group {
            if answerable {
                if approval.isQuestion {
                    QuestionForm(approval: approval, busy: busy, answering: answering) { model.respond(approval, $0, on: host.connection) }
                } else if approval.isPlan {
                    PlanForm(approval: approval, busy: busy) { model.respond(approval, $0, on: host.connection) }
                } else {
                    Card { toolApproval }
                }
            } else {
                AnsweredRow(state: statusState, status: status, what: what)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-\(approval.requestId)")
    }

    // MARK: tool approval

    private var ask: ToolAsk { ToolAsk(approval) }

    private var toolApproval: some View {
        let ask = ask
        return VStack(alignment: .leading, spacing: Theme.Space.s4) {
            HStack(alignment: .top, spacing: Theme.Space.s3) {
                StateShape(answering ? .working : .needsYou)
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    Text(ask.title + "?")
                        .messageFont(.step, weight: .bold)
                        .foregroundStyle(Theme.text)
                    if let folder = ask.folder {
                        Text("In \(folder)")
                            .messageFont(.sub)
                            .foregroundStyle(Theme.textTertiary)
                    }
                    if approval.reason == "outside-cwd" {
                        Text(ask.place.map { "Outside the project folder: \($0)" } ?? "Outside the project folder")
                            .messageFont(.sub)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            // What it acts on always shows, at least its start: nobody allows a command unseen.
            if let subject = ask.subject { subjectBox(subject, lines: ask.whole ? 8 : 2) }
            ToolDecisionButtons(approval: approval, busy: busy) { model.respond(approval, .decide($0), on: host.connection) }
        }
    }

    private func subjectBox(_ subject: String, lines: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(subject)
                .messageFont(.meta, mono: true)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(expanded ? nil : lines)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                // Longer than its first lines, at whatever size it is read: the whole text, measured.
                .background {
                    GeometryReader { shown in
                        Text(subject)
                            .messageFont(.meta, mono: true)
                            .fixedSize(horizontal: false, vertical: true)
                            .hidden()
                            .background {
                                GeometryReader { whole in
                                    Color.clear.onChange(of: whole.size.height > shown.size.height + Theme.hairline, initial: true) { _, cut in
                                        if !expanded { long = cut }
                                    }
                                }
                            }
                    }
                    .accessibilityHidden(true)
                }
            if long {
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: Theme.Space.s1) {
                        Text(expanded ? "Show less" : "Show all")
                        Icon(.chevronDown, size: .sm).rotationEffect(.degrees(expanded ? 180 : 0))
                    }
                    .messageFont(.sub)
                    .foregroundStyle(Theme.textTertiary)
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("approval-show")
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.top, Theme.Space.s3)
        .padding(.bottom, long ? 0 : Theme.Space.s3)
        .background(Theme.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
    }

    // MARK: answered

    /// What the answered row names after its status: the tool's verb phrase, "Question" or "Plan".
    var what: String {
        if approval.isQuestion { return "Question" }
        if approval.isPlan { return "Plan" }
        return ask.title
    }

    /// The answer's mark: done, or nothing came of it.
    var statusState: WorkState {
        switch approval.decision {
        case nil, "deny"?, "cancelled"?: return .queued
        default: return .done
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
/// host doesn't send).
struct ToolAsk {
    let title: String
    let file: String?
    /// What it acts on, shown in mono in the card's well: the command, the file, the page or the
    /// pattern, else the input as it is; nil when there is none.
    let subject: String?
    /// The path it was stopped for, when `subject` does not say it.
    let place: String?
    /// The folder a command runs in, when the agent names one.
    let folder: String?
    /// `subject` is the whole input, not the one thing the tool acts on.
    let whole: Bool

    /// A tool the phone doesn't know by its input: every value it was given, by name.
    private static func words(_ input: JSONValue) -> String? {
        guard case let .object(fields) = input, !fields.isEmpty else { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return fields.sorted { $0.key < $1.key }.map { key, value in
            "\(key): " + (value.stringValue ?? (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "")
        }.joined(separator: "\n")
    }

    init(_ approval: ApprovalPart) {
        let input = approval.input
        let file = approval.path ?? input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue ?? input["path"]?.stringValue
        let name = file.map { ($0 as NSString).lastPathComponent }
        self.file = file
        // Only a tool known to act on one thing is shown by it. Any other shows all it was given: a
        // path alone would hide what an MCP tool does there.
        let one: String? = switch approval.toolName {
        case "Bash": input["command"]?.stringValue
        case "Edit", "MultiEdit", "NotebookEdit", "Write", "Read":
            input["file_path"]?.stringValue ?? input["notebook_path"]?.stringValue
        case "WebFetch": input["url"]?.stringValue
        case "WebSearch": input["query"]?.stringValue
        default: nil
        }
        let known = one.flatMap { $0.isEmpty ? nil : $0 }
        subject = known ?? ToolAsk.words(input) ?? approval.path
        whole = known == nil
        place = approval.path == subject ? nil : approval.path
        folder = approval.toolName == "Bash" ? input["cwd"]?.stringValue : nil
        switch approval.toolName {
        case "Bash":
            // The agent's own words for what the command does, when it gave them.
            let said = input["description"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            title = said.isEmpty ? "Run a command" : said
        case "Edit", "MultiEdit", "NotebookEdit":
            title = name.map { "Edit \($0)" } ?? "Edit a file"
        case "Write":
            title = name.map { "Write \($0)" } ?? "Write a file"
        case "Read":
            title = name.map { "Read \($0)" } ?? "Read a file"
        case "Grep", "Glob":
            title = "Search files"
        case "WebFetch":
            title = "Fetch a page"
        case "WebSearch":
            title = "Search the web"
        case "Task", "Agent":
            title = "Start a subagent"
        default:
            title = "Use \(ToolAsk.shortName(approval.toolName))"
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

/// An answered (or ended) approval: one line, what was decided then what it was about.
private struct AnsweredRow: View {
    let state: WorkState
    let status: String
    let what: String

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.s3) {
            StateShape(state, size: Theme.Size.pillShape).frame(width: Theme.Size.stateColumn)
            Text("\(status), \(what)")
                .messageFont(.sub)
                .foregroundStyle(Theme.textTertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, Theme.Space.s1)
        .accessibilityElement(children: .combine)
    }
}

/// "Don't allow" and "Allow" side by side, stacked when they don't fit (large Dynamic
/// Type); "Allow <folder>" and "Always allow this command" below as quiet text, when offered.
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
        SecondaryButton("Don't allow", fullWidth: true, size: .small) { decide(.deny) }
            .accessibilityIdentifier("approval-deny")
        PrimaryButton("Allow", fullWidth: true, size: .small) { decide(.approve) }
            .accessibilityIdentifier("approval-approve")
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

/// `AskUserQuestion`: one question at a time ("1 of 2"), its options as rows, "Something else" with
/// words, then Skip and Next; the last one sends.
struct QuestionForm: View {
    let approval: ApprovalPart
    let busy: Bool
    var answering = false
    let answer: (ApprovalAnswer) -> Void
    @State private var choices: [QuestionChoice] = []
    @State private var at = 0
    @FocusState private var writing: Bool

    var questions: [Question] { Questions.parse(approval.input) }

    var body: some View {
        let qs = questions
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            if qs.indices.contains(at) {
                let q = qs[at]
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
                    Text(q.question)
                        .messageFont(weight: .semibold)
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityAddTraits(.isHeader)
                    if qs.count > 1 {
                        Text("\(at + 1) of \(qs.count)").messageFont(.meta).monospacedDigit().foregroundStyle(Theme.textTertiary)
                    }
                }
                VStack(spacing: Theme.Space.s2) {
                    ForEach(q.options, id: \.label) { option in row(q, option) }
                    other(q)
                }
            }
            HStack(spacing: Theme.Space.s2) {
                if at > 0 {
                    CircleButton(.chevronLeft, label: "Previous question") {
                        writing = false
                        at -= 1
                    }
                    .accessibilityIdentifier("question-back")
                }
                SecondaryButton(qs.count > 1 ? "Skip all" : "Skip", size: .large) { answer(.skip) }
                    .accessibilityIdentifier("question-skip")
                let last = at >= qs.count - 1
                PrimaryButton(last ? "Send" : "Next", fullWidth: true) {
                    writing = false
                    if !last { at += 1 } else if let a = Questions.answers(qs, choices) { answer(.answers(a)) }
                }
                .disabled(!qs.indices.contains(at) || Questions.answer(qs[at], choice(at)) == nil || answering)
                .accessibilityIdentifier(last ? "question-send" : "question-next")
            }
        }
        .disabled(busy)
        .onAppear { if choices.count != qs.count { choices = Array(repeating: QuestionChoice(), count: qs.count) } }
    }

    func choice(_ i: Int) -> QuestionChoice { i < choices.count ? choices[i] : QuestionChoice() }

    private func pick(_ q: Question, _ label: String?) {
        guard choices.indices.contains(at) else { return }
        choices[at] = Questions.toggle(q, choices[at], label)
    }

    private func row(_ q: Question, _ option: QuestionOption) -> some View {
        let on = choice(at).picked.contains(option.label)
        return Button {
            writing = false
            pick(q, option.label)
        } label: {
            HStack(spacing: Theme.Space.s3) {
                VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                    Text(option.label).messageFont(.step, weight: .semibold).foregroundStyle(Theme.text)
                    if !option.description.isEmpty {
                        Text(option.description).messageFont(.sub).foregroundStyle(on ? Theme.textSecondary : Theme.textTertiary)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if on {
                    Icon(.check, size: .sm)
                        .foregroundStyle(Theme.onTint)
                        .frame(width: Theme.Size.stateColumn, height: Theme.Size.stateColumn)
                        .background(Circle().fill(Theme.tint))
                }
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s3)
            .frame(minHeight: Theme.Size.buttonLarge)
            .background(on ? Theme.active : Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("question-\(at)-\(option.label)")
    }

    /// Writing in it is picking it; empty again, it is not picked.
    private func other(_ q: Question) -> some View {
        let words = Binding(get: { choice(at).otherText }, set: { v in
            guard choices.indices.contains(at) else { return }
            choices[at].otherText = v
            let has = !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if has != choices[at].other {
                if has { pick(q, nil) } else { choices[at].other = false }
            }
        })
        return TextField(text: words, axis: .vertical) { Text("Something else").foregroundStyle(Theme.textTertiary) }
            .messageFont(.step)
            .foregroundStyle(Theme.text)
            .focused($writing)
            .modifier(WritesInCard(writing: writing))
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s3)
            .frame(minHeight: Theme.Size.buttonLarge)
            .background(choice(at).other ? Theme.active : Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
            .accessibilityLabel("Something else")
            .accessibilityIdentifier("question-other-\(at)")
    }
}

/// Words being written in a card: the composer makes room, or it and the keyboard cover the card's
/// buttons.
private struct WritesInCard: ViewModifier {
    let writing: Bool
    @Environment(ThreadModel.self) private var model

    func body(content: Content) -> some View {
        content
            .onChange(of: writing) { model.writingInCard = writing }
            .onDisappear { model.writingInCard = false }
    }
}

/// `ExitPlanMode`: the plan, Start (goes on in Auto), "Change the plan" (asks what to change) and
/// "Start, ask first" (goes on in Ask).
struct PlanForm: View {
    let approval: ApprovalPart
    let busy: Bool
    let answer: (ApprovalAnswer) -> Void
    @State private var revising = false
    @State private var feedback = ""
    @FocusState private var writing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            let plan = approval.planText
            if !plan.isEmpty { Card { MarkdownView(text: plan) } }
            if revising {
                TextField(text: $feedback, axis: .vertical) { Text("What should change?").foregroundStyle(Theme.textTertiary) }
                    .messageFont(.step)
                    .foregroundStyle(Theme.text)
                    .lineLimit(2 ... 6)
                    .focused($writing)
                    .modifier(WritesInCard(writing: writing))
                    .padding(Theme.Space.s4)
                    .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
                    .accessibilityIdentifier("plan-feedback-input")
                HStack(spacing: Theme.Space.s2) {
                    SecondaryButton("Cancel", size: .large) { revising = false }
                    PrimaryButton("Send", fullWidth: true) { answer(.revisePlan(feedback: feedback)) }
                        .disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("plan-feedback-send")
                }
            } else {
                VStack(spacing: Theme.Space.s2) {
                    PrimaryButton("Start", fullWidth: true) { answer(.approvePlan(.auto)) }
                        .accessibilityIdentifier("plan-approve-auto")
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: Theme.Space.s2) { others }
                        VStack(spacing: Theme.Space.s2) { others }
                    }
                }
            }
        }
        .disabled(busy)
    }

    @ViewBuilder private var others: some View {
        Button { revising = true } label: { Text("Change the plan").lineLimit(1) }
            .buttonStyle(SecondaryButtonStyle(fullWidth: true))
            .accessibilityIdentifier("plan-revise")
        Button { answer(.approvePlan(.ask)) } label: { Text("Start, ask first").lineLimit(1) }
            .buttonStyle(SecondaryButtonStyle(fullWidth: true))
            .accessibilityIdentifier("plan-approve-ask")
    }
}
