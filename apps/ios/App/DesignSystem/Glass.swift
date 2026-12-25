import AftermathDesign
import SwiftUI

// The flat iPhone design (2026-12-24): one plane, solid greys, no outlines, no light, no blur.
// Surfaces differ only by their fill.

extension View {
    /// What floats over content (the tab bar, the composer, the wait bar): the lighter grey.
    func floatingSurface<S: Shape>(in shape: S, fill: Color = Theme.hover) -> some View {
        background(shape.fill(fill))
    }

    /// A card (an approval, a Mac, a board card).
    func raisedSurface<S: Shape>(in shape: S) -> some View {
        background(shape.fill(Theme.elevated))
    }

    /// A search field, a segmented control's track.
    func well<S: Shape>(in shape: S) -> some View {
        background(shape.fill(Theme.hover))
    }
}
