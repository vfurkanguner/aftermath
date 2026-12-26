import AftermathDesign
import AftermathKit
import SwiftUI

/// A new card (spec §12): its title, a description, who works on it and when it asks, and "Start
/// now". The switch picks the card's column: on puts it in To do, where the Mac's dispatcher picks it
/// up; off keeps it in Backlog. The phone itself never starts a run.
struct NewCardSheet: View {
    @State private var model: NewCardModel
    let onCreated: (BoardCard) -> Void
    @FocusState private var titleFocused: Bool
    @State private var sheet: Sheet?
    @Environment(\.dismiss) private var dismiss

    private enum Sheet: Identifiable {
        case mode, model
        var id: Self { self }
    }

    init(host: HostModel, projectId: String, onCreated: @escaping (BoardCard) -> Void) {
        let m = NewCardModel(host: host, projectId: projectId)
        _model = State(initialValue: m)
        self.onCreated = onCreated
    }

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            SheetHeader("New card", identifier: "new-card-cancel") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    TextField(text: $model.draft.title, axis: .vertical) { Text("Title").foregroundStyle(Theme.iconMuted) }
                        .font(Theme.Typeface.title3)
                        .foregroundStyle(Theme.text)
                        .lineLimit(1 ... 3)
                        .focused($titleFocused)
                        .accessibilityLabel("Title")
                        .accessibilityIdentifier("new-card-title")
                    TextField(text: $model.draft.description, axis: .vertical) { Text("Description").foregroundStyle(Theme.iconMuted) }
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .lineLimit(3 ... 12)
                        .accessibilityLabel("Description")
                        .accessibilityIdentifier("new-card-description")
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s2)
            }
            .scrollDismissesKeyboard(.interactively)
            footer
        }
        .appSheet()
        .sheet(item: $sheet) { which in
            switch which {
            case .mode:
                ModeSheet(agent: agentName, modes: ChatMode.forCards, current: model.choice?.mode) { mode in model.setChoice { $0.mode = mode } }
            case .model:
                ModelSheet(options: model.options.options, agent: model.choice?.agent, model: model.choice?.model, effort: nil, accountId: model.choice?.accountId, accounts: true, efforts: false) { change in
                    model.setChoice {
                        $0.agent = change.agent
                        $0.model = change.model
                        $0.accountId = change.accountId
                    }
                }
            }
        }
        .onAppear {
            model.options.load(model.host)
            titleFocused = true
        }
        .onDisappear {
            DraftStore.flushPending()
        }
        .onChange(of: model.host.isConnected) { _, connected in
            if connected, model.options.options == nil { model.options.load(model.host) }
        }
        .interactiveDismissDisabled(model.creating)
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            if let error = model.error ?? model.options.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                InlineError(text: error, dismiss: nil)
            }
            if let choice = model.choice {
                HStack(spacing: Theme.Space.s2) {
                    Button { sheet = .model } label: {
                        HStack(spacing: Theme.Space.s1_5) {
                            AgentLogo(agent: choice.agent, size: IconSize.sm.rawValue)
                            Text(model.options.options?.agent(choice.agent)?.models.first { $0.id == choice.model }?.label ?? choice.model).lineLimit(1)
                        }
                        .font(Theme.Typeface.md.weight(.semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, Theme.Space.s3 + Theme.Space.s0_5)
                        .frame(minHeight: Theme.Size.chip)
                        .background(Capsule().fill(Theme.hover))
                        .frame(minHeight: Theme.Size.touch).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("choice-model")
                    Button { sheet = .mode } label: { Chip(text: choice.mode.label, icon: choice.mode.icon).frame(minHeight: Theme.Size.touch).contentShape(Rectangle()) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("choice-mode")
                }
            } else if model.options.error == nil {
                Spinner()
            }
            HStack(spacing: Theme.Space.s5) {
                Toggle("Start now", isOn: Binding(get: { model.draft.column == .todo }, set: { model.draft.column = $0 ? .todo : .backlog }))
                    .font(Theme.Typeface.body.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .frame(minHeight: Theme.Size.touch)
                    .accessibilityIdentifier("new-card-start-now")
                Button {
                    Task {
                        if let card = await model.create() {
                            dismiss()
                            onCreated(card)
                        }
                    }
                } label: {
                    if model.creating { Spinner() } else { Text("Add") }
                }
                .buttonStyle(PrimaryButtonStyle(size: .large))
                .disabled(!model.canCreate)
                .accessibilityLabel("Add")
                .accessibilityIdentifier("new-card-add")
            }
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.vertical, Theme.Space.s3)
    }

    private var agentName: String {
        let label = model.choice.flatMap { model.options.options?.agent($0.agent)?.label } ?? "Claude"
        return label.split(separator: " ").first.map(String.init) ?? label
    }
}
