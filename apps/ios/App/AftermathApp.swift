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

    /// Debug only: the scheme `-AftermathTestAppearance` forces for the design snapshots; nil (the
    /// system's) otherwise, and always in Release.
    static var testColorScheme: ColorScheme? {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: AppModel.testAppearanceKey) {
        case "dark": return .dark
        case "light": return .light
        default: return nil
        }
        #else
        return nil
        #endif
    }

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
            .preferredColorScheme(Self.testColorScheme)
            // Calm: every switch is the monochrome switch (on: the primary track, a dark knob).
            .toggleStyle(.calm)
            .environment(model)
            .onOpenURL { model.open($0) }
            .onChange(of: scenePhase) { old, new in
                if new == .background { model.saveThreads() }
                // Back on the screen: a socket iOS ended is replaced at once (spec §7.2).
                if new == .active, old != .active {
                    DraftStore.sweep()
                    model.checkConnections()
                    model.syncAccountMacsIfNeeded()
                    model.refreshPushRegistrationIfNeeded()
                }
            }
            .task { model.watchNetwork() }
            // Spec 2026-12-11: the account's tokens refresh on launch, then its Mac list.
            .task { await model.launchAccount() }
            #if DEBUG
            .task { await model.applySnapshotHooks() }
            #endif
        }
    }
}

/// Calm redesign 2: four tabs (Threads, Board, Macs, Settings) under a floating tab bar. Threads and
/// Board show the chosen Mac; with no Mac yet the app opens on Macs. A pushed thread hides the bar.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if let failure = model.keyFailure {
                NavigationStack {
                    EmptyState(.icon(.lock), title: "Can't make this iPhone's key", message: failure)
                        .frame(maxHeight: .infinity)
                        .themedScreen()
                }
            } else {
                // The system's bar is hidden; ours floats over the content, which fades out behind it.
                GeometryReader { geo in
                    let safe = geo.safeAreaInsets.bottom
                    // Without a home indicator the bar sits closer to the edge.
                    let under = safe > 0 ? Theme.Size.tabBarBottomInset : Theme.Space.s3
                    TabView(selection: $model.tab) {
                        ForEach(tabItems) { item in
                            tabRoot(item.tab)
                                .environment(\.tabBarClearance, Theme.Size.tabBar + under - safe + Theme.Space.s3)
                                .toolbar(.hidden, for: .tabBar)
                                .tag(item.tab)
                        }
                    }
                    .overlay(alignment: .bottom) {
                        ZStack(alignment: .bottom) {
                            if !model.tabBarHidden {
                                TabBarFade()
                                FloatingTabBar(items: tabItems, selection: $model.tab)
                                    .padding(.horizontal, Theme.Size.tabBarSideInset)
                                    .padding(.bottom, under)
                            }
                        }
                        .offset(y: safe)
                        .themeAnimation(value: model.tabBarHidden)
                    }
                }
                .ignoresSafeArea(.keyboard)
            }
        }
        // While the setup shows, it presents the QR pairing itself (over its own cover).
        .sheet(item: Binding(get: { model.setupShowing ? nil : model.pairing }, set: { model.pairing = $0 })) { flow in
            PairView(flow: flow)
        }
        .fullScreenCover(item: $model.onboarding) { start in
            OnboardingView(start: start)
        }
        // A tapped notification (or a failed Approve / Deny) opens its thread, over its Mac's chats.
        .sheet(item: $model.openThread) { open in
            if let host = model.hosts.first(where: { $0.id == open.hostId }) {
                NavigationStack {
                    ThreadScreen(host: host, threadId: open.threadId, review: open.review)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Done") { model.openThread = nil }
                            }
                        }
                }
            }
        }
    }

    /// Each tab's root in its own navigation stack; a pushed screen hides the bar.
    @ViewBuilder private func tabRoot(_ tab: AppTab) -> some View {
        switch tab {
        case .chats: NavigationStack { ChatsTab() }
        case .board: NavigationStack { BoardTab() }
        case .macs: NavigationStack { HostsView().tabRoot() }
        case .settings: SettingsView()
        }
    }

    private var tabItems: [TabBarItem<AppTab>] {
        let waiting = model.waitingCount
        // The identifiers the UI tests already tapped: the Board button, the Macs button, the gear.
        return [
            TabBarItem(tab: .chats, title: "Threads", icon: .thread, badge: waiting, badgeLabel: "\(waiting) \(waiting == 1 ? "needs" : "need") you", identifier: "tab-chats"),
            TabBarItem(tab: .board, title: "Board", icon: .board, identifier: "board-button"),
            TabBarItem(tab: .macs, title: "Macs", icon: .computer, identifier: "hosts-button"),
            TabBarItem(tab: .settings, title: "Settings", icon: .settings, identifier: "settings-button"),
        ]
    }
}

extension View {
    /// A tab's root screen: its own header instead of the navigation bar, clear of the tab bar.
    func tabRoot() -> some View {
        toolbar(.hidden, for: .navigationBar)
            .clearsTabBar()
    }

    /// A screen pushed over a tab (a thread): the tab bar hides while it shows.
    func hidesTabBar() -> some View { modifier(HidesTabBar()) }
}

private struct HidesTabBar: ViewModifier {
    @Environment(AppModel.self) private var model
    @State private var token = UUID()

    func body(content: Content) -> some View {
        content
            .toolbar(.hidden, for: .tabBar)
            .onAppear { model.tabBarHiders.insert(token) }
            .onDisappear { model.tabBarHiders.remove(token) }
    }
}
