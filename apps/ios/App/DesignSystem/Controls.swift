import AftermathDesign
import SwiftUI

/// A compact pill: a choice (model, mode), a fact (LAN, encrypted), a board column. `on` is the
/// selected state (the selection fill and a filled icon); `warn` adds a warning mark.
struct Chip: View {
    let text: String
    var icon: IconName?
    var on = false
    var warn = false
    var count: Int?
    var tone: StatusTone?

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
                    .foregroundStyle(on ? Theme.tint : Theme.textMuted)
            }
            if warn {
                Icon(.warning, size: .sm, weight: .fill).foregroundStyle(Theme.status(.warning).fg)
            }
        }
        .font(Theme.Typeface.base.weight(on ? .semibold : .regular))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, Theme.Space.s3)
        .padding(.vertical, Theme.Space.s1_5)
        .background(Capsule().fill(on ? Theme.selection : Theme.surface2))
        .overlay(Capsule().strokeBorder(on ? Theme.tint : Theme.border, lineWidth: Theme.hairline))
    }

    private var iconColor: Color {
        if let tone { return Theme.status(tone).fg }
        return on ? Theme.tint : Theme.textMuted
    }
}

/// The composer's field: `surface-2`, a hairline that takes the accent while focused.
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
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s2)
            .frame(minHeight: Theme.Size.touch)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous)
                    .strokeBorder(focused.wrappedValue ? Theme.tint : Theme.border, lineWidth: Theme.hairline)
            )
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: focused.wrappedValue)
    }
}

/// A text field in a form (an answer, a plan's revision, a pairing link): `surface-2`, a hairline.
struct ThemedField: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(Theme.Typeface.body)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s3)
            .padding(.vertical, Theme.Space.s2)
            .frame(minHeight: Theme.Size.touch)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
    }
}

extension View {
    func themedField() -> some View { modifier(ThemedField()) }
}

/// The bar a composer sits in: the field and its round actions over the thread, on `bg`.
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
            HStack(alignment: .bottom, spacing: Theme.Space.s1) {
                field
                actions
            }
        }
        .padding(.horizontal, Theme.Space.s3)
        .padding(.top, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s1)
        .background(alignment: .top) {
            Theme.bg.ignoresSafeArea(edges: .bottom).overlay(alignment: .top) { Hairline() }
        }
    }
}

/// A row that opens and closes its content (tool calls, a subagent, thinking): a chevron that turns,
/// the content fading in. The header is one button; VoiceOver hears "expanded"/"collapsed".
/// An `accessory` (a Stop button) sits beside the header, outside its button.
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

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            HStack(spacing: Theme.Space.s2) {
                Button {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { open.toggle() }
                } label: {
                    HStack(spacing: Theme.Space.s2) {
                        Icon(.chevronRight, size: .sm)
                            .foregroundStyle(Theme.textMuted)
                            .rotationEffect(.degrees(open ? 90 : 0))
                        header
                    }
                    .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityHint(open ? "Collapses" : "Expands")
                accessory
            }
            if open {
                content()
                    .padding(.leading, Theme.Space.s6)
                    .transition(.opacity)
            }
        }
    }
}

/// A short confirmation at the bottom of the screen ("Copied"). Set the message; it goes after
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
                    HStack(spacing: Theme.Space.s2) {
                        Icon(.check, size: .sm).foregroundStyle(Theme.status(.success).fg)
                        Text(message).font(Theme.Typeface.md.weight(.medium)).foregroundStyle(Theme.text)
                    }
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.vertical, Theme.Space.s2)
                    .background(Capsule().fill(Theme.surface2))
                    .overlay(Capsule().strokeBorder(Theme.border, lineWidth: Theme.hairline))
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
