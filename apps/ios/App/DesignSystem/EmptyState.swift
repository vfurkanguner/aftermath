import AftermathDesign
import SwiftUI

/// Nothing here yet, and the one thing that fills it (Calm v2, spec card 3b): a monochrome
/// illustration in a soft radial pool of light, a 22/600 title, an optional line, then the actions
/// (one primary pill, an optional text link: `EmptyStateActions`). Centred in the space it gets.
///
///     EmptyState(.chats, title: "No chats yet") {
///         EmptyStateActions(primary: "Start a chat", primaryIdentifier: "new-thread", onPrimary: start)
///     }
///
/// The spec's "less" rule: an illustration, a title and one button; `message` only where the
/// screen truly needs it. The older inits (`icon:`, `illustration:` with the desktop's coloured
/// set) still work until each screen moves to the Calm drawings.
struct EmptyState<Action: View>: View {
    private enum Art {
        case calm(CalmIllustration.Name)
        case legacy(Illustration.Name)
        case icon(IconName)
    }

    private let art: Art
    let title: String
    var message: String?
    let action: Action

    /// The Calm v2 empty state: a monochrome drawing (`CalmIllustration`), a title, an optional
    /// line, the actions.
    init(_ illustration: CalmIllustration.Name, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        art = .calm(illustration)
        self.title = title
        self.message = message
        self.action = action()
    }

    /// A duotone icon instead of a drawing (an error, a lock).
    init(icon: IconName, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        art = .icon(icon)
        self.title = title
        self.message = message
        self.action = action()
    }

    /// The desktop's coloured illustrations (UI 9). Prefer the Calm drawings.
    init(illustration: Illustration.Name, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        art = .legacy(illustration)
        self.title = title
        self.message = message
        self.action = action()
    }

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            artwork
                .padding(.bottom, Theme.Space.s3)
            Text(title)
                .font(Theme.Typeface.display)
                .tracking(Theme.Tracking.display)
                .foregroundStyle(Theme.text)
                .riseIn(1)
            if let message {
                Text(message)
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.textTertiary)
                    .frame(maxWidth: Theme.Size.emptyCopy)
                    .riseIn(2)
            }
            action
                .padding(.top, Theme.Space.s3)
                .riseIn(3)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, Theme.Size.emptySide)
        .padding(.vertical, Theme.Space.s8)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var artwork: some View {
        switch art {
        case let .calm(name):
            CalmIllustration(name)
                .shadow(color: Theme.Chrome.illustrationShadow, radius: Theme.Size.illustrationShadow, y: Theme.Size.illustrationShadowY)
                .background(LightPool())
                .accessibilityIdentifier("empty-illustration-\(name.rawValue)")
                .riseIn(0)
        case let .legacy(name):
            Illustration(name, size: .md)
                .accessibilityIdentifier("empty-illustration-\(name.rawValue)")
        case let .icon(icon):
            Icon(icon, size: .illustration, weight: .duotone)
                .foregroundStyle(Theme.textMuted)
        }
    }
}

/// The soft radial pool of light an illustration sits in (Calm `.empty` background): neutral,
/// brightest just above the drawing's middle, gone by its edges.
private struct LightPool: View {
    var body: some View {
        Ellipse()
            .fill(
                RadialGradient(
                    colors: [Theme.Chrome.pool, Theme.Chrome.pool.opacity(0)],
                    center: .center, startRadius: 0, endRadius: Theme.Size.emptyPool.width / 2
                )
            )
            .frame(width: Theme.Size.emptyPool.width, height: Theme.Size.emptyPool.height)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// An empty state's actions: one full-width primary pill and an optional text link under it.
/// Identifiers are the ones the UI tests tap.
struct EmptyStateActions: View {
    var primary: String?
    var primaryIdentifier: String?
    var onPrimary: (() -> Void)?
    var link: String?
    var linkIdentifier: String?
    var onLink: (() -> Void)?

    var body: some View {
        VStack(spacing: Theme.Space.s4) {
            if let primary, let onPrimary {
                Button(primary, action: onPrimary)
                    .buttonStyle(PrimaryButtonStyle(fullWidth: true))
                    .accessibilityIdentifier(primaryIdentifier ?? "")
            }
            if let link, let onLink {
                Button(link, action: onLink)
                    .buttonStyle(TextButtonStyle())
                    .accessibilityIdentifier(linkIdentifier ?? "")
            }
        }
    }
}
