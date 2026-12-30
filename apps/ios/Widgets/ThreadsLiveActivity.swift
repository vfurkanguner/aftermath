import ActivityKit
import AftermathDesign
import AftermathKit
import SwiftUI
import WidgetKit

struct ThreadsLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ThreadsAttributes.self) { context in
            let card = Self.card(context, lockScreen: true)
            LiveCardView(card: card)
                .activityBackgroundTint(Theme.elevated)
                .activitySystemActionForegroundColor(Theme.text)
                .widgetURL(Self.link(card))
        } dynamicIsland: { context in
            let card = Self.card(context, lockScreen: false)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    if !card.isList { AppTile() }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if !card.isList { LiveTrailing(card: card).frame(maxHeight: .infinity) }
                }
                DynamicIslandExpandedRegion(.center) {
                    if !card.isList { LiveWords(card: card).frame(maxWidth: .infinity, alignment: .leading) }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: Theme.Space.s2) {
                        if case let .list(threads, _) = card.body {
                            LiveListHeader(card: card)
                            LiveRows(threads: threads, offline: card.offline, at: card.at)
                        } else {
                            LiveBar(card: card)
                            if !card.offline { LiveButtons(card: card) }
                        }
                    }
                    .dynamicTypeSize(...DynamicTypeSize.large)
                }
            } compactLeading: {
                if card.needs > 0 { hand } else { mark }
            } compactTrailing: {
                if card.needs > 0 {
                    Text(card.needs, format: .number).font(Theme.Typeface.md.weight(.bold)).foregroundStyle(Theme.state(.needsYou))
                } else if card.offline {
                    Icon(.offline, size: .sm, label: card.line).foregroundStyle(Theme.textSecondary)
                } else if let clock = card.clock {
                    Clock(since: clock).font(Theme.Typeface.md).foregroundStyle(Theme.state(.working))
                } else if case let .one(thread) = card.body {
                    GlanceMark(state: thread.state)
                }
            } minimal: {
                if card.needs > 0 { hand } else { mark }
            }
            .widgetURL(Self.link(card))
            .keylineTint(card.needs > 0 ? Theme.state(.needsYou) : Theme.state(.working))
        }
    }

    private var hand: some View {
        Icon(.ask, size: .sm, weight: .fill, label: "Needs you").foregroundStyle(Theme.state(.needsYou))
    }

    private var mark: some View {
        AftermathMark().frame(width: Theme.Size.state, height: Theme.Size.state)
    }

    /// Opens the sealed content, and leaves it for the widgets, which hear of it no other way.
    private static func card(_ context: ActivityViewContext<ThreadsAttributes>, lockScreen: Bool) -> LiveCard {
        let hostId = context.attributes.hostId
        let glance = Shelf.hosts.hosts().first { $0.hostId == hostId }.flatMap { host in
            Shelf.hosts.pushKey(hostId: hostId).flatMap { PushEnvelope.glance(context.state.e, key: $0, deviceId: host.deviceId) }
        }
        let own = glance?.hostId == hostId ? glance : nil
        if let own, Shelf.glances.save(own) { WidgetCenter.shared.reloadAllTimelines() }
        return LiveCard(hostId: hostId, glance: own, stale: context.isStale, look: Shelf.glances.look, lockScreen: lockScreen)
    }

    /// A tap beside the buttons: the one thread it is about, else just the app.
    private static func link(_ card: LiveCard) -> URL? {
        guard case let .one(thread) = card.body else { return nil }
        return AppLink.thread(hostId: card.hostId, threadId: thread.id, review: false).url
    }
}

private extension LiveCard {
    var isList: Bool {
        if case .list = body { return true }
        return false
    }
}
