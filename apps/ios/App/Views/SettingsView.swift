import AftermathKit
import SwiftUI

/// Settings (spec §7.3): each host with its contract version and "Unpair this iPhone", and the
/// app's version. Per-host notification switches come with push (M4, `SetPushPrefs`).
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
