import AftermathDesign
import AftermathKit
import SwiftUI

/// What the composer's chip and the Mode sheet show for a thread, read only from what the host
/// reports: the agent (`Thread.agent`, its label from `GetNewChatOptions`), the model's label, and
/// the mode (`Thread.permissionMode`).
///
/// Only the mode can change here (`SetPermissionMode`). AFT-642: the effort shows read-only after
/// the model (the host's `SetThreadEffort` exists; picking it on the phone is a follow-up).
struct ThreadAgent: Equatable {
    let name: String
    let model: String?
    /// AFT-642: the effort's label (the thread's, else its model's default); nil when the model takes none.
    let effort: String?
    /// nil: a host that doesn't send the thread's mode (the chip shows the model only, no sheet).
    let mode: ChatMode?
    /// The modes this phone may pick: all for the host's owner; Ask only for a paired account that
    /// isn't (the host refuses it any mode that skips asking: `OwnerOnlySetting`).
    let offered: [ChatMode]

    init(summary: ThreadSummary?, options: NewChatOptions?, mode: ChatMode?, owner: Bool = true) {
        let agent = summary?.agent.flatMap { options?.agent($0) }
        name = agent?.label ?? AgentName.from(model: summary?.model)
        let id = summary?.model
        let option = id.flatMap { m in agent?.models.first { $0.id == m } ?? options?.agents.lazy.flatMap(\.models).first { $0.id == m } }
        model = id.map { m in option?.label ?? m }
        effort = Self.effortShown(option: option, chosen: summary?.effort).map(Self.effortLabel)
        self.mode = mode
        offered = owner ? Self.modes : [.ask]
    }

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

    /// Whether the chip opens the sheet: a mode is known and another one may be picked.
    var canChange: Bool { mode != nil && offered.contains { $0 != mode } }
}

/// The composer's one chip (Calm 4b): the mode's icon and name, the model muted, a chevron that
/// opens the Mode sheet. Without a mode it is the model alone and opens nothing.
struct ModeChip: View {
    let agent: ThreadAgent
    let open: () -> Void

    var body: some View {
        if agent.canChange {
            Button(action: open) { label }
                .buttonStyle(.plain)
                .accessibilityLabel(accessibilityText)
                .accessibilityHint("Changes the mode")
                .accessibilityIdentifier("composer-mode")
        } else if agent.mode != nil || agent.model != nil {
            label
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(accessibilityText)
                .accessibilityIdentifier("composer-mode")
        }
    }

    private var label: some View {
        HStack(spacing: Theme.Space.s1_5) {
            if let mode = agent.mode {
                Icon(mode.icon, size: .sm).foregroundStyle(Theme.text)
                Text(mode.label).foregroundStyle(Theme.text)
                if agent.model != nil {
                    Text("·").foregroundStyle(Theme.textTertiary)
                }
            }
            if let model = agent.model {
                Text(model).foregroundStyle(Theme.textSecondary).truncationMode(.tail)
            }
            if agent.model != nil, let effort = agent.effort {
                Text("·").foregroundStyle(Theme.textTertiary)
                Text(effort).foregroundStyle(Theme.textSecondary).accessibilityIdentifier("composer-effort")
            }
            if agent.canChange {
                Icon(.chevronDown, size: .sm).foregroundStyle(Theme.textTertiary)
            }
        }
        .font(Theme.Typeface.md.weight(.medium))
        .lineLimit(1)
        .padding(.horizontal, Theme.Space.s3)
        .frame(minHeight: Theme.Size.action)
        .background(Capsule().fill(Theme.hover))
        .frame(minHeight: Theme.Size.touch)
        .contentShape(Rectangle())
    }

    private var accessibilityText: String {
        [agent.mode.map { "\($0.label) mode" }, agent.model, agent.effort.map { "effort \($0)" }].compactMap { $0 }.joined(separator: ", ")
    }
}

/// The Mode sheet (Calm 4b, `iOS-Mode.png`): Cancel / Mode / Done, the thread's agent ("This
/// chat"), then the Mode list. Done sets the mode; it takes effect on the next tool decision.
struct ModeSheet: View {
    let agent: ThreadAgent
    let done: (ChatMode) -> Void
    @State private var picked: ChatMode
    @Environment(\.dismiss) private var dismiss

    init(agent: ThreadAgent, done: @escaping (ChatMode) -> Void) {
        self.agent = agent
        self.done = done
        _picked = State(initialValue: agent.mode ?? .ask)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Layout.sectionGap) {
                header
                HStack(spacing: Theme.Space.s4) {
                    RowTile(icon: .agent)
                    VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                        Text(agent.name).font(Theme.Typeface.title).foregroundStyle(Theme.text)
                        Text("This chat").font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary)
                    }
                    Spacer(minLength: 0)
                }
                .padding(Theme.Layout.cardPadding)
                .raisedSurface(in: CardShape())
                .accessibilityElement(children: .combine)

                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    SectionHeader("Mode")
                    VStack(spacing: 0) {
                        ForEach(Array(agent.listed.enumerated()), id: \.element) { i, mode in
                            if i > 0 { RowDivider() }
                            modeRow(mode)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
                    .raisedSurface(in: RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.top, Theme.Space.s4)
            .padding(.bottom, Theme.Space.s8)
        }
        .scrollBounceBehavior(.basedOnSize)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.elevated)
        .accessibilityIdentifier("mode-sheet")
    }

    private var header: some View {
        ZStack {
            Text("Mode").font(Theme.Typeface.title).foregroundStyle(Theme.text).accessibilityAddTraits(.isHeader)
            HStack {
                SecondaryButton("Cancel") { dismiss() }
                    .accessibilityIdentifier("mode-cancel")
                Spacer()
                PrimaryButton("Done") {
                    done(picked)
                    dismiss()
                }
                .accessibilityIdentifier("mode-done")
            }
        }
    }

    private func modeRow(_ mode: ChatMode) -> some View {
        let on = mode == picked
        return Button { picked = mode } label: {
            HStack(spacing: Theme.Space.s4) {
                Icon(mode.icon, weight: on ? .fill : .regular).foregroundStyle(on ? Theme.text : Theme.textSecondary)
                Text(mode.label).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .frame(maxWidth: .infinity, minHeight: Theme.Layout.rowMin, alignment: .leading)
            .background(on ? Theme.hover : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("mode-\(mode.rawValue)")
    }
}
