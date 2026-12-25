import AftermathDesign
import AftermathKit
import SwiftUI

/// What the composer shows for a thread, read only from what the host reports: the agent, the
/// model's label, its effort, and the mode.
struct ThreadAgent: Equatable {
    let name: String
    let model: String?
    /// AFT-642: the effort's label (the thread's, else its model's default); nil when the model takes none.
    let effort: String?
    /// nil: a host that doesn't send the thread's mode.
    let mode: ChatMode?
    /// The modes this phone may pick: all for the host's owner; Ask only for a paired account that
    /// isn't (the host refuses it any mode that skips asking: `OwnerOnlySetting`).
    let offered: [ChatMode]

    init(summary: ThreadSummary?, options: NewChatOptions?, mode: ChatMode?, owner: Bool = true) {
        let agent = summary?.agent.flatMap { options?.agent($0) }
        name = agent?.label ?? AgentName.from(model: summary?.model)
        let id = summary?.model
        let option = id.flatMap { m in agent?.models.first { $0.id == m } ?? options?.agents.lazy.flatMap(\.models).first { $0.id == m } }
        model = id.map { m in option?.label ?? (m == "default" ? "Default" : m) }
        effort = Self.effortShown(option: option, chosen: summary?.effort).map(Self.effortLabel)
        self.mode = mode
        offered = owner ? Self.modes : [.ask]
    }

    /// "Claude" for "Claude Code": what a message is addressed to.
    var shortName: String { name.split(separator: " ").first.map(String.init) ?? name }

    /// The effort a thread shows: its own when its model takes it, else the model's default; none
    /// when the model lists no efforts.
    static func effortShown(option: ModelOption?, chosen: String?) -> String? {
        guard let efforts = option?.efforts, !efforts.isEmpty else { return nil }
        if let chosen, efforts.contains(chosen) { return chosen }
        return option?.defaultEffort
    }

    /// The web's labels (`effortLabel` in the contracts).
    static func effortLabel(_ effort: String) -> String {
        let labels = ["none": "None", "minimal": "Minimal", "low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra high", "max": "Max", "ultra": "Ultra"]
        return labels[effort] ?? (effort.prefix(1).uppercased() + effort.dropFirst())
    }

    /// The modes of the contract's `PermissionMode`, in the design's order.
    static let modes: [ChatMode] = [.ask, .auto, .plan]

    /// The sheet's list: what may be picked, and the current mode.
    var listed: [ChatMode] { Self.modes.filter { offered.contains($0) || $0 == mode } }

    /// Whether another mode may be picked.
    var canChange: Bool { mode != nil && offered.contains { $0 != mode } }
}

extension ChatMode {
    /// When it asks, in three words.
    var asks: String {
        switch self {
        case .ask: return "Before every change"
        case .auto: return "Only for risky steps"
        case .plan: return "Shows a plan first"
        }
    }

    var icon: IconName {
        switch self {
        case .auto: return .auto
        case .ask: return .ask
        case .plan: return .plan
        }
    }
}

/// "When should Claude ask?": a tap picks, and it holds from the next step on.
struct ModeSheet: View {
    let agent: String
    let modes: [ChatMode]
    let current: ChatMode?
    let pick: (ChatMode) -> Void
    @Environment(\.dismiss) private var dismiss

    init(agent: ThreadAgent, pick: @escaping (ChatMode) -> Void) {
        self.init(agent: agent.shortName, modes: agent.listed, current: agent.mode, pick: pick)
    }

    init(agent: String, modes: [ChatMode], current: ChatMode?, pick: @escaping (ChatMode) -> Void) {
        self.agent = agent
        self.modes = modes
        self.current = current
        self.pick = pick
    }

    var body: some View {
        FittedSheet {
            SheetHeader("When should \(agent) ask?", identifier: "mode-cancel") { dismiss() }
            RowGroup(fill: Theme.hover) {
                ForEach(Array(modes.enumerated()), id: \.element) { i, mode in
                    if i > 0 { RowDivider() }
                    Button {
                        pick(mode)
                        dismiss()
                    } label: {
                        ListRow(icon: mode.icon, title: mode.label, meta: mode.asks) {
                            if mode == current { Icon(.check).foregroundStyle(Theme.text) }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(mode == current ? .isSelected : [])
                    .accessibilityIdentifier("mode-\(mode.rawValue)")
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
        .accessibilityIdentifier("mode-sheet")
    }
}

/// A sheet as tall as what is in it, scrolling when the screen is shorter.
struct FittedSheet<Content: View, Footer: View>: View {
    @ViewBuilder let content: Content
    /// Stays in view under what scrolls.
    @ViewBuilder let footer: Footer
    @State private var height: CGFloat = Theme.Size.scanner
    @State private var footerHeight: CGFloat = 0

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) { content }
                .background {
                    GeometryReader { geo in
                        Color.clear.onAppear { height = geo.size.height }.onChange(of: geo.size.height) { _, h in height = h }
                    }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // In a stack: an empty footer alone measures as all the room there is.
            VStack(spacing: 0) { footer }.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0 }
        }
        .appSheet([.height(height + footerHeight)])
    }
}

extension FittedSheet where Footer == EmptyView {
    init(@ViewBuilder content: () -> Content) { self.init(content: content, footer: { EmptyView() }) }
}

/// The model sheet: the agents as chips, the picked one's models, and how hard it thinks. A change
/// is taken with its button; closing the sheet leaves things as they were.
struct ModelSheet: View {
    struct Change: Equatable {
        var agent: String
        var model: String
        /// nil: the model's own.
        var effort: String?
        /// Only where it can be picked (a new thread): an account holds for the thread's life.
        var accountId: String?
    }

    let options: NewChatOptions?
    /// A new thread also picks its account; a card takes no effort.
    var accounts = false
    var efforts = true
    let done: (Change) -> Void
    /// A thread already on another agent hands over a summary when it moves; a new one just starts.
    @State private var picked: Change
    private let start: Change
    @Environment(\.dismiss) private var dismiss

    init(options: NewChatOptions?, agent: String?, model: String?, effort: String?, accountId: String? = nil, accounts: Bool = false, efforts: Bool = true, done: @escaping (Change) -> Void) {
        self.options = options
        self.accounts = accounts
        self.efforts = efforts
        self.done = done
        let first = Change(agent: agent ?? options?.agents.first?.id ?? "claude", model: model ?? "default", effort: effort, accountId: accountId)
        start = first
        _picked = State(initialValue: first)
    }

    private var models: [ModelOption] { options?.agent(picked.agent)?.models ?? [] }
    private var option: ModelOption? { models.first { $0.id == picked.model } }

    var body: some View {
        FittedSheet {
            SheetHeader("Model", identifier: "model-close") { dismiss() }
            if let options, options.agents.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Theme.Space.s2) {
                        ForEach(options.agents) { a in agentChip(a) }
                    }
                    .padding(.horizontal, Theme.Layout.screenEdge)
                }
                .padding(.vertical, Theme.Space.s2)
            }
            RowGroup(fill: Theme.hover) {
                ForEach(Array(models.enumerated()), id: \.element.id) { i, m in
                    if i > 0 { RowDivider() }
                    Button {
                        picked.model = m.id
                        if let e = picked.effort, m.efforts?.contains(e) != true { picked.effort = nil }
                    } label: {
                        ListRow(title: m.label, titleLines: 1) {
                            if m.id == picked.model { Icon(.check).foregroundStyle(Theme.text) }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(m.id == picked.model ? .isSelected : [])
                    .accessibilityIdentifier("model-\(m.id)")
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            if efforts, let levels = option?.efforts, levels.count > 1 { effort(levels) }
            if accounts { accountList }
        } footer: {
            VStack(spacing: 0) {
                if picked != start {
                    PrimaryButton(picked.agent == start.agent ? "Done" : "Use \(options?.agent(picked.agent)?.label ?? "this agent")", fullWidth: true) {
                        done(picked)
                        dismiss()
                    }
                    .accessibilityIdentifier("model-done")
                    .padding(.horizontal, Theme.Layout.screenEdge)
                    .padding(.vertical, Theme.Space.s3)
                }
            }
            .frame(maxWidth: .infinity)
            .background(Theme.elevated)
        }
        .accessibilityIdentifier("model-sheet")
    }

    /// The agent's accounts, when there is one to pick or one to sign in.
    @ViewBuilder private var accountList: some View {
        let all = options?.accounts(of: picked.agent) ?? []
        if all.count > 1 || all.contains(where: \.needsLogin) {
            let chosen = options?.account(for: ChatChoice(agent: picked.agent, model: picked.model, accountId: picked.accountId))?.id
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                SectionHeader("Account")
                RowGroup(fill: Theme.hover) {
                    ForEach(Array(all.enumerated()), id: \.element.id) { i, a in
                        if i > 0 { RowDivider() }
                        Button { picked.accountId = a.id } label: {
                            ListRow(title: a.label, meta: a.needsLogin ? "Needs sign-in on the Mac" : nil, titleLines: 1) {
                                if a.id == chosen { Icon(.check).foregroundStyle(Theme.text) }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(a.id == chosen ? .isSelected : [])
                        .accessibilityIdentifier("account-\(a.id)")
                    }
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
    }

    private func agentChip(_ a: AgentOption) -> some View {
        let on = a.id == picked.agent
        return Button {
            guard !on else { return }
            picked = a.id == start.agent ? start : Change(agent: a.id, model: a.models.first?.id ?? "default", effort: nil)
        } label: {
            HStack(spacing: Theme.Space.s2) {
                AgentLogo(agent: a.id)
                Text(a.label)
            }
            .font(Theme.Typeface.callout.weight(.semibold))
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s4)
            .frame(minHeight: Theme.Size.touch)
            .background(Capsule().fill(on ? Theme.active : Theme.hover))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("agent-\(a.id)")
    }

    private func effort(_ efforts: [String]) -> some View {
        let chosen = picked.effort ?? option?.defaultEffort ?? efforts[0]
        let at = efforts.firstIndex(of: chosen) ?? 0
        return VStack(alignment: .leading, spacing: Theme.Space.s3) {
            SectionHeader("Effort") {
                Text(ThreadAgent.effortLabel(chosen)).font(Theme.Typeface.callout.weight(.semibold)).foregroundStyle(Theme.textSecondary)
            }
            StopSlider(value: Binding(get: { at }, set: { picked.effort = efforts[$0] }), count: efforts.count, label: "Effort", spoken: ThreadAgent.effortLabel(chosen))
                .accessibilityIdentifier("effort-slider")
            HStack {
                Text(ThreadAgent.effortLabel(efforts[0]))
                Spacer()
                Text(ThreadAgent.effortLabel(efforts[efforts.count - 1]))
            }
            .font(Theme.Typeface.base)
            .foregroundStyle(Theme.textTertiary)
            .padding(.horizontal, Theme.Space.s1)
            .accessibilityHidden(true)
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.vertical, Theme.Space.s4)
    }
}
