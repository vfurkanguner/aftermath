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
        // Calm redesign 6: a radius-28 sheet on `elevated` with its own bar (Cancel, the title, Add);
        // `hover` fields, the Calm segmented control for the column, neutral choice pills.
        VStack(spacing: 0) {
            SheetBar("New card", cancelIdentifier: "new-card-cancel", cancel: { dismiss() }) {
                SheetConfirm(title: "Add", working: model.creating, enabled: model.canCreate, identifier: "new-card-add") {
                    Task {
                        if let card = await model.create() {
                            dismiss()
                            onCreated(card)
                        }
                    }
                }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    TextField("Title", text: $model.draft.title, axis: .vertical)
                        .lineLimit(1 ... 3)
                        .focused($titleFocused)
                        .themedField()
                        .accessibilityIdentifier("new-card-title")
                    TextField("Description", text: $model.draft.description, axis: .vertical)
                        .lineLimit(3 ... 10)
                        .themedField()
                        .accessibilityIdentifier("new-card-description")
                    SegmentedControl(NewCardColumn.allCases.map { (value: $0, label: $0.label) }, selection: $model.draft.column)
                        .accessibilityElement(children: .contain)
                        .accessibilityLabel("Column")
                        .accessibilityIdentifier("new-card-column")
                    ChoiceRow(loader: model.options, choice: model.choice, modes: ChatMode.forCards, showsWorktree: false) { update in
                        model.setChoice(update)
                    }
                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s1_5) {
                        Icon(.info, size: .sm)
                        Text("The card is not started. Start it on the board when you're ready.")
                    }
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textTertiary)
                    if let error = model.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                        InlineError(text: error, dismiss: nil)
                    }
                }
                .padding(.horizontal, Theme.Space.s4)
                .padding(.top, Theme.Space.s1_5)
                .padding(.bottom, Theme.Space.s4)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .calmSheet()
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
