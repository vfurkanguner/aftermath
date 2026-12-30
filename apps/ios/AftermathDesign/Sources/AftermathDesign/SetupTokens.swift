import SwiftUI

// The setup screens' tokens (splash, onboarding, pairing, voice). The scanner's colours are the same
// in both schemes: they lie over the camera's picture.

public extension Theme.Chrome {
    static let scanner = Color(white: 0x4A / 255)
    static let scanPaper = Color(white: 0xF5 / 255)
    static let scanInk = Color(white: 0x19 / 255)
    /// The app's tile on the lock screen, which is dark or light by the wallpaper, not the scheme.
    static let appTile = Color(white: 0xF5 / 255)
    static let appTileInk = Color(white: 0x19 / 255)
}

public extension Theme.Size {
    /// The mark on the splash and over "Sign in".
    static let splashMark: CGFloat = 170
    static let signInMark: CGFloat = 108

    /// The no-answer picture: the Mac's and the iPhone's tiles and what is between them.
    static let deviceMac = CGSize(width: 118, height: 150)
    static let devicePhone = CGSize(width: 88, height: 150)
    static let deviceShape: CGFloat = 66
    static let deviceBadge: CGFloat = 44

    /// The scanner's frame, the marks at its corners, and the stand-in QR code on paper.
    static let scannerFrame: CGFloat = 390
    static let scanPaper: CGFloat = 156
    static let scanViewfinder: CGFloat = 214
    static let scanViewfinderStroke: CGFloat = 4
    static let scanGlyphScale: CGFloat = 2.2
    static let scanTilt: Double = -4

    /// A digit of the pairing code, and the pinwheel while the Mac is asked.
    static let codeTile = CGSize(width: 48, height: 60)
    static let pairWait: CGFloat = 60

    /// A setup step's actions, a pairing step's parts, and the most a step's copy runs.
    static let stepActionGap: CGFloat = 10
    static let pairGap: CGFloat = 24
    static let stepCopy: CGFloat = 320

    /// Google's logo in its button.
    static let signInLogo: CGFloat = 18

    /// Voice mode: its round buttons, its bars, and the softness of the light over the horizon.
    static let voiceButton: CGFloat = 68
    static let voiceBars = CGSize(width: 270, height: 64)
    static let voiceGlow: CGFloat = 36
    static let voiceLine: CGFloat = 2
}

public extension Theme.Typeface {
    /// 32 pt: the splash's word, what voice mode hears and says.
    static let hero = Font.system(.largeTitle, design: .rounded).weight(.heavy)
    static let codeDigit = Font.system(.title2, design: .rounded).weight(.heavy)
}
