import ActivityKit
import AftermathKit
import Foundation

/// The Live Activity a computer keeps on this iPhone: one, showing its threads. The host starts and
/// changes it by push; its content is the glance sealed for this iPhone, so Apple reads nothing, and
/// the widget extension opens it as it draws. The type's name is part of the push (`LIVE_ATTRIBUTES_TYPE`).
struct ThreadsAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let e: String
    }

    let hostId: String
}
