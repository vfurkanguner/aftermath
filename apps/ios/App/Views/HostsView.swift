import AftermathKit
import SwiftUI

/// Paired hosts with their state, and "Add a Mac" (spec §7.3).
struct HostsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            if !model.hosts.isEmpty {
                Section {
                    ForEach(model.hosts) { host in
                        NavigationLink {
                            ThreadsView(host: host)
                        } label: {
                            HostRow(host: host)
                        }
                        .disabled(!host.canOpen)
                        .accessibilityIdentifier("host-\(host.id)")
                    }
                }
            }
            Section {
                Button {
                    model.addMac()
                } label: {
                    Label("Add a Mac", systemImage: "plus.viewfinder")
                }
                .accessibilityIdentifier("add-mac")
            } footer: {
                if model.hosts.isEmpty {
                    Text("On your Mac, open Aftermath → Settings → Remote access → Pair a phone, then scan the code.")
                }
            }
        }
        .navigationTitle("Aftermath")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { SettingsButton() }
        }
        .overlay {
            if model.hosts.isEmpty {
                ContentUnavailableView("No Mac yet", systemImage: "laptopcomputer.and.iphone", description: Text("Pair this iPhone with a Mac running Aftermath."))
                    .allowsHitTesting(false)
                    .padding(.bottom, 200)
            }
        }
    }
}

struct HostRow: View {
    let host: HostModel

    var body: some View {
        HStack(spacing: 12) {
            Circle()
                .fill(color)
                .frame(width: 10, height: 10)
            VStack(alignment: .leading, spacing: 2) {
                Text(host.name).font(.headline)
                Text(host.stateText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .accessibilityIdentifier("host-state")
            }
        }
    }

    var color: Color {
        switch host.state {
        case .connected: return .green
        case .connecting: return .yellow
        case .updateNeeded, .unpaired: return .red
        case .unreachable, .stopped: return .gray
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
            Label("Settings", systemImage: "gearshape")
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
}
