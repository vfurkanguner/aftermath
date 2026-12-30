import AftermathDesign
import AftermathKit
import SwiftUI

/// The Macs tab: the chosen Mac as one big blue card, the others as two-column tiles, then the
/// account's Macs that are not on this iPhone yet. With no Mac, the empty state pairs one.
struct HostsView: View {
    @Environment(AppModel.self) private var model
    @State private var signingIn = false

    private static let columns = [GridItem(.flexible(), spacing: Theme.Space.s3, alignment: .top), GridItem(.flexible(), alignment: .top)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ScreenHeader("Macs") {
                    CircleButton(.add, label: "Add a Mac", filled: true, side: Theme.Size.chip) { model.addMac() }
                        .accessibilityIdentifier("add-mac")
                }
                list
                    .padding(.horizontal, Theme.Layout.screenEdge)
                    .padding(.vertical, Theme.Space.s1)
            }
        }
        .scrollIndicators(.hidden)
        // Spec 2026-12-11: pull-to-refresh reloads the account's Macs (and redials).
        .refreshable { await model.refresh() }
        .sheet(isPresented: $signingIn) { OnboardingView(start: .signIn) }
        .themedScreen()
        .navigationTitle("Macs")
    }

    private var offersSignIn: Bool { model.account.available && !model.account.signedIn }

    @ViewBuilder private var list: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s5) {
            if model.hosts.isEmpty {
                EmptyState(.mac(.display, asleep: false), title: "No Macs yet") {
                    EmptyStateActions(
                        primary: "Pair a Mac", primaryIdentifier: "hosts-pair-mac", onPrimary: { model.addMac() },
                        link: offersSignIn ? "Sign in to find your Macs" : nil, linkIdentifier: "hosts-sign-in", onLink: { signingIn = true }
                    )
                }
                .padding(.top, Theme.Space.s12)
            } else {
                let main = model.chosenHost ?? model.hosts[0]
                open(main) { MainMacCard(host: main) }
                let others = model.hosts.filter { $0.id != main.id }
                if !others.isEmpty {
                    LazyVGrid(columns: Self.columns, spacing: Theme.Space.s5) {
                        ForEach(others) { host in open(host) { MacGridTile(host: host) } }
                    }
                }
                if offersSignIn {
                    Button("Sign in to find your Macs") { signingIn = true }
                        .buttonStyle(GhostButtonStyle(fullWidth: true))
                        .accessibilityIdentifier("hosts-sign-in")
                }
            }
            AccountMacsSection()
        }
    }

    private func open<L: View>(_ host: HostModel, @ViewBuilder label: () -> L) -> some View {
        Button { model.choose(hostId: host.id) } label: { label().accessibilityElement(children: .combine) }
            .buttonStyle(.plain)
            .disabled(!host.canOpen)
            .accessibilityIdentifier("host-\(host.id)")
    }
}

/// The chosen Mac: its shape, its name and what runs there, on blue; grey while it is away.
private struct MainMacCard: View {
    let host: HostModel

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            MacShape(kind: MacKind(name: host.name))
                .fill(Theme.ink)
                .frame(width: Theme.Size.macTile, height: Theme.Size.macTile)
                .frame(maxWidth: .infinity)
            HStack(alignment: .bottom, spacing: Theme.Space.s3) {
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    Text(host.name)
                        .font(Theme.Typeface.start)
                        .lineLimit(2)
                    HStack(spacing: Theme.Space.s2) {
                        if host.isConnected, host.runningCount > 0 {
                            StateShape(.working, size: Theme.Size.pillShape, color: Theme.ink)
                        }
                        Text(host.macLine)
                            .font(Theme.Typeface.md.weight(.semibold))
                            .accessibilityIdentifier("host-state")
                    }
                }
                Spacer(minLength: 0)
                if host.canOpen {
                    Text("Open")
                        .font(Theme.Typeface.md.weight(.bold))
                        .foregroundStyle(Theme.onTint)
                        .padding(.horizontal, Theme.Space.s4)
                        .frame(minHeight: Theme.Size.chip)
                        .background(Capsule().fill(Theme.tint))
                }
            }
        }
        .foregroundStyle(Theme.ink)
        .padding(Theme.Space.s5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(host.reach == .ready ? Theme.state(.working) : Theme.iconMuted, in: CardShape())
        .contentShape(CardShape())
    }
}

/// Another Mac: its shape on lilac (grey while away), the name and the state under it.
private struct MacGridTile: View {
    let host: HostModel

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s1) {
            MacShape(kind: MacKind(name: host.name))
                .fill(Theme.ink)
                .frame(width: Theme.Size.macRow, height: Theme.Size.macRow)
                .frame(maxWidth: .infinity, minHeight: Theme.Size.macTile)
                .background(host.isConnected ? Theme.avatar : Theme.active, in: CardShape())
                .padding(.bottom, Theme.Space.s2)
            Text(host.name).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text).lineLimit(1)
            Text(host.macLine)
                .font(Theme.Typeface.md)
                .foregroundStyle(Theme.textTertiary)
                .lineLimit(1)
                .accessibilityIdentifier("host-state")
        }
        .contentShape(Rectangle())
    }
}

/// A Mac's row: its shape on a tile, the name with a line under it, and what to do with it.
struct MacRow<Trailing: View>: View {
    let name: String
    let line: String
    let fill: Color
    let trailing: Trailing

    init(name: String, line: String, fill: Color, @ViewBuilder trailing: () -> Trailing) {
        self.name = name
        self.line = line
        self.fill = fill
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: Theme.Space.s4) {
            MacTile(kind: MacKind(name: name), fill: fill, side: Theme.Size.macRow)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(name).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text).lineLimit(2)
                Text(line).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .contentShape(Rectangle())
    }
}

/// A button's look inside a row that is itself the button.
struct RowAction: View {
    let title: String
    var main = false

    var body: some View {
        Text(title)
            .font(Theme.Typeface.md.weight(.bold))
            .foregroundStyle(main ? Theme.onAction : Theme.text)
            .lineLimit(1)
            .padding(.horizontal, Theme.Space.s4)
            .frame(minHeight: Theme.Size.chip)
            .background(Capsule().fill(main ? Theme.action : Theme.hover))
            .fixedSize()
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
                        MacRow(name: entry.mac.name, line: "Not paired", fill: Theme.on) {
                            if account.connecting == entry.id { Spinner() } else { RowAction(title: "Pair") }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityHint("Connects this iPhone with your account")
                    }
                    .buttonStyle(.plain)
                    .disabled(account.connecting != nil)
                    .accessibilityIdentifier("directory-mac-\(entry.id)")
                }
            }
            .padding(.top, Theme.Space.s2)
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
                problem = Problem(title: "Is Tailscale on, on both devices?", message: "\(mac.name) didn't answer. Open Tailscale on this iPhone and on the Mac, then try again.", mac: mac)
            case .refused:
                problem = Problem(title: "\(mac.name) said no", message: refusedWords(mac.name), mac: mac)
            case let .failed(why):
                problem = Problem(title: "Couldn't connect to \(mac.name)", message: why, mac: mac)
            }
        }
    }
}

extension HostModel {
    /// There is nothing to open on a host that needs an update or ended the pairing.
    var canOpen: Bool {
        switch state {
        case .updateNeeded, .unpaired: return false
        default: return true
        }
    }

    /// Its state in a word or two, or how many threads work there.
    var macLine: String {
        if let cloud { return cloud.label }
        switch state {
        case .connected:
            if runningCount == 0 { return "Connected" }
            return runningCount == 1 ? "1 thread working" : "\(runningCount) threads working"
        case .connecting: return "Connecting"
        case .unreachable, .stopped: return "Offline"
        case .updateNeeded: return "Update needed"
        case .unpaired: return "Not paired"
        }
    }
}
