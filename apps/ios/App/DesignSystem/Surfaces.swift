import AftermathDesign
import SwiftUI

/// One bounded thing (design system § Primitives): a Mac, an approval, a board card, a settings
/// group. `surface` with a hairline; a status tone tints it quietly.
struct Card<Content: View>: View {
    let tone: StatusTone?
    let inset: CGFloat
    let content: Content

    init(tone: StatusTone? = nil, inset: CGFloat = Theme.Space.s4, @ViewBuilder content: () -> Content) {
        self.tone = tone
        self.inset = inset
        self.content = content()
    }

    var body: some View {
        content
            .padding(inset)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tone.map { Theme.status($0).bg } ?? Theme.surface, in: CardShape())
            .overlay(CardShape().strokeBorder(tone.map { Theme.status($0).border } ?? Theme.border, lineWidth: Theme.hairline))
    }
}

/// The card's shape: `--radius-xl`, continuous corners.
struct CardShape: InsettableShape {
    var inset: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous).inset(by: inset).path(in: rect)
    }

    func inset(by amount: CGFloat) -> CardShape { CardShape(inset: inset + amount) }
}

/// A group of rows in one card (Settings, the new-chat project list); put a `RowDivider` between
/// rows.
struct RowGroup<Content: View>: View {
    let content: Content

    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        Card(inset: 0) {
            VStack(alignment: .leading, spacing: 0) { content }
        }
    }
}

/// A one-point rule in the border colour.
struct Hairline: View {
    var body: some View {
        Rectangle().fill(Theme.border).frame(height: Theme.hairline)
    }
}

/// The rule between two rows of a `RowGroup`, inset to the text.
struct RowDivider: View {
    var body: some View {
        Hairline().padding(.leading, Theme.Space.s4)
    }
}

/// A titled region: the title, an optional trailing action, then its content.
struct SectionHeader<Trailing: View>: View {
    let title: String
    let trailing: Trailing

    init(_ title: String, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) {
        self.title = title
        self.trailing = trailing()
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
            Text(title)
                .font(Theme.Typeface.base.weight(.semibold))
                .foregroundStyle(Theme.textMuted)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            trailing
        }
        .padding(.horizontal, Theme.Space.s1)
    }
}

/// A row: icon, title, meta, trailing (design system `ListItem`).
struct ListRow<Trailing: View>: View {
    let icon: IconName?
    var iconTone: StatusTone?
    let title: String
    var meta: String?
    var titleLines = 2
    let trailing: Trailing

    init(icon: IconName? = nil, iconTone: StatusTone? = nil, title: String, meta: String? = nil, titleLines: Int = 2, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) {
        self.icon = icon
        self.iconTone = iconTone
        self.title = title
        self.meta = meta
        self.titleLines = titleLines
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            if let icon {
                Icon(icon)
                    .foregroundStyle(iconTone.map { Theme.status($0).fg } ?? Theme.textMuted)
            }
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(title)
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.text)
                    .lineLimit(titleLines)
                if let meta, !meta.isEmpty {
                    Text(meta)
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            trailing
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s3)
        .frame(minHeight: Theme.Size.touch)
        .contentShape(Rectangle())
    }
}

/// A screen's canvas: the theme's background behind lists and scroll views, under the bars too.
struct ThemedScreen: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(Theme.bg.ignoresSafeArea())
            .toolbarBackground(Theme.bg, for: .navigationBar)
    }
}

extension View {
    func themedScreen() -> some View { modifier(ThemedScreen()) }
}
