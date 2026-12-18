import AftermathDesign
import SwiftUI

/// Calm v2's signature, the horizon line (from the mark): running work shows a 2 pt hairline with
/// its filled part in `textSecondary` and a small bright "sun" at the progress point, ringed 3 pt in
/// the colour of the surface it sits on. Only for running chats and cards; nowhere else.
///
/// It fills in once from the left on first appear (1.2 s, the one ease), then follows `value`.
/// Still under Reduce Motion. VoiceOver reads it as a percentage.
///
/// It is 14 pt tall (the ringed sun's height, the hairline in its middle), so the design's 10 pt
/// above the line is `Theme.Space.s1` of spacing under a row's text, its 14 pt in a card
/// `Theme.Space.s2`. Pass `on:` the surface's colour in a card (`Theme.Chrome.raisedBottom` on a
/// raised card) so the sun's ring matches.
struct HorizonProgress: View {
    /// 0…1.
    let value: Double
    /// The surface it sits on: the sun's ring is this colour.
    var on: Color = Theme.bg
    /// What VoiceOver reads before the percentage ("Progress").
    var label = "Progress"

    @State private var grown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var clamped: Double { min(max(value, 0), 1) }

    var body: some View {
        GeometryReader { geo in
            let shown = grown || reduceMotion ? clamped : 0
            let x = geo.size.width * shown
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.hairlineColor)
                Capsule()
                    .fill(Theme.textSecondary)
                    .frame(width: x)
                Circle()
                    .fill(Theme.text)
                    .frame(width: Theme.Size.horizonSun, height: Theme.Size.horizonSun)
                    .padding(Theme.Size.horizonRing)
                    .background(Circle().fill(on))
                    .shadow(color: Theme.Chrome.sunGlow, radius: Theme.Size.horizonGlow)
                    .offset(x: x - Theme.Size.horizonSun / 2 - Theme.Size.horizonRing)
            }
            .frame(height: geo.size.height)
        }
        .frame(height: Theme.Size.horizon)
        // Room for the sun above and below the hairline, without changing the row's layout math.
        .padding(.vertical, (Theme.Size.horizonSun - Theme.Size.horizon) / 2 + Theme.Size.horizonRing)
        .onAppear {
            guard !grown else { return }
            guard !reduceMotion else {
                grown = true
                return
            }
            withAnimation(Theme.Motion.ease(Theme.Motion.fill).delay(Theme.Motion.fillDelay)) { grown = true }
        }
        .themeAnimation(Theme.Motion.ease(Theme.Motion.slow), value: clamped)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(Text("\(Int((clamped * 100).rounded())) percent"))
    }
}
