import AftermathDesign
import AftermathKit
import SwiftUI
import WidgetKit

/// A new thread where the last one was started.
struct NewThreadWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "NewThread", provider: PlaceProvider()) { entry in
            NewThreadView(place: entry.place)
        }
        .configurationDisplayName("New thread")
        .description("Starts one in the project you used last.")
        .supportedFamilies([.systemSmall])
    }
}

struct PlaceEntry: TimelineEntry {
    let date: Date
    let place: NewThreadPlace?
}

struct PlaceProvider: TimelineProvider {
    func placeholder(in _: Context) -> PlaceEntry { PlaceEntry(date: .now, place: nil) }
    func getSnapshot(in _: Context, completion: @escaping (PlaceEntry) -> Void) { completion(entry()) }
    func getTimeline(in _: Context, completion: @escaping (Timeline<PlaceEntry>) -> Void) {
        completion(Timeline(entries: [entry()], policy: .never))
    }

    /// A Mac unpaired since is none to start on.
    private func entry() -> PlaceEntry {
        let place = Shelf.glances.newThread.flatMap { place in Shelf.hosts.hosts().contains { $0.hostId == place.hostId } ? place : nil }
        return PlaceEntry(date: .now, place: place)
    }
}

private struct NewThreadView: View {
    let place: NewThreadPlace?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
            Icon(.add)
                .foregroundStyle(Theme.text)
                .frame(width: Theme.Size.tile, height: Theme.Size.tile)
                .background(Circle().fill(Theme.pressed))
            Spacer(minLength: 0)
            Text("New thread").font(Theme.Typeface.md.weight(.bold)).foregroundStyle(Theme.text)
            if let place { Text(place.name).font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary) }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .containerBackground(Theme.elevated, for: .widget)
        .widgetURL(AppLink.newThread(hostId: place?.hostId, projectId: place?.projectId).url)
    }
}
