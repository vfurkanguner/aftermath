import AftermathDesign
import AftermathKit
import SwiftUI

/// Settings' and voice mode's "Voice": the iPhone's own, or the natural ones once downloaded. A tap
/// picks a voice and plays it.
struct VoiceSheet: View {
    /// Voice mode keeps the audio session for itself.
    var inVoiceMode = false
    @State private var speaker = AnswerSpeaker()
    @Environment(\.dismiss) private var dismiss
    private var voice: ReadingVoice { .shared }

    var body: some View {
        FittedSheet {
            SheetHeader("Voice") { dismiss() }
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                RowGroup(fill: Theme.hover) {
                    row("iPhone", on: voice.natural == nil) { pick(nil) }
                        .accessibilityIdentifier("voice-iphone")
                }
                VStack(alignment: .leading, spacing: Theme.Space.s2) {
                    SectionHeader("Natural")
                    RowGroup(fill: Theme.hover) { natural }
                    Link("Supertonic 3 by Supertone, Open RAIL-M", destination: NaturalVoiceFiles.license)
                        .font(Theme.Typeface.sm)
                        .foregroundStyle(Theme.textMuted)
                        .padding(.horizontal, Theme.Space.s5)
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
        .onAppear { voice.wake() }
        .onDisappear {
            speaker.stop()
            release()
            voice.rest()
        }
    }

    @ViewBuilder private var natural: some View {
        switch voice.files {
        case .none, .failed:
            SettingsRow(icon: .waveform, title: voice.files == .failed ? "Download failed" : "10 voices, \(ReadingVoice.size)") {
                if voice.files == .failed {
                    SecondaryButton("Remove", size: .small) { voice.remove() }.fixedSize()
                }
                SecondaryButton(voice.files == .failed ? "Try again" : "Download", size: .small) { voice.download() }
                    .fixedSize()
                    .accessibilityIdentifier("voice-download")
            }
        case let .coming(part):
            SettingsRow(icon: .waveform, title: "Downloading \(Int(part * 100))%") {
                SecondaryButton("Cancel", size: .small) { voice.cancel() }.fixedSize()
            }
            .monospacedDigit()
        case .preparing:
            SettingsRow(icon: .waveform, title: "Getting ready") { Spinner() }
        case .ready:
            ForEach(ReadingVoice.voices, id: \.self) { id in
                row(ReadingVoice.name(id), on: voice.natural == id) { pick(id) }
                    .accessibilityIdentifier("voice-\(id)")
                RowDivider()
            }
            Button { speaker.stop(); voice.remove() } label: { SettingsRow(icon: .delete, title: "Remove download", tone: .danger) }
                .buttonStyle(.plain)
                .accessibilityIdentifier("voice-remove")
        }
    }

    private func row(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).font(Theme.Typeface.body.weight(.semibold)).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
                if on { Icon(.check).foregroundStyle(Theme.text) }
            }
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .frame(minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func pick(_ id: String?) {
        voice.pick(id)
        let turkish = VoiceLanguage.current.hasPrefix("tr")
        speaker.speak(turkish ? "Testler geçti. Şimdi ne yapalım?" : "The tests passed. What should we do next?") {
            release()
        }
    }

    private func release() {
        if !inVoiceMode { VoiceSupport.releaseAudio { !speaker.speaking } }
    }
}
