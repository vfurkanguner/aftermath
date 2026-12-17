import AftermathKit
import Foundation
import Observation
import UIKit

/// "Add a Mac" (spec §5.3): scan or open the link, reach the code, compare, wait for the owner.
@MainActor
@Observable
final class PairFlow: Identifiable {
    enum Phase: Equatable {
        case scan
        case connecting
        case code(String)
        case waitingForApproval(String)
        case done
        case failed(String)
    }

    let id = UUID()
    private(set) var link: PairLink?
    private(set) var phase: Phase = .scan
    private let key: any DeviceKey
    private let transport: HostTransport
    private weak var owner: AppModel?
    @ObservationIgnored private var session: PairingSession?

    init(link: PairLink?, key: any DeviceKey, transport: HostTransport, owner: AppModel) {
        self.link = link
        self.key = key
        self.transport = transport
        self.owner = owner
    }

    var hostName: String { link?.hostName ?? "your Mac" }

    #if DEBUG
    /// The UI tests' design snapshots: this flow shown on `phase`, without pairing anything.
    func showForSnapshot(_ phase: Phase) { self.phase = phase }
    #endif

    /// A scanned or opened link's text.
    func use(_ text: String) {
        guard phase == .scan || isFailed else { return }
        guard let parsed = PairLink(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            phase = .failed("That isn't an Aftermath pairing code. On the Mac: Settings → Remote access → Pair a phone.")
            return
        }
        link = parsed
        phase = .connecting
        let session = PairingSession(link: parsed, deviceKey: key, deviceName: UIDevice.current.name, appVersion: AppModel.appVersion, transport: transport)
        self.session = session
        Task {
            do {
                let code = try await session.reachCode()
                phase = .code(code)
            } catch {
                phase = .failed(Self.words(error, hostName: parsed.hostName))
            }
        }
    }

    func codesMatch() {
        guard case let .code(code) = phase, let session else { return }
        phase = .waitingForApproval(code)
        Task {
            do {
                let (host, paired) = try await session.confirm()
                owner?.paired(host, pushKey: paired.pushKey)
                phase = .done
            } catch {
                phase = .failed(Self.words(error, hostName: hostName))
            }
        }
    }

    func codesDontMatch() {
        guard let session else { return }
        Task { await session.reject() }
        phase = .failed("Pairing stopped: the codes didn't match. Try again from the Mac.")
    }

    func cancel() {
        if let session { Task { await session.cancel() } }
    }

    func retry() {
        link = nil
        session = nil
        phase = .scan
    }

    private var isFailed: Bool {
        if case .failed = phase { return true }
        return false
    }

    static func words(_ error: Error, hostName: String) -> String {
        switch error {
        case let e as HostError: return e.message
        case let PairingError.refused(reason):
            switch reason {
            case "denied": return "\(hostName) declined."
            case "mismatch": return "The codes didn't match."
            case "timeout", "closed": return "The pairing window on \(hostName) closed. Open it again."
            case "busy": return "\(hostName) is pairing another device. Try again in a moment."
            case "identity-changed": return "\(hostName)'s identity changed."
            default: return "\(hostName) refused: \(reason)"
            }
        case PairingError.hostKeyMismatch: return "Another computer answered instead of \(hostName)."
        case PairingError.closed: return "\(hostName) closed the connection."
        case PairingError.malformed: return "Unexpected answer from \(hostName)."
        default: return error.localizedDescription
        }
    }
}
