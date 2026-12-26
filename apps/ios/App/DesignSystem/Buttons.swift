import AftermathDesign
import SwiftUI

/// A button's words with its icon (one spacing, one size everywhere).
struct ButtonLabel: View {
    let text: String
    var icon: IconName?

    init(_ text: String, icon: IconName? = nil) {
        self.text = text
        self.icon = icon
    }

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            if let icon { Icon(icon, size: .sm) }
            Text(text).lineLimit(1)
        }
    }
}

/// A pill button's size: `large` 54 pt (a screen's main action, full width), `small` 42 pt (inline). Heights are minimums, so Dynamic Type grows them instead of
/// clipping; a small pill still takes a 44 pt touch.
enum ButtonSize {
    case large, small

    /// Full-width buttons are large, inline ones small, unless a call site says otherwise.
    static func `default`(fullWidth: Bool) -> ButtonSize { fullWidth ? .large : .small }

    var height: CGFloat { self == .large ? Theme.Size.buttonLarge : Theme.Size.buttonSmall }
    var font: Font { (self == .large ? Theme.Typeface.body : Theme.Typeface.callout).weight(.bold) }
    var padding: CGFloat { self == .large ? Theme.Space.s5 : Theme.Space.s4 }
}

/// The frame every pill shares: its size's height and padding, full width or not, a 44 pt touch.
private struct PillFrame: ViewModifier {
    let size: ButtonSize
    let fullWidth: Bool

    func body(content: Content) -> some View {
        content
            .font(size.font)
            .padding(.horizontal, size.padding)
            .padding(.vertical, Theme.Space.s1)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: size.height)
    }
}

/// The one thing to do: Apple blue, and the only thing on a screen that is. `neutral` is the white
/// pill, for the actions that open something rather than decide ("Open", "Continue with Apple").
/// Disabled: the `hover` fill with the disabled label.
struct PrimaryButtonStyle: ButtonStyle {
    var destructive = false
    var neutral = false
    var fullWidth = false
    var size: ButtonSize?
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(PillFrame(size: size ?? .default(fullWidth: fullWidth), fullWidth: fullWidth))
            .foregroundStyle(ink)
            .background(Capsule().fill(fill(pressed: configuration.isPressed)))
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }

    private var ink: Color {
        if !isEnabled { return Theme.textDisabled }
        return destructive || neutral ? Theme.onTint : Theme.onAction
    }

    private func fill(pressed: Bool) -> Color {
        if !isEnabled { return Theme.hover }
        if destructive { return Theme.dangerFill }
        if neutral { return pressed ? Theme.tintPressed : Theme.tint }
        return pressed ? Theme.actionPressed : Theme.action
    }
}

/// Every other action (Calm secondary): the `hover` pill, `pressed` while held, no edge. A status
/// tone colours its words (Deny, Unpair: danger).
struct SecondaryButtonStyle: ButtonStyle {
    var tone: StatusTone?
    var fullWidth = false
    var size: ButtonSize?
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(PillFrame(size: size ?? .default(fullWidth: fullWidth), fullWidth: fullWidth))
            .foregroundStyle(isEnabled ? (tone.map { Theme.status($0).fg } ?? Theme.text) : Theme.textDisabled)
            .background(Capsule().fill(configuration.isPressed ? Theme.pressed : Theme.hover))
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }
}

/// A quiet pill (Calm ghost): no fill at rest, `hover` while held; primary words, or a tone's.
struct GhostButtonStyle: ButtonStyle {
    var tone: StatusTone?
    var fullWidth = false
    var size: ButtonSize?
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(PillFrame(size: size ?? .default(fullWidth: fullWidth), fullWidth: fullWidth))
            .foregroundStyle(isEnabled ? (tone.map { Theme.status($0).fg } ?? Theme.text) : Theme.textDisabled)
            .background(Capsule().fill(configuration.isPressed ? Theme.hover : Color.clear))
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }
}

/// Text only, in the link blue: a quiet action inside a row ("Send now", "Open iOS Settings").
struct TextButtonStyle: ButtonStyle {
    var tone: StatusTone?

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Typeface.md.weight(.medium))
            .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.link)
            .opacity(configuration.isPressed ? Theme.pressedOpacity : 1)
            .contentShape(Rectangle())
    }
}

extension ButtonStyle where Self == PrimaryButtonStyle {
    static var primary: PrimaryButtonStyle { PrimaryButtonStyle() }
    static var neutral: PrimaryButtonStyle { PrimaryButtonStyle(neutral: true) }
    static var primaryDestructive: PrimaryButtonStyle { PrimaryButtonStyle(destructive: true) }
}

extension ButtonStyle where Self == SecondaryButtonStyle {
    static var secondary: SecondaryButtonStyle { SecondaryButtonStyle() }
    static func secondary(_ tone: StatusTone) -> SecondaryButtonStyle { SecondaryButtonStyle(tone: tone) }
}

extension ButtonStyle where Self == GhostButtonStyle {
    static var ghost: GhostButtonStyle { GhostButtonStyle() }
}

extension ButtonStyle where Self == TextButtonStyle {
    static var text: TextButtonStyle { TextButtonStyle() }
}

/// The primary button as a view: `PrimaryButton("Approve", icon: .approve) { … }`.
struct PrimaryButton: View {
    let title: String
    var icon: IconName?
    var destructive = false
    var fullWidth = false
    var size: ButtonSize?
    let action: () -> Void

    init(_ title: String, icon: IconName? = nil, destructive: Bool = false, fullWidth: Bool = false, size: ButtonSize? = nil, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.destructive = destructive
        self.fullWidth = fullWidth
        self.size = size
        self.action = action
    }

    var body: some View {
        Button(action: action) { ButtonLabel(title, icon: icon) }
            .buttonStyle(PrimaryButtonStyle(destructive: destructive, fullWidth: fullWidth, size: size))
    }
}

/// The secondary button as a view: `SecondaryButton("Deny", icon: .deny, tone: .danger) { … }`.
struct SecondaryButton: View {
    let title: String
    var icon: IconName?
    var tone: StatusTone?
    var fullWidth = false
    var size: ButtonSize?
    let action: () -> Void

    init(_ title: String, icon: IconName? = nil, tone: StatusTone? = nil, fullWidth: Bool = false, size: ButtonSize? = nil, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.tone = tone
        self.fullWidth = fullWidth
        self.size = size
        self.action = action
    }

    var body: some View {
        Button(action: action) { ButtonLabel(title, icon: icon) }
            .buttonStyle(SecondaryButtonStyle(tone: tone, fullWidth: fullWidth, size: size))
    }
}

/// The ghost button as a view: `GhostButton("Not now") { … }`.
struct GhostButton: View {
    let title: String
    var icon: IconName?
    var tone: StatusTone?
    var fullWidth = false
    var size: ButtonSize?
    let action: () -> Void

    init(_ title: String, icon: IconName? = nil, tone: StatusTone? = nil, fullWidth: Bool = false, size: ButtonSize? = nil, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.tone = tone
        self.fullWidth = fullWidth
        self.size = size
        self.action = action
    }

    var body: some View {
        Button(action: action) { ButtonLabel(title, icon: icon) }
            .buttonStyle(GhostButtonStyle(tone: tone, fullWidth: fullWidth, size: size))
    }
}

/// An icon-only button (Calm ghost IconButton): the glyph in `textSecondary`, or a tone's. The label
/// is required: it is what VoiceOver reads. The touch target is at least 44 pt whatever the glyph's
/// size.
struct IconButton: View {
    let icon: IconName
    let label: String
    var size: IconSize = .md
    var tone: StatusTone?
    let action: () -> Void

    init(_ icon: IconName, label: String, size: IconSize = .md, tone: StatusTone? = nil, action: @escaping () -> Void) {
        self.icon = icon
        self.label = label
        self.size = size
        self.tone = tone
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Icon(icon, size: size)
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textSecondary)
                .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// A round composer action: Send, Queue and Stop are the white circle; disabled is `hover` with the muted glyph; a spinner while busy.
struct RoundAction: View {
    let icon: IconName
    let label: String
    var destructive = false
    var busy = false
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().fill(fill)
                if busy {
                    // Disabled while busy (the composer's send): the grey fill needs the muted tint,
                    // or Daylight shows a white spinner on light grey.
                    ProgressView().controlSize(.small).tint(glyph)
                } else {
                    Icon(icon, size: .md, weight: destructive ? .fill : .regular)
                        .foregroundStyle(glyph)
                }
            }
            .frame(width: Theme.Size.action, height: Theme.Size.action)
            .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private var fill: Color {
        isEnabled ? Theme.tint : Theme.hover
    }

    private var glyph: Color {
        isEnabled ? Theme.onTint : Theme.iconMuted
    }
}

/// A round button on a header (back, more, filter): the icon on the lighter grey circle, or on white
/// for the one that makes something new (`filled`) or is switched on.
struct CircleButton: View {
    let icon: IconName
    let label: String
    var filled = false
    var side: CGFloat = Theme.Size.touch
    let action: () -> Void

    init(_ icon: IconName, label: String, filled: Bool = false, side: CGFloat = Theme.Size.touch, action: @escaping () -> Void) {
        self.icon = icon
        self.label = label
        self.filled = filled
        self.side = side
        self.action = action
    }

    var body: some View {
        Button(action: action) { CircleLabel(icon, filled: filled, side: side) }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
    }
}

/// `CircleButton`'s look, for a menu's label.
struct CircleLabel: View {
    let icon: IconName
    var filled = false
    var side: CGFloat = Theme.Size.touch

    init(_ icon: IconName, filled: Bool = false, side: CGFloat = Theme.Size.touch) {
        self.icon = icon
        self.filled = filled
        self.side = side
    }

    var body: some View {
        Icon(icon)
            .foregroundStyle(filled ? Theme.onTint : Theme.text)
            .frame(width: side, height: side)
            .background(Circle().fill(filled ? Theme.tint : Theme.hover))
            .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
    }
}
