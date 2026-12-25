import AftermathDesign
import SwiftUI

/// What a Mac looks like, told from its name ("MacBook Pro", "Mac mini"); a display otherwise.
enum MacKind {
    case display, laptop, mini, phone

    init(name: String) {
        let n = name.lowercased()
        self = n.contains("book") || n.contains("laptop") ? .laptop : n.contains("mini") ? .mini : .display
    }
}

/// A device as one solid shape, on a 40 × 40 grid.
struct MacShape: Shape {
    let kind: MacKind

    func path(in rect: CGRect) -> Path {
        var p = Path()
        func add(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) {
            p.addRoundedRect(in: CGRect(x: x, y: y, width: w, height: h), cornerSize: CGSize(width: r, height: r), style: .continuous)
        }
        switch kind {
        case .display:
            add(3, 4, 34, 22, 5)
            add(18, 25, 4, 5, 0)
            add(10.5, 29, 19, 7.5, 3)
        case .laptop:
            add(8, 8, 24, 18, 5)
            add(3, 28.5, 34, 4, 2)
        case .mini:
            add(5, 13, 30, 14, 5)
        case .phone:
            add(11, 3, 18, 34, 5)
        }
        let scale = min(rect.width, rect.height) / 40
        let side = 40 * scale
        return p.applying(CGAffineTransform(translationX: rect.midX - side / 2, y: rect.midY - side / 2).scaledBy(x: scale, y: scale))
    }
}

/// A device on its coloured tile, with an optional mark on the corner (asleep, paired).
struct MacTile: View {
    let kind: MacKind
    var fill: Color = Theme.iconMuted
    var side: CGFloat = Theme.Size.macTile
    var badge: IconName?

    var body: some View {
        MacShape(kind: kind)
            .fill(Theme.ink)
            .frame(width: side * Self.glyph, height: side * Self.glyph)
            .frame(width: side, height: side)
            .background(fill, in: RoundedRectangle(cornerRadius: side * Self.corner, style: .continuous))
            .overlay(alignment: .topTrailing) {
                if let badge {
                    Icon(badge, size: .lg, weight: badge == .check ? .regular : .fill)
                        .foregroundStyle(Theme.onTint)
                        .frame(width: side * Self.mark, height: side * Self.mark)
                        .background(Circle().fill(Theme.tint))
                        .offset(x: side * Self.mark / 3, y: -side * Self.mark / 3)
                }
            }
            .accessibilityHidden(true)
    }

    private static let glyph: CGFloat = 0.58
    private static let corner: CGFloat = 0.23
    private static let mark: CGFloat = 0.34
}
