import AftermathDesign
import AftermathKit
import SwiftUI

// The setup's steps: a picture, a title, at most one short line, and the actions at the bottom. Grey
// and white only, but for the one main action.

/// A step's layout. At large Dynamic Type sizes the whole step scrolls instead of clipping, its
/// actions still last.
struct StepLayout<Visual: View, Content: View, Actions: View>: View {
    let title: String
    var message: String?
    @ViewBuilder let visual: Visual
    @ViewBuilder let content: Content
    @ViewBuilder let actions: Actions

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: Theme.Space.s6) {
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Space.s3) {
                        visual
                            .padding(.bottom, Theme.Space.s8)
                        Text(title)
                            .font(Theme.Typeface.start)
                            .foregroundStyle(Theme.text)
                            .accessibilityAddTraits(.isHeader)
                        if let message {
                            Text(message)
                                .font(Theme.Typeface.body)
                                .foregroundStyle(Theme.textSecondary)
                                .frame(maxWidth: Theme.Size.stepCopy)
                        }
                    }
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    content
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Size.stepActionGap) { actions }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.bottom, Theme.Space.s4)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

struct WelcomeStep: View {
    let next: () -> Void

    var body: some View {
        StepLayout(title: "Your Mac's agents,\nin your pocket") {
            HStack(spacing: Theme.Space.s8) {
                StateShape(.working, size: Theme.Size.emptyDot, color: Theme.textTertiary)
                StateShape(.needsYou, size: Theme.Size.emptyShape, color: Theme.text)
                StateShape(.done, size: Theme.Size.emptyDot, color: Theme.iconMuted)
            }
            .accessibilityHidden(true)
        } content: {
            EmptyView()
        } actions: {
            PrimaryButton("Get started", fullWidth: true, action: next)
                .accessibilityIdentifier("onboarding-start")
        }
    }
}

/// "Pair with a QR code" and its kin: quiet words, a full touch tall.
private struct LinkAction: View {
    let title: String
    let identifier: String?
    let action: () -> Void

    init(_ title: String, identifier: String? = nil, action: @escaping () -> Void) {
        self.title = title
        self.identifier = identifier
        self.action = action
    }

    var body: some View {
        Button(title, action: action)
            .font(Theme.Typeface.body.weight(.semibold))
            .foregroundStyle(Theme.textSecondary)
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch)
            .contentShape(Rectangle())
            .accessibilityIdentifier(identifier ?? "")
    }
}

struct SignInStep: View {
    let authenticate: (URL) async throws -> URL
    let signedIn: () -> Void
    let pairWithQR: () -> Void
    @Environment(AppModel.self) private var model
    @State private var working: AccountProvider?
    @State private var failure: String?

    var body: some View {
        let account = model.account
        StepLayout(
            title: account.signedIn ? "You're signed in" : "Sign in",
            message: account.available
                ? (account.signedIn ? "As \(account.email ?? "your account")" : "Use the account from your Mac")
                : "Pair with your Mac's QR code"
        ) {
            AftermathMark(color: Theme.text)
                .frame(width: Theme.Size.signInMark, height: Theme.Size.signInMark)
                .accessibilityHidden(true)
        } content: {
            if let failure {
                InlineNotice(text: failure) { self.failure = nil }
                    .accessibilityIdentifier("signin-failed")
            }
        } actions: {
            if account.signedIn {
                PrimaryButton("Choose a Mac", fullWidth: true, action: signedIn)
                    .accessibilityIdentifier("signin-continue")
            } else if account.available {
                if account.offer.providers.contains(.apple) || account.offer.appleNative {
                    providerButton(.apple, "Continue with Apple", primary: true)
                }
                if account.offer.providers.contains(.google) {
                    providerButton(.google, "Continue with Google")
                }
                if account.offer.providers.contains(.email) {
                    providerButton(.email, "Email me a link")
                }
            }
            if account.available && !account.signedIn {
                LinkAction("Pair with a QR code", identifier: "signin-qr", action: pairWithQR)
            } else if !account.available {
                PrimaryButton("Pair with a QR code", fullWidth: true, action: pairWithQR)
                    .accessibilityIdentifier("signin-qr")
            }
        }
        .disabled(working != nil)
        .task { await account.loadOffer() }
    }

    private func providerButton(_ provider: AccountProvider, _ title: String, primary: Bool = false) -> some View {
        Button { signIn(provider) } label: {
            HStack(spacing: Theme.Space.s2) {
                switch provider {
                case .google:
                    // Google's own four-colour "G", as its brand rules ask.
                    Image("GoogleLogo")
                        .resizable()
                        .scaledToFit()
                        .frame(width: Theme.Size.signInLogo, height: Theme.Size.signInLogo)
                        .accessibilityHidden(true)
                case .apple:
                    Icon(.appleSignIn, size: .md, weight: .fill)
                case .email:
                    Icon(.emailSignIn, size: .md)
                default:
                    EmptyView()
                }
                // Wraps at the largest Dynamic Type sizes; the style's 52 pt height is a minimum.
                Text(working == provider ? "Signing in" : title)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .modifier(SignInLook(primary: primary))
        .accessibilityIdentifier("signin-\(provider.rawValue)")
    }

    private func signIn(_ provider: AccountProvider) {
        working = provider
        failure = nil
        Task {
            defer { working = nil }
            do {
                if provider == .apple {
                    try await model.account.signInWithApple(authenticate: authenticate)
                } else {
                    try await model.account.signInOnWeb(provider, authenticate: authenticate)
                }
                signedIn()
            } catch AccountError.cancelled {
                // Closed by the person: nothing to say.
            } catch {
                failure = (error as? AccountError)?.message ?? error.localizedDescription
            }
        }
    }
}

/// Apple's button is the white pill, the others grey: none of them is blue, so no provider is the
/// recommended one.
private struct SignInLook: ViewModifier {
    let primary: Bool

    func body(content: Content) -> some View {
        if primary {
            content.buttonStyle(PrimaryButtonStyle(neutral: true, fullWidth: true))
        } else {
            content.buttonStyle(SecondaryButtonStyle(fullWidth: true))
        }
    }
}

struct ChooseMacStep<Skip: View>: View {
    let skip: Skip
    let connected: () -> Void
    let noAnswer: (DirectoryMac) -> Void
    let pairWithQR: () -> Void
    @Environment(AppModel.self) private var model
    @State private var failure: String?
    @State private var didAdvance = false

    private func advanceOnce() {
        guard !didAdvance else { return }
        didAdvance = true
        connected()
    }

    var body: some View {
        let account = model.account
        let entries = account.entries(paired: model.hosts.map(\.paired))
        ScrollView {
            ScreenHeader("Choose a Mac") { skip }
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                if let failure {
                    InlineNotice(text: failure) { self.failure = nil }
                        .accessibilityIdentifier("choose-mac-failed")
                }
                if case let .failed(why) = account.macsState {
                    InlineNotice(text: why)
                }
                if entries.isEmpty {
                    if account.macsState == .loading || account.macsState == .idle {
                        HStack { Spacer(); Spinner(); Spacer() }
                            .padding(.top, Theme.Space.s8)
                    } else {
                        EmptyState(.mac(.display, asleep: false), title: "No Mac on this account yet")
                    }
                } else {
                    ForEach(entries) { entry in
                        Button { choose(entry) } label: {
                            MacRow(name: entry.mac.name, line: entry.status == .added ? "On this iPhone" : "Not paired", fill: Theme.textTertiary) {
                                if account.connecting == entry.id {
                                    Spinner()
                                } else {
                                    RowAction(title: entry.status == .added ? "Open" : "Connect", main: entry.id == entries.first?.id)
                                }
                            }
                            .accessibilityElement(children: .combine)
                        }
                        .buttonStyle(.plain)
                        .disabled(account.connecting != nil)
                        .accessibilityIdentifier("directory-mac-\(entry.id)")
                    }
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
        }
        .safeAreaInset(edge: .bottom) {
            SecondaryButton("Pair with a QR code", icon: .scan, fullWidth: true, action: pairWithQR)
                .accessibilityIdentifier("choose-mac-qr")
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.bottom, Theme.Space.s4)
                .background(Theme.bg)
        }
        .refreshable { await account.loadMacs() }
        .task {
            if !model.hosts.isEmpty {
                advanceOnce()
                return
            }
            if account.macsState == .idle {
                await account.loadMacs()
            }
            await model.runAutoConnectIfNeeded()
            if !model.hosts.isEmpty { advanceOnce() }
        }
        .onChange(of: model.hosts.count) { _, count in
            if count > 0 { advanceOnce() }
        }
    }

    private func choose(_ entry: MacListEntry) {
        failure = nil
        if entry.status == .added {
            advanceOnce()
            return
        }
        Task {
            switch await model.connect(entry.mac) {
            case .connected: advanceOnce()
            case .noAnswer: noAnswer(entry.mac)
            case .refused: failure = refusedWords(entry.mac.name)
            case let .failed(why): failure = why
            }
        }
    }
}

struct NoAnswerStep: View {
    let mac: DirectoryMac
    let connected: () -> Void
    let chooseAnother: () -> Void
    let pairWithQR: () -> Void
    @Environment(AppModel.self) private var model
    @State private var failure: String?
    @State private var didAdvance = false

    private func advanceOnce() {
        guard !didAdvance else { return }
        didAdvance = true
        connected()
    }

    var body: some View {
        let busy = model.account.connecting != nil
        StepLayout(
            title: "Can't reach \(mac.name)",
            message: "Turn on Tailscale on both devices"
        ) {
            NoRouteVisual(mac: MacKind(name: mac.name))
        } content: {
            if let failure {
                InlineNotice(text: failure) { self.failure = nil }
            }
        } actions: {
            PrimaryButton(busy ? "Connecting" : "Try again", fullWidth: true, action: retry)
                .disabled(busy)
                .accessibilityIdentifier("no-answer-retry")
            SecondaryButton("Choose another Mac", fullWidth: true, action: chooseAnother)
                .disabled(busy)
            LinkAction("Pair with a QR code", action: pairWithQR)
        }
        // A container of its own, so "no-answer" doesn't override its children's identifiers
        // ("no-answer-retry" was read as "no-answer").
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("no-answer")
    }

    private func retry() {
        failure = nil
        Task {
            switch await model.connect(mac) {
            case .connected: connected()
            case .noAnswer: failure = "\(mac.name) still didn't answer."
            case .refused: failure = refusedWords(mac.name)
            case let .failed(why): failure = why
            }
        }
    }
}

/// The Mac and this iPhone on grey tiles, with no network between them.
private struct NoRouteVisual: View {
    let mac: MacKind

    var body: some View {
        HStack(spacing: Theme.Space.s16) {
            device(mac, Theme.Size.deviceMac)
            device(.phone, Theme.Size.devicePhone)
        }
        .overlay {
            Icon(.offline)
                .foregroundStyle(Theme.onTint)
                .frame(width: Theme.Size.deviceBadge, height: Theme.Size.deviceBadge)
                .background(Circle().fill(Theme.tint))
                .offset(x: (Theme.Size.deviceMac.width - Theme.Size.devicePhone.width) / 2)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("No route between the Mac and this iPhone")
    }

    private func device(_ kind: MacKind, _ size: CGSize) -> some View {
        MacShape(kind: kind)
            .fill(Theme.ink)
            .frame(width: Theme.Size.deviceShape, height: Theme.Size.deviceShape)
            .frame(width: size.width, height: size.height)
            .background(Theme.iconMuted, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
    }
}

struct NotificationsStep: View {
    let done: () -> Void
    @State private var asking = false

    var body: some View {
        StepLayout(title: "Turn on notifications", message: "Know when an agent needs you") {
            StateShape(.needsYou, size: Theme.Size.emptyShape, color: Theme.text)
                .accessibilityHidden(true)
        } content: {
            EmptyView()
        } actions: {
            PrimaryButton("Turn on notifications", icon: .notifications, fullWidth: true) {
                asking = true
                Task {
                    _ = await PushCoordinator.shared.askPermission()
                    done()
                }
            }
            .disabled(asking)
            .accessibilityIdentifier("notifications-allow")
            LinkAction("Not now", identifier: "notifications-skip", action: done)
        }
    }
}
