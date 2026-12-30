import AftermathKit
import UserNotifications
import WidgetKit

/// The Notification Service Extension (iPhone spec §6.3): Apple delivers "Aftermath / New activity"
/// with the real text sealed in `e`; this opens it with the push key of the paired host it was
/// sealed for (the Keychain group shared with the app) and rewrites the title, body, thread and
/// category. On any failure — and if iOS runs out of time — it shows "New activity on <host or
/// 'your Mac'>". iOS's own "Show Previews" setting decides what the lock screen shows.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallback: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        let items = SharedKeychain.store()
        let store = HostStore(store: items)
        let hosts = store.hosts()
        let safe = content.mutableCopy() as! UNMutableNotificationContent
        safe.title = PushRewrite.fallbackTitle
        safe.body = PushRewrite.fallbackBody(hosts: hosts)
        safe.categoryIdentifier = PushWire.categoryTurn
        fallback = safe

        let shown = PushRewrite.display(userInfo: request.content.userInfo, hosts: hosts, pushKey: { store.pushKey(hostId: $0) })
        content.title = shown.title
        content.body = shown.body
        content.threadIdentifier = shown.threadIdentifier
        content.categoryIdentifier = shown.category
        var info = request.content.userInfo
        info.removeValue(forKey: PushWire.envelopeKey)
        for (k, v) in shown.userInfo { info[k] = v }
        content.userInfo = info
        // What runs now came along for the widgets.
        if let glance = PushRewrite.glance(userInfo: request.content.userInfo, hosts: hosts, pushKey: { store.pushKey(hostId: $0) }), GlanceStore(store: items).save(glance) {
            WidgetCenter.shared.reloadAllTimelines()
        }
        deliver(content)
    }

    override func serviceExtensionTimeWillExpire() {
        if let fallback { deliver(fallback) }
    }

    private func deliver(_ content: UNNotificationContent) {
        guard let handler = contentHandler else { return }
        contentHandler = nil
        handler(content)
    }
}
