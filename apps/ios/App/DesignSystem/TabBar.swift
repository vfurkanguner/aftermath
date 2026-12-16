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

/// The Calm floating tab bar (Calm redesign 2): a material capsule with a hairline, 52 pt tall,
/// inset 40 pt from the sides and 28 pt from the bottom edge. Items are a 20 pt icon over a 9 pt
/// label; the selected one sits on the `active` tile. Like the system tab bar its labels keep their
/// size at every Dynamic Type size (so nothing clips); a long press shows the large content viewer.
struct FloatingTabBar<Tab: Hashable>: View {
    let items: [TabBarItem<Tab>]
    @Binding var selection: Tab

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items) { item in
                TabBarButton(item: item, selected: item.tab == selection) { selection = item.tab }
            }
        }
        .padding(Theme.Size.tabBarPadding)
        .frame(height: Theme.Size.tabBar)
        .background(.thinMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.border, lineWidth: Theme.hairline))
        .shadow(color: Theme.shadow, radius: Theme.Size.tabBarShadow, y: Theme.Size.tabBarShadow / 2)
        .accessibilityElement(children: .contain)
    }
}

private struct TabBarButton<Tab: Hashable>: View {
    let item: TabBarItem<Tab>
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: Theme.Size.tabBarLabelGap) {
                // Fixed sizes, as the system tab bar's (the large content viewer carries Dynamic Type).
                Icon(item.icon, size: .md, weight: selected ? .fill : .regular)
                    .dynamicTypeSize(.large)
                    .frame(width: IconSize.md.rawValue, height: IconSize.md.rawValue)
                    .overlay(alignment: .topLeading) {
                        if item.badge > 0 {
                            CountBadge(count: item.badge, label: item.badgeLabel)
                                .dynamicTypeSize(.large)
                                .fixedSize()
                                // Its left edge just past the icon's middle, riding over its top.
                                .offset(x: IconSize.md.rawValue / 2 + Theme.Space.s1, y: -Theme.Space.s1_5)
                        }
                    }
                Text(item.title)
                    .font(Theme.Typeface.tabLabel)
                    .lineLimit(1)
                    .dynamicTypeSize(.large)
            }
            .foregroundStyle(selected ? Theme.text : Theme.iconMuted)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Capsule().fill(selected ? Theme.active : Color.clear))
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
