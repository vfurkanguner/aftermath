import SwiftUI

// The setup screens' tokens (Calm v2 card 7: splash, onboarding, pairing, Settings), kept in their
// own file so the shared `Theme.swift` stays untouched. Artwork colours here are deliberate and the
// same in both schemes (the app icon, the camera's dark frame, a QR code on paper).

public extension Theme.Chrome {
    /// The app icon as a tile (`apps/desktop/build/icon.svg`): its near-black gradient, its 12 %
    /// white inner edge and the white mark.
    static let markTileTop = Color(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255)
    static let markTileBottom = Color(red: 0x05 / 255, green: 0x05 / 255, blue: 0x05 / 255)
    static let markTileEdge = Color.white.opacity(0.12)
    static let markInk = Color.white

    /// The scanner's frame before the camera covers it: a soft dark radial, the same in both
    /// schemes, and the dark pill at its foot ("Looking for the code…").
    static let scannerCenter = Color(red: 0x3A / 255, green: 0x3A / 255, blue: 0x3C / 255)
    static let scannerEdge = Color(red: 0x14 / 255, green: 0x14 / 255, blue: 0x16 / 255)
    static let scannerPill = Color.black.opacity(0.6)
    static let scannerPillText = Color.white.opacity(0.85)

    /// The scanner's stand-in (no camera): a QR code on paper in a white viewfinder.
    static let scanPaper = Color(white: 0.95)
    static let scanInk = Color(white: 0.07)
    static let scanViewfinder = Color(white: 0.96)
    static let scanShadow = Color.black.opacity(0.5)
}

public extension Theme.Size {
    /// The splash: the mark's art (`iOS-Splash.html`, a 512 × 350 viewBox at 168 × 115) and the
    /// soft light behind its sun.
    static let splashMark = CGSize(width: 168, height: 115)
    static let splashGlow: CGFloat = 520

    /// A setup step's device tile (the no-answer visual) and its dashed broken line.
    static let deviceTile: CGFloat = 76
    static let routeDash: CGFloat = 22
    static let routeStroke: CGFloat = 2
    static let routeDashPattern: [CGFloat] = [4, 3]

    /// The scanner's frame, its foot pill's inset, and the stand-in QR code on paper (150 pt in a
    /// 172 pt viewfinder with a 3 pt edge, tilted 4°, the glyph grown 2.4×, a 15 pt shadow 10 pt
    /// down).
    static let scannerFrame: CGFloat = 360
    static let scanPaper: CGFloat = 150
    static let scanViewfinder: CGFloat = 172
    static let scanViewfinderStroke: CGFloat = 3
    static let scanGlyphScale: CGFloat = 2.4
    static let scanTilt: Double = -4
    static let scanShadow: CGFloat = 15
    static let scanShadowY: CGFloat = 10

    /// The pairing code's tile: 28 by 14 pt of padding, 4 pt between its digits.
    static let codeInsets = EdgeInsets(top: 14, leading: 28, bottom: 14, trailing: 28)
    static let codeTracking: CGFloat = 4
    /// How far the code may shrink to stay on one line.
    static let codeMinScale: CGFloat = 0.5
    /// The scanner's radial: its light ends this share of the frame's height from the centre.
    static let scannerFalloff: CGFloat = 0.7

    /// The paired check's neutral circle.
    static let doneCircle: CGFloat = 64

    /// A setup step's parts: 14 pt apart, the visual 4 pt further; its actions 10 pt apart; a
    /// pairing step's parts 26 pt apart; the copy at most 320 pt wide.
    static let stepGap: CGFloat = 14
    static let stepVisualGap: CGFloat = 4
    static let stepActionGap: CGFloat = 10
    static let pairGap: CGFloat = 26
    static let stepCopy: CGFloat = 320

    /// A sign-in provider's button (at least 52 pt tall) and Google's logo in it.
    static let signInButton: CGFloat = 52
    static let signInLogo: CGFloat = 18

    /// The welcome's stacked notifications: the two that peek out below the first (inset 14 and
    /// 28 pt, radius 18 and 16).
    static let peekInsets: [CGFloat] = [14, 28]
    static let peekRadii: [CGFloat] = [18, 16]
}

public extension Theme.Typeface {
    /// The splash's word mark, "Aftermath" (30/600, −0.03 em). Fixed: the splash is decorative and
    /// hidden from VoiceOver.
    static let splashWord = Font.system(size: 30, weight: .semibold)
    /// A setup step's title (title-1, 28/34 semibold, −0.02 em).
    static let stepTitle = Font.title.weight(.semibold)
}

public extension Theme.Tracking {
    static let splashWord: CGFloat = -0.9
    static let stepTitle: CGFloat = -0.56
}

public extension Theme {
    /// The welcome's peeking notifications, front to back.
    static let peekOpacities: [Double] = [0.7, 0.4]
}
