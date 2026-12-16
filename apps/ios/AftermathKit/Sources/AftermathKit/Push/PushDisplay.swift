import CryptoKit
import Foundation

/// Push wire strings shared with `packages/contracts/src/push.ts` (iPhone spec §6.3, §6.4).
public enum PushWire {
    public static let envelopeKey = "e"
    /// The auth Worker's silent push to a newly registered token: a one-time code the app posts back
    /// (`AccountService.verifyPush`) to prove this iPhone holds the token (AFT-552).
    public static let challengeKey = "aftermath-push-challenge"

    /// The code in a silent push from the Worker, if this is one.
    public static func challengeCode(_ userInfo: [AnyHashable: Any]) -> String? {
        guard let code = userInfo[challengeKey] as? String, !code.isEmpty, code.count <= 64,
              code.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { return nil }
        return code
    }
    public static let categoryApproval = "APPROVAL"
    public static let categoryTurn = "TURN"
    public static let actionApprove = "APPROVE"
    public static let actionDeny = "DENY"
    public static let rpcOncePath = "/rpc-once"
    public static let rpcOnceDigestParam = "b"
    /// `userInfo` keys the Notification Service Extension adds for the app (ids only, no text).
    public static let infoHostId = "aftermathHostId"
    public static let infoThreadId = "aftermathThreadId"
    public static let infoRequestId = "aftermathRequestId"
    public static let infoKind = "aftermathKind"
}

/// What a notification shows once the Notification Service Extension has opened it.
public struct PushDisplay: Equatable, Sendable {
    public var title: String
    public var body: String
    public var threadIdentifier: String
    public var category: String
    /// Ids for the app (the action handler and a tap), never any text.
    public var userInfo: [String: String]
    /// The envelope opened; false: the fallback text.
    public var opened: Bool
}

/// The Notification Service Extension's whole decision (spec §6.3): find the paired host whose
/// push key opens `e`, and show the sealed title and body; on any failure, "New activity on
/// <host or 'your Mac'>", never the placeholder Apple saw.
public enum PushRewrite {
    public static let fallbackTitle = "Aftermath"
    public static let answered = "Answered"

    public static func fallbackBody(hosts: [PairedHost]) -> String {
        "New activity on \(hosts.count == 1 ? hosts[0].hostName : "your Mac")"
    }

    public static func display(userInfo: [AnyHashable: Any], hosts: [PairedHost], pushKey: (String) -> SymmetricKey?) -> PushDisplay {
        let aps = userInfo["aps"] as? [String: Any]
        let fallback = PushDisplay(
            title: fallbackTitle,
            body: fallbackBody(hosts: hosts),
            threadIdentifier: aps?["thread-id"] as? String ?? "",
            // No buttons on a prompt the phone could not read: tapping opens the app instead.
            category: PushWire.categoryTurn,
            userInfo: [:],
            opened: false
        )
        guard let sealed = userInfo[PushWire.envelopeKey] as? String else { return fallback }
        for host in hosts {
            guard let key = pushKey(host.hostId),
                  let message = try? PushEnvelope.open(sealed, key: key, deviceId: host.deviceId),
                  message.hostId == host.hostId
            else { continue }
            return display(message, host: host)
        }
        return fallback
    }

    static func display(_ m: PushMessage, host: PairedHost) -> PushDisplay {
        var info = [PushWire.infoHostId: host.hostId, PushWire.infoKind: m.kind]
        if let t = m.threadId { info[PushWire.infoThreadId] = t }
        if let r = m.requestId { info[PushWire.infoRequestId] = r }
        // A question or a plan needs answers the buttons can't give (a bare approve would skip it).
        let actionable = m.kind == "approval" && m.asks == nil && m.threadId != nil && m.requestId != nil
        return PushDisplay(
            title: m.title,
            body: m.kind == "approval-resolved" ? answered : m.body,
            threadIdentifier: m.threadId.map { "\(host.hostId):\($0)" } ?? host.hostId,
            category: actionable ? PushWire.categoryApproval : PushWire.categoryTurn,
            userInfo: info,
            opened: true
        )
    }
}
