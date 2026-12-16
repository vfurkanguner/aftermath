import AftermathDesign
import AftermathKit
import Network
import SwiftUI

@main
struct AftermathApp: App {
    /// iPhone M4: the APNs token and the notification categories (set up before any scene).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()
    @State private var splashing = true
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            // The splash plays over the first screen, then cross-fades into it.
            ZStack {
                RootView()
                if splashing {
                    SplashView { withAnimation(SplashView.fade) { splashing = false } }
                        .transition(.opacity)
                        .zIndex(1)
                }
            }
            .tint(Theme.tint)
            // Calm: every switch is the monochrome switch (on: the primary track, a dark knob).
            .toggleStyle(.calm)
            .environment(model)
            .onOpenURL { model.open($0) }
            .onChange(of: scenePhase) { old, new in
                // Any background → active transition treats the sockets as dead (spec §7.2).
                if new == .active, old != .active { model.reconnectAll() }
            }
            .task { model.watchNetwork() }
            // Spec 2026-12-11: the account's tokens refresh on launch, then its Mac list.
            .task { await model.launchAccount() }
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
                    EmptyState(icon: .lock, title: "Can't make this iPhone's key", message: failure)
                        .themedScreen()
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
        // While the setup shows, it presents the QR pairing itself (over its own cover).
        .sheet(item: Binding(get: { model.setupShowing ? nil : model.pairing }, set: { model.pairing = $0 })) { flow in
            PairView(flow: flow)
        }
        .fullScreenCover(item: $model.onboarding) { start in
            OnboardingView(start: start)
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
