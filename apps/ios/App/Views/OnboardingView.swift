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
/// → connect (if it does not answer: "Can't reach <Mac>") → notifications. From Choose a Mac on,
/// every step can be skipped; QR pairing stays. The steps themselves: `OnboardingSteps.swift`.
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
                if showsSkip {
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

    /// Calm v2: on the first run, Welcome and Sign in have no skip (the only ways on are Get
    /// started, the sign-in buttons and the QR link); from Settings they keep Cancel. The
    /// notifications step has its own Not now.
    private var showsSkip: Bool {
        switch step {
        case .welcome, .signIn: return !firstRun
        case .notifications: return false
        default: return true
        }
    }

    private var skipTitle: String {
        switch step {
        case .welcome, .signIn: return "Cancel"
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

/// "<Mac> didn't let this iPhone in", with what to check.
func refusedWords(_ name: String) -> String {
    "\(name) didn't let this iPhone in. On the Mac, check Settings → Sign-in shows the same account. If you removed this iPhone there, pair with a QR code."
}

// MARK: a directory Mac

/// One of the account's Macs on the Macs screen: its name, how it is reached (LAN / Tailscale
/// chips), and whether it is already on this iPhone. (The setup's Choose a Mac has its own quieter
/// row: `ChooseMacRow`.)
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
