import ActivityKit
import AftermathDesign
import AftermathKit
import SwiftUI

/// Settings, "Live Activities": how one looks, and what the lock screen may show and do.
struct LiveActivitiesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var prefs = LiveCoordinator.shared.prefs
    @State private var look = LiveCoordinator.shared.look
    @State private var allowed = ActivityAuthorizationInfo().areActivitiesEnabled
    @State private var opened = Date.now

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Theme.Space.s3) {
                CircleButton(.chevronLeft, label: "Back") { dismiss() }
                    .accessibilityIdentifier("live-back")
                Text("Live Activities")
                    .font(Theme.Typeface.title)
                    .foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s3) {
                    if allowed { preview } else { off }
                    Group {
                        RowGroup {
                            row("Show while threads run", icon: .phone, isOn: allowed ? $prefs.on : .constant(false), id: "on")
                            RowDivider()
                            row("Details on the lock screen", "Off shows only that a thread runs", icon: .review, isOn: $look.details, id: "details")
                                .disabled(!prefs.on)
                            RowDivider()
                            row("Answer from the lock screen", "Asks for Face ID first", icon: .ask, isOn: $look.answers, id: "answers")
                                .disabled(!prefs.on)
                        }
                        if allowed {
                            RowGroup {
                                row("Threads", icon: .thread, isOn: $prefs.threads, id: "threads")
                                RowDivider()
                                row("Cards", icon: .board, isOn: $prefs.cards, id: "cards")
                            }
                            .disabled(!prefs.on)
                        }
                    }
                    .disabled(!allowed)
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s2)
            }
            .scrollIndicators(.hidden)
        }
        .themedScreen()
        .ownHeader()
        .hidesTabBar()
        .onChange(of: prefs) {
            LiveCoordinator.shared.prefs = prefs
            for host in model.hosts { host.saveLive() }
        }
        .onChange(of: look) { LiveCoordinator.shared.look = look }
        .task {
            for await now in ActivityAuthorizationInfo().activityEnablementUpdates { allowed = now }
        }
    }

    /// A made-up thread, as the lock screen would show it with these switches.
    private var preview: some View {
        let start = opened.addingTimeInterval(-134)
        let thread = GlanceThread(id: "", title: "Test the checkout", state: .working, since: start.timeIntervalSince1970 * 1000, step: .init(done: 5, of: 13, unit: "step"))
        let glance = Glance(hostId: "", hostName: "", at: opened.timeIntervalSince1970 * 1000, threads: [thread], working: 1, needs: 0)
        return LiveCardView(card: LiveCard(hostId: "", glance: glance, stale: false, look: look, lockScreen: true), acts: false)
            .background(Theme.elevated, in: CardShape())
            .opacity(prefs.on ? 1 : Theme.dimmedOpacity)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Preview")
    }

    private var off: some View {
        Card {
            VStack(alignment: .leading, spacing: Theme.Space.s1) {
                Text("iOS has Live Activities off").font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                Text("Turn them on for Aftermath in iOS Settings.").font(Theme.Typeface.md).foregroundStyle(Theme.textSecondary)
                PrimaryButton("Open iOS Settings", fullWidth: true, size: .small) {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                .accessibilityIdentifier("live-open-ios")
                .padding(.top, Theme.Space.s2)
            }
        }
    }

    private func row(_ title: String, _ line: String? = nil, icon: IconName, isOn: Binding<Bool>, id: String) -> some View {
        LiveSwitch(title: title, line: line, icon: icon, isOn: isOn)
            .accessibilityIdentifier("live-\(id)")
    }
}

private struct LiveSwitch: View {
    let title: String
    let line: String?
    let icon: IconName
    @Binding var isOn: Bool
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Toggle(isOn: $isOn) {
            HStack(spacing: Theme.Space.s3) {
                Icon(icon).foregroundStyle(isEnabled ? Theme.textSecondary : Theme.textDisabled)
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).font(Theme.Typeface.body.weight(.semibold)).foregroundStyle(isEnabled ? Theme.text : Theme.textDisabled)
                    if let line { Text(line).font(Theme.Typeface.base).foregroundStyle(isEnabled ? Theme.textTertiary : Theme.textDisabled) }
                }
            }
        }
        .accessibilityLabel(title)
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s2)
        .frame(minHeight: Theme.Size.row)
    }
}
