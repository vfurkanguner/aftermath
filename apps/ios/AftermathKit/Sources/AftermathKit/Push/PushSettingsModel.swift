import Foundation
import Observation

/// Settings' "Notifications" group for one host (spec §7.3): the switches as last read with
/// `GetPushPrefs`, each flip saved with `SetPushPrefs`.
///
/// - A flip shows at once; a refusal puts the old switch back, but only while the screen still
///   shows that flip (a later flip or read wins).
/// - A read while a save is on its way never overwrites the flip: it is skipped and done again once
///   the last save has answered (a read answered before the save is applied would show the old one).
/// - A read that fails keeps the switches already shown and says why in the footer; with nothing
///   shown yet it is the group's failure text. Either way the error of an earlier save goes.
/// - While the host is still connecting nothing is read: the group stays at Loading… (or keeps
///   its switches) instead of flashing "Not connected." for a host about to connect.
@MainActor
@Observable
public final class PushSettingsModel {
    public private(set) var state: PushSettingsState = .loading
    /// The footer's red line: a save the host refused, or a reload that failed under shown switches.
    public private(set) var error: String?

    @ObservationIgnored private let read: @MainActor () async throws -> PushSettingsState
    @ObservationIgnored private let save: @MainActor (PushPrefs) async throws -> Void
    @ObservationIgnored private var saving = 0
    @ObservationIgnored private var edits = 0
    @ObservationIgnored private var reloadAfterSave = false

    public init(read: @escaping @MainActor () async throws -> PushSettingsState, save: @escaping @MainActor (PushPrefs) async throws -> Void) {
        self.read = read
        self.save = save
    }

    public func load(connecting: Bool = false) async {
        if connecting {
            if case .failed = state { state = .loading }
            return
        }
        guard saving == 0 else {
            reloadAfterSave = true
            return
        }
        let editsAtStart = edits
        do {
            let next = try await read()
            // A flip made while the read was out: the answer may predate it, so read again.
            guard editsAtStart == edits else { return await readAgain() }
            state = next
            error = nil
        } catch {
            guard editsAtStart == edits else { return await readAgain() }
            let why = Self.words(error)
            if case .switches = state {
                self.error = "Couldn't refresh: " + why
            } else {
                state = .failed(why)
                self.error = nil
            }
        }
    }

    private func readAgain() async {
        if saving > 0 { reloadAfterSave = true } else { await load() }
    }

    /// Flips one switch at once and saves it; a refusal puts the old one back.
    public func setPush(_ prefs: PushPrefs) async {
        guard case let .switches(old, denied) = state, old != prefs else { return }
        state = .switches(prefs, phoneDenied: denied)
        saving += 1
        edits += 1
        do {
            try await save(prefs)
            error = nil
        } catch {
            if case .switches(prefs, _) = state { state = .switches(old, phoneDenied: denied) }
            self.error = "Couldn't save: " + Self.words(error)
        }
        saving -= 1
        if saving == 0, reloadAfterSave {
            reloadAfterSave = false
            await load()
        }
    }

    public static func words(_ error: Error) -> String {
        if case RpcFailure.disconnected = error { return "Not connected." }
        return (error as? RpcFailure)?.message ?? error.localizedDescription
    }
}
