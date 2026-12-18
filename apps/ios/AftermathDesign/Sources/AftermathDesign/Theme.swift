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
    /// Dividers and card edges (`hairline`, the same as `border`).
    public static let hairlineColor = dynamic(\.hairline)

    /// Calm v2's neutral light: glass, raised surfaces, sheens, wells, the illustrations' greys
    /// (`ChromeColors`). Use the modifiers in `App/DesignSystem/Glass.swift` rather than these.
    public enum Chrome {
        public static let glassTint = dynamic(\.chrome.glassTint)
        public static let glassSheenTop = dynamic(\.chrome.glassSheenTop)
        public static let glassSheenBottom = dynamic(\.chrome.glassSheenBottom)
        public static let glassHighlight = dynamic(\.chrome.glassHighlight)
        public static let glassEdge = dynamic(\.chrome.glassEdge)
        public static let glassShadow = dynamic(\.chrome.glassShadow)
        public static let selectedTop = dynamic(\.chrome.selectedTop)
        public static let selectedBottom = dynamic(\.chrome.selectedBottom)
        public static let selectedHighlight = dynamic(\.chrome.selectedHighlight)
        public static let raisedTop = dynamic(\.chrome.raisedTop)
        public static let raisedBottom = dynamic(\.chrome.raisedBottom)
        public static let raisedHighlight = dynamic(\.chrome.raisedHighlight)
        public static let raisedEdge = dynamic(\.chrome.raisedEdge)
        public static let sheenTop = dynamic(\.chrome.sheenTop)
        public static let sheenBottom = dynamic(\.chrome.sheenBottom)
        public static let sheenEdge = dynamic(\.chrome.sheenEdge)
        public static let sheenShadow = dynamic(\.chrome.sheenShadow)
        public static let wellTop = dynamic(\.chrome.wellTop)
        public static let wellBottom = dynamic(\.chrome.wellBottom)
        public static let wellHighlight = dynamic(\.chrome.wellHighlight)
        public static let pool = dynamic(\.chrome.pool)
        public static let band = dynamic(\.chrome.band)
        public static let sunGlow = dynamic(\.chrome.sunGlow)
        public static let fade = dynamic(\.chrome.fade)
        public static let scrim = dynamic(\.chrome.scrim)
        public static let illustrationShadow = dynamic(\.chrome.illustrationShadow)
    }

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

    /// A card's padding: 20 all round (Calm v2 roomy pass, `.ios-card`).
    public static let cardInsets = EdgeInsets(top: Layout.cardPadding, leading: Layout.cardPadding, bottom: Layout.cardPadding, trailing: Layout.cardPadding)

    /// Calm v2's roomy layout (spec "Spacing"): screen edges 20, rows 64–72, cards padding 20 with
    /// radius 22, section gaps 28.
    public enum Layout {
        /// From the screen's edge to content (headers, search, flat lists, chips).
        public static let screenEdge: CGFloat = 20
        /// A list row's height: at least `rowMin`; a two-line row (chat, Mac) up to `rowMax`.
        public static let rowMin: CGFloat = 64
        public static let rowMax: CGFloat = 72
        /// A row's padding (Calm `.ios-row`: 14 top and bottom, 18 at the sides).
        public static let rowVertical: CGFloat = 14
        public static let rowHorizontal: CGFloat = 18
        /// A card's padding and radius.
        public static let cardPadding: CGFloat = 20
        public static let cardRadius: CGFloat = Radius.xl
        /// A grouped list's radius (Calm `.ios-group`, roomy pass).
        public static let groupRadius: CGFloat = 20
        /// Between sections.
        public static let sectionGap: CGFloat = 28
        /// Between two stacked cards.
        public static let cardGap: CGFloat = 12
    }

    /// A hairline (`border` width).
    public static let hairline: CGFloat = 1

    /// A pressed text button's opacity, and how much a pressed filled button darkens.
    public static let pressedOpacity: Double = 0.6
    public static let pressedBrightness: Double = -0.06
    /// Content shown but not current (an answered pairing code, a done chip).
    public static let dimmedOpacity: Double = 0.5
    /// A breathing dot at the bottom of its breath (Calm `ios-breathe`), and the needs-you ring's
    /// starting opacity (`ios-ring`).
    public static let breathOpacity: Double = 0.35
    public static let ringOpacity: Double = 0.55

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
        /// The tab bar's smaller count badge (Calm `.ios-tabs .bd`).
        public static let tabBadge: CGFloat = 16
        /// A filter / choice chip (Calm v2 `.chip`, roomy pass) and its compact fact size.
        public static let chip: CGFloat = 34
        public static let chipCompact: CGFloat = 26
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
        /// The floating tab bar (Calm v2): icon-only glass capsule, 58 pt tall, inset 40 pt from the
        /// sides and 28 pt from the screen's bottom edge, its items 4 pt inside it on a 50 pt tile.
        public static let tabBar: CGFloat = 58
        /// The icon in the system tab bar (Calm v2, icons only).
        public static let nativeTabIcon: CGFloat = 26
        public static let tabBarSideInset: CGFloat = 40
        public static let tabBarBottomInset: CGFloat = 28
        public static let tabBarPadding: CGFloat = 4
        /// The selected item's capsule tile (the bar less its padding).
        public static let tabBarItem: CGFloat = 50
        /// The fade from content into the canvas behind the tab bar (Calm `.ios-fade`).
        public static let tabBarFade: CGFloat = 130
        /// The tab bar's floating shadow (blur radius; it falls `floatingShadowY`).
        public static let tabBarShadow: CGFloat = 16
        /// A floating surface's shadow (glass: tab bar, composer, wait bar).
        public static let floatingShadow: CGFloat = 16
        public static let floatingShadowY: CGFloat = 12
        /// A primary pill's sheen shadow (Calm `0 1px 2px`).
        public static let sheenShadow: CGFloat = 1
        /// The horizon line (Calm v2 signature): a 2 pt track, an 8 pt sun with a 3 pt ring in the
        /// surface's colour and a 12 pt glow; 10 pt above it in a row, 14 pt in a card.
        public static let horizon: CGFloat = 2
        public static let horizonSun: CGFloat = 8
        public static let horizonRing: CGFloat = 3
        public static let horizonGlow: CGFloat = 6
        /// An empty state's illustration (240 × 180, `ill.py`'s viewBox) and the pool of light
        /// behind it.
        public static let emptyIllustration = CGSize(width: 240, height: 180)
        public static let emptyPool = CGSize(width: 420, height: 300)
        /// The illustration's drop shadow (Calm `0 18px 30px`).
        public static let illustrationShadow: CGFloat = 15
        public static let illustrationShadowY: CGFloat = 18
        /// An empty state's room at the sides, and the most its copy runs.
        public static let emptySide: CGFloat = 36
        public static let emptyCopy: CGFloat = 300
        /// The "needs you" dot (6 pt in a pill, 10 pt on a row's tile) and how far its ring grows.
        public static let needsDot: CGFloat = 10
        public static let needsRingScale: CGFloat = 2.8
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
        /// 10 pt semibold: the tab bar's count badge. Fixed, as the bar's icons.
        public static let tabBadge = Font.system(size: 10, weight: .semibold)
        /// 16/500: a chat row's title, a mode option (Calm v2 `.crow-1 .t`).
        public static let rowTitle = Font.callout.weight(.medium)
    }

    /// Letter spacing in points (em × size, Calm §5).
    public enum Tracking {
        /// −0.022 em at 34 pt.
        public static let largeTitle: CGFloat = -0.75
        /// −0.014 em at 20 pt.
        public static let title3: CGFloat = -0.28
        /// −0.016 em at 22 pt (an empty state's title).
        public static let display: CGFloat = -0.35
    }

    // MARK: motion (`--motion-*`), zero under Reduce Motion
    // Calm v2: one ease, `cubic-bezier(.2, .8, .2, 1)`, springs with no bounce. Lists rise once;
    // nothing loops except live state (needs-you ring, running breath) and the empty states' small
    // loops. Reduce Motion turns all of it off.

    public enum Motion {
        public static let fast: Double = 0.12
        public static let base: Double = 0.18
        public static let slow: Double = 0.24
        /// The splash, start to cross-fade (≤ 1.2 s).
        public static let splash: Double = 1.1
        /// How long a toast stays.
        public static let toast: Double = 2.0

        /// Content arriving (a list's rise-in, a sheet) and the horizon filling.
        public static let rise: Double = 0.42
        public static let fill: Double = 1.2
        /// The rise-in's stagger between items, its first item's delay, how many steps it takes at
        /// most (later items arrive with the fifth), and how far items rise (points).
        public static let riseStagger: Double = 0.04
        public static let riseDelay: Double = 0.06
        public static let riseSteps = 5
        public static let riseOffset: CGFloat = 8
        /// The horizon's start delay.
        public static let fillDelay: Double = 0.3
        /// Live state: the needs-you dot's ring (2 s) and a running dot's breath (1.4 s).
        public static let ring: Double = 2.0
        public static let breathe: Double = 1.4
        /// The count badge's pop when its count changes: 0.4 s, from 0.4× over 1.08× to 1×.
        public static let pop: Double = 0.4
        public static let popFrom: CGFloat = 0.4
        public static let popOver: CGFloat = 1.08
        /// The empty states' small loops: the lifted card floats, the z's rise, the caret blinks.
        public static let float: Double = 3.2
        public static let drift: Double = 2.4
        public static let blink: Double = 1.0

        /// The one ease: `cubic-bezier(.2, .8, .2, 1)`.
        public static func ease(_ duration: Double = base) -> Animation {
            .timingCurve(0.2, 0.8, 0.2, 1, duration: duration)
        }

        /// The one spring, no bounce: expanding, a toast arriving, a sheet.
        public static let spring = Animation.spring(response: 0.36, dampingFraction: 1)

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
