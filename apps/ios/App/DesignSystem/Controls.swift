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
        .font((compact ? Theme.Typeface.sm : Theme.Typeface.base).weight(.medium))
        .foregroundStyle(on ? Theme.onTint : Theme.text)
        .padding(.horizontal, (compact ? Theme.Space.s2 : Theme.Space.s3) + Theme.Space.s0_5)
        .frame(minHeight: compact ? Theme.Size.chipCompact : Theme.Size.chip)
        .background {
            if on {
                SheenFill(shape: Capsule())
            } else {
                Capsule().fill(Theme.hover)
            }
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

/// The composer's field: line 1 of the floating pill (Calm `.cmp-text`, 15/20), no fill of its own
/// (the pill is its surface; the caret shows focus).
struct ComposerField: View {
    let placeholder: String
    @Binding var text: String
    var lines: ClosedRange<Int> = 1 ... 6
    var focused: FocusState<Bool>.Binding

    var body: some View {
        TextField(placeholder, text: $text, axis: .vertical)
            .font(Theme.Typeface.body)
            .foregroundStyle(Theme.text)
            .lineLimit(lines)
            .focused(focused)
            .padding(.trailing, Theme.Space.s2)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
            .contentShape(Rectangle())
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
                .fill(on ? Theme.tint : Theme.pressed)
                .frame(width: Theme.Size.switchTrack.width, height: Theme.Size.switchTrack.height)
                .overlay(alignment: on ? .trailing : .leading) {
                    Circle()
                        .fill(on ? Theme.onTint : Theme.knob)
                        .frame(width: Theme.Size.switchKnob, height: Theme.Size.switchKnob)
                        .shadow(color: Theme.shadow, radius: Theme.Space.s0_5, y: Theme.hairline)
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
                        .font(Theme.Typeface.base.weight(.medium))
                        .foregroundStyle(on ? Theme.text : Theme.textSecondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, Theme.Space.s2)
                        .padding(.vertical, Theme.Space.s1)
                        .frame(maxWidth: .infinity, minHeight: Theme.Size.buttonSmall)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: Theme.Radius.segment, style: .continuous)
                                    .fill(Theme.segmentSelected)
                                    .shadow(color: Theme.shadow, radius: Theme.hairline, y: Theme.hairline)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: Theme.Radius.segment, style: .continuous)
                                            .strokeBorder(Theme.border, lineWidth: Theme.hairline)
                                    )
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(Theme.Size.segmentInset)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
    }
}

/// The bar a composer sits in (Calm `.composer`, `.cmp`): what waits above it (the queue), then a
/// floating pill with a material fill, a hairline and a floating shadow: the field on line 1, its
/// round actions trailing on line 2. The transcript fades into the canvas behind it.
struct ComposerBarShell<Above: View, Field: View, Actions: View>: View {
    let above: Above
    let field: Field
    let actions: Actions

    init(@ViewBuilder above: () -> Above, @ViewBuilder field: () -> Field, @ViewBuilder actions: () -> Actions) {
        self.above = above()
        self.field = field()
        self.actions = actions()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            above
            VStack(alignment: .leading, spacing: Theme.Space.s1) {
                field
                HStack(spacing: Theme.Space.s1) {
                    Spacer(minLength: 0)
                    actions
                }
            }
            .padding(Theme.Size.composerInsets)
            .background(.thinMaterial, in: RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
            .shadow(color: Theme.shadow, radius: Theme.Size.floatingShadow, y: Theme.Size.floatingShadow / 2)
        }
        .padding(.horizontal, Theme.Size.composerSide)
        .padding(.top, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s2)
        .background(alignment: .top) {
            VStack(spacing: 0) {
                LinearGradient(colors: [Color.clear, Theme.bg], startPoint: .top, endPoint: .bottom)
                    .frame(height: Theme.Size.composerFade)
                Theme.bg
            }
            .ignoresSafeArea(edges: .bottom)
        }
    }
}

/// A row that opens and closes its content (tool calls, a subagent, thinking): one quiet line with a
/// trailing chevron that turns (Calm `.trow`), the content fading in. The header is one button;
/// VoiceOver hears "expanded"/"collapsed". An `accessory` (a Stop button) sits between the header and
/// the chevron, outside its button; the chevron toggles too, hidden from VoiceOver (the header says it).
struct Collapsible<Header: View, Accessory: View, Content: View>: View {
    @State private var open: Bool
    let header: Header
    let accessory: Accessory
    let content: () -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(open: Bool = false, @ViewBuilder header: () -> Header, @ViewBuilder accessory: () -> Accessory = { EmptyView() }, @ViewBuilder content: @escaping () -> Content) {
        _open = State(initialValue: open)
        self.header = header()
        self.accessory = accessory()
        self.content = content
    }

    private func toggle() {
        withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { open.toggle() }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            HStack(spacing: Theme.Space.s2) {
                Button(action: toggle) {
                    header
                        .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityHint(open ? "Collapses" : "Expands")
                accessory
                Icon(.chevronRight, size: .sm)
                    .foregroundStyle(Theme.iconMuted)
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
                    .onTapGesture(perform: toggle)
                    .accessibilityHidden(true)
            }
            if open {
                content()
                    .padding(.leading, Theme.Space.s6)
                    .transition(.opacity)
            }
        }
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
                    .shadow(color: Theme.shadow, radius: Theme.Space.s3, y: Theme.Space.s1)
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
