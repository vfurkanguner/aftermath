import AftermathKit
import Network
import SwiftUI

@main
struct AftermathApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onOpenURL { model.open($0) }
                .onChange(of: scenePhase) { old, new in
                    // Any background → active transition treats the sockets as dead (spec §7.2).
                    if new == .active, old != .active { model.reconnectAll() }
                }
                .task { model.watchNetwork() }
        }
    }
}

/// One paired host or the list of them (spec §7.3): with one host the app opens straight into its threads.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Group {
                if let failure = model.keyFailure {
                    ContentUnavailableView("Can't make this iPhone's key", systemImage: "key.slash", description: Text(failure))
                } else if model.hosts.count == 1, let only = model.hosts.first, !model.showHostList {
                    ThreadsView(host: only)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Macs") { model.showHostList = true }
                                    .accessibilityIdentifier("hosts-button")
                            }
                        }
                } else {
                    HostsView()
                }
            }
        }
        .sheet(item: $model.pairing) { flow in
            PairView(flow: flow)
        }
        .sheet(isPresented: $model.showSettings) {
            SettingsView()
        }
    }
}
