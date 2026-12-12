import AftermathDesign
import AftermathKit
import SwiftUI

/// Paired hosts with their state, and "Add a Mac" (spec §7.3): one card per Mac.
struct HostsView: View {
    @Environment(AppModel.self) private var model
    @State private var newChat = false
    @State private var opened: OpenedThread?
    @State private var signingIn = false

    /// The hosts that offer "New chat" (contract ≥ 1.2).
    private var newChatHosts: [HostModel] { model.hosts.filter(\.offersNewChat) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.s4) {
                if model.hosts.isEmpty {
                    EmptyState(illustration: .machines, title: "No Mac yet", message: "Add a Mac running Aftermath with its QR code, or sign in to find yours.")
                        .padding(.top, Theme.Space.s12)
                } else {
                    SectionHeader("Macs")
                    ForEach(model.hosts) { host in
                        NavigationLink {
                            ThreadsView(host: host)
                        } label: {
                            HostCard(host: host)
                        }
                        .buttonStyle(.plain)
                        .disabled(!host.canOpen)
                        .accessibilityIdentifier("host-\(host.id)")
                    }
                }
                AccountMacsSection()
                VStack(spacing: Theme.Space.s3) {
                    PrimaryButton("Add a Mac", icon: .scan, fullWidth: true) { model.addMac() }
                        .accessibilityIdentifier("add-mac")
                    if model.account.available, !model.account.signedIn {
                        SecondaryButton("Sign in to find your Macs", icon: .account, fullWidth: true) { signingIn = true }
                            .accessibilityIdentifier("hosts-sign-in")
                    }
                    if model.hosts.isEmpty {
                        Text("On your Mac, open Aftermath → Settings → Remote access → Pair a phone, then scan the code.")
                            .font(Theme.Typeface.base)
                            .foregroundStyle(Theme.textMuted)
                            .multilineTextAlignment(.center)
                    }
                }
                .padding(.top, Theme.Space.s2)
            }
            .padding(Theme.Space.s4)
        }
        // Spec 2026-12-11: pull-to-refresh reloads the account's Macs (and redials).
        .refreshable { await model.refresh() }
        .sheet(isPresented: $signingIn) { OnboardingView(start: .signIn) }
        .themedScreen()
        .navigationTitle("Aftermath")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { SettingsButton() }
            if !newChatHosts.isEmpty {
                ToolbarItem(placement: .topBarTrailing) { NewChatButton { newChat = true } }
            }
        }
        .sheet(isPresented: $newChat) {
            // Asks for the project first (and the Mac, with several).
            if let first = newChatHosts.first(where: \.isConnected) ?? newChatHosts.first {
                NewChatSheet(hosts: newChatHosts, host: first, projectId: nil) { opened = $0 }
            }
        }
        .navigationDestination(item: $opened) { o in
            if let host = model.hosts.first(where: { $0.id == o.hostId }) {
                ThreadScreen(host: host, threadId: o.threadId, unsent: o.unsent, unsentError: o.unsentError)
            }
        }
    }
}

/// A Mac: its name, its connection as a badge, and how the phone reaches it (Tailscale or LAN,
/// end-to-end encrypted with Noise) as chips.
struct HostCard: View {
    let host: HostModel

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                HStack(spacing: Theme.Space.s3) {
                    Icon(.computer, size: .lg)
                        .foregroundStyle(Theme.text)
                    Text(host.name)
                        .font(Theme.Typeface.title)
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    StatusBadge(text: host.stateBadge, tone: host.stateTone, icon: host.stateIcon, live: host.state == .connecting)
                    if host.canOpen {
                        Icon(.chevronRight, size: .sm).foregroundStyle(Theme.textMuted)
                    }
                }
                Text(host.stateText)
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(2)
                    .accessibilityIdentifier("host-state")
                if host.isConnected {
                    HStack(spacing: Theme.Space.s2) {
                        if let route = host.routeKind {
                            Chip(text: route == .tailnet ? "Tailscale" : "LAN", icon: route == .tailnet ? .remote : .lan)
                        }
                        Chip(text: "Encrypted", icon: .lock, tone: .success)
                    }
                }
            }
        }
    }
}

/// The signed-in account's Macs that are not on this iPhone yet, each one tap from connecting
/// (spec 2026-12-11). A Mac that does not answer asks "Is Tailscale on, on both devices?".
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
            VStack(alignment: .leading, spacing: Theme.Space.s3) {
                SectionHeader("On your account")
                if case let .failed(why) = account.macsState {
                    InlineNotice(text: why)
                }
                ForEach(fresh) { entry in
                    Button { connect(entry.mac) } label: {
                        DirectoryMacCard(entry: entry, connecting: account.connecting == entry.id)
                    }
                    .buttonStyle(.plain)
                    .disabled(account.connecting != nil)
                    .accessibilityIdentifier("directory-mac-\(entry.id)")
                }
            }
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

/// The gear that opens Settings (a sheet over whatever shows).
struct SettingsButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.showSettings = true
        } label: {
            ToolbarLabel("Settings", icon: .settings)
        }
        .accessibilityIdentifier("settings-button")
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

    /// The connection in a word or two (the badge; `stateText` says the rest).
    var stateBadge: String {
        switch state {
        case .connected: return "Connected"
        case .connecting: return "Connecting"
        case .unreachable: return "Unreachable"
        case .updateNeeded: return "Update needed"
        case .unpaired: return "Not paired"
        case .stopped: return "Stopped"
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

    /// LAN or tailnet, from the live route.
    var routeKind: RouteKind? {
        if case let .connected(route) = state { return RouteKind(route: route) }
        return nil
    }
}
