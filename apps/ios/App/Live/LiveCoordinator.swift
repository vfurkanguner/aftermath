import ActivityKit
import AftermathKit
import Foundation
import UIKit
import WidgetKit

/// The Live Activities on this iPhone, one for each computer. The computer starts and changes them by
/// push; this hands it the tokens to do so, and keeps the widgets up to date while the app is open.
/// Everything it needs is in the Keychain, so it also works when iOS wakes the app in the background.
@MainActor
final class LiveCoordinator {
    static let shared = LiveCoordinator()

    private let glances = GlanceStore(store: SharedKeychain.store())
    private var startToken: String?
    /// The activity each computer changes, and its token.
    private var shown: [String: (activity: String, token: String)] = [:]
    private var followed: Set<String> = []

    /// As the app launches, also in the background: a started activity's token comes only then.
    func install() {
        LockIntent.run = { hostId, threadId, act in
            await PushCoordinator.act(hostId: hostId, threadId: threadId, call: act.call(threadId: threadId))
        }
        // A computer starts them, which iOS allows from 17.2 on.
        guard #available(iOS 17.2, *) else { return }
        for activity in Activity<ThreadsAttributes>.activities { follow(activity) }
        Task {
            for await activity in Activity<ThreadsAttributes>.activityUpdates { follow(activity, new: true) }
        }
        Task {
            for await data in Activity<ThreadsAttributes>.pushToStartTokenUpdates {
                let token = Self.hex(data)
                guard token != startToken else { continue }
                startToken = token
                for host in HostStore(store: SharedKeychain.store()).hosts() { tell(.liveStart(token: token), host.hostId) }
            }
        }
    }

    private func follow(_ activity: Activity<ThreadsAttributes>, new: Bool = false) {
        guard followed.insert(activity.id).inserted else { return }
        let hostId = activity.attributes.hostId
        // One for each computer: the one before gives way, with what ended in it.
        if new {
            for other in Activity<ThreadsAttributes>.activities where other.id != activity.id && other.attributes.hostId == hostId { Self.end(other) }
        }
        Task {
            for await data in activity.pushTokenUpdates {
                let token = Self.hex(data)
                shown[hostId] = (activity.id, token)
                tell(.live(token: token), hostId)
            }
        }
        Task {
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                // Its place may be another's by now.
                if shown[hostId]?.activity == activity.id {
                    shown[hostId] = nil
                    tell(.live(token: nil), hostId)
                }
                if state == .dismissed { break }
            }
        }
    }

    private func tell(_ call: RpcOnce.Call, _ hostId: String) {
        let app = UIApplication.shared
        var id = UIBackgroundTaskIdentifier.invalid
        func end() {
            guard id != .invalid else { return }
            app.endBackgroundTask(id)
            id = .invalid
        }
        id = app.beginBackgroundTask { MainActor.assumeIsolated { end() } }
        Task {
            // Not reached: it hears the same once the app connects (`registration`).
            _ = await PushCoordinator.send(call, hostId: hostId)
            end()
        }
    }

    /// `SetLiveActivity` as a computer should have it now.
    func registration(hostId: String) -> JSONValue {
        var payload: [String: JSONValue] = ["prefs": glances.prefs.json, "token": shown[hostId].map { .string($0.token) } ?? .null]
        if let startToken { payload["startToken"] = .string(startToken) }
        return .object(payload)
    }

    /// Computers no longer paired take their activities and widgets along.
    func tidy(paired: [String]) {
        for activity in Activity<ThreadsAttributes>.activities where !paired.contains(activity.attributes.hostId) { Self.end(activity) }
        WidgetCenter.shared.reloadAllTimelines()
    }

    func heard(_ glance: Glance?) {
        if let glance, glances.save(glance) { WidgetCenter.shared.reloadAllTimelines() }
    }

    /// The New thread widget starts where the last one did.
    func started(on host: HostModel, projectId: String?) {
        glances.newThread = NewThreadPlace(hostId: host.id, projectId: projectId, name: host.project(for: projectId)?.name ?? "No project")
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: settings

    var prefs: LivePrefs {
        get { glances.prefs }
        set {
            glances.prefs = newValue
            guard !newValue.on else { return }
            for activity in Activity<ThreadsAttributes>.activities { Self.end(activity) }
        }
    }

    /// What is on the lock screen now takes it with its next change.
    var look: LockLook {
        get { glances.look }
        set {
            glances.look = newValue
            WidgetCenter.shared.reloadAllTimelines()
            for activity in Activity<ThreadsAttributes>.activities {
                let content = activity.content
                Task { await activity.update(content) }
            }
        }
    }

    private static func end(_ activity: Activity<ThreadsAttributes>) {
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
    }

    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
}
