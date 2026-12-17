import AftermathDesign
import AftermathKit
import AuthenticationServices
import SwiftUI

/// Where the setup starts: the first launch's welcome, or Settings → Sign in (the sign-in step and
/// what follows, without the welcome and the notifications ask).
enum OnboardingStart: String, Identifiable {
    case welcome
    case signIn

    var id: String { rawValue }
}

/// The iPhone's setup (spec 2026-12-11, "iPhone"): Welcome → Sign in (Apple natively; Google and
/// email in the Worker's page) or "Pair with a QR code instead" → choose one of the account's Macs
/// → connect (if it does not answer: "Is Tailscale on, on both devices?") → notifications. Every
/// step can be skipped; QR pairing stays.
struct OnboardingView: View {
    enum Step: Equatable {
        case welcome
        case signIn
        case chooseMac
        case noAnswer(DirectoryMac)
        case notifications
    }

    let start: OnboardingStart
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var step: Step
    @State private var hostsBeforeQR = 0

    init(start: OnboardingStart) {
        self.start = start
        _step = State(initialValue: Self.testStep ?? (start == .welcome ? .welcome : .signIn))
    }

    /// Debug only: the step the UI tests' design snapshots open on (`-AftermathTestOnboardingStep
    /// welcome|signIn|noAnswer|notifications`); `noAnswer` shows a stand-in Mac, "Studio".
    private static var testStep: Step? {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: AppModel.testOnboardingStepKey) {
        case "welcome": return .welcome
        case "signIn": return .signIn
        case "noAnswer": return .noAnswer(DirectoryMac(hostId: "snapshot", name: "Studio", noisePub: "", routes: [], updatedAt: 0))
        case "notifications": return .notifications
        default: return nil
        }
        #else
        return nil
        #endif
    }

    private var firstRun: Bool { start == .welcome }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Group {
                switch step {
                case .welcome:
                    WelcomeStep { step = .signIn }
                case .signIn:
                    SignInStep(authenticate: authenticate, signedIn: { step = .chooseMac }, pairWithQR: pairWithQR)
                case .chooseMac:
                    ChooseMacStep(connected: connected, noAnswer: { step = .noAnswer($0) }, pairWithQR: pairWithQR)
                case let .noAnswer(mac):
                    NoAnswerStep(mac: mac, connected: connected, chooseAnother: { step = .chooseMac }, pairWithQR: pairWithQR)
                case .notifications:
                    NotificationsStep(done: finish)
                }
            }
            .themedScreen()
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if step != .notifications {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(skipTitle) { skip() }
                            .accessibilityIdentifier("onboarding-skip")
                    }
                }
            }
            .themeAnimation(Theme.Motion.ease(), value: step)
        }
        .tint(Theme.tint)
        // The QR pairing from here: its own sheet over the setup.
        .sheet(item: $model.pairing, onDismiss: afterQR) { flow in
            PairView(flow: flow)
        }
        .interactiveDismissDisabled()
        // Debug only: the design snapshots' forced scheme reaches this cover too.
        .preferredColorScheme(AftermathApp.testColorScheme)
        .onAppear { model.setupShowing = true }
        .onDisappear { model.setupShowing = false }
    }

    private var skipTitle: String {
        switch step {
        case .welcome, .signIn: return firstRun ? "Skip for now" : "Cancel"
        default: return firstRun ? "Skip" : "Done"
        }
    }

    private func authenticate(_ url: URL) async throws -> URL {
        try await webAuthenticationSession.authenticate(using: url, callbackURLScheme: AccountConfig.callbackScheme, preferredBrowserSession: .ephemeral)
    }

    private func pairWithQR() {
        hostsBeforeQR = model.hosts.count
        model.addMac()
    }

    /// Back from the QR sheet: paired → the next step; otherwise stay.
    private func afterQR() {
        if model.hosts.count > hostsBeforeQR { connected() }
    }

    private func connected() {
        if firstRun { step = .notifications } else { dismiss() }
    }

    private func skip() {
        if firstRun { finish() } else { dismiss() }
    }

    private func finish() {
        model.finishOnboarding()
    }
}

// MARK: steps

/// A step's layout (Calm): a visual, a title-1 (28/34 semibold), one line of copy (15/22, muted, at
/// most 320 pt wide), then its actions at the bottom, 10 pt apart. At large Dynamic Type sizes the
/// whole step scrolls instead of clipping, its actions still last.
private struct StepLayout<Visual: View, Content: View, Actions: View>: View {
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
                    VStack(spacing: StepMetrics.gap) {
                        visual
                            .padding(.bottom, StepMetrics.visualGap)
                        Text(title)
                            .font(StepMetrics.title)
                            .tracking(StepMetrics.titleTracking)
                            .foregroundStyle(Theme.text)
                            .accessibilityAddTraits(.isHeader)
                        Text(message)
                            .font(Theme.Typeface.body)
                            .lineSpacing(StepMetrics.copyLeading)
                            .foregroundStyle(Theme.textMuted)
                            .frame(maxWidth: StepMetrics.copyWidth)
                    }
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    content
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: StepMetrics.actionGap) { actions }
                }
                .padding(.horizontal, Theme.Space.s6)
                .padding(.bottom, Theme.Space.s4)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// The step's numbers from the design (`iOS-Welcome.html`): title-1 28/34 at −0.02 em, the copy
/// 15/22 at most 320 wide, 14 pt between the parts, 10 pt between the actions.
enum StepMetrics {
    static let title = Font.title.weight(.semibold)
    static let titleTracking: CGFloat = -0.56
    static let copyLeading: CGFloat = 2
    static let copyWidth: CGFloat = 320
    static let gap: CGFloat = 14
    static let visualGap: CGFloat = 4
    static let actionGap: CGFloat = 10
}

/// An Aftermath notification, as the lock screen shows it (Calm `.ntf`): the app's tile, the title,
/// "now", and the line under it, on an elevated card. With `stacked`, two more peek out below it and
/// "3 notifications from Studio" sits under them (the welcome's visual).
private struct NotificationPreview: View {
    let title: String
    let line: String
    var stacked = false

    var body: some View {
        VStack(spacing: 0) {
            Card(inset: Theme.Space.s4) {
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
                peek(inset: 14, radius: 18, opacity: 0.7).zIndex(2)
                peek(inset: 28, radius: 16, opacity: 0.4)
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

private struct WelcomeStep: View {
    let next: () -> Void

    var body: some View {
        StepLayout(title: "Aftermath on your iPhone", message: "Follow your Mac's chats and boards, answer approvals and start new work from anywhere.") {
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

private struct SignInStep: View {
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
                ? (account.signedIn ? "Signed in as \(account.email ?? "your account"). Your Macs are next." : "Use the same account as on your Mac. Its Macs show up here, ready to connect.")
                : "This build of Aftermath has no account sign-in. Pair with your Mac's QR code instead."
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
                PrimaryButton("Choose a Mac", icon: .computer, fullWidth: true, action: signedIn)
                    .accessibilityIdentifier("signin-continue")
            } else if account.available {
                if account.offer.providers.contains(.apple) || account.offer.appleNative {
                    providerButton(.apple, "Continue with Apple", icon: .appleSignIn, primary: true)
                }
                if account.offer.providers.contains(.google) {
                    providerButton(.google, "Continue with Google", icon: .googleSignIn)
                }
                if account.offer.providers.contains(.email) {
                    providerButton(.email, "Email me a link", icon: .emailSignIn)
                }
            }
            if account.available && !account.signedIn {
                Button("Pair with a QR code instead", action: pairWithQR)
                    .buttonStyle(.text)
                    .frame(minHeight: Theme.Size.touch)
                    .accessibilityIdentifier("signin-qr")
            } else if !account.available {
                PrimaryButton("Pair with a QR code", icon: .scan, fullWidth: true, action: pairWithQR)
                    .accessibilityIdentifier("signin-qr")
            }
        }
        .disabled(working != nil)
        .task { await account.loadOffer() }
    }

    private func providerButton(_ provider: AccountProvider, _ title: String, icon: IconName, primary: Bool = false) -> some View {
        Button { signIn(provider) } label: {
            HStack(spacing: Theme.Space.s2) {
                if provider == .google {
                    // Google's own four-colour "G", as its brand rules ask.
                    Image("GoogleLogo")
                        .resizable()
                        .scaledToFit()
                        .frame(width: SignInButtonStyle.logo, height: SignInButtonStyle.logo)
                        .accessibilityHidden(true)
                } else {
                    Icon(icon, size: .md, weight: provider == .apple ? .fill : .regular)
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

/// A sign-in provider's button (Calm, `iOS-SignIn.html`): 52 pt tall, radius 14, 16/500. Apple is
/// the inverse solid; Google and Email are neutral with a strong hairline. The height is a minimum,
/// so Dynamic Type grows it instead of clipping.
private struct SignInButtonStyle: ButtonStyle {
    let primary: Bool
    @Environment(\.isEnabled) private var isEnabled

    static let height: CGFloat = 52
    static let logo: CGFloat = 18

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous)
        configuration.label
            .font(Theme.Typeface.callout.weight(.medium))
            .foregroundStyle(foreground)
            .padding(.horizontal, Theme.Space.s5)
            .padding(.vertical, Theme.Space.s1)
            .frame(maxWidth: .infinity, minHeight: Self.height)
            .background(shape.fill(fill(pressed: configuration.isPressed)))
            .overlay(shape.strokeBorder(primary ? Color.clear : Theme.hairlineStrong, lineWidth: Theme.hairline))
            .contentShape(shape)
            .opacity(isEnabled ? 1 : Theme.dimmedOpacity)
            .themeAnimation(Theme.Motion.ease(Theme.Motion.fast), value: configuration.isPressed)
    }

    private var foreground: Color { primary ? Theme.onTint : Theme.text }

    private func fill(pressed: Bool) -> Color {
        if primary { return pressed ? Theme.tintPressed : Theme.tint }
        return pressed ? Theme.hover : Color.clear
    }
}

private struct ChooseMacStep: View {
    let connected: () -> Void
    let noAnswer: (DirectoryMac) -> Void
    let pairWithQR: () -> Void
    @Environment(AppModel.self) private var model
    @State private var failure: String?

    var body: some View {
        let account = model.account
        let entries = account.entries(paired: model.hosts.map(\.paired))
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    Text("Choose a Mac")
                        .font(Theme.Typeface.display)
                        .foregroundStyle(Theme.text)
                        .accessibilityAddTraits(.isHeader)
                    Text(account.email.map { "The Macs signed in as \($0)." } ?? "The Macs on your account.")
                        .font(Theme.Typeface.md)
                        .foregroundStyle(Theme.textMuted)
                }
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
                        EmptyState(illustration: .machines, title: "No Mac on this account yet", message: "On your Mac, open Aftermath → Settings → Sign-in and sign in with the same account. Then pull down to refresh.")
                    }
                } else {
                    ForEach(entries) { entry in
                        Button { choose(entry) } label: {
                            DirectoryMacCard(entry: entry, connecting: account.connecting == entry.id)
                        }
                        .buttonStyle(.plain)
                        .disabled(account.connecting != nil)
                        .accessibilityIdentifier("directory-mac-\(entry.id)")
                    }
                }
                Button("Pair with a QR code instead", action: pairWithQR)
                    .buttonStyle(.text)
                    .frame(maxWidth: .infinity, minHeight: Theme.Size.touch)
                    .accessibilityIdentifier("choose-mac-qr")
            }
            .padding(Theme.Space.s4)
        }
        .refreshable { await account.loadMacs() }
        .task { if account.macsState == .idle { await account.loadMacs() } }
    }

    private func choose(_ entry: MacListEntry) {
        failure = nil
        if entry.status == .added {
            connected()
            return
        }
        Task {
            switch await model.connect(entry.mac) {
            case .connected: connected()
            case .noAnswer: noAnswer(entry.mac)
            case .refused: failure = refusedWords(entry.mac.name)
            case let .failed(why): failure = why
            }
        }
    }
}

/// "<Mac> didn't let this iPhone in", with what to check.
func refusedWords(_ name: String) -> String {
    "\(name) didn't let this iPhone in. On the Mac, check Settings → Sign-in shows the same account. If you removed this iPhone there, pair with a QR code."
}

private struct NoAnswerStep: View {
    let mac: DirectoryMac
    let connected: () -> Void
    let chooseAnother: () -> Void
    let pairWithQR: () -> Void
    @Environment(AppModel.self) private var model
    @State private var failure: String?

    var body: some View {
        let busy = model.account.connecting != nil
        StepLayout(
            title: "Is Tailscale on, on both devices?",
            message: "\(mac.name) didn't answer. Away from its network, this iPhone reaches it over Tailscale: open Tailscale on this iPhone and on the Mac, check both are connected, then try again."
        ) {
            NoRouteVisual()
                .accessibilityIdentifier("onboarding-illustration-error")
        } content: {
            if let failure {
                InlineNotice(text: failure) { self.failure = nil }
            }
        } actions: {
            PrimaryButton(busy ? "Connecting…" : "Try again", icon: .refresh, fullWidth: true, action: retry)
                .disabled(busy)
                .accessibilityIdentifier("no-answer-retry")
            SecondaryButton("Choose another Mac", fullWidth: true, action: chooseAnother)
                .disabled(busy)
            Button("Pair with a QR code instead", action: pairWithQR)
                .buttonStyle(.text)
                .frame(minHeight: Theme.Size.touch)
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

/// The no-answer step's visual (`iOS-NoAnswer.html`): the Mac and this iPhone on elevated tiles,
/// a broken dashed line between them with the warning sign on it.
private struct NoRouteVisual: View {
    var body: some View {
        HStack(spacing: StepMetrics.gap) {
            device(.computer)
            ZStack {
                Line()
                    .stroke(Theme.textMuted, style: StrokeStyle(lineWidth: 2, dash: [5, 4]))
                    .frame(width: 72, height: 2)
                    .opacity(0.5)
                Icon(.warning, size: .md, weight: .fill)
                    .foregroundStyle(Theme.status(.warning).fg)
                    .padding(Theme.Space.s1)
                    .background(Theme.bg, in: Circle())
            }
            device(.phone)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("No route between the Mac and this iPhone")
    }

    private func device(_ icon: IconName) -> some View {
        Icon(icon, size: .illustration)
            .foregroundStyle(Theme.text)
            .padding(14)
            .background(Theme.elevated, in: CardShape())
            .overlay(CardShape().strokeBorder(Theme.border, lineWidth: Theme.hairline))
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

private struct NotificationsStep: View {
    let done: () -> Void
    @State private var asking = false

    var body: some View {
        StepLayout(title: "Turn on notifications", message: "Hear when a tool waits for your approval, a turn ends or a card needs you. You choose which, per Mac, in Settings.") {
            NotificationPreview(title: "Bash needs approval", line: "Studio · Lane drag snap-back wants to run pnpm install")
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
            SecondaryButton("Not now", fullWidth: true, action: done)
                .accessibilityIdentifier("notifications-skip")
        }
    }
}

// MARK: a directory Mac

/// One of the account's Macs: its name, how it is reached (LAN / Tailscale chips), and whether it
/// is already on this iPhone.
struct DirectoryMacCard: View {
    let entry: MacListEntry
    var connecting = false

    private var kinds: [RouteKind] {
        var out: [RouteKind] = []
        for kind in entry.mac.routes.map(RouteKind.init(route:)) where !out.contains(kind) { out.append(kind) }
        return out
    }

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Card {
            HStack(spacing: Theme.Space.s3) {
                Icon(.computer, size: .lg).foregroundStyle(Theme.text)
                VStack(alignment: .leading, spacing: Theme.Space.s1_5) {
                    Text(entry.mac.name)
                        .font(Theme.Typeface.title)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                    HStack(spacing: Theme.Space.s1_5) {
                        ForEach(kinds, id: \.self) { kind in
                            Chip(text: kind.label, icon: kind == .lan ? .lan : .remote, compact: true)
                        }
                    }
                    // At accessibility sizes the pill goes under the name, so neither clips.
                    if typeSize.isAccessibilitySize, !connecting, entry.status == .added { addedPill }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if connecting {
                    Spinner(tone: .running)
                } else if entry.status == .added {
                    if !typeSize.isAccessibilitySize { addedPill }
                } else {
                    Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(entry.status == .added ? "" : "Connects this iPhone with your account")
    }

    private var addedPill: some View {
        StatusBadge(text: "On this iPhone", tone: .success, icon: .success).fixedSize()
    }
}
