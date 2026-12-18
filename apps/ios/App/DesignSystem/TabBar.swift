import AftermathDesign
import SwiftUI

/// One item of the floating tab bar: its words, its icon, a count of things that need you, and the
/// accessibility identifier the UI tests tap.
struct TabBarItem<Tab: Hashable>: Identifiable {
    let tab: Tab
    let title: String
    let icon: IconName
    var badge = 0
    /// What VoiceOver reads for the badge ("1 needs you").
    var badgeLabel: String?
    let identifier: String

    var id: String { identifier }
}

/// The Calm v2 floating tab bar: an icon-only glass capsule (`calmGlass`), 58 pt tall, inset 40 pt
/// from the sides and 28 pt from the bottom edge. Items are centred 30 pt icons with no visible
/// label (each keeps its accessibility label and identifier); the selected one sits on a 50 pt
/// capsule tile with a lit top edge. Chats carries a small text-primary count badge. Like the
/// system tab bar its icons keep their size at every Dynamic Type size; a long press shows the
/// large content viewer with the tab's name.
struct FloatingTabBar<Tab: Hashable>: View {
    let items: [TabBarItem<Tab>]
    @Binding var selection: Tab
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items) { item in
                TabBarButton(item: item, selected: item.tab == selection) {
                    withThemeAnimation(Theme.Motion.spring, reduceMotion: reduceMotion) { selection = item.tab }
                }
            }
        }
        .padding(Theme.Size.tabBarPadding)
        .frame(height: Theme.Size.tabBar)
        .calmGlass(in: Capsule())
        .accessibilityElement(children: .contain)
    }
}

private struct TabBarButton<Tab: Hashable>: View {
    let item: TabBarItem<Tab>
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            // Fixed sizes, as the system tab bar's (the large content viewer carries Dynamic Type).
            Icon(item.icon, size: .tab, weight: .regular)
                .dynamicTypeSize(.large)
                .frame(width: IconSize.tab.rawValue, height: IconSize.tab.rawValue)
                .overlay(alignment: .topLeading) {
                    if item.badge > 0 {
                        CountBadge(count: item.badge, label: item.badgeLabel, compact: true)
                            .fixedSize()
                            // Its left edge just past the icon's middle, riding over its top.
                            .offset(x: IconSize.tab.rawValue / 2 + Theme.Space.s2, y: -Theme.Space.s1)
                    }
                }
                .foregroundStyle(selected ? Theme.text : Theme.iconMuted)
                .frame(maxWidth: .infinity)
                .frame(height: Theme.Size.tabBarItem)
                .background {
                    if selected {
                        Color.clear.calmSelectedTile(in: Capsule())
                    }
                }
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.title)
        .accessibilityValue(item.badge > 0 ? (item.badgeLabel ?? "\(item.badge)") : "")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityShowsLargeContentViewer {
            Label { Text(item.title) } icon: { Icon(item.icon, size: .lg) }
        }
        .accessibilityIdentifier(item.identifier)
    }
}

/// The fade from content into the canvas behind the floating tab bar (Calm `.ios-fade`, 130 pt):
/// clear, then the canvas at 70% by 45%, then the canvas. It passes touches through.
struct TabBarFade: View {
    var body: some View {
        LinearGradient(
            stops: [
                .init(color: Theme.bg.opacity(0), location: 0),
                .init(color: Theme.Chrome.fade, location: 0.45),
                .init(color: Theme.bg, location: 1),
            ],
            startPoint: .top, endPoint: .bottom
        )
        .frame(height: Theme.Size.tabBarFade)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The room a tab's root leaves under its content for the floating tab bar (the bar sits 28 pt
/// from the screen's edge, partly inside the home indicator's safe area).
struct TabBarClearance: ViewModifier {
    @Environment(\.tabBarClearance) private var clearance

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .bottom, spacing: 0) {
            Color.clear.frame(height: clearance).accessibilityHidden(true)
        }
    }
}

private struct TabBarClearanceKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

extension EnvironmentValues {
    /// Set by the root view from its safe area: how much a tab's content keeps clear at the bottom.
    var tabBarClearance: CGFloat {
        get { self[TabBarClearanceKey.self] }
        set { self[TabBarClearanceKey.self] = newValue }
    }
}

extension View {
    /// A tab's root screen: its content stays clear of the floating tab bar.
    func clearsTabBar() -> some View { modifier(TabBarClearance()) }
}

/// Calm v2: a Phosphor icon drawn for the system tab bar. `tabItem` takes a plain image, so the
/// glyph is rendered once to a template image at the tab-icon size (filled when selected), and the
/// system bar tints it (`Theme.text` when selected, its own muted grey otherwise).
struct NativeTabIcon: View {
    let name: IconName
    let selected: Bool

    var body: some View {
        Image(uiImage: Self.render(name, selected: selected))
    }

    @MainActor private static var cache: [String: UIImage] = [:]

    @MainActor static func render(_ name: IconName, selected: Bool) -> UIImage {
        let key = "\(name)-\(selected)"
        if let hit = cache[key] { return hit }
        let side = Theme.Size.nativeTabIcon
        let renderer = ImageRenderer(content: name.glyph.weight(selected ? .fill : .regular)
            .renderingMode(.template)
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: side, height: side)
            .foregroundStyle(Color.black))
        renderer.scale = UIScreen.main.scale
        let image = (renderer.uiImage ?? UIImage()).withRenderingMode(.alwaysTemplate)
        cache[key] = image
        return image
    }

    /// The count badge follows the design: text-primary fill with dark text, not the system red.
    @MainActor static func styleBadges() {
        let appearance = UITabBarAppearance()
        appearance.configureWithDefaultBackground()
        for item in [appearance.stackedLayoutAppearance, appearance.inlineLayoutAppearance, appearance.compactInlineLayoutAppearance] {
            item.normal.badgeBackgroundColor = UIColor(Theme.text)
            item.normal.badgeTextAttributes = [.foregroundColor: UIColor(Theme.bg)]
        }
        UITabBar.appearance().standardAppearance = appearance
        UITabBar.appearance().scrollEdgeAppearance = appearance
    }
}
