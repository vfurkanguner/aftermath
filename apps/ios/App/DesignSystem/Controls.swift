import AftermathDesign
import SwiftUI

/// A compact pill: a choice (model, mode), a fact (LAN, encrypted), a board column (Calm v2 filter
/// chip). Filled, never outlined: at rest the neutral `hover` pill in primary text; `on`
/// (selected) is the inverse pill with the primary's sheen; `warn` adds a needs-you mark (neutral,
/// no yellow). `compact` is the 26 pt fact chip, else 34 pt.
struct Chip: View {
    let text: String
    var icon: IconName?
    var on = false
    var warn = false
    var count: Int?
    var tone: StatusTone?
    var compact = false

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            if let icon {
                Icon(icon, size: .sm, weight: on ? .fill : .regular)
                    .foregroundStyle(iconColor)
            }
            Text(text).lineLimit(1)
            if let count {
                Text("\(count)")
                    .monospacedDigit()
                    .foregroundStyle(on ? Theme.onTint : Theme.textTertiary)
            }
            if warn {
                Icon(.warning, size: .sm, weight: .fill).foregroundStyle(on ? Theme.onTint : Theme.status(.warning).fg)
            }
        }
        .font((compact ? Theme.Typeface.sm : Theme.Typeface.md).weight(.semibold))
        .foregroundStyle(on ? Theme.onTint : Theme.text)
        .padding(.horizontal, (compact ? Theme.Space.s2 : Theme.Space.s3) + Theme.Space.s0_5)
        .frame(minHeight: compact ? Theme.Size.chipCompact : Theme.Size.chip)
        .background {
            Capsule().fill(on ? Theme.tint : Theme.hover)
        }
    }

    private var iconColor: Color {
        if on { return Theme.onTint }
        if let tone { return Theme.status(tone).fg }
        return Theme.textSecondary
    }
}

/// A field's surface (Calm Input): the `hover` fill, radius 14, no border.
private struct FieldShape: Shape {
    func path(in rect: CGRect) -> Path {
        RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous).path(in: rect)
    }
}

/// A text field in a form (an answer, a plan's revision, a pairing link): the `hover` fill,
/// radius 14, no border, at least 44 pt tall.
struct ThemedField: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(Theme.Typeface.body)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s3)
            .frame(minHeight: Theme.Size.touch)
            .background(Theme.hover, in: FieldShape())
    }
}

extension View {
    func themedField() -> some View { modifier(ThemedField()) }
}

/// The Calm switch (50 × 30, a 26 pt knob): off is the `pressed` track with a white knob; on is
/// the primary track with a dark knob (`onTint`). The whole row toggles; VoiceOver and UI tests
/// see the system switch (its label, its 0/1 value). Set once at the root, so every `Toggle` is one.
struct CalmSwitchStyle: ToggleStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let on = configuration.isOn
        HStack(spacing: Theme.Space.s3) {
            configuration.label
            Spacer(minLength: 0)
            Capsule()
                .fill(on ? Theme.on : Theme.pressed)
                .frame(width: Theme.Size.switchTrack.width, height: Theme.Size.switchTrack.height)
                .overlay(alignment: on ? .trailing : .leading) {
                    Circle()
                        .fill(Theme.knob)
                        .frame(width: Theme.Size.switchKnob, height: Theme.Size.switchKnob)
                        .padding(Theme.Space.s0_5)
                }
                .opacity(isEnabled ? 1 : Theme.dimmedOpacity)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            guard isEnabled else { return }
            withThemeAnimation(Theme.Motion.ease(), reduceMotion: reduceMotion) { configuration.isOn.toggle() }
        }
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }
                .toggleStyle(.switch)
        }
    }
}

extension ToggleStyle where Self == CalmSwitchStyle {
    static var calm: CalmSwitchStyle { CalmSwitchStyle() }
}

/// The Calm segmented control (Apple style): a `hover` track, radius 12, 3 pt in; the selected
/// segment raised on `segmentSelected` (radius 9) in primary text, the others in `textSecondary`.
/// Each segment is at least 36 pt tall; VoiceOver hears a button per option, the chosen one
/// selected. `NewCardSheet`'s column picker takes it in its own card.
struct SegmentedControl<Value: Hashable>: View {
    let options: [(value: Value, label: String)]
    @Binding var selection: Value
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(_ options: [(value: Value, label: String)], selection: Binding<Value>) {
        self.options = options
        _selection = selection
    }

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options.indices, id: \.self) { index in
                let option = options[index]
                let on = option.value == selection
                Button {
                    withThemeAnimation(Theme.Motion.ease(), reduceMotion: reduceMotion) { selection = option.value }
                } label: {
                    Text(option.label)
                        .font(Theme.Typeface.md.weight(.semibold))
                        .foregroundStyle(on ? Theme.onTint : Theme.textTertiary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, Theme.Space.s2)
                        .padding(.vertical, Theme.Space.s1)
                        .frame(maxWidth: .infinity, minHeight: Theme.Size.buttonSmall)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: Theme.Radius.segment, style: .continuous)
                                    .fill(Theme.segmentSelected)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(Theme.Size.segmentInset)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.segment + Theme.Size.segmentInset, style: .continuous))
    }
}

/// A short confirmation at the bottom of the screen ("Copied"), an inverse pill. Set the message; it goes after
/// `Theme.Motion.toast` seconds, and VoiceOver announces it. The views inside post through
/// `showToast`: each post counts, so a second "Copied" within the time restarts it and is announced.
struct ToastModifier: ViewModifier {
    @Binding var message: String?
    /// Posts through `showToast`: the same words posted again still restart the timer.
    @State private var posts = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .environment(\.showToast) { words in
                message = words
                posts += 1
            }
            .overlay(alignment: .bottom) {
                if let message {
                    // Calm toast: the inverse pill, bottom-centre, with its check.
                    HStack(spacing: Theme.Space.s2) {
                        Icon(.check, size: .sm)
                        Text(message).font(Theme.Typeface.md.weight(.medium))
                    }
                    .foregroundStyle(Theme.bg)
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.vertical, Theme.Space.s2)
                    .frame(minHeight: Theme.Size.touch)
                    .background(Capsule().fill(Theme.text))
                    .padding(.bottom, Theme.Space.s16)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .task(id: ToastPost(message: message, count: posts)) {
                        AccessibilityNotification.Announcement(message).post()
                        // Restarted by a newer post: that one's timer hides it, not this one.
                        guard (try? await Task.sleep(for: .seconds(Theme.Motion.toast))) != nil else { return }
                        withThemeAnimation(Theme.Motion.ease(), reduceMotion: reduceMotion) { self.message = nil }
                    }
                    .accessibilityIdentifier("toast")
                }
            }
            .themeAnimation(Theme.Motion.spring, value: message)
    }
}

/// One toast showing: its words and which post it was (the toast's timer restarts on either).
private struct ToastPost: Equatable {
    let message: String
    let count: Int
}

extension View {
    func toast(_ message: Binding<String?>) -> some View { modifier(ToastModifier(message: message)) }
}

/// Where a copy button's "Copied" goes: the screen's toast (set by the screen that shows it).
private struct ToastKey: EnvironmentKey {
    static let defaultValue: (String) -> Void = { _ in }
}

extension EnvironmentValues {
    var showToast: (String) -> Void {
        get { self[ToastKey.self] }
        set { self[ToastKey.self] = newValue }
    }
}

/// A menu item's words and icon. The icon is not hidden from VoiceOver as other decorative icons
/// are: a hidden one takes its whole item out of the menu for VoiceOver.
struct MenuLabel: View {
    let title: String
    let icon: IconName

    init(_ title: String, _ icon: IconName) {
        self.title = title
        self.icon = icon
    }

    var body: some View {
        Label { Text(title) } icon: { Icon(icon, label: title) }
    }
}
