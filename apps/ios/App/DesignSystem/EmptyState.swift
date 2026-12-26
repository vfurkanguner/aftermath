import AftermathDesign
import SwiftUI

/// Nothing here yet, or nothing to show: one flat shape, a title, at most one line under it and one
/// thing to do.
///
///     EmptyState(.shape(.needsYou), title: "No threads yet") {
///         EmptyStateActions(primary: "Start a thread", onPrimary: start)
///     }
struct EmptyState<Action: View>: View {
    enum Art {
        case none
        /// One work state's shape, large.
        case shape(WorkState)
        /// Three shapes in a row (an empty board).
        case shapes
        case mac(MacKind, asleep: Bool)
        case icon(IconName)
    }

    private let art: Art
    let title: String
    var message: String?
    let action: Action

    init(_ art: Art, title: String, message: String? = nil, @ViewBuilder action: () -> Action = { EmptyView() }) {
        self.art = art
        self.title = title
        self.message = message
        self.action = action()
    }

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            artwork
            Text(title)
                .font(Theme.Typeface.display)
                .foregroundStyle(Theme.text)
            if let message {
                Text(message)
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.textTertiary)
                    .frame(maxWidth: Theme.Size.emptyCopy)
            }
            action
                .padding(.top, Theme.Space.s2)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, Theme.Size.emptySide)
        .padding(.vertical, Theme.Space.s8)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var artwork: some View {
        switch art {
        case .none:
            EmptyView()
        case let .shape(state):
            StateShape(state, size: Theme.Size.emptyShape).padding(.bottom, Theme.Space.s4)
        case .shapes:
            HStack(spacing: Theme.Space.s8) {
                Capsule().fill(Theme.avatar).frame(width: Theme.Size.emptyBar.width, height: Theme.Size.emptyBar.height)
                StateShape(.working, size: Theme.Size.emptyShape)
                StateShape(.done, size: Theme.Size.emptyDot)
            }
            .padding(.bottom, Theme.Space.s4)
            .accessibilityHidden(true)
        case let .mac(kind, asleep):
            MacTile(kind: kind, badge: asleep ? .asleep : nil).padding(.bottom, Theme.Space.s5)
        case let .icon(icon):
            Icon(icon, size: .illustration).foregroundStyle(Theme.textTertiary)
        }
    }
}

/// An empty state's actions: at most one main button and one quiet link.
struct EmptyStateActions: View {
    var primary: String?
    var primaryIdentifier: String?
    var onPrimary: (() -> Void)?
    var link: String?
    var linkIdentifier: String?
    var onLink: (() -> Void)?

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            if let primary, let onPrimary {
                Button(primary, action: onPrimary)
                    .buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier(primaryIdentifier ?? "")
            }
            if let link, let onLink {
                Button(link, action: onLink)
                    .buttonStyle(GhostButtonStyle())
                    .accessibilityIdentifier(linkIdentifier ?? "")
            }
        }
    }
}
