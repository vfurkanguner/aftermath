import AftermathDesign
import SwiftUI

/// A tab's header (Calm redesign 2): a two-tone large title, the screen's name over what it holds
/// in `textSecondary` ("Chats / 1 needs you"), on one row with the screen's primary pill ("New",
/// "Card", "Add") at the right; an optional line under it (the Mac or project picker). It scrolls
/// with the content, so at large Dynamic Type sizes it never holds the screen.
struct ScreenHeader<Action: View, Below: View>: View {
    let title: String
    let detail: String?
    let action: Action
    let below: Below

    init(_ title: String, detail: String? = nil, @ViewBuilder action: () -> Action, @ViewBuilder below: () -> Below) {
        self.title = title
        self.detail = detail
        self.action = action()
        self.below = below()
    }

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            // At the accessibility sizes the pill goes under the title, so the title keeps the width.
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    titles
                    action
                }
            } else {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    titles
                    Spacer(minLength: 0)
                    action
                        .fixedSize()
                        .padding(.top, Theme.Space.s1)
                }
            }
            below
        }
        .padding(.top, Theme.Space.s2)
        .padding(.leading, Theme.Space.s5)
        .padding(.trailing, Theme.Space.s4)
        .padding(.bottom, Theme.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The two-tone title: the screen's name, then what it holds in `textSecondary`.
    private var titles: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .foregroundStyle(Theme.text)
            if let detail {
                Text(detail)
                    .foregroundStyle(Theme.textSecondary)
                    .monospacedDigit()
            }
        }
        .font(Theme.Typeface.largeTitle)
        .tracking(Theme.Tracking.largeTitle)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

extension ScreenHeader where Below == EmptyView {
    /// A header with its pill and nothing under it (Macs).
    init(_ title: String, detail: String? = nil, @ViewBuilder action: () -> Action) {
        self.init(title, detail: detail, action: action, below: { EmptyView() })
    }
}

extension ScreenHeader where Action == EmptyView, Below == EmptyView {
    /// The title alone (Settings).
    init(_ title: String, detail: String? = nil) {
        self.init(title, detail: detail, action: { EmptyView() }, below: { EmptyView() })
    }
}

/// The header's primary pill: the inverse small pill with an icon ("+ New").
struct HeaderPill: View {
    let title: String
    let icon: IconName
    let action: () -> Void

    init(_ title: String, icon: IconName, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.action = action
    }

    var body: some View {
        PrimaryButton(title, icon: icon, size: .small, action: action)
    }
}

/// The line under a header: a picker pill (the chosen Mac or project, with a chevron when there is a
/// choice) and a quiet note beside it ("Connected over Tailscale", the Mac's name).
struct HeaderPicker<Choices: View>: View {
    let value: String
    let note: String?
    /// With one choice there is no menu: the value shows alone.
    let choosable: Bool
    let identifier: String
    let choices: Choices

    init(_ value: String, note: String? = nil, choosable: Bool, identifier: String, @ViewBuilder choices: () -> Choices) {
        self.value = value
        self.note = note
        self.choosable = choosable
        self.identifier = identifier
        self.choices = choices()
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Theme.Space.s2) { pill; noteText }
            VStack(alignment: .leading, spacing: Theme.Space.s1) { pill; noteText }
        }
    }

    @ViewBuilder private var pill: some View {
        if choosable {
            Menu { choices } label: { pillLabel(chevron: true) }
                .accessibilityIdentifier(identifier)
        } else {
            pillLabel(chevron: false)
                .accessibilityIdentifier(identifier)
        }
    }

    private func pillLabel(chevron: Bool) -> some View {
        HStack(spacing: Theme.Space.s1) {
            Text(value).lineLimit(1)
            if chevron { Icon(.chevronDown, size: .sm).foregroundStyle(Theme.textSecondary) }
        }
        .font(Theme.Typeface.md.weight(.medium))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, Theme.Space.s3)
        .padding(.vertical, Theme.Space.s1_5)
        .background(Capsule().fill(Theme.hover))
        .contentShape(Capsule())
    }

    @ViewBuilder private var noteText: some View {
        if let note {
            Text(note)
                .font(Theme.Typeface.base)
                .foregroundStyle(Theme.textMuted)
                .lineLimit(2)
        }
    }
}
