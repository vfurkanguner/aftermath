import AftermathDesign
import SwiftUI

/// One bounded thing (Calm v2 Card): a Mac, an approval, a board card. A raised surface (the quiet
/// top-lit #171717 → #101010 tone shift with a hairline that catches light, `raisedSurface`),
/// radius 22 with continuous corners, 20 pt of padding. Calm cards stay monochrome: a status tone
/// only adds an edge, quietly (needs you: the strong hairline; danger: its tone's edge).
struct Card<Content: View>: View {
    let tone: StatusTone?
    let insets: EdgeInsets
    let content: Content

    init(tone: StatusTone? = nil, @ViewBuilder content: () -> Content) {
        self.tone = tone
        insets = Theme.cardInsets
        self.content = content()
    }

    init(tone: StatusTone? = nil, inset: CGFloat, @ViewBuilder content: () -> Content) {
        self.tone = tone
        insets = EdgeInsets(top: inset, leading: inset, bottom: inset, trailing: inset)
        self.content = content()
    }

    var body: some View {
        content
            .padding(insets)
            .frame(maxWidth: .infinity, alignment: .leading)
            .raisedSurface(in: CardShape())
            .overlay {
                if let tone {
                    CardShape().strokeBorder(Theme.status(tone).border, lineWidth: Theme.hairline)
                }
            }
    }
}

/// The card's shape: radius xl (22), continuous corners.
struct CardShape: InsettableShape {
    var inset: CGFloat = 0
    var radius: CGFloat = Theme.Radius.xl

    func path(in rect: CGRect) -> Path {
        RoundedRectangle(cornerRadius: radius, style: .continuous).inset(by: inset).path(in: rect)
    }

    func inset(by amount: CGFloat) -> CardShape { CardShape(inset: inset + amount, radius: radius) }
}

/// An inset grouped list (Calm v2 roomy pass): rows on the `elevated` fill, radius 20, no edge;
/// put a `RowDivider` (a hairline) between rows. Settings, the new-chat project list. On a sheet
/// the group takes the `hover` fill instead (Calm: a sheet's groups and fields are `hover`).
struct RowGroup<Content: View>: View {
    let fill: Color
    let content: Content

    init(fill: Color = Theme.elevated, @ViewBuilder content: () -> Content) {
        self.fill = fill
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill, in: RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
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
    /// From the row's leading edge to its text (a row with a leading mark starts it further in).
    var inset: CGFloat = Theme.Layout.rowHorizontal

    var body: some View {
        Hairline().padding(.leading, inset)
    }
}

/// A titled region (Calm section label, 13/500 `textSecondary`): the title, an optional trailing
/// action, then its content.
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
                .font(Theme.Typeface.base.weight(.medium))
                .foregroundStyle(Theme.textSecondary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            trailing
        }
        .padding(.horizontal, Theme.Space.s1)
    }
}

/// A row (Calm v2 ListRow): icon, a 15/500 title, a 13 pt `textSecondary` subtitle, trailing; at
/// least 64 pt tall, 14 pt by 18 pt of padding (roomy pass).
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
                    .foregroundStyle(iconTone.map { Theme.status($0).fg } ?? Theme.textSecondary)
            }
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(title)
                    .font(Theme.Typeface.md.weight(.medium))
                    .foregroundStyle(Theme.text)
                    .lineLimit(titleLines)
                if let meta, !meta.isEmpty {
                    Text(meta)
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            trailing
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Layout.rowVertical)
        .frame(minHeight: Theme.Layout.rowMin)
        .contentShape(Rectangle())
    }
}

/// A row's leading tile (Calm, 38 pt): the icon on the `hover` square, radius 10.
struct RowTile: View {
    let icon: IconName
    var tone: StatusTone?

    var body: some View {
        Icon(icon)
            .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.text)
            .frame(width: Theme.Size.tile, height: Theme.Size.tile)
            .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.tile, style: .continuous))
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
