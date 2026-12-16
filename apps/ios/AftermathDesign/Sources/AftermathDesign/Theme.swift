import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// The iPhone app's design tokens: Rovenue's Calm design system (the iPhone redesign of
/// 2026-12-16) in Swift.
/// Views take every colour, length, font and animation from here; `ThemeLintTests` fails on a raw
/// colour, a literal length or a glyph used directly anywhere in `App/`.
public enum Theme {
    // MARK: colours (follow the system appearance: Calm dark, Calm light)

    public static let bg = dynamic(\.bg)
    public static let subtle = dynamic(\.subtle)
    public static let elevated = dynamic(\.elevated)
    public static let hover = dynamic(\.hover)
    public static let active = dynamic(\.active)
    public static let pressed = dynamic(\.pressed)
    public static let hairlineStrong = dynamic(\.hairlineStrong)
    public static let textSecondary = dynamic(\.textSecondary)
    public static let textTertiary = dynamic(\.textTertiary)
    public static let textDisabled = dynamic(\.textDisabled)
    public static let iconMuted = dynamic(\.iconMuted)
    public static let tintPressed = dynamic(\.tintPressed)
    public static let warningSolid = dynamic(\.warningSolid)
    public static let onWarningSolid = dynamic(\.onWarningSolid)
    public static let segmentSelected = dynamic(\.segmentSelected)
    public static let knob = dynamic(\.knob)
    // The pre-Calm names: aliases of the roles above (`Palette`).
    public static let surface = dynamic(\.surface)
    public static let surface2 = dynamic(\.surface2)
    public static let border = dynamic(\.border)
    public static let text = dynamic(\.text)
    public static let textMuted = dynamic(\.textMuted)
    public static let link = dynamic(\.link)
    public static let tint = dynamic(\.tint)
    public static let tintFill = dynamic(\.tintFill)
    public static let onTint = dynamic(\.onTint)
    public static let dangerFill = dynamic(\.dangerFill)
    public static let brandClaude = dynamic(\.brandClaude)
    public static let selection = dynamic(\.selection)
    public static let shadow = dynamic(\.shadow)

    /// A status tone's colours (`--status-{tone}-fg/bg/border`).
    public static func status(_ tone: StatusTone) -> ToneColors { ToneColors(tone: tone) }

    public struct ToneColors {
        let tone: StatusTone
        public var fg: Color { Theme.resolve { $0.status(tone).fg } }
        public var bg: Color { Theme.resolve { $0.status(tone).bg } }
        public var border: Color { Theme.resolve { $0.status(tone).border } }
    }

    // MARK: spacing (`--space-*`, 4 px steps)

    public enum Space {
        public static let s0_5: CGFloat = 2
        public static let s1: CGFloat = 4
        public static let s1_5: CGFloat = 6
        public static let s2: CGFloat = 8
        public static let s3: CGFloat = 12
        public static let s4: CGFloat = 16
        public static let s5: CGFloat = 20
        public static let s6: CGFloat = 24
        public static let s8: CGFloat = 32
        public static let s10: CGFloat = 40
        public static let s12: CGFloat = 48
        public static let s16: CGFloat = 64
        public static let all: [CGFloat] = [s0_5, s1, s1_5, s2, s3, s4, s5, s6, s8, s10, s12, s16]
    }

    // MARK: radius (Calm `--radius-sm/md/lg/xl`; always continuous corners)

    public enum Radius {
        public static let sm: CGFloat = 8
        /// A code box, a segmented control's track.
        public static let md: CGFloat = 12
        /// An inset grouped list.
        public static let lg: CGFloat = 16
        /// A card.
        public static let xl: CGFloat = 22
        public static let all: [CGFloat] = [sm, md, lg, xl]
        /// A 38 pt row tile.
        public static let tile: CGFloat = 10
        /// A selected segment (the track's radius less its padding).
        public static let segment: CGFloat = 9
        /// A field (input, text area) and a sign-in button.
        public static let field: CGFloat = 14
        /// A sheet's top corners, a modal, the scanner frame.
        public static let sheet: CGFloat = 28
        /// A message bubble's tail corner (bottom trailing; the others are `xl`).
        public static let bubbleTail: CGFloat = 6
        /// The thread's composer pill (Calm `.cmp`).
        public static let composer: CGFloat = 26
    }

    /// A card's padding: 16 top and bottom, 18 at the sides (Calm `.ios-card`).
    public static let cardInsets = EdgeInsets(top: Space.s4, leading: 18, bottom: Space.s4, trailing: 18)

    /// A hairline (`border` width).
    public static let hairline: CGFloat = 1

    /// A pressed text button's opacity, and how much a pressed filled button darkens.
    public static let pressedOpacity: Double = 0.6
    public static let pressedBrightness: Double = -0.06
    /// Content shown but not current (an answered pairing code, a done chip).
    public static let dimmedOpacity: Double = 0.5

    // MARK: sizes the phone adds (each a token, not a number in a view)

    public enum Size {
        /// The smallest touch target (Apple HIG).
        public static let touch: CGFloat = 44
        /// A round composer action (send, stop) and an icon button's circle.
        public static let action: CGFloat = 36
        /// A status lamp.
        public static let dot: CGFloat = 8
        /// A large pill button (a screen's main action).
        public static let buttonLarge: CGFloat = 50
        /// A small pill button, a filter pill, a segment.
        public static let buttonSmall: CGFloat = 36
        /// A StatePill: its height and its dot.
        public static let pill: CGFloat = 24
        public static let pillDot: CGFloat = 6
        /// A count badge ("needs you" on a tab), at least.
        public static let countBadge: CGFloat = 18
        /// A row's leading tile.
        public static let tile: CGFloat = 38
        /// A grouped list's row, at least.
        public static let row: CGFloat = 52
        /// A thread row (Calm `.ios-row`): at least 56 pt tall, 10 pt in from top and bottom, with a
        /// 14 pt column for its status mark (spinner or dot).
        public static let threadRow: CGFloat = 56
        public static let threadRowInset: CGFloat = 10
        public static let statusMark: CGFloat = 14
        /// The switch: its track and its knob (2 pt in from the track's edge).
        public static let switchTrack = CGSize(width: 50, height: 30)
        public static let switchKnob: CGFloat = 26
        /// A segmented control's padding around its segments.
        public static let segmentInset: CGFloat = 3
        /// A photo thumbnail in the new-chat strip.
        public static let thumb: CGFloat = 72
        /// A picked file's chip in the new-chat strip (icon, name, size).
        public static let fileChip: CGFloat = 200
        /// An inline image attachment, at most.
        public static let attachment: CGFloat = 240
        /// The attachment placeholder while it loads.
        public static let attachmentPlaceholder = CGSize(width: 160, height: 120)
        /// The QR scanner's height, at most.
        public static let scanner: CGFloat = 420
        /// A plan's scroll box, at most.
        public static let planBox: CGFloat = 320
        /// A quote's bar.
        public static let quoteBar: CGFloat = 3
        /// A list item's nesting step.
        public static let indent: CGFloat = 16
        /// Room left beside a bubble so it never runs edge to edge.
        public static let bubbleGutter: CGFloat = 48
        /// The splash mark.
        public static let mark: CGFloat = 132
        /// A meter's track.
        public static let meter: CGFloat = 6
        /// The floating tab bar (Calm redesign 2): 52 pt tall, inset 40 pt from the sides and 28 pt
        /// from the screen's bottom edge, its items 3 pt inside it.
        public static let tabBar: CGFloat = 52
        public static let tabBarSideInset: CGFloat = 40
        public static let tabBarBottomInset: CGFloat = 28
        public static let tabBarPadding: CGFloat = 3
        /// Between a tab's icon and its label.
        public static let tabBarLabelGap: CGFloat = 2
        /// The tab bar's floating shadow.
        public static let tabBarShadow: CGFloat = 16
        /// A floating surface's shadow (the thread's composer pill), as the tab bar's.
        public static let floatingShadow: CGFloat = 16
        /// The owner's message bubble, at most this share of the transcript's width (Calm `.bub`).
        public static let bubbleMaxFraction: CGFloat = 0.72
        /// The fade from the transcript into the composer's canvas (Calm `.composer`).
        public static let composerFade: CGFloat = 22
        /// The composer pill's insets (Calm `.cmp`: 12 top, 16 leading, 8 bottom and trailing).
        public static let composerInsets = EdgeInsets(top: 12, leading: 16, bottom: 8, trailing: 8)
        /// The composer's room at the screen's sides (Calm `.composer`: 10).
        public static let composerSide: CGFloat = 10
        /// Added to the agent's 16/21 prose so it reads 16/24 (Calm `.prose`).
        public static let proseLineSpacing: CGFloat = 3
    }

    // MARK: type (SF Pro; SF Mono for code). Text styles, so Dynamic Type scales them.
    // Calm: weights 400, 500 and 600 only; tabular figures (`.monospacedDigit()`) for counts and times.

    public enum Typeface {
        /// 11 pt: dense meta, a count badge.
        public static let xs = Font.caption2
        /// 12/16 caption: meta, pills, badges.
        public static let sm = Font.caption
        /// 13/18 footnote: secondary lines, section labels.
        public static let base = Font.footnote
        /// 15/20: row titles (at 500), small buttons.
        public static let md = Font.subheadline
        /// 15/20 body: the body of the app.
        public static let body = Font.subheadline
        /// 16/21 callout: a large button's label, the agent's prose.
        public static let callout = Font.callout
        /// 17/22 semibold headline: a card's or a sheet's title.
        public static let title = Font.headline
        /// 20/25 semibold title-3: an approval's verb phrase.
        public static let title3 = Font.title3.weight(.semibold)
        /// 22/28 semibold title-2: a screen's heading (pairing, empty states).
        public static let display = Font.title2.weight(.semibold)
        /// 34/40 semibold large title (with `Tracking.largeTitle`).
        public static let largeTitle = Font.largeTitle.weight(.semibold)
        /// Code, commands, paths.
        public static let mono = Font.system(.footnote, design: .monospaced)
        public static let monoSmall = Font.system(.caption, design: .monospaced)
        /// The pairing comparison code.
        public static let code = Font.system(.largeTitle, design: .monospaced).weight(.semibold)
        /// 9 pt medium: a tab bar item's label. Fixed, as the system tab bar's (its large content
        /// viewer carries Dynamic Type).
        public static let tabLabel = Font.system(size: 9, weight: .medium)
    }

    /// Letter spacing in points (em × size, Calm §5).
    public enum Tracking {
        /// −0.022 em at 34 pt.
        public static let largeTitle: CGFloat = -0.75
        /// −0.014 em at 20 pt.
        public static let title3: CGFloat = -0.28
    }

    // MARK: motion (`--motion-*`), zero under Reduce Motion

    public enum Motion {
        public static let fast: Double = 0.12
        public static let base: Double = 0.18
        public static let slow: Double = 0.24
        /// The splash, start to cross-fade (≤ 1.2 s).
        public static let splash: Double = 1.1
        /// How long a toast stays.
        public static let toast: Double = 2.0

        /// `cubic-bezier(0.2, 0, 0, 1)`.
        public static func ease(_ duration: Double = base) -> Animation {
            .timingCurve(0.2, 0, 0, 1, duration: duration)
        }

        /// The one spring: expanding, a toast arriving.
        public static let spring = Animation.spring(response: 0.32, dampingFraction: 0.86)

        /// The animation to use, or none under Reduce Motion.
        public static func animation(_ animation: Animation, reduceMotion: Bool) -> Animation? {
            reduceMotion ? nil : animation
        }
    }

    // MARK: helpers

    static func dynamic(_ key: KeyPath<Palette, RGB>) -> Color { resolve { $0[keyPath: key] } }

    static func resolve(_ pick: @escaping (Palette) -> RGB) -> Color {
        #if canImport(UIKit)
        return Color(uiColor: UIColor { traits in
            let c = pick(traits.userInterfaceStyle == .light ? .daylight : .graphite)
            return UIColor(red: c.r, green: c.g, blue: c.b, alpha: c.a)
        })
        #else
        return Color(nsColor: NSColor(name: nil) { appearance in
            let light = appearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua
            let c = pick(light ? .daylight : .graphite)
            return NSColor(srgbRed: c.r, green: c.g, blue: c.b, alpha: c.a)
        })
        #endif
    }
}

public extension View {
    /// An animation from the motion tokens that turns itself off under Reduce Motion.
    func themeAnimation<V: Equatable>(_ animation: Animation = Theme.Motion.ease(), value: V) -> some View {
        modifier(ThemeAnimation(animation: animation, value: value))
    }
}

private struct ThemeAnimation<V: Equatable>: ViewModifier {
    let animation: Animation
    let value: V
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content.animation(Theme.Motion.animation(animation, reduceMotion: reduceMotion), value: value)
    }
}

/// `withAnimation` from the motion tokens, none under Reduce Motion (read it from the environment).
public func withThemeAnimation<R>(_ animation: Animation = Theme.Motion.ease(), reduceMotion: Bool, _ body: () throws -> R) rethrows -> R {
    try withAnimation(Theme.Motion.animation(animation, reduceMotion: reduceMotion), body)
}
