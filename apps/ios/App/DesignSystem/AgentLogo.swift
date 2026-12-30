import AftermathDesign
import AftermathKit
import SwiftUI

/// A coding agent's own logo; the plain agent glyph for one this app has no logo of.
struct AgentLogo: View {
    let agent: String?
    var size: CGFloat = IconSize.md.rawValue
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    var body: some View {
        Group {
            switch agent ?? "claude" {
            case "claude", "claude-code":
                Image("AgentClaude").resizable().renderingMode(.template).foregroundStyle(Theme.brandClaude)
            case "codex":
                Image("AgentCodex").resizable().renderingMode(.template).foregroundStyle(Theme.text)
            case "antigravity":
                Image("AgentGemini").resizable()
            case "muse":
                Image("AgentMuse").resizable()
            case "opencode", "copilot", "cursor", "grok", "kiro", "pi":
                Image("Agent\((agent ?? "").capitalized)").resizable().renderingMode(.template).foregroundStyle(Theme.text)
            default:
                Icon(.agent).foregroundStyle(Theme.textSecondary)
            }
        }
        .scaledToFit()
        .frame(width: size * scale, height: size * scale)
        .accessibilityHidden(true)
    }
}
