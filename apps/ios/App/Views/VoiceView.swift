import AftermathDesign
import AftermathKit
import AVFoundation
import SwiftUI

/// Voice mode: what is heard, large, over a horizon lit in the voice gradient, and the voice as bars
/// under it. While the agent answers, what was said stays small above its words. Mute and end at the
/// bottom; the keyboard button goes back to text.
///
/// What the owner says is sent as a normal message after a short pause (`ThreadModel.send`, so it
/// queues while a turn runs, as typing would); the agent's answer is read aloud when its turn
/// ends, then it listens again.
struct VoiceView: View {
    let host: HostModel
    let model: ThreadModel
    let agentName: String
    @State private var listener = SpeechListener()
    @State private var speaker = AnswerSpeaker()
    @State private var phase: Phase = .starting
    @State private var muted = false
    @State private var denied = false
    /// The voice sheet is up: it plays samples, so nothing is heard or read meanwhile.
    @State private var choosing = false
    /// Words heard before the sheet opened, said on after it.
    @State private var kept = ""
    /// What was said last, shown over its answer.
    @State private var said = ""
    /// The transcript's turn count when the last words were sent: the answer is a later turn.
    @State private var sentAt: Int?
    @AppStorage(VoiceLanguage.key) private var picked: String?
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
            HStack {
                CircleButton(.chevronLeft, label: "Back") { end(keep: true) }
                    .accessibilityIdentifier("voice-back")
                Spacer(minLength: 0)
                languageMenu
                CircleButton(.keyboard, label: "Type instead") { end(keep: true) }
                    .accessibilityIdentifier("voice-keyboard")
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.top, Theme.Space.s1_5)
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    if answers, !said.isEmpty {
                        Text(said).font(Theme.Typeface.body).foregroundStyle(Theme.textTertiary).padding(.bottom, Theme.Space.s4)
                    }
                    Text(stateText)
                        .font(Theme.Typeface.md.weight(.semibold))
                        .foregroundStyle(Theme.textSecondary)
                        .accessibilityIdentifier("voice-state")
                    Text(words)
                        .font(Theme.Typeface.hero)
                        .foregroundStyle(Theme.text)
                        .accessibilityIdentifier("voice-words")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, Theme.Space.s6)
                .padding(.vertical, Theme.Space.s8)
            }
            .scrollBounceBehavior(.basedOnSize)
            .defaultScrollAnchor(answers ? .top : .bottom)
            .scrollIndicators(.hidden)
            VStack(spacing: Theme.Space.s10) {
                VoiceBars(level: speaks ? 0.7 : listener.level, moving: moves, count: 31)
                    .frame(width: Theme.Size.voiceBars.width, height: Theme.Size.voiceBars.height)
                    .opacity(muted || denied ? Theme.dimmedOpacity : 1)
                HStack(spacing: Theme.Space.s6) {
                    round(muted ? .mic : .micOff, label: muted ? "Unmute" : "Mute", white: false) { toggleMute() }
                        .disabled(denied)
                        .accessibilityIdentifier("voice-mute")
                    round(.close, label: "End voice", white: true) { end(keep: false) }
                        .accessibilityIdentifier("voice-end")
                }
            }
            .padding(.top, Theme.Space.s8)
            .padding(.bottom, Theme.Space.s8)
            .frame(maxWidth: .infinity)
            .background(alignment: .top) { VoiceHorizon(level: speaks ? 0.6 : listener.level, lit: !denied && !muted) }
        }
        .background(Theme.bg.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice-screen")
        .task { await begin() }
        .task(id: phase) { await watchPause() }
        .onChange(of: answerDone) { if answerDone { speakAnswer() } }
        // A send that failed: the words went nowhere, so listen again (the error shows on return).
        .onChange(of: model.actionError) { if model.actionError != nil, phase == .answering, answerTurn == nil { listen() } }
        .onDisappear { release() }
        .sheet(isPresented: $choosing, onDismiss: chosen) { VoiceSheet(inVoiceMode: true) }
    }

    private var answers: Bool { phase == .answering || phase == .speaking }
    private var speaks: Bool { phase == .speaking }
    private var moves: Bool { !reduceMotion && !muted && !denied && (phase == .listening || phase == .speaking) }

    private func round(_ icon: IconName, label: String, white: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Icon(icon, size: .lg)
                .foregroundStyle(white ? Theme.onTint : Theme.text)
                .frame(width: Theme.Size.voiceButton, height: Theme.Size.voiceButton)
                .background(Circle().fill(white ? Theme.tint : Theme.hover))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    /// The language heard; the iPhone's own ones first.
    private var languageMenu: some View {
        let current = VoiceLanguage.current
        let near = VoiceLanguage.near
        return HeaderPicker(VoiceLanguage.short(current), choosable: true, identifier: "voice-language") {
            let choice = Binding(get: { current }, set: { choose($0) })
            Picker("Language", selection: choice) { ForEach(near, id: \.self) { Text(VoiceLanguage.name($0)).tag($0) } }
            Menu("More languages") {
                Picker("Language", selection: choice) {
                    ForEach(VoiceLanguage.all.filter { !near.contains($0) }, id: \.self) { Text(VoiceLanguage.name($0)).tag($0) }
                }
            }
            if ReadingVoice.offered {
                Divider()
                Button("Voice: \(ReadingVoice.shared.name)") { chooseVoice() }
            }
        }
        .accessibilityLabel("Language, \(VoiceLanguage.name(current))")
    }

    private func choose(_ language: String) {
        guard language != VoiceLanguage.current else { return }
        picked = language
        if phase == .listening, !muted, !denied { listener.start() }
    }

    /// The words heard and not sent yet.
    private var heard: String {
        [kept, listener.text.trimmingCharacters(in: .whitespacesAndNewlines)].filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func chooseVoice() {
        if phase == .listening { kept = heard }
        listener.stop(release: false)
        listener.forget()
        if phase == .speaking { listen(quietly: true) }
        choosing = true
    }

    private func chosen() {
        choosing = false
        if phase == .answering, answerDone {
            speakAnswer()
        } else if phase == .listening, !muted, !denied {
            listener.start()
        }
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
        case .listening: return heard.isEmpty ? " " : heard
        case .answering, .speaking: return answer.isEmpty ? " " : answer
        }
    }

    // MARK: flow

    private func begin() async {
        ReadingVoice.shared.wake()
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
        guard phase == .listening, !muted, !choosing else { return }
        if ended == .interrupted {
            // Half a sentence is not sent: it waits, muted, and unmuting goes on after it.
            kept = heard
            listener.forget()
            muted = true
        } else if !heard.isEmpty {
            send(heard)
        } else if ended == .failed {
            muted = true
        } else {
            listener.start()
        }
    }

    private func listen(quietly: Bool = false) {
        speaker.stop()
        phase = .listening
        if !muted, !quietly, !choosing { listener.start() }
    }

    /// While listening, sends once the words stop changing for `pause`.
    private func watchPause() async {
        guard phase == .listening else { return }
        while !Task.isCancelled, phase == .listening {
            try? await Task.sleep(for: .milliseconds(250))
            if !listener.listening { continue }
            if !heard.isEmpty, !muted, Date().timeIntervalSince(listener.lastChange) >= Self.pause {
                send(heard)
                return
            }
        }
    }

    private func send(_ heard: String) {
        listener.stop(release: false)
        kept = ""
        sentAt = model.view.turns.count
        said = heard
        model.draft = heard
        model.send(on: host.connection, summary: host.thread(model.threadId))
        phase = .answering
    }

    private func speakAnswer() {
        guard phase == .answering, !choosing else { return }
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
        ReadingVoice.shared.rest()
    }

    /// Leaves voice mode; `keep` puts words heard but not sent into the composer.
    private func end(keep: Bool) {
        let heard = heard
        release()
        if keep, phase == .listening, !heard.isEmpty, model.draft.isEmpty { model.draft = heard }
        dismiss()
    }
}

/// A planet's edge with the voice gradient rising behind it, brighter with the voice.
private struct VoiceHorizon: View {
    let level: Double
    let lit: Bool

    /// The planet's width as a share of the screen's, and the light's height over it.
    private static let planet: CGFloat = 2.6
    private static let light: CGFloat = 0.62

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let side = w * Self.planet
            ZStack(alignment: .top) {
                VoiceGradient.line
                    .frame(width: w * 1.2, height: w * Self.light * 1.4)
                    .mask {
                        EllipticalGradient(colors: [Theme.text, Theme.text.opacity(0)], center: .center, startRadiusFraction: 0, endRadiusFraction: 0.5)
                    }
                    .blur(radius: Theme.Size.voiceGlow)
                    .opacity(lit ? 0.72 + 0.28 * level : 0.2)
                    .offset(y: -w * Self.light * 0.62)
                Circle()
                    .fill(Theme.bg)
                    .overlay(Circle().strokeBorder(VoiceGradient.line, lineWidth: Theme.Size.voiceLine).mask(alignment: .top) {
                        // Only the part of the edge on the screen, and white where it is highest.
                        Rectangle().frame(width: w, height: w / 2)
                    })
                    .overlay(alignment: .top) {
                        Circle().strokeBorder(Theme.knob, lineWidth: Theme.Size.voiceLine)
                            .mask(alignment: .top) {
                                LinearGradient(colors: [Theme.text.opacity(0), Theme.text, Theme.text.opacity(0)], startPoint: .leading, endPoint: .trailing)
                                    .frame(width: w * 0.6, height: w / 4)
                            }
                    }
                    .frame(width: side, height: side)
            }
            .frame(width: w, alignment: .top)
        }
        .animation(Theme.Motion.ease(Theme.Motion.slow), value: level)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .ignoresSafeArea(edges: .bottom)
    }
}
