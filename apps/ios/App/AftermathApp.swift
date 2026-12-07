import AftermathKit
import Network
import SwiftUI

@main
struct AftermathApp: App {
    /// iPhone M4: the APNs token and the notification categories (set up before any scene).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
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
        // A tapped notification (or a failed Approve / Deny) opens its thread.
        .sheet(item: $model.openThread) { open in
            if let host = model.hosts.first(where: { $0.id == open.hostId }) {
                NavigationStack {
                    ThreadScreen(host: host, threadId: open.threadId)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Done") { model.openThread = nil }
                            }
                        }
                }
            }
        }
        .sheet(isPresented: $model.showSettings) {
            SettingsView()
        }
    }
}
