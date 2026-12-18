import AftermathDesign
import AftermathKit
import AVFoundation
import SwiftUI

/// Voice mode (Calm card 4c, `iOS-Voice.png` / `iOS-VoiceSpeaking.png`): full screen on black. The
/// mark's sun over its horizon breathes with the voice, thin bars on the horizon; under it the
/// state ("Listening", or the agent's name while it answers) and the live words. Mute and end at
/// the bottom; the keyboard button goes back to text.
///
/// What the owner says is sent as a normal message after a short pause (`ThreadModel.send`, so it
/// queues while a turn runs, as typing would); the agent's answer is read aloud when its turn
/// ends, then it listens again.
struct VoiceView: View {
    let host: HostModel
    let model: ThreadModel
    let agentName: String
    let projectName: String?
    @State private var listener = SpeechListener()
    @State private var speaker = AnswerSpeaker()
    @State private var phase: Phase = .starting
    @State private var muted = false
    @State private var denied = false
    /// The transcript's turn count when the last words were sent: the answer is a later turn.
    @State private var sentAt: Int?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    enum Phase { case starting, listening, answering, speaking }

    /// How long a pause in speech sends what was said.
    private static let pause: TimeInterval = 1.6

    private var answerTurn: AftermathKit.TurnView? {
        guard let sentAt, model.view.turns.count > sentAt else { return nil }
        return model.view.turns.last
    }

    private var answer: String {
        guard let turn = answerTurn else { return "" }
        for part in turn.parts.reversed() {
            if case let .text(_, text, _) = part { return text }
        }
        return ""
    }

    private var answerDone: Bool {
        guard let turn = answerTurn else { return false }
        return turn.state != .running
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Spacer(minLength: Theme.Space.s4)
            VStack(spacing: Theme.Space.s8) {
                SunHorizon(level: reduceMotion ? 0 : listener.level, active: !reduceMotion && phase != .starting && !muted)
                VStack(spacing: Theme.Space.s4) {
                    Text(stateText)
                        .font(Theme.Typeface.base.weight(.medium))
                        .foregroundStyle(Theme.textSecondary)
                        .accessibilityIdentifier("voice-state")
                    Text(words)
                        .font(Theme.Typeface.display)
                        .foregroundStyle(bright ? Theme.text : Theme.textSecondary)
                        .multilineTextAlignment(.center)
                        .lineLimit(6)
                        .truncationMode(.head)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, Theme.Space.s8)
                        .accessibilityIdentifier("voice-words")
                }
            }
            Spacer(minLength: Theme.Space.s4)
            HStack(spacing: Theme.Space.s12) {
                Button { toggleMute() } label: {
                    Icon(muted ? .mic : .micOff, size: .lg)
                        .foregroundStyle(Theme.text)
                        .frame(width: Theme.Space.s16, height: Theme.Space.s16)
                        .calmGlass(in: Circle(), shadow: false)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(denied)
                .accessibilityLabel(muted ? "Unmute" : "Mute")
                .accessibilityIdentifier("voice-mute")
                Button { end(keep: false) } label: {
                    Icon(.close, size: .lg)
                        .foregroundStyle(Theme.onTint)
                        .frame(width: Theme.Space.s16, height: Theme.Space.s16)
                        .background(SheenFill(shape: Circle()))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("End voice")
                .accessibilityIdentifier("voice-end")
            }
            .padding(.bottom, Theme.Space.s8)
        }
        .background(alignment: .center) {
            ZStack {
                Theme.bg
                RadialGradient(colors: [Theme.Chrome.pool, Theme.bg], center: .center, startRadius: 0, endRadius: Theme.Size.emptyPool.width / 2)
                    .offset(y: -Theme.Space.s16)
            }
            .ignoresSafeArea()
        }
        .accessibilityIdentifier("voice-screen")
        .task { await begin() }
        .task(id: phase) { await watchPause() }
        .onChange(of: answerDone) { if answerDone { speakAnswer() } }
        // A send that failed: the words went nowhere, so listen again (the error shows on return).
        .onChange(of: model.actionError) { if model.actionError != nil, phase == .answering, answerTurn == nil { listen() } }
        .onDisappear { release() }
    }

    private var topBar: some View {
        HStack(spacing: Theme.Space.s3) {
            roundButton(.chevronRight, label: "Back", id: "voice-back", flip: true) { end(keep: true) }
            Spacer(minLength: 0)
            VStack(spacing: Theme.Space.s0_5) {
                Text("Voice").font(Theme.Typeface.title).foregroundStyle(Theme.text)
                Text([projectName, agentName].compactMap { $0 }.joined(separator: " · "))
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textSecondary)
            }
            .lineLimit(1)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            roundButton(.keyboard, label: "Type instead", id: "voice-keyboard") { end(keep: true) }
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.top, Theme.Space.s2)
    }

    private func roundButton(_ icon: IconName, label: String, id: String, flip: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Icon(icon)
                .scaleEffect(x: flip ? -1 : 1)
                .foregroundStyle(Theme.text)
                .frame(width: Theme.Size.touch, height: Theme.Size.touch)
                .background(Circle().fill(Theme.hover))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    // MARK: words

    private var stateText: String {
        if denied { return "Voice is off" }
        if let failure = listener.failure, phase == .listening { return failure }
        switch phase {
        case .starting: return " "
        case .listening: return muted ? "Muted" : "Listening"
        case .answering, .speaking: return agentName
        }
    }

    private var words: String {
        if denied { return VoiceSupport.deniedText }
        switch phase {
        case .starting: return " "
        case .listening: return listener.text.isEmpty ? " " : listener.text
        case .answering, .speaking: return answer.isEmpty ? " " : answer
        }
    }

    private var bright: Bool { denied || phase == .answering || phase == .speaking }

    // MARK: flow

    private func begin() async {
        guard await VoiceSupport.authorize() else {
            denied = true
            return
        }
        guard !Task.isCancelled else { return }
        listener.onEnd = { ended in heardEnd(ended) }
        listen()
    }

    /// The recognizer stopped on its own (final words, a timeout, an error): send what was heard;
    /// with nothing heard, hear again; on an error, show it and wait muted (unmute tries again).
    private func heardEnd(_ ended: SpeechEnd) {
        guard phase == .listening, !muted else { return }
        let heard = listener.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !heard.isEmpty {
            send(heard)
        } else if ended == .failed {
            muted = true
        } else {
            listener.start()
        }
    }

    private func listen() {
        speaker.stop()
        phase = .listening
        if !muted { listener.start() }
    }

    /// While listening, sends once the words stop changing for `pause`.
    private func watchPause() async {
        guard phase == .listening else { return }
        while !Task.isCancelled, phase == .listening {
            try? await Task.sleep(for: .milliseconds(250))
            let heard = listener.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !listener.listening { continue }
            if !heard.isEmpty, !muted, Date().timeIntervalSince(listener.lastChange) >= Self.pause {
                send(heard)
                return
            }
        }
    }

    private func send(_ heard: String) {
        listener.stop(release: false)
        sentAt = model.view.turns.count
        model.draft = heard
        model.send(on: host.connection, summary: host.thread(model.threadId))
        phase = .answering
    }

    private func speakAnswer() {
        guard phase == .answering else { return }
        phase = .speaking
        speaker.speak(answer) { listen() }
    }

    private func toggleMute() {
        muted.toggle()
        guard phase == .listening else { return }
        if muted { listener.stop(release: false) } else { listener.start() }
    }

    /// Stops hearing and speaking, then gives the audio session back.
    private func release() {
        listener.onEnd = nil
        listener.stop(release: false)
        speaker.stop()
        VoiceSupport.releaseAudio { !listener.listening && !speaker.speaking }
    }

    /// Leaves voice mode; `keep` puts words heard but not sent into the composer.
    private func end(keep: Bool) {
        let heard = listener.text.trimmingCharacters(in: .whitespacesAndNewlines)
        release()
        if keep, phase == .listening, !heard.isEmpty, model.draft.isEmpty { model.draft = heard }
        dismiss()
    }
}

/// The mark's sun over its horizon (no reflections), the core breathing with `level`, and a row
/// of thin bars on the horizon that move while `active`.
private struct SunHorizon: View {
    let level: Double
    let active: Bool

    private var width: CGFloat { Theme.Size.emptyIllustration.width * 0.8 }

    var body: some View {
        VStack(spacing: Theme.Space.s12) {
            Canvas { ctx, size in
                let stroke = size.width * 0.08
                let ring = size.width * 0.31
                let core = size.width * (0.14 + 0.03 * level)
                let base = CGPoint(x: size.width / 2, y: size.height - stroke / 2)
                var arc = Path()
                arc.addArc(center: base, radius: ring, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                ctx.stroke(arc, with: .color(Theme.text), style: StrokeStyle(lineWidth: stroke, lineCap: .butt))
                var sun = Path()
                sun.addArc(center: base, radius: core, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                sun.closeSubpath()
                ctx.fill(sun, with: .color(Theme.text))
                var horizon = Path()
                horizon.move(to: CGPoint(x: stroke / 2, y: base.y))
                horizon.addLine(to: CGPoint(x: size.width - stroke / 2, y: base.y))
                ctx.stroke(horizon, with: .color(Theme.text), style: StrokeStyle(lineWidth: stroke, lineCap: .round))
            }
            .frame(width: width, height: width * 0.4)
            .animation(Theme.Motion.ease(Theme.Motion.fast), value: level)

            TimelineView(.animation(paused: !active)) { context in
                WaveBars(level: level, time: active ? context.date.timeIntervalSinceReferenceDate : 0)
                    .frame(width: width, height: Theme.Space.s8)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Thin round bars, tallest in the middle, moving with the voice.
private struct WaveBars: View {
    let level: Double
    let time: Double
    private static let count = 25

    var body: some View {
        Canvas { ctx, size in
            let step = size.width / CGFloat(Self.count)
            let bar = max(step * 0.45, Theme.hairline * 2)
            for i in 0 ..< Self.count {
                let x = CGFloat(i) * step + step / 2
                let middle = 1 - abs(Double(i) - Double(Self.count - 1) / 2) / (Double(Self.count) / 2)
                let wave = (sin(time * 6 + Double(i) * 0.9) + 1) / 2
                let amount = 0.12 + middle * (0.25 + 0.65 * level) * (0.55 + 0.45 * wave)
                let h = max(bar, size.height * min(amount, 1))
                let rect = CGRect(x: x - bar / 2, y: (size.height - h) / 2, width: bar, height: h)
                ctx.fill(Path(roundedRect: rect, cornerRadius: bar / 2), with: .color(Theme.textSecondary))
            }
        }
    }
}
