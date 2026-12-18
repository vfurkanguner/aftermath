import AftermathDesign
import SwiftUI

// Calm v2 "GLASS + GRADIENT" (spec "Glass and gradients"): neutral light only, white at low
// opacity over black. Glass on what floats over content (tab bar, composer, wait bar), a quiet
// top-lit tone shift on raised surfaces (cards, approval, Mac rows), a metal sheen on primary
// pills, glass wells for search and lane switchers. No hues, no glows on text.

extension View {
    /// Floating glass (tab bar, composer, wait bar): ultra-thin material, a white 9% → 3% top-lit
    /// fill, a 1 pt lit top edge with a faint ring, and a soft drop shadow. `shadow: false` for
    /// glass that sits inside another floating surface.
    func calmGlass<S: InsettableShape>(in shape: S, shadow: Bool = true) -> some View {
        modifier(CalmGlass(shape: shape, shadow: shadow))
    }

    /// A raised surface (cards, approval, Mac rows, suggestion rows): the vertical #171717 → #101010
    /// tone shift (dark) with a hairline that catches light at the top.
    func raisedSurface<S: InsettableShape>(in shape: S) -> some View {
        modifier(RaisedSurface(shape: shape))
    }

    /// A glass well (search field, lane switcher): a faint white gradient with a lit top edge.
    func calmWell<S: InsettableShape>(in shape: S) -> some View {
        modifier(CalmWell(shape: shape))
    }

    /// A selected tile on glass (the tab bar's item, a lane on the switcher): a light gradient
    /// with a lit top edge.
    func calmSelectedTile<S: InsettableShape>(in shape: S) -> some View {
        background {
            shape.fill(LinearGradient(colors: [Theme.Chrome.selectedTop, Theme.Chrome.selectedBottom], startPoint: .top, endPoint: .bottom))
                .overlay(LitEdge(shape: shape, color: Theme.Chrome.selectedHighlight))
        }
    }

    /// The row that needs you: a faint left-to-right light band behind it (fades out at 70%).
    func needsYouBand() -> some View {
        background(
            LinearGradient(
                stops: [.init(color: Theme.Chrome.band, location: 0), .init(color: Theme.Chrome.band.opacity(0), location: 0.7)],
                startPoint: .leading, endPoint: .trailing
            )
        )
    }
}

/// The primary pill's metal sheen (white → #DCDCDC dark, its mirror on light), an inset line at
/// its foot and a 1 pt shadow. `PrimaryButtonStyle`, the selected `Chip` and the composer's send
/// button wear it.
struct SheenFill<S: InsettableShape>: View {
    let shape: S
    var pressed = false

    var body: some View {
        shape
            .fill(LinearGradient(colors: [Theme.Chrome.sheenTop, Theme.Chrome.sheenBottom], startPoint: .top, endPoint: .bottom))
            .brightness(pressed ? Theme.pressedBrightness : 0)
            .overlay(
                shape.strokeBorder(
                    LinearGradient(stops: [.init(color: Theme.Chrome.sheenEdge.opacity(0), location: 0.6), .init(color: Theme.Chrome.sheenEdge, location: 1)], startPoint: .top, endPoint: .bottom),
                    lineWidth: Theme.hairline
                )
            )
            .shadow(color: Theme.Chrome.sheenShadow, radius: Theme.Size.sheenShadow, y: Theme.Size.sheenShadow)
    }
}

/// A 1 pt edge lit at the top that fades down the sides (the "lit top edge" of glass and raised
/// surfaces).
private struct LitEdge<S: InsettableShape>: View {
    let shape: S
    let color: Color

    var body: some View {
        shape.strokeBorder(
            LinearGradient(stops: [.init(color: color, location: 0), .init(color: color.opacity(0), location: 0.4)], startPoint: .top, endPoint: .bottom),
            lineWidth: Theme.hairline
        )
    }
}

private struct CalmGlass<S: InsettableShape>: ViewModifier {
    let shape: S
    let shadow: Bool

    func body(content: Content) -> some View {
        content
            .background {
                ZStack {
                    shape.fill(.ultraThinMaterial)
                    shape.fill(Theme.Chrome.glassTint)
                    shape.fill(
                        LinearGradient(
                            stops: [.init(color: Theme.Chrome.glassSheenTop, location: 0), .init(color: Theme.Chrome.glassSheenBottom, location: 0.6)],
                            startPoint: .top, endPoint: .bottom
                        )
                    )
                }
                .shadow(color: shadow ? Theme.Chrome.glassShadow : .clear, radius: Theme.Size.floatingShadow, y: Theme.Size.floatingShadowY)
            }
            .overlay {
                shape.strokeBorder(Theme.Chrome.glassEdge, lineWidth: Theme.hairline)
                LitEdge(shape: shape, color: Theme.Chrome.glassHighlight)
            }
    }
}

private struct RaisedSurface<S: InsettableShape>: ViewModifier {
    let shape: S

    func body(content: Content) -> some View {
        content
            .background(shape.fill(LinearGradient(colors: [Theme.Chrome.raisedTop, Theme.Chrome.raisedBottom], startPoint: .top, endPoint: .bottom)))
            .overlay {
                shape.strokeBorder(Theme.Chrome.raisedEdge, lineWidth: Theme.hairline)
                LitEdge(shape: shape, color: Theme.Chrome.raisedHighlight)
            }
    }
}

private struct CalmWell<S: InsettableShape>: ViewModifier {
    let shape: S

    func body(content: Content) -> some View {
        content
            .background(shape.fill(LinearGradient(colors: [Theme.Chrome.wellTop, Theme.Chrome.wellBottom], startPoint: .top, endPoint: .bottom)))
            .overlay(LitEdge(shape: shape, color: Theme.Chrome.wellHighlight))
    }
}
