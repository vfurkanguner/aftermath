import AftermathDesign
import AftermathKit
import SwiftUI

/// The board's "Card" pill (spec §12, Calm v2 card 6): a title, a description, a "Start now" switch
/// and the same agent, model, account and mode choices. The switch picks the card's column: on puts it
/// in To do, where the Mac's dispatcher picks it up; off keeps it in Backlog until it is moved on the
/// Mac. The phone itself never starts a run.
struct NewCardSheet: View {
    @State private var model: NewCardModel
    let onCreated: (BoardCard) -> Void
    @FocusState private var titleFocused: Bool
    @Environment(\.dismiss) private var dismiss

    init(host: HostModel, projectId: String, onCreated: @escaping (BoardCard) -> Void) {
        let m = NewCardModel(host: host, projectId: projectId)
        _model = State(initialValue: m)
        self.onCreated = onCreated
    }

    var body: some View {
        @Bindable var model = model
        // A radius-28 sheet on `elevated` with its own bar (Cancel, the title, Add); `hover` fields,
        // the "Start now" row, filled choice chips.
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
                    Toggle("Start now", isOn: Binding(get: { model.draft.column == .todo }, set: { model.draft.column = $0 ? .todo : .backlog }))
                        .font(Theme.Typeface.body)
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, Theme.Space.s4)
                        .frame(minHeight: Theme.Layout.rowMin)
                        .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
                        .accessibilityIdentifier("new-card-start-now")
                    ChoiceRow(loader: model.options, choice: model.choice, modes: ChatMode.forCards, showsWorktree: false) { update in
                        model.setChoice(update)
                    }
                    if let error = model.error ?? (model.host.isConnected ? nil : model.host.stateText) {
                        InlineError(text: error, dismiss: nil)
                    }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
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
        .onDisappear {
            DraftStore.flushPending()
        }
        .onChange(of: model.host.isConnected) { _, connected in
            if connected, model.options.options == nil { model.options.load(model.host) }
        }
        .interactiveDismissDisabled(model.creating)
    }
}
