import AftermathDesign
import AftermathKit
import SwiftUI

// The setup's steps (Calm v2 card 7): a visual, a title, one short line, and the actions at the
// bottom. No explanatory copy.

/// A step's layout (Calm): a visual, a title-1 (28/34 semibold), one line of copy (15/22, muted, at
/// most 320 pt wide), then its actions at the bottom, 10 pt apart. At large Dynamic Type sizes the
/// whole step scrolls instead of clipping, its actions still last.
struct StepLayout<Visual: View, Content: View, Actions: View>: View {
    let title: String
    let message: String
    @ViewBuilder let visual: Visual
    @ViewBuilder let content: Content
    @ViewBuilder let actions: Actions

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: Theme.Space.s6) {
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Size.stepGap) {
                        visual
                            .padding(.bottom, Theme.Size.stepVisualGap + Theme.Space.s4)
                        Text(title)
                            .font(Theme.Typeface.stepTitle)
                            .tracking(Theme.Tracking.stepTitle)
                            .foregroundStyle(Theme.text)
                            .accessibilityAddTraits(.isHeader)
                        Text(message)
                            .font(Theme.Typeface.body)
                            .lineSpacing(Theme.Space.s0_5)
                            .foregroundStyle(Theme.textMuted)
                            .frame(maxWidth: Theme.Size.stepCopy)
                    }
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    content
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Size.stepActionGap) { actions }
                }
                .padding(.horizontal, Theme.Space.s6)
                .padding(.bottom, Theme.Space.s4)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// An Aftermath notification, as the lock screen shows it (Calm `.ntf`): the app's tile, the title,
/// "now", and the line under it, on a raised card. With `stacked`, two more peek out below it and
/// "3 notifications from Studio" sits under them (the welcome's visual).
private struct NotificationPreview: View {
    let title: String
    let line: String
    var stacked = false

    var body: some View {
        VStack(spacing: 0) {
            Card(inset: Theme.Space.s5) {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    MarkTile(side: MarkTile.notification)
                    VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                            Text(title)
                                .font(Theme.Typeface.body.weight(.semibold))
                                .foregroundStyle(Theme.text)
                            Spacer(minLength: 0)
                            Text("now")
                                .font(Theme.Typeface.base)
                                .foregroundStyle(Theme.textTertiary)
                        }
                        Text(line)
                            .font(Theme.Typeface.base)
                            .foregroundStyle(Theme.text)
                    }
                }
            }
            .multilineTextAlignment(.leading)
            .zIndex(3)
            if stacked {
                ForEach(Theme.Size.peekInsets.indices, id: \.self) { i in
                    peek(inset: Theme.Size.peekInsets[i], radius: Theme.Size.peekRadii[i], opacity: Theme.peekOpacities[i])
                        .zIndex(Double(2 - i))
                }
                Text("3 notifications from Studio")
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textTertiary)
                    .padding(.top, Theme.Space.s3)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title). \(line)")
    }

    private func peek(inset: CGFloat, radius: CGFloat, opacity: Double) -> some View {
        UnevenRoundedRectangle(bottomLeadingRadius: radius, bottomTrailingRadius: radius, style: .continuous)
            .fill(Theme.elevated)
            .opacity(opacity)
            .frame(height: Theme.Space.s3)
            .padding(.horizontal, inset)
    }
}

struct WelcomeStep: View {
    let next: () -> Void

    var body: some View {
        StepLayout(title: "Aftermath on your iPhone", message: "Your Mac's agents, in your pocket.") {
            NotificationPreview(title: "Bash needs approval", line: "Studio · pnpm add -D @dnd-kit/modifiers", stacked: true)
                .accessibilityIdentifier("onboarding-illustration-welcome")
        } content: {
            EmptyView()
        } actions: {
            PrimaryButton("Get started", fullWidth: true, action: next)
                .accessibilityIdentifier("onboarding-start")
        }
    }
}

/// "Pair with a QR code instead" and its kin: a centred link in the link colour, a full touch tall.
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
            .buttonStyle(.text)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch)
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
                ? (account.signedIn ? "As \(account.email ?? "your account")." : "Use the account from your Mac.")
                : "Pair with your Mac's QR code."
        ) {
            MarkTile(side: MarkTile.step)
                .accessibilityIdentifier("onboarding-illustration-signIn")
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
                LinkAction("Pair with a QR code instead", identifier: "signin-qr", action: pairWithQR)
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
                default:
                    EmptyView()
                }
                // Wraps at the largest Dynamic Type sizes; the style's 52 pt height is a minimum.
                Text(working == provider ? "Signing in…" : title)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .buttonStyle(SignInButtonStyle(primary: primary))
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

/// A sign-in provider's button (Calm v2, `iOS-SignIn.png`): a pill at least 52 pt tall, 16/500.
/// Apple is the inverse solid; Google and Email are filled neutral. The height is a minimum, so
/// Dynamic Type grows it instead of clipping.
private struct SignInButtonStyle: ButtonStyle {
    let primary: Bool
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.Typeface.callout.weight(.medium))
            .foregroundStyle(primary ? Theme.onTint : Theme.text)
            .padding(.horizontal, Theme.Space.s5)
            .padding(.vertical, Theme.Space.s1)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.signInButton)
            .background(Capsule().fill(fill(pressed: configuration.isPressed)))
            .contentShape(Capsule())
            .opacity(isEnabled ? 1 : Theme.dimmedOpacity)
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }

    private func fill(pressed: Bool) -> Color {
        if primary { return pressed ? Theme.tintPressed : Theme.tint }
        return pressed ? Theme.pressed : Theme.hover
    }
}

struct ChooseMacStep: View {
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
            VStack(alignment: .leading, spacing: Theme.Layout.cardGap) {
                Text("Choose a Mac")
                    .font(Theme.Typeface.largeTitle)
                    .tracking(Theme.Tracking.largeTitle)
                    .foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                    .padding(.bottom, Theme.Space.s1)
                if let failure {
                    InlineNotice(text: failure) { self.failure = nil }
                        .accessibilityIdentifier("choose-mac-failed")
                }
                if case let .failed(why) = account.macsState {
                    InlineNotice(text: why)
                }
                if entries.isEmpty {
                    if account.macsState == .loading || account.macsState == .idle {
                        HStack { Spacer(); Spinner(tone: .running); Spacer() }
                            .padding(.top, Theme.Space.s8)
                    } else {
                        EmptyState(.macs, title: "No Mac on this account yet")
                    }
                } else {
                    ForEach(entries) { entry in
                        Button { choose(entry) } label: {
                            ChooseMacRow(entry: entry, connecting: account.connecting == entry.id)
                        }
                        .buttonStyle(.plain)
                        .disabled(account.connecting != nil)
                        .accessibilityIdentifier("directory-mac-\(entry.id)")
                    }
                }
                LinkAction("Pair with a QR code instead", identifier: "choose-mac-qr", action: pairWithQR)
                    .padding(.top, Theme.Space.s4)
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.bottom, Theme.Space.s4)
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

/// One of the account's Macs on Choose a Mac (Calm v2, `iOS-ChooseMac.png`): a raised row with the
/// Mac's name and a chevron, a spinner while it connects. No chips.
private struct ChooseMacRow: View {
    let entry: MacListEntry
    var connecting = false

    var body: some View {
        HStack(spacing: Theme.Space.s4) {
            Icon(.computer).foregroundStyle(Theme.text)
            Text(entry.mac.name)
                .font(Theme.Typeface.rowTitle)
                .foregroundStyle(Theme.text)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            if connecting {
                Spinner()
            } else {
                Icon(.chevronRight, size: .sm).foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.horizontal, Theme.Layout.cardPadding)
        .padding(.vertical, Theme.Layout.rowVertical)
        .frame(minHeight: Theme.Layout.rowMin)
        .raisedSurface(in: CardShape())
        .contentShape(CardShape())
        .accessibilityElement(children: .combine)
        .accessibilityValue(entry.status == .added ? "On this iPhone" : "")
        .accessibilityHint(entry.status == .added ? "" : "Connects this iPhone with your account")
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
            message: "\(mac.name) didn't answer. Turn Tailscale on, on both."
        ) {
            NoRouteVisual()
                .accessibilityIdentifier("onboarding-illustration-error")
        } content: {
            if let failure {
                InlineNotice(text: failure) { self.failure = nil }
            }
        } actions: {
            PrimaryButton(busy ? "Connecting…" : "Try again", fullWidth: true, action: retry)
                .disabled(busy)
                .accessibilityIdentifier("no-answer-retry")
            SecondaryButton("Choose another Mac", fullWidth: true, action: chooseAnother)
                .disabled(busy)
            LinkAction("Pair with a QR code instead", action: pairWithQR)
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

/// The no-answer step's visual (`iOS-NoAnswer.png`): the Mac and this iPhone on raised tiles, a
/// broken dashed line between them with the warning sign on it, all neutral.
private struct NoRouteVisual: View {
    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            device(.computer)
            HStack(spacing: Theme.Space.s1_5) {
                dash
                Icon(.warning, size: .md, weight: .fill)
                    .foregroundStyle(Theme.textTertiary)
                dash
            }
            device(.phone)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("No route between the Mac and this iPhone")
    }

    private var dash: some View {
        Line()
            .stroke(Theme.textTertiary, style: StrokeStyle(lineWidth: Theme.Size.routeStroke, dash: Theme.Size.routeDashPattern))
            .frame(width: Theme.Size.routeDash, height: Theme.Size.routeStroke)
    }

    private func device(_ icon: IconName) -> some View {
        Icon(icon, size: .tab)
            .foregroundStyle(Theme.text)
            .frame(width: Theme.Size.deviceTile, height: Theme.Size.deviceTile)
            .raisedSurface(in: CardShape())
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            var path = Path()
            path.move(to: CGPoint(x: rect.minX, y: rect.midY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
            return path
        }
    }
}

struct NotificationsStep: View {
    let done: () -> Void
    @State private var asking = false

    var body: some View {
        StepLayout(title: "Turn on notifications", message: "Know when an agent needs you.") {
            NotificationPreview(title: "Bash needs approval", line: "Studio · Lane drag snap-back wants to run pnpm install")
        } content: {
            EmptyView()
        } actions: {
            PrimaryButton("Turn on notifications", fullWidth: true) {
                asking = true
                Task {
                    _ = await PushCoordinator.shared.askPermission()
                    done()
                }
            }
            .disabled(asking)
            .accessibilityIdentifier("notifications-allow")
            SecondaryButton("Not now", fullWidth: true, action: done)
                .accessibilityIdentifier("notifications-skip")
        }
    }
}
