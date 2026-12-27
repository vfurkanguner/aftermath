import AftermathDesign
import AftermathKit
import SwiftUI

/// The box a message is written in: a grey card, and a lighter rim behind it that carries what waits
/// or runs, when something does.
struct ComposerCard<Rim: View, Content: View>: View {
    let rimmed: Bool
    /// The voice gradient frames the box. The field in it stays the same one, so the keyboard does too.
    let dictating: Bool
    let rim: Rim
    let content: Content

    init(rimmed: Bool = false, dictating: Bool = false, @ViewBuilder rim: () -> Rim = { EmptyView() }, @ViewBuilder content: () -> Content) {
        self.rimmed = rimmed
        self.dictating = dictating
        self.rim = rim()
        self.content = content()
    }

    var body: some View {
        VStack(spacing: 0) {
            if rimmed { rim }
            VStack(alignment: .leading, spacing: 0) { content }
                .padding(.top, Theme.Space.s2)
                .padding(.bottom, Theme.Space.s1_5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous))
                .padding(dictating ? Theme.Size.dictationRim : 0)
                .background {
                    RoundedRectangle(cornerRadius: Theme.Radius.composer + Theme.Size.dictationRim, style: .continuous)
                        .fill(VoiceGradient.line)
                        .opacity(dictating ? 1 : 0)
                }
                .padding(rimmed ? Theme.Size.composerRim : 0)
        }
        .background {
            if rimmed {
                RoundedRectangle(cornerRadius: Theme.Radius.composer + Theme.Size.composerRim, style: .continuous).fill(Theme.pressed)
            }
        }
    }
}

/// The message field, at the thread's text size.
struct MessageField: View {
    let placeholder: String
    @Binding var text: String
    var lines: ClosedRange<Int> = 1 ... 8
    var identifier = "composer-input"
    var focused: FocusState<Bool>.Binding
    /// Lets dictation write into the field without moving the caret.
    var finder: FieldFinder?

    var body: some View {
        TextField(text: $text, axis: .vertical) { Text(placeholder).foregroundStyle(Theme.iconMuted) }
            .messageFont()
            .foregroundStyle(Theme.text)
            .lineLimit(lines)
            .focused(focused)
            .background { if let finder { FieldProbe(finder: finder) } }
            .padding(.horizontal, Theme.Space.s5)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
            .contentShape(Rectangle())
            .accessibilityLabel(placeholder)
            .accessibilityIdentifier(identifier)
    }
}

/// When the agent asks, in the composer: the mode's icon and name.
struct ModeButton: View {
    let mode: ChatMode
    var identifier = "composer-mode"
    let open: (() -> Void)?

    var body: some View {
        Button { open?() } label: {
            HStack(spacing: Theme.Space.s1_5) {
                Icon(mode.icon)
                Text(mode.label).lineLimit(1).fixedSize()
            }
            .font(Theme.Typeface.md.weight(.semibold))
            .foregroundStyle(Theme.textSecondary)
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(open == nil)
        .accessibilityLabel("\(mode.label) mode")
        .accessibilityHint(open == nil ? "" : "Changes the mode")
        .accessibilityIdentifier(identifier)
    }
}

/// Who writes, in the composer: the agent's logo, the model, how hard it thinks.
struct ModelButton: View {
    let agent: String?
    let model: String
    let effort: String?
    var identifier = "composer-model"
    let open: (() -> Void)?

    var body: some View {
        Button { open?() } label: {
            HStack(spacing: Theme.Space.s1_5) {
                AgentLogo(agent: agent, size: IconSize.md.rawValue)
                Text(model).foregroundStyle(Theme.text).lineLimit(1)
                if let effort { Text(effort).foregroundStyle(Theme.iconMuted).lineLimit(1).layoutPriority(-1) }
            }
            .font(Theme.Typeface.md.weight(.semibold))
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(open == nil)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(["Model \(model)", effort.map { "effort \($0)" }].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier(identifier)
    }
}

/// The mic that writes what it hears into the field.
struct MicButton: View {
    let action: () -> Void

    var body: some View {
        IconButton(.mic, label: "Dictate", action: action).accessibilityIdentifier("composer-mic")
    }
}

/// The voice gradient (voice mode, dictation): the one place with many colours.
enum VoiceGradient {
    static let line = LinearGradient(colors: Theme.voice, startPoint: .leading, endPoint: .trailing)
}

/// Under the message while dictating, in place of the tools: the time, the voice, and how to end it.
struct DictationRow: View {
    let listener: SpeechListener
    let startedAt: Date
    let sendLabel: String
    let canSend: Bool
    let cancel: () -> Void
    let done: () -> Void
    let send: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            TimelineView(.periodic(from: startedAt, by: 1)) { context in
                let s = max(0, Int(context.date.timeIntervalSince(startedAt)))
                Text("\(s / 60):\(s % 60 < 10 ? "0" : "")\(s % 60)")
            }
            .font(Theme.Typeface.md.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(Theme.textTertiary)
            .fixedSize()
            VoiceBars(level: listener.level, moving: !reduceMotion).frame(height: Theme.Space.s6)
            Button("Cancel", action: cancel)
                .buttonStyle(.ghost)
                .fixedSize()
                .accessibilityHint("Removes what you said and keeps what you typed")
                .accessibilityIdentifier("dictation-cancel")
            Button("Done", action: done)
                .buttonStyle(.neutral)
                .fixedSize()
                .accessibilityIdentifier("dictation-done")
            RoundAction(icon: .arrowUp, label: sendLabel, action: send)
                .disabled(!canSend)
                .accessibilityIdentifier("dictation-send")
        }
        .padding(.leading, Theme.Space.s5)
        .padding(.trailing, Theme.Space.s1_5)
    }
}

/// White bars that move with the voice.
struct VoiceBars: View {
    let level: Double
    let moving: Bool
    var count = 24

    var body: some View {
        TimelineView(.animation(paused: !moving)) { context in
            let time = moving ? context.date.timeIntervalSinceReferenceDate : 0
            Canvas { ctx, size in
                let step = size.width / CGFloat(count)
                let bar = max(step * 0.42, 2)
                for i in 0 ..< count {
                    let wave = (sin(time * 7 + Double(i) * 0.9) + sin(time * 4.3 + Double(i) * 1.7) + 2) / 4
                    let amount = 0.14 + (0.12 + 0.74 * level) * wave
                    let h = max(bar, size.height * min(amount, 1))
                    let rect = CGRect(x: CGFloat(i) * step + (step - bar) / 2, y: (size.height - h) / 2, width: bar, height: h)
                    ctx.fill(Path(roundedRect: rect, cornerRadius: bar / 2), with: .color(Theme.text))
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// The microphone is off for the app: said on yellow, with the way to turn it on.
struct MicOffCard: View {
    let close: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text("Your microphone is off").font(Theme.Typeface.rowTitle)
                Text("Allow it in iPhone Settings").font(Theme.Typeface.md)
            }
            Spacer(minLength: 0)
            Button {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            } label: {
                Text("Settings")
                    .font(Theme.Typeface.callout.weight(.bold))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, Theme.Space.s4)
                    .frame(minHeight: Theme.Size.buttonSmall)
                    .background(Capsule().fill(Theme.bg))
            }
            .buttonStyle(.plain)
            Button(action: close) {
                Icon(.close, size: .sm).frame(width: Theme.Size.touch, height: Theme.Size.touch).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
        }
        .foregroundStyle(Theme.ink)
        .padding(.leading, Theme.Space.s5)
        .padding(.trailing, Theme.Space.s1)
        .padding(.vertical, Theme.Space.s2)
        .background(Theme.state(.needsYou), in: RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("mic-off")
    }
}
