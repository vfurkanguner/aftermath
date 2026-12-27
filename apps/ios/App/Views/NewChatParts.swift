import AftermathDesign
import SwiftUI

/// The new thread's project: "folder atlas-web ⌄", or "No project".
struct ProjectChip: View {
    let name: String
    var icon: IconName = .folder

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            Icon(icon, size: .sm).foregroundStyle(Theme.textSecondary)
            Text(name).lineLimit(1)
            Icon(.chevronDown, size: .sm).foregroundStyle(Theme.textSecondary)
        }
        .font(Theme.Typeface.md.weight(.semibold))
        .foregroundStyle(Theme.text)
        .padding(.horizontal, Theme.Space.s3 + Theme.Space.s0_5)
        .frame(minHeight: Theme.Size.chip)
        .background(Capsule().fill(Theme.hover))
        .contentShape(Capsule())
    }
}

/// A new thread before its first word: Aftermath's mark and the question.
struct NewChatStart: View {
    var body: some View {
        VStack(spacing: Theme.Space.s6) {
            AftermathMark(color: Theme.text)
                .frame(width: Theme.Size.startMark, height: Theme.Size.startMark)
                .accessibilityHidden(true)
            Text("What should we build?")
                .font(Theme.Typeface.start)
                .foregroundStyle(Theme.text)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("new-chat-start")
    }
}
