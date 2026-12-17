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
                // Any background → active transition treats the sockets as dead (spec §7.2).
                if new == .active, old != .active { model.reconnectAll() }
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

/// Calm redesign 2: four tabs (Chats, Board, Macs, Settings) under a floating tab bar. Chats and
/// Board show the chosen Mac; with no Mac yet the app opens on Macs. A pushed thread hides the bar.
struct RootView: View {
    @Environment(AppModel.self) private var model
    /// The tabs shown so far: they stay built (see `tabs`).
    @State private var visited: Set<AppTab> = []

    var body: some View {
        @Bindable var model = model
        Group {
            if let failure = model.keyFailure {
                NavigationStack {
                    EmptyState(icon: .lock, title: "Can't make this iPhone's key", message: failure)
                        .themedScreen()
                }
            } else {
                GeometryReader { proxy in
                    tabs
                        // The bar's top sits 28 + 52 pt above the screen's edge; a little air above it.
                        .environment(\.tabBarClearance, max(0, Theme.Size.tabBarBottomInset + Theme.Size.tabBar + Theme.Space.s2 - proxy.safeAreaInsets.bottom))
                        .overlay(alignment: .bottom) {
                            if !model.tabBarHidden {
                                FloatingTabBar(items: tabItems, selection: $model.tab)
                                    .padding(.horizontal, Theme.Size.tabBarSideInset)
                                    .padding(.bottom, Theme.Size.tabBarBottomInset - proxy.safeAreaInsets.bottom)
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                        }
                        .animation(Theme.Motion.ease(), value: model.tabBarHidden)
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
        // A tapped notification (or a failed Approve / Deny) opens its thread, over its Mac's chats.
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
    }

    /// Each tab's root in its own navigation stack. A tab is built the first time it shows and then
    /// kept alive under the others, so it keeps where it was left (the board's project and column,
    /// a list's scroll). Only the shown one is visible, hit-testable and read by VoiceOver.
    private var tabs: some View {
        ZStack {
            ForEach(AppTab.allCases) { tab in
                if tab == model.tab || visited.contains(tab) {
                    let shown = tab == model.tab
                    tabRoot(tab)
                        .environment(\.tabShown, shown)
                        .opacity(shown ? 1 : 0)
                        .allowsHitTesting(shown)
                        .accessibilityHidden(!shown)
                        .zIndex(shown ? 1 : 0)
                }
            }
        }
        .onAppear { visited.insert(model.tab) }
        .onChange(of: model.tab) { _, tab in visited.insert(tab) }
    }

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
            TabBarItem(tab: .chats, title: "Chats", icon: .chat, badge: waiting, badgeLabel: "\(waiting) \(waiting == 1 ? "needs" : "need") you", identifier: "tab-chats"),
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

/// A pushed screen hides the bar only while its tab shows: the tabs stay alive under each other, so
/// a thread left open on Board (a notification switched to Chats) must not hide the bar on Chats.
private struct HidesTabBar: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.tabShown) private var tabShown
    @State private var token = UUID()
    @State private var onScreen = false

    func body(content: Content) -> some View {
        content
            .onAppear { onScreen = true; sync() }
            .onDisappear { onScreen = false; sync() }
            .onChange(of: tabShown) { sync() }
    }

    private func sync() {
        if onScreen && tabShown { model.tabBarHiders.insert(token) } else { model.tabBarHiders.remove(token) }
    }
}

private struct TabShownKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    /// Whether the tab this view sits in is the shown one (false under another, kept-alive tab).
    var tabShown: Bool {
        get { self[TabShownKey.self] }
        set { self[TabShownKey.self] = newValue }
    }
}
