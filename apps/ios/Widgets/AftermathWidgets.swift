import AftermathKit
import SwiftUI
import WidgetKit

/// The lock screen's Live Activity and the widgets. They draw what this iPhone was last told (the
/// Keychain group shared with the app); nothing here talks to a computer.
@main
struct AftermathWidgets: WidgetBundle {
    var body: some Widget {
        ThreadsWidget()
        NewThreadWidget()
        ThreadsLiveActivity()
    }
}

/// What the extension reads.
enum Shelf {
    static let store = SharedKeychain.store()
    static let hosts = HostStore(store: store)
    static let glances = GlanceStore(store: store)
}
