import AftermathDesign
import AftermathKit
import SwiftUI

/// The board's "+" (spec §12): a card into Backlog or To do with a title, a description and the same
/// agent, model and account choices. Create only makes the card; starting it stays a separate,
/// explicit move on the Mac, so the phone never starts paid work by accident.
struct NewCardSheet: View {
    @State private var model: NewCardModel
    let onCreated: (BoardCard) -> Void
    @FocusState private var titleFocused: Bool
    @Environment(\.dismiss) private var dismiss

    init(host: HostModel, projectId: String, column: NewCardColumn?, onCreated: @escaping (BoardCard) -> Void) {
        let m = NewCardModel(host: host, projectId: projectId)
        if let column { m.draft.column = column }
        _model = State(initialValue: m)
        self.onCreated = onCreated
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s4) {
                    TextField("Title", text: $model.draft.title, axis: .vertical)
                        .lineLimit(1 ... 3)
                        .focused($titleFocused)
                        .themedField()
                        .accessibilityIdentifier("new-card-title")
                    TextField("Description", text: $model.draft.description, axis: .vertical)
                        .lineLimit(3 ... 10)
                        .themedField()
                        .accessibilityIdentifier("new-card-description")
                    VStack(alignment: .leading, spacing: Theme.Space.s2) {
                        SectionHeader("Column")
                        Picker("Column", selection: $model.draft.column) {
                            ForEach(NewCardColumn.allCases) { Text($0.label).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .accessibilityIdentifier("new-card-column")
                    }
                    ChoiceRow(loader: model.options, choice: model.choice, modes: ChatMode.forCards, showsWorktree: false) { update in
                        model.setChoice(update)
                    }
                    HStack(spacing: Theme.Space.s1_5) {
                        Icon(.info, size: .sm)
                        Text("The card is not started. Start it on the board when you're ready.")
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
                    if let error = model.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                        InlineError(text: error, dismiss: nil)
                    }
                }
                .padding(Theme.Space.s4)
            }
            .themedScreen()
            .navigationTitle("New card")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task {
                            if let card = await model.create() {
                                dismiss()
                                onCreated(card)
                            }
                        }
                    } label: {
                        if model.creating { Spinner(tone: .running) } else { Text("Add").bold() }
                    }
                    .disabled(!model.canCreate)
                    .accessibilityIdentifier("new-card-add")
                }
            }
        }
        .onAppear {
            model.options.load(model.host)
            titleFocused = true
        }
        .onChange(of: model.host.isConnected) { _, connected in
            if connected, model.options.options == nil { model.options.load(model.host) }
        }
        .interactiveDismissDisabled(model.creating)
    }
}
