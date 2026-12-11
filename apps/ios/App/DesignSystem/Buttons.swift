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

/// The one thing to do: the accent fill with white text, or the danger fill for a destructive one.
struct PrimaryButtonStyle: ButtonStyle {
    var destructive = false
    var fullWidth = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Typeface.md.weight(.semibold))
            .foregroundStyle(Theme.onTint)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s2)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: Theme.Size.touch)
            .background(Capsule().fill(destructive ? Theme.dangerFill : Theme.tintFill))
            .saturation(isEnabled ? 1 : 0)
            .brightness(configuration.isPressed ? Theme.pressedBrightness : 0)
            .contentShape(Capsule())
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }
}

/// Every other action: `surface-2` with a hairline; a status tone colours its text (Deny: danger).
struct SecondaryButtonStyle: ButtonStyle {
    var tone: StatusTone?
    var fullWidth = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Typeface.md.weight(.medium))
            .foregroundStyle(isEnabled ? (tone.map { Theme.status($0).fg } ?? Theme.text) : Theme.textMuted)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s2)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: Theme.Size.touch)
            .background(Capsule().fill(configuration.isPressed ? Theme.border : Theme.surface2))
            .overlay(Capsule().strokeBorder(tone.map { Theme.status($0).border } ?? Theme.border, lineWidth: Theme.hairline))
            .contentShape(Capsule())
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }
}

/// Text only, in the accent: a quiet action inside a row ("Send now", "Open iOS Settings").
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
    static var primaryDestructive: PrimaryButtonStyle { PrimaryButtonStyle(destructive: true) }
}

extension ButtonStyle where Self == SecondaryButtonStyle {
    static var secondary: SecondaryButtonStyle { SecondaryButtonStyle() }
    static func secondary(_ tone: StatusTone) -> SecondaryButtonStyle { SecondaryButtonStyle(tone: tone) }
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
    let action: () -> Void

    init(_ title: String, icon: IconName? = nil, destructive: Bool = false, fullWidth: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.destructive = destructive
        self.fullWidth = fullWidth
        self.action = action
    }

    var body: some View {
        Button(action: action) { ButtonLabel(title, icon: icon) }
            .buttonStyle(PrimaryButtonStyle(destructive: destructive, fullWidth: fullWidth))
    }
}

/// The secondary button as a view: `SecondaryButton("Deny", icon: .deny, tone: .danger) { … }`.
struct SecondaryButton: View {
    let title: String
    var icon: IconName?
    var tone: StatusTone?
    var fullWidth = false
    let action: () -> Void

    init(_ title: String, icon: IconName? = nil, tone: StatusTone? = nil, fullWidth: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.tone = tone
        self.fullWidth = fullWidth
        self.action = action
    }

    var body: some View {
        Button(action: action) { ButtonLabel(title, icon: icon) }
            .buttonStyle(SecondaryButtonStyle(tone: tone, fullWidth: fullWidth))
    }
}

/// An icon-only button. The label is required: it is what VoiceOver reads. The touch target is at
/// least 44 pt whatever the glyph's size.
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
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textMuted)
                .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// A toolbar item's label: the words for VoiceOver and menus, the icon on the bar.
struct ToolbarLabel: View {
    let title: String
    let icon: IconName

    init(_ title: String, icon: IconName) {
        self.title = title
        self.icon = icon
    }

    var body: some View {
        Label { Text(title) } icon: { Icon(icon, size: .lg) }
    }
}

/// A round composer action (send, queue, stop): the accent or danger fill, or a spinner while busy.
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
                    ProgressView().controlSize(.small).tint(isEnabled ? Theme.onTint : Theme.textMuted)
                } else {
                    Icon(icon, size: .md, weight: destructive ? .fill : .regular)
                        .foregroundStyle(isEnabled ? Theme.onTint : Theme.textMuted)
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
        if !isEnabled { return Theme.surface2 }
        return destructive ? Theme.dangerFill : Theme.tintFill
    }
}
