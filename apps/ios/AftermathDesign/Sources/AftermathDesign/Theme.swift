import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// The iPhone app's design tokens: the desktop design system
/// (`docs/superpowers/specs/2026-12-08-design-system.md`, `apps/web/src/styles.css`) in Swift.
/// Views take every colour, length, font and animation from here; `ThemeLintTests` fails on a raw
/// colour, a literal length or a glyph used directly anywhere in `App/`.
public enum Theme {
    // MARK: colours (follow the system appearance: Graphite dark, Daylight light)

    public static let bg = dynamic(\.bg)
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

    // MARK: radius (`--radius-sm/md/lg/xl`)

    public enum Radius {
        public static let sm: CGFloat = 6
        public static let md: CGFloat = 8
        public static let lg: CGFloat = 10
        public static let xl: CGFloat = 14
        public static let all: [CGFloat] = [sm, md, lg, xl]
    }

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
        /// A round composer action (send, stop).
        public static let action: CGFloat = 34
        /// A status lamp.
        public static let dot: CGFloat = 8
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
    }

    // MARK: type (SF Pro; SF Mono for code). Text styles, so Dynamic Type scales them.

    public enum Typeface {
        /// 11 pt: dense meta.
        public static let xs = Font.caption2
        /// 12 pt: meta, chips, badges.
        public static let sm = Font.caption
        /// 13 pt: secondary lines.
        public static let base = Font.footnote
        /// 15 pt: row titles in dense lists, buttons.
        public static let md = Font.subheadline
        /// 17 pt: the body of the app (messages).
        public static let body = Font.body
        /// 17 pt semibold: a card's or a row's title.
        public static let title = Font.headline
        /// A screen's large heading (pairing, empty states).
        public static let display = Font.title2.weight(.semibold)
        /// Code, commands, paths.
        public static let mono = Font.system(.footnote, design: .monospaced)
        public static let monoSmall = Font.system(.caption, design: .monospaced)
        /// The pairing comparison code.
        public static let code = Font.system(.largeTitle, design: .monospaced).weight(.semibold)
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
