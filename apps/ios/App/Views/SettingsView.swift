import AftermathDesign
import AftermathKit
import SwiftUI

/// Settings (spec §7.3): each host with its contract version, "Unpair this iPhone" and its
/// notification switches, and the app's version, as grouped cards. Calm redesign 2: a tab (no
/// longer a sheet), under its large title.
struct SettingsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationStack {
            ScrollView {
                ScreenHeader("Settings")
                VStack(alignment: .leading, spacing: Theme.Space.s6) {
                    AccountSettingsSection()
                    if model.hosts.isEmpty {
                        EmptyState(icon: .computer, title: "No Mac is paired with this iPhone.")
                    }
                    ForEach(model.hosts) { host in
                        HostSettingsSection(host: host)
                    }
                    SettingsGroup("This app") {
                        ValueRow(title: "Version", value: AppModel.appVersion)
                            .accessibilityIdentifier("settings-app-version")
                        RowDivider()
                        ValueRow(title: "Contract", value: "\(Wire.contractMajor).x")
                    }
                }
                .padding(.horizontal, Theme.Space.s4)
                .padding(.bottom, Theme.Space.s4)
            }
            .themedScreen()
            .navigationTitle("Settings")
            .tabRoot()
        }
    }
}

/// A titled card of rows, with an optional footer line under it.
struct SettingsGroup<Content: View, Footer: View>: View {
    let title: String
    let content: Content
    let footer: Footer

    init(_ title: String, @ViewBuilder content: () -> Content, @ViewBuilder footer: () -> Footer = { EmptyView() }) {
        self.title = title
        self.content = content()
        self.footer = footer()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            SectionHeader(title)
            RowGroup { content }
            footer
                .font(Theme.Typeface.base)
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, Theme.Space.s1)
        }
    }
}

/// A Settings action row (Calm inset grouped list, `iOS-Settings.html`): its icon on a 38 pt tile,
/// the title, then a trailing view (a chevron, a spinner). A destructive row (Sign out, Unpair) is
/// all in the danger colour, its tile's glyph too.
struct SettingsRow<Trailing: View>: View {
    let icon: IconName
    let title: String
    var tone: StatusTone?
    let trailing: Trailing

    init(icon: IconName, title: String, tone: StatusTone? = nil, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) {
        self.icon = icon
        self.title = title
        self.tone = tone
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            RowTile(icon: icon, tone: tone)
            Text(title)
                .font(Theme.Typeface.body)
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, SettingsMetrics.verticalPadding)
        .frame(minHeight: Theme.Size.row)
        .contentShape(Rectangle())
    }
}

/// The numbers of a tiled Settings row.
enum SettingsMetrics {
    /// 6 pt above and below the 38 pt tile; the row itself is at least 52 pt (Theme.Size.row), more with Dynamic Type.
    static let verticalPadding: CGFloat = Theme.Space.s1_5
    /// Where the rule between two tiled rows starts: past the tile, at their titles.
    static let dividerInset: CGFloat = Theme.Space.s4 + Theme.Size.tile + Theme.Space.s3
}

/// The rule between two tiled rows, inset to their titles.
struct TiledRowDivider: View {
    var body: some View {
        Hairline().padding(.leading, SettingsMetrics.dividerInset)
    }
}

/// A label and its value on one row (one VoiceOver element).
struct ValueRow: View {
    let title: String
    let value: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s3) {
            Text(title).foregroundStyle(Theme.text)
            Spacer(minLength: Theme.Space.s2)
            Text(value).foregroundStyle(Theme.textMuted).multilineTextAlignment(.trailing)
        }
        .font(Theme.Typeface.body)
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s3)
        .frame(minHeight: Theme.Size.row)
        .accessibilityElement(children: .combine)
    }
}

/// A row of plain text in a group (a state, a hint).
struct NoteRow: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Theme.Typeface.md)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch, alignment: .leading)
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s2)
    }
}

/// The Aftermath account (spec 2026-12-11): who is signed in and Sign out (revoked at the Worker),
/// or Sign in. Absent when this build has no auth Worker.
struct AccountSettingsSection: View {
    @Environment(AppModel.self) private var model
    @State private var confirming = false
    @State private var signingIn = false
    @State private var working = false

    var body: some View {
        let account = model.account
        if account.available {
            SettingsGroup("Account") {
                if account.signedIn {
                    ValueRow(title: "Signed in as", value: account.email ?? "Your account")
                        .accessibilityIdentifier("settings-account-email")
                    RowDivider()
                    Button(role: .destructive) {
                        confirming = true
                    } label: {
                        SettingsRow(icon: .signOut, title: "Sign out", tone: .danger) {
                            if working { Spinner(tone: .danger) }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(working)
                    .accessibilityIdentifier("settings-sign-out")
                } else {
                    Button {
                        signingIn = true
                    } label: {
                        SettingsRow(icon: .account, title: "Sign in") {
                            Icon(.chevronRight, size: .sm).foregroundStyle(Theme.textMuted)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("settings-sign-in")
                }
            } footer: {
                Text(account.signedIn
                    ? "Your account's Macs show up on the Macs screen. Signing out keeps the Macs already on this iPhone."
                    : "Sign in with the same account as your Mac to connect to it without a QR code.")
            }
            .confirmationDialog("Sign out of your Aftermath account?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) {
                    working = true
                    Task {
                        await account.signOut()
                        working = false
                    }
                }
            } message: {
                Text("This iPhone stops listing your account's Macs. The Macs already on it stay; remove one with Unpair.")
            }
            .sheet(isPresented: $signingIn) {
                OnboardingView(start: .signIn)
            }
        }
    }
}

struct HostSettingsSection: View {
    @Environment(AppModel.self) private var model
    let host: HostModel
    @State private var confirming = false
    @State private var working = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s6) {
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
            }
            SettingsGroup(host.name) {
                ValueRow(title: "Status", value: host.stateText)
                RowDivider()
                ValueRow(title: "Contract", value: host.contract ?? "Not known yet")
                    .accessibilityIdentifier("settings-contract-\(host.id)")
                RowDivider()
                if host.state == .unpaired {
                    Button(role: .destructive) { model.forget(host) } label: {
                        SettingsRow(icon: .delete, title: "Remove from this iPhone", tone: .danger)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("settings-forget-\(host.id)")
                } else {
                    Button(role: .destructive) {
                        confirming = true
                    } label: {
                        SettingsRow(icon: .unpair, title: "Unpair this iPhone", tone: .danger) {
                            if working { Spinner(tone: .danger) }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(working)
                    .accessibilityIdentifier("settings-unpair-\(host.id)")
                }
            } footer: {
                if host.paired.viaAccount {
                    Text("Connected with your account, as the owner of \(host.name).")
                } else {
                    Text(host.paired.owner ? "Paired as the owner of \(host.name)." : "Paired as a guest of \(host.name).")
                }
            }
            if host.state != .unpaired && host.updateNeeded == nil {
                HostNotificationsSection(host: host)
            }
        }
        .confirmationDialog("Unpair this iPhone from \(host.name)?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Unpair", role: .destructive) { unpair() }
        } message: {
            Text("\(host.name) stops accepting this iPhone. To use it again, pair it again with the code on the Mac.")
        }
        .alert("Couldn't reach \(host.name)", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("Forget it here", role: .destructive) { model.forget(host) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("\(failure ?? "") You can forget it on this iPhone now; \(host.name) keeps listing this iPhone until you revoke it in Settings → Remote access.")
        }
    }

    private func unpair() {
        working = true
        Task {
            defer { working = false }
            do {
                try await model.unpair(host)
            } catch {
                failure = ((error as? HostError)?.message ?? error.localizedDescription) + "."
            }
        }
    }
}

/// A host's "Notifications" group (spec §6.5, §7.3): Approvals / Turns / Cards, read with
/// `GetPushPrefs` and saved with `SetPushPrefs` as each switch flips. A host without an APNs key
/// says so instead; a phone that refuses notifications says so with a link to iOS Settings.
struct HostNotificationsSection: View {
    let host: HostModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @Environment(\.tabShown) private var tabShown

    var body: some View {
        SettingsGroup("Notifications") {
            switch host.push {
            case .loading:
                HStack {
                    NoteRow(text: "Loading…")
                    Spinner().padding(.trailing, Theme.Space.s4)
                }
            case .noKey:
                NoteRow(text: "Notifications need an APNs key on \(host.name).")
                    .accessibilityIdentifier("settings-push-nokey-\(host.id)")
            case let .failed(why):
                NoteRow(text: why)
                    .accessibilityIdentifier("settings-push-failed-\(host.id)")
            case let .switches(prefs, denied):
                if denied {
                    VStack(alignment: .leading, spacing: Theme.Space.s1) {
                        Text("Notifications are off for Aftermath on this iPhone.")
                            .font(Theme.Typeface.md)
                            .foregroundStyle(Theme.status(.warning).fg)
                        Button("Open iOS Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .buttonStyle(.text)
                        .frame(minHeight: Theme.Size.touch)
                        .accessibilityIdentifier("settings-push-open-ios-\(host.id)")
                    }
                    .padding(.horizontal, Theme.Space.s4)
                    .padding(.top, Theme.Space.s3)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("settings-push-denied-\(host.id)")
                    // Inset like the rules between the tiled rows below, so the group's rules line up.
                    TiledRowDivider()
                }
                toggle("Approvals", icon: .ask, \.approvals, prefs, id: "approvals")
                TiledRowDivider()
                toggle("Turns", icon: .chat, \.turns, prefs, id: "turns")
                TiledRowDivider()
                toggle("Cards", icon: .card, \.cards, prefs, id: "cards")
            }
        } footer: {
            if let error = host.pushError {
                Text(error).foregroundStyle(Theme.status(.danger).fg)
            } else if case .switches = host.push {
                Text("Approvals: a tool waits for you. Turns: a turn ends while you're not looking. Cards: a card needs attention.")
            }
        }
        // Re-read on every connection-state change (connecting → connected reads, connecting →
        // unreachable says why) and each time the Settings tab shows again: the tabs stay alive,
        // so leaving and reopening Settings no longer rebuilds this section.
        .task(id: PushLoad(state: host.state, shown: tabShown)) {
            if tabShown { await host.loadPush() }
        }
        .onChange(of: scenePhase) { _, phase in
            // Back from iOS Settings: the permission may have changed.
            if phase == .active { Task { await host.loadPush() } }
        }
    }

    private func toggle(_ title: String, icon: IconName, _ key: WritableKeyPath<PushPrefs, Bool>, _ prefs: PushPrefs, id: String) -> some View {
        Toggle(isOn: Binding(
            get: { prefs[keyPath: key] },
            set: { on in
                var next = prefs
                next[keyPath: key] = on
                Task { await host.setPush(next) }
            }
        )) {
            HStack(spacing: Theme.Space.s3) {
                RowTile(icon: icon)
                Text(title).font(Theme.Typeface.body).foregroundStyle(Theme.text)
            }
        }
        .accessibilityLabel(title)
        .accessibilityIdentifier("settings-push-\(id)-\(host.id)")
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, SettingsMetrics.verticalPadding)
        .frame(minHeight: Theme.Size.row)
    }
}

/// "Update Aftermath" on a contract-major mismatch (spec §3): nothing else is dialed until one side
/// updates.
struct UpdateBanner: View {
    let hostName: String
    let check: ContractCheck
    let contract: String?

    var body: some View {
        Card(tone: .warning) {
            HStack(alignment: .top, spacing: Theme.Space.s3) {
                Icon(.update, size: .lg)
                    .foregroundStyle(Theme.status(.warning).fg)
                VStack(alignment: .leading, spacing: Theme.Space.s1) {
                    Text(title).font(Theme.Typeface.title).foregroundStyle(Theme.text)
                    Text(detail).font(Theme.Typeface.md).foregroundStyle(Theme.textMuted)
                }
                Spacer(minLength: 0)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("update-banner")
    }

    private var title: String {
        check == .appTooOld ? "Update this app" : "Update Aftermath on \(hostName)"
    }

    private var detail: String {
        let theirs = contract.map { "contract \($0)" } ?? "an older contract"
        return check == .appTooOld
            ? "\(hostName) runs a newer Aftermath (\(theirs)) than this app understands (\(Wire.contractMajor).x)."
            : "\(hostName) runs an older Aftermath (\(theirs)); this app needs \(Wire.contractMajor).x."
    }
}

/// What re-reads a host's notification settings: its connection state and whether Settings shows.
private struct PushLoad: Equatable {
    let state: ConnectionState
    let shown: Bool
}
