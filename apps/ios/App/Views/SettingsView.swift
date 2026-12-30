import AftermathDesign
import AftermathKit
import SwiftUI

/// Settings (spec §7.3): the account, each Mac with "Unpair", its notification switches, the text
/// size, the version, and Sign out last.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(MessageSizeSetting.stopKey) private var stop = MessageText.standard
    @AppStorage(MessageSizeSetting.matchKey) private var match: Bool?
    @Environment(\.dynamicTypeSize) private var type
    @State private var sizing = false
    @State private var voicing = false

    var body: some View {
        NavigationStack {
            ScrollView {
                ScreenHeader("Settings")
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    AccountCard()
                    ForEach(model.hosts) { host in HostRowCard(host: host) }
                    ForEach(model.hosts) { host in
                        if host.state != .unpaired, host.updateNeeded == nil {
                            HostNotificationsSection(host: host, named: model.hosts.count > 1)
                                .padding(.top, Theme.Space.s4)
                        }
                    }
                    if !model.hosts.isEmpty {
                        RowGroup {
                            NavigationLink { LiveActivitiesView() } label: {
                                SettingsRow(icon: .phone, title: "Live Activities") {
                                    Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("settings-live")
                        }
                        .padding(.top, Theme.Space.s4)
                    }
                    RowGroup {
                        Button { sizing = true } label: {
                            SettingsRow(icon: .textSize, title: "Text size") {
                                HStack(spacing: Theme.Space.s2) {
                                    Text(MessageSizeSetting.matches(match, type) ? "iPhone" : MessageText.name(stop))
                                        .font(Theme.Typeface.body)
                                        .foregroundStyle(Theme.textTertiary)
                                    Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings-text-size")
                        RowDivider()
                        if ReadingVoice.offered {
                            Button { voicing = true } label: {
                                SettingsRow(icon: .waveform, title: "Voice") {
                                    HStack(spacing: Theme.Space.s2) {
                                        Text(ReadingVoice.shared.name).font(Theme.Typeface.body).foregroundStyle(Theme.textTertiary)
                                        Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("settings-voice")
                            RowDivider()
                        }
                        SettingsRow(icon: .phone, title: "Version") {
                            Text(AppModel.appVersion).font(Theme.Typeface.body).monospacedDigit().foregroundStyle(Theme.textTertiary)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("settings-app-version")
                    }
                    .padding(.top, Theme.Space.s4)
                    SignOutRow()
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s1)
            }
            .scrollIndicators(.hidden)
            .themedScreen()
            .navigationTitle("Settings")
            .tabRoot()
            .sheet(isPresented: $sizing) { TextSizeSheet() }
            .sheet(isPresented: $voicing) { VoiceSheet() }
        }
    }
}

/// A titled inset group of rows (Calm v2: no description under it). `problem` is the one line that
/// may sit under a group: what just failed (a switch that didn't save), in the danger colour.
struct SettingsGroup<Content: View>: View {
    let title: String
    var problem: String?
    let content: Content

    init(_ title: String, problem: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.problem = problem
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            SectionHeader(title)
            RowGroup { content }
            if let problem {
                Text(problem)
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.status(.danger).fg)
                    .padding(.horizontal, Theme.Space.s5)
            }
        }
    }
}

/// A Settings row: its icon, the title, then a trailing view (a value, a spinner). A destructive one
/// (Sign out) is all in the danger colour.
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
            Icon(icon).foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.textSecondary)
            Text(title)
                .font(Theme.Typeface.body.weight(.semibold))
                .foregroundStyle(tone.map { Theme.status($0).fg } ?? Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s2)
        .frame(minHeight: Theme.Size.row)
        .contentShape(Rectangle())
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
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .padding(.vertical, Theme.Space.s3)
    }
}

/// The Aftermath account (spec 2026-12-11): who is signed in, or Sign in. Absent when this build has
/// no auth Worker.
private struct AccountCard: View {
    @Environment(AppModel.self) private var model
    @State private var signingIn = false

    var body: some View {
        let account = model.account
        if account.available {
            RowGroup {
                if account.signedIn {
                    HStack(spacing: Theme.Space.s4) {
                        Text((account.email ?? "A").prefix(1).uppercased())
                            .font(Theme.Typeface.title3)
                            .foregroundStyle(Theme.ink)
                            .frame(width: Theme.Size.avatar, height: Theme.Size.avatar)
                            .background(Circle().fill(Theme.avatar))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                            Text(account.email ?? "Your account").font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                            Text("Signed in").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
                        }
                        .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(Theme.Space.s4)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("settings-account-email")
                } else {
                    Button { signingIn = true } label: {
                        SettingsRow(icon: .account, title: "Sign in") {
                            Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("settings-sign-in")
                }
            }
            .sheet(isPresented: $signingIn) { OnboardingView(start: .signIn) }
        }
    }
}

/// Sign out, revoked at the Worker.
private struct SignOutRow: View {
    @Environment(AppModel.self) private var model
    @State private var confirming = false
    @State private var working = false

    var body: some View {
        let account = model.account
        if account.available, account.signedIn {
            RowGroup {
                Button(role: .destructive) { confirming = true } label: {
                    SettingsRow(icon: .signOut, title: "Sign out", tone: .danger) {
                        if working { Spinner() }
                    }
                }
                .buttonStyle(.plain)
                .disabled(working)
                .accessibilityIdentifier("settings-sign-out")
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
                Text("The Macs on this iPhone stay paired.")
            }
        }
    }
}

/// A paired Mac: how it is reached, and Unpair (or Remove, when the Mac ended the pairing).
private struct HostRowCard: View {
    @Environment(AppModel.self) private var model
    let host: HostModel
    @State private var confirming = false
    @State private var working = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s3) {
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
            }
            RowGroup {
                HStack(spacing: Theme.Space.s3) {
                    Icon(.computer).foregroundStyle(Theme.textSecondary)
                    VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                        Text(host.name).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text).lineLimit(2)
                        Text(host.routeLine).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).lineLimit(2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    if working {
                        Spinner()
                    } else if host.state == .unpaired {
                        SecondaryButton("Remove", size: .small) { model.forget(host) }
                            .accessibilityLabel("Remove \(host.name) from this iPhone")
                            .accessibilityIdentifier("settings-forget-\(host.id)")
                    } else {
                        SecondaryButton("Unpair", size: .small) { confirming = true }
                            .accessibilityLabel("Unpair \(host.name)")
                            .accessibilityIdentifier("settings-unpair-\(host.id)")
                    }
                }
                .padding(.horizontal, Theme.Layout.rowHorizontal)
                .padding(.vertical, Theme.Space.s3)
            }
        }
        .sheet(isPresented: $confirming) {
            UnpairSheet(name: host.name) { unpair() }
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

/// "Unpair Studio?": which Mac, what it takes to come back, and the two ways out.
private struct UnpairSheet: View {
    let name: String
    let unpair: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        FittedSheet {
            VStack(spacing: Theme.Space.s3) {
                MacTile(kind: MacKind(name: name), fill: Theme.state(.working), side: Theme.Size.startMark)
                    .padding(.bottom, Theme.Space.s3)
                Text("Unpair \(name)?")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                Text("You'll need the code on the Mac to pair again")
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.textSecondary)
                VStack(spacing: Theme.Size.stepActionGap) {
                    PrimaryButton("Unpair", destructive: true, fullWidth: true) {
                        dismiss()
                        unpair()
                    }
                    .accessibilityIdentifier("unpair-confirm")
                    SecondaryButton("Cancel", fullWidth: true) { dismiss() }
                }
                .padding(.top, Theme.Space.s4)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.top, Theme.Space.s10)
            .padding(.bottom, Theme.Space.s4)
        }
    }
}

extension HostModel {
    /// How this iPhone reaches it, else what is wrong.
    var routeLine: String {
        guard case let .connected(route) = state else { return stateText.replacingOccurrences(of: "…", with: "") }
        switch RouteKind(route: route) {
        case .lan: return "On the same network"
        case .cloud: return "In Aftermath Cloud"
        default: return "Over \(RouteKind(route: route).label)"
        }
    }
}

/// A host's "Notifications" group (spec §6.5, §7.3): Needs you / Finished threads / Cards, read with
/// `GetPushPrefs` and saved with `SetPushPrefs` as each switch flips. A host without an APNs key
/// says so instead; a phone that refuses notifications says so with a link to iOS Settings.
struct HostNotificationsSection: View {
    let host: HostModel
    /// With several Macs each group names its own.
    let named: Bool
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    var body: some View {
        SettingsGroup(named ? "Notifications from \(host.name)" : "Notifications", problem: host.pushError) {
            switch host.push {
            case .loading:
                HStack {
                    NoteRow(text: "Loading")
                    Spinner().padding(.trailing, Theme.Space.s4)
                }
            case .noKey:
                NoteRow(text: "\(host.name) can't send notifications: it has no APNs key.")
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
                    .padding(.horizontal, Theme.Layout.rowHorizontal)
                    .padding(.top, Theme.Space.s3)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("settings-push-denied-\(host.id)")
                    RowDivider()
                }
                toggle("Needs you", icon: .ask, \.approvals, prefs, id: "approvals")
                RowDivider()
                toggle("Finished threads", icon: .thread, \.turns, prefs, id: "turns")
                RowDivider()
                toggle("Cards", icon: .card, \.cards, prefs, id: "cards")
            }
        }
        // Re-read on every connection-state change: connecting → connected reads, connecting →
        // unreachable says why.
        .task(id: host.state) { await host.loadPush() }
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
                Icon(icon).foregroundStyle(Theme.textSecondary)
                Text(title).font(Theme.Typeface.body.weight(.semibold)).foregroundStyle(Theme.text)
            }
        }
        .accessibilityLabel(title)
        .accessibilityIdentifier("settings-push-\(id)-\(host.id)")
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s2)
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
