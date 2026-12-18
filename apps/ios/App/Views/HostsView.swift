import AftermathDesign
import AftermathKit
import SwiftUI

/// The Macs tab (Calm v2, `iOS-Macs`): "Macs" with the "Add" pill, one raised row per Mac (a
/// tap shows its chats), then the account's Macs that are not on this iPhone yet. With no Mac, the
/// empty state pairs one.
struct HostsView: View {
    @Environment(AppModel.self) private var model
    @State private var signingIn = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ScreenHeader("Macs") {
                    HeaderPill("Add", icon: .add) { model.addMac() }
                        .accessibilityIdentifier("add-mac")
                }
                list
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.bottom, Theme.Space.s4)
            }
        }
        // Spec 2026-12-11: pull-to-refresh reloads the account's Macs (and redials).
        .refreshable { await model.refresh() }
        .sheet(isPresented: $signingIn) { OnboardingView(start: .signIn) }
        .themedScreen()
        .navigationTitle("Macs")
    }

    private var offersSignIn: Bool { model.account.available && !model.account.signedIn }

    @ViewBuilder private var list: some View {
        VStack(alignment: .leading, spacing: Theme.Layout.cardGap) {
            if model.hosts.isEmpty {
                EmptyState(.macs, title: "No Macs yet") {
                    EmptyStateActions(
                        primary: "Pair a Mac", primaryIdentifier: "hosts-pair-mac", onPrimary: { model.addMac() },
                        link: offersSignIn ? "Sign in to find your Macs" : nil, linkIdentifier: "hosts-sign-in", onLink: { signingIn = true }
                    )
                }
            } else {
                ForEach(Array(model.hosts.enumerated()), id: \.element.id) { i, host in
                    Button {
                        model.choose(hostId: host.id)
                    } label: {
                        HostCard(host: host)
                    }
                    .buttonStyle(.plain)
                    .disabled(!host.canOpen)
                    .accessibilityIdentifier("host-\(host.id)")
                    .riseIn(i + 1)
                }
                if offersSignIn {
                    Button("Sign in to find your Macs") { signingIn = true }
                        .buttonStyle(TextButtonStyle())
                        .frame(maxWidth: .infinity)
                        .padding(.top, Theme.Space.s2)
                        .accessibilityIdentifier("hosts-sign-in")
                }
            }
            AccountMacsSection()
        }
    }
}

/// A Mac (Calm v2 `.mrow`): one raised row with the laptop, its name 17/600 and how many chats run
/// there, its state at the right ("Connected" with a green dot, "Offline" with a hollow one), and a
/// chevron when there is something to open. No descriptions, no route chips.
struct HostCard: View {
    let host: HostModel

    var body: some View {
        MacRow(name: host.name, extra: extra) {
            HostStateLabel(host: host)
        } chevron: {
            host.canOpen
        }
        .accessibilityElement(children: .combine)
    }

    private var extra: String? {
        let running = host.runningCount
        return host.isConnected && running > 0 ? "\(running) running" : nil
    }
}

/// A Mac's state in a word, with its dot.
struct HostStateLabel: View {
    let host: HostModel

    private enum Dot { case solid(Color), hollow }

    private var look: (text: String, dot: Dot, muted: Bool) {
        switch host.state {
        case .connected: return ("Connected", .solid(Theme.status(.success).fg), false)
        case .connecting: return ("Connecting", .solid(Theme.textTertiary), false)
        case .unreachable, .stopped: return ("Offline", .hollow, true)
        case .updateNeeded: return ("Update needed", .solid(Theme.status(.danger).fg), false)
        case .unpaired: return ("Not paired", .hollow, true)
        }
    }

    var body: some View {
        let look = look
        HStack(spacing: Theme.Space.s1_5) {
            switch look.dot {
            case let .solid(color):
                Circle().fill(color).frame(width: Theme.Size.pillDot, height: Theme.Size.pillDot)
            case .hollow:
                Circle().strokeBorder(Theme.textMuted, lineWidth: Theme.hairline).frame(width: Theme.Size.pillDot, height: Theme.Size.pillDot)
            }
            Text(look.text)
                .lineLimit(1)
                .accessibilityIdentifier("host-state")
        }
        .font(Theme.Typeface.md)
        .foregroundStyle(look.muted ? Theme.textMuted : Theme.textSecondary)
    }
}

/// The Macs tab's row: laptop, name (and an optional line under it), a trailing state, a chevron.
/// At accessibility sizes the state goes under the name, so neither clips.
struct MacRow<Trailing: View>: View {
    let name: String
    var extra: String?
    let trailing: Trailing
    let chevron: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    init(name: String, extra: String? = nil, @ViewBuilder trailing: () -> Trailing, chevron: () -> Bool) {
        self.name = name
        self.extra = extra
        self.trailing = trailing()
        self.chevron = chevron()
    }

    var body: some View {
        HStack(spacing: Theme.Space.s3 + Theme.Space.s0_5) {
            Icon(.computer, size: .lg)
                .foregroundStyle(Theme.textSecondary)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(name)
                    .font(Theme.Typeface.title)
                    .foregroundStyle(Theme.text)
                    .lineLimit(2)
                if let extra {
                    Text(extra)
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                        .monospacedDigit()
                }
                if typeSize.isAccessibilitySize { trailing }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !typeSize.isAccessibilitySize { trailing.fixedSize() }
            if chevron {
                Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
            }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s3)
        .frame(maxWidth: .infinity, minHeight: Theme.Layout.rowMin, alignment: .leading)
        .raisedSurface(in: RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
    }
}

/// The signed-in account's Macs that are not on this iPhone yet, each one tap from connecting
/// (spec 2026-12-11), under "Not paired". A Mac that does not answer asks "Is Tailscale on, on both devices?".
struct AccountMacsSection: View {
    @Environment(AppModel.self) private var model
    @State private var problem: Problem?

    struct Problem: Identifiable {
        let title: String
        let message: String
        let mac: DirectoryMac
        var id: String { title + mac.hostId }
    }

    var body: some View {
        let account = model.account
        let fresh = account.entries(paired: model.hosts.map(\.paired)).filter { $0.status == .new }
        if account.signedIn, !fresh.isEmpty || isFailed {
            VStack(alignment: .leading, spacing: Theme.Layout.cardGap) {
                SectionHeader("Not paired")
                    .padding(.horizontal, Theme.Space.s3)
                if case let .failed(why) = account.macsState {
                    InlineNotice(text: why)
                }
                ForEach(fresh) { entry in
                    Button { connect(entry.mac) } label: {
                        MacRow(name: entry.mac.name) {
                            if account.connecting == entry.id {
                                Spinner(tone: .running)
                            } else {
                                Text("Pair")
                                    .font(Theme.Typeface.md)
                                    .foregroundStyle(Theme.link)
                            }
                        } chevron: {
                            true
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityHint("Connects this iPhone with your account")
                    }
                    .buttonStyle(.plain)
                    .disabled(account.connecting != nil)
                    .accessibilityIdentifier("directory-mac-\(entry.id)")
                }
            }
            .padding(.top, Theme.Layout.sectionGap - Theme.Layout.cardGap)
            .alert(item: $problem) { p in
                Alert(
                    title: Text(p.title),
                    message: Text(p.message),
                    primaryButton: .default(Text("Try again")) { connect(p.mac) },
                    secondaryButton: .cancel()
                )
            }
        }
    }

    private var isFailed: Bool {
        if case .failed = model.account.macsState { return true }
        return false
    }

    private func connect(_ mac: DirectoryMac) {
        Task {
            switch await model.connect(mac) {
            case .connected:
                break
            case .noAnswer:
                problem = Problem(title: "Is Tailscale on, on both devices?", message: "\(mac.name) didn't answer. Away from its network, this iPhone reaches it over Tailscale: open Tailscale on this iPhone and on the Mac, then try again.", mac: mac)
            case .refused:
                problem = Problem(title: "\(mac.name) said no", message: refusedWords(mac.name), mac: mac)
            case let .failed(why):
                problem = Problem(title: "Couldn't connect to \(mac.name)", message: why, mac: mac)
            }
        }
    }
}

extension HostModel {
    /// A host that needs an update or ended the pairing is not dialed, so there is nothing to open.
    var canOpen: Bool {
        switch state {
        case .updateNeeded, .unpaired: return false
        default: return true
        }
    }

    var stateTone: StatusTone {
        switch state {
        case .connected: return .success
        case .connecting: return .running
        case .updateNeeded, .unpaired: return .danger
        case .unreachable: return .warning
        case .stopped: return .neutral
        }
    }

    var stateIcon: IconName {
        switch state {
        case .connected: return .success
        case .connecting: return .running
        case .updateNeeded: return .update
        case .unpaired: return .unpair
        case .unreachable: return .warning
        case .stopped: return .stop
        }
    }
}
