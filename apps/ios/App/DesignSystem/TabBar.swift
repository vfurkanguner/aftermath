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

/// The floating tab bar: an icon-only grey capsule, 64 pt tall, inset 28 pt from the sides and 26 pt
/// from the bottom edge. Items are centred icons with no visible label (each keeps its accessibility
/// label and identifier); the selected one is filled, on a lighter capsule. Threads carries a small
/// blue count. Like the
/// system tab bar its icons keep their size at every Dynamic Type size; a long press shows the
/// large content viewer with the tab's name.
struct FloatingTabBar<Tab: Hashable>: View {
    let items: [TabBarItem<Tab>]
    @Binding var selection: Tab
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var index: Int { items.firstIndex { $0.tab == selection } ?? 0 }

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items) { item in
                TabBarButton(item: item, selected: item.tab == selection) { selection = item.tab }
            }
        }
        // One capsule for all of them: it slides to the tab picked, stretching on the way.
        .background {
            GeometryReader { geo in
                let width = geo.size.width / CGFloat(max(items.count, 1))
                TabPill(place: CGFloat(index), width: width)
                    .fill(Theme.active)
                    .animation(Theme.Motion.animation(Theme.Motion.spring, reduceMotion: reduceMotion), value: index)
            }
            .accessibilityHidden(true)
        }
        .padding(Theme.Size.tabBarPadding)
        .frame(height: Theme.Size.tabBar)
        .floatingSurface(in: Capsule())
        .accessibilityElement(children: .contain)
    }
}

/// The capsule under the selected tab. Between two tabs it is a little longer and lower, as something
/// moving is.
private struct TabPill: Shape {
    var place: CGFloat
    let width: CGFloat

    var animatableData: CGFloat {
        get { place }
        set { place = newValue }
    }

    func path(in rect: CGRect) -> Path {
        // 0 on a tab, 1 halfway between two.
        let between = abs(sin(place * .pi))
        let frame = CGRect(x: place * width, y: rect.minY, width: width, height: rect.height)
            .insetBy(dx: -width * 0.14 * between, dy: rect.height * 0.08 * between)
        // Never past the bar's own ends.
        return Capsule().path(in: frame.intersection(rect))
    }
}

private struct TabBarButton<Tab: Hashable>: View {
    let item: TabBarItem<Tab>
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            // Fixed sizes, as the system tab bar's (the large content viewer carries Dynamic Type).
            Icon(item.icon, size: .tab, weight: selected ? .fill : .regular)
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
                .foregroundStyle(selected ? Theme.text : Theme.textSecondary)
                .frame(maxWidth: .infinity)
                .frame(height: Theme.Size.tabBarItem)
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
                .init(color: Theme.bg, location: 0.78),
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
