import AftermathDesign
import SwiftUI

/// A tab's header: the large title, and beside it what the screen is about (a grey pill that picks
/// a Mac or a project) and the white plus that makes something new.
struct ScreenHeader<Trailing: View>: View {
    let title: String
    let trailing: Trailing
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ title: String, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) {
        self.title = title
        self.trailing = trailing()
    }

    var body: some View {
        Group {
            // At the accessibility sizes the controls go under the title, so it keeps the width.
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    name
                    HStack(spacing: Theme.Space.s1_5) { trailing }
                }
            } else {
                HStack(spacing: Theme.Space.s1_5) {
                    name.layoutPriority(1)
                    Spacer(minLength: Theme.Space.s2)
                    trailing
                }
            }
        }
        .padding(.top, Theme.Space.s2)
        .padding(.leading, Theme.Layout.screenEdge)
        // The round button's 44 pt touch reaches past its 36 pt circle.
        .padding(.trailing, Theme.Layout.screenEdge - (Theme.Size.touch - Theme.Size.chip) / 2)
        .padding(.bottom, Theme.Space.s2)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var name: some View {
        Text(title)
            .font(Theme.Typeface.largeTitle)
            .foregroundStyle(Theme.text)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The header's pill: the Mac or the project the screen shows; a menu when there is another to pick.
struct HeaderPicker<Choices: View>: View {
    let value: String
    let choosable: Bool
    let identifier: String
    let choices: Choices

    init(_ value: String, choosable: Bool, identifier: String, @ViewBuilder choices: () -> Choices) {
        self.value = value
        self.choosable = choosable
        self.identifier = identifier
        self.choices = choices()
    }

    var body: some View {
        if choosable {
            Menu { choices } label: { label }
                .accessibilityIdentifier(identifier)
        } else {
            label.accessibilityIdentifier(identifier)
        }
    }

    private var label: some View {
        HStack(spacing: Theme.Space.s1_5) {
            Text(value).lineLimit(1)
            if choosable { Icon(.chevronDown, size: .sm) }
        }
        .font(Theme.Typeface.md.weight(.bold))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, Theme.Space.s4)
        .frame(minHeight: Theme.Size.chip)
        .background(Capsule().fill(Theme.hover))
        .frame(minHeight: Theme.Size.touch)
        .contentShape(Rectangle())
    }
}

/// A sheet's top row: its title and a round close button (or one other action).
struct SheetHeader<Trailing: View>: View {
    let title: String
    let trailing: Trailing

    init(_ title: String, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            Text(title)
                .font(Theme.Typeface.display)
                .foregroundStyle(Theme.text)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            trailing
        }
        .padding(.top, Theme.Space.s5)
        .padding(.leading, Theme.Layout.screenEdge)
        .padding(.trailing, Theme.Layout.screenEdge - (Theme.Size.touch - Theme.Size.chip) / 2)
        .padding(.bottom, Theme.Space.s2)
    }
}

extension SheetHeader where Trailing == CloseButton {
    init(_ title: String, identifier: String = "sheet-close", close: @escaping () -> Void) {
        self.init(title) { CloseButton(identifier: identifier, action: close) }
    }
}

struct CloseButton: View {
    var identifier = "sheet-close"
    let action: () -> Void

    var body: some View {
        CircleButton(.close, label: "Close", side: Theme.Size.chip, action: action)
            .accessibilityIdentifier(identifier)
    }
}

extension View {
    /// The app's sheet: the card grey, large round corners, its grabber.
    func appSheet(_ detents: Set<PresentationDetent> = [.large]) -> some View {
        presentationDetents(detents)
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(Theme.Radius.sheet)
            .presentationBackground(Theme.elevated)
    }
}
