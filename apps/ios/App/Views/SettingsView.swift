import AftermathKit
import SwiftUI

/// Settings (spec §7.3): each host with its contract version, "Unpair this iPhone" and its
/// notification switches, and the app's version.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if model.hosts.isEmpty {
                    Section {
                        Text("No Mac is paired with this iPhone.").foregroundStyle(.secondary)
                    }
                }
                ForEach(model.hosts) { host in
                    HostSettingsSection(host: host)
                }
                Section("This app") {
                    LabeledContent("Version", value: AppModel.appVersion)
                        .accessibilityIdentifier("settings-app-version")
                    LabeledContent("Contract", value: "\(Wire.contractMajor).x")
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("settings-done")
                }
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
        Section {
            if let check = host.updateNeeded {
                UpdateBanner(hostName: host.name, check: check, contract: host.contract)
                    .listRowInsets(EdgeInsets())
            }
            LabeledContent("Status", value: host.stateText)
            LabeledContent("Contract", value: host.contract ?? "Not known yet")
                .accessibilityIdentifier("settings-contract-\(host.id)")
            if host.state == .unpaired {
                Button("Remove from this iPhone", role: .destructive) { model.forget(host) }
                    .accessibilityIdentifier("settings-forget-\(host.id)")
            } else {
                Button(role: .destructive) {
                    confirming = true
                } label: {
                    HStack {
                        Text("Unpair this iPhone")
                        if working { Spacer(); ProgressView() }
                    }
                }
                .disabled(working)
                .accessibilityIdentifier("settings-unpair-\(host.id)")
            }
        } header: {
            Text(host.name)
        } footer: {
            Text(host.paired.owner ? "Paired as the owner of \(host.name)." : "Paired as a guest of \(host.name).")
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
        if host.state != .unpaired && host.updateNeeded == nil {
            HostNotificationsSection(host: host)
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

    var body: some View {
        Section {
            switch host.push {
            case .loading:
                HStack { Text("Loading…").foregroundStyle(.secondary); Spacer(); ProgressView() }
            case .noKey:
                Text("Notifications need an APNs key on \(host.name).")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("settings-push-nokey-\(host.id)")
            case let .failed(why):
                Text(why).foregroundStyle(.secondary)
                    .accessibilityIdentifier("settings-push-failed-\(host.id)")
            case let .switches(prefs, denied):
                if denied {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Notifications are off for Aftermath on this iPhone.")
                        Button("Open iOS Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .accessibilityIdentifier("settings-push-open-ios-\(host.id)")
                    }
                    .accessibilityIdentifier("settings-push-denied-\(host.id)")
                }
                toggle("Approvals", \.approvals, prefs, id: "approvals")
                toggle("Turns", \.turns, prefs, id: "turns")
                toggle("Cards", \.cards, prefs, id: "cards")
            }
        } header: {
            Text("Notifications")
        } footer: {
            if let error = host.pushError {
                Text(error).foregroundStyle(.red)
            } else if case .switches = host.push {
                Text("Approvals: a tool waits for you. Turns: a turn ends while you're not looking. Cards: a card needs attention.")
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

    private func toggle(_ title: String, _ key: WritableKeyPath<PushPrefs, Bool>, _ prefs: PushPrefs, id: String) -> some View {
        Toggle(title, isOn: Binding(
            get: { prefs[keyPath: key] },
            set: { on in
                var next = prefs
                next[keyPath: key] = on
                Task { await host.setPush(next) }
            }
        ))
        .accessibilityIdentifier("settings-push-\(id)-\(host.id)")
    }
}

/// "Update Aftermath" on a contract-major mismatch (spec §3): nothing else is dialed until one side
/// updates.
struct UpdateBanner: View {
    let hostName: String
    let check: ContractCheck
    let contract: String?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                .font(.title2)
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(detail).font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding()
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.orange.opacity(0.12)))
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
