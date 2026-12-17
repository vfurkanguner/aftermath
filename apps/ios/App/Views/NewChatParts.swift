import AftermathDesign
import SwiftUI

/// The new-chat sheet's project chip (Calm v2 card 6): "folder aftermath ⌄", a filled pill that
/// opens the project list.
struct ProjectChip: View {
    let name: String

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            Icon(.folder, size: .sm).foregroundStyle(Theme.textSecondary)
            Text(name)
                .font(Theme.Typeface.body.weight(.medium))
                .foregroundStyle(Theme.text)
                .lineLimit(1)
            Icon(.chevronDown, size: .sm).foregroundStyle(Theme.textSecondary)
        }
        .padding(.horizontal, Theme.Space.s4)
        .frame(minHeight: Theme.Size.chip)
        .background(Capsule().fill(Theme.hover))
        .contentShape(Capsule())
    }
}

/// Send inside a sheet's message field: the sheen circle with its arrow; `hover` with the muted
/// arrow while it can't send; a spinner while it works.
struct SendCircle: View {
    let working: Bool
    let enabled: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                if enabled {
                    SheenFill(shape: Circle())
                } else {
                    Circle().fill(Theme.pressed)
                }
                if working {
                    ProgressView().controlSize(.small).tint(Theme.iconMuted)
                } else {
                    Icon(.arrowUp, size: .md).foregroundStyle(enabled ? Theme.onTint : Theme.iconMuted)
                }
            }
            .frame(width: Theme.Size.action, height: Theme.Size.action)
            .frame(minWidth: Theme.Size.touch, minHeight: Theme.Size.touch)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel("Send")
    }
}

/// A new chat before its first word (Calm v2 card 3b, `iOS-NewThread.png`): the Aftermath mark on a
/// raised tile and "What should Claude work on?". The design's suggestion rows are left out: the host
/// offers suggestions only after a finished turn, never for a chat that hasn't started.
struct NewChatStart: View {
    var body: some View {
        VStack(spacing: Theme.Space.s5) {
            AftermathMark()
                .frame(width: Theme.Space.s10, height: Theme.Space.s10)
                .frame(width: Theme.Space.s16, height: Theme.Space.s16)
                .raisedSurface(in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                .accessibilityHidden(true)
                .riseIn(0)
            Text("What should Claude work on?")
                .font(Theme.Typeface.display)
                .tracking(Theme.Tracking.display)
                .foregroundStyle(Theme.text)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .riseIn(1)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("new-chat-start")
    }
}
