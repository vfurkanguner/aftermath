import AftermathDesign
import AftermathKit
import SwiftUI

/// The box a message is written in: a grey card, and a lighter rim behind it that carries what waits
/// or runs, when something does.
struct ComposerCard<Rim: View, Content: View>: View {
    let rimmed: Bool
    let rim: Rim
    let content: Content

    init(rimmed: Bool = false, @ViewBuilder rim: () -> Rim = { EmptyView() }, @ViewBuilder content: () -> Content) {
        self.rimmed = rimmed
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

    var body: some View {
        TextField(text: $text, axis: .vertical) { Text(placeholder).foregroundStyle(Theme.iconMuted) }
            .messageFont()
            .foregroundStyle(Theme.text)
            .lineLimit(lines)
            .focused(focused)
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

/// Dictating: the words so far, the time and the voice, inside the voice gradient's frame.
struct DictationCard: View {
    let text: String
    let level: Double
    let startedAt: Date
    let cancel: () -> Void
    let done: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            Text(text.isEmpty ? "Listening" : text)
                .messageFont(leading: MessageText.bubbleLeading)
                .foregroundStyle(text.isEmpty ? Theme.textTertiary : Theme.text)
                .lineLimit(8)
                .truncationMode(.head)
                .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
                .accessibilityIdentifier("dictation-text")
            HStack(spacing: Theme.Space.s3) {
                TimelineView(.periodic(from: startedAt, by: 1)) { context in
                    let s = max(0, Int(context.date.timeIntervalSince(startedAt)))
                    Text("\(s / 60):\(s % 60 < 10 ? "0" : "")\(s % 60)")
                }
                .font(Theme.Typeface.md.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(Theme.textTertiary)
                VoiceBars(level: level, moving: !reduceMotion).frame(height: Theme.Space.s6)
                Button("Cancel", action: cancel)
                    .buttonStyle(.ghost)
                    .accessibilityIdentifier("dictation-cancel")
                Button("Done", action: done)
                    .buttonStyle(.neutral)
                    .accessibilityIdentifier("dictation-done")
            }
        }
        .padding(.leading, Theme.Space.s5)
        .padding(.trailing, Theme.Space.s2)
        .padding(.top, Theme.Space.s2)
        .padding(.bottom, Theme.Space.s1_5)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.composer, style: .continuous))
        .padding(Theme.Size.dictationRim)
        .background(VoiceGradient.line, in: RoundedRectangle(cornerRadius: Theme.Radius.composer + Theme.Size.dictationRim, style: .continuous))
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

/// Dictation into a message: starts, streams the words after what was already there, and puts the
/// old words back on Cancel.
@MainActor
@Observable
final class Dictation {
    private(set) var listener: SpeechListener?
    private(set) var startedAt = Date()
    var denied = false
    /// What the message held at the start, and with the runs before this one.
    @ObservationIgnored private var original = ""
    @ObservationIgnored private var before = ""
    /// The recognizer started over at least once.
    @ObservationIgnored private var continued = false
    @ObservationIgnored private var runAt = Date()
    @ObservationIgnored private var task: Task<Void, Never>?

    var on: Bool { listener != nil }

    func start(_ draft: String, failed: @escaping (String) -> Void) {
        task?.cancel()
        task = Task {
            let allowed = await VoiceSupport.authorize()
            guard !Task.isCancelled else { return }
            guard allowed else { denied = true; return }
            denied = false
            before = draft.trimmingCharacters(in: .whitespacesAndNewlines)
            original = before
            startedAt = Date()
            continued = false
            let l = SpeechListener()
            // The recognizer ends by itself after a silence or a while: it goes on after the words so
            // far. One that ends at once, or fails, ends the dictation and keeps them.
            l.onEnd = { [weak self, weak l] end in
                guard let self, let l, self.listener === l else { return }
                if end == .finished, Date().timeIntervalSince(self.runAt) > 1 {
                    self.before = self.draft ?? self.before
                    self.continued = true
                    self.runAt = Date()
                    l.start()
                    if l.failure == nil { return }
                }
                if let failure = l.failure { failed(failure) }
                self.done()
            }
            runAt = Date()
            l.start()
            if let failure = l.failure { failed(failure) } else { listener = l }
        }
    }

    /// The message with what was heard so far.
    var draft: String? {
        guard let heard = listener?.text else { return nil }
        if heard.isEmpty { return continued ? before : nil }
        return before.isEmpty ? heard : before + " " + heard
    }

    func done() {
        task?.cancel()
        task = nil
        listener?.stop()
        listener = nil
    }

    /// The words from before.
    func cancel() -> String {
        done()
        return original
    }
}
