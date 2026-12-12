import Darwin
import Foundation
import Security

// Review round 4: this app holds Screen Recording and Accessibility, and the rules (grants, tiers,
// links, audit) live in the Aftermath server. So it works only for that server: anyone else who runs
// it (an agent's Bash, a card agent, a terminal) is refused before anything is done.
//
// - The launcher serves only when its parent is the Aftermath server: a validly signed process with
//   the server's code identifier (Electron's utility helper, `local.aftermath.desktop.helper`), signed
//   by the same certificate as this app; an ad hoc build (no certificate) instead requires the server
//   to run from inside the same Aftermath.app; a workspace build (dev) accepts Electron's dev helper.
// - The worker (`--serve`) serves only when its parent is this very executable (same code hash):
//   the launcher, which checked its own caller. Nothing else can start a worker that serves.

/// The Aftermath server's code identifier (electron-builder names the utility helper `<appId>.helper`).
let serverIdentifiers: Set<String> = ["local.aftermath.desktop.helper"]
/// A workspace build's server: stock Electron's helper (dev only: this app is then not in an Aftermath.app).
let devServerIdentifiers: Set<String> = ["com.github.Electron.helper"]
let computerUseIdentifier = "local.aftermath.computer-use"

struct Signer {
    let identifier: String?
    /// The code directory hash.
    let unique: Data?
    /// The leaf certificate (DER); nil for an ad hoc signature.
    let leaf: Data?
    let path: String?
}

/// The running code's signer, or nil when its signature is not valid.
private func signer(of code: SecCode) -> Signer? {
    guard SecCodeCheckValidity(code, SecCSFlags(), nil) == errSecSuccess else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode) == errSecSuccess, let found = staticCode else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(found, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let dict = info as? [String: Any] else { return nil }
    let certificates = dict[kSecCodeInfoCertificates as String] as? [SecCertificate]
    var url: CFURL?
    _ = SecCodeCopyPath(found, SecCSFlags(), &url)
    return Signer(
        identifier: dict[kSecCodeInfoIdentifier as String] as? String,
        unique: dict[kSecCodeInfoUnique as String] as? Data,
        leaf: certificates?.first.map { SecCertificateCopyData($0) as Data },
        path: (url as URL?)?.path
    )
}

func signerOf(pid: pid_t) -> Signer? {
    var code: SecCode?
    let attributes = [kSecGuestAttributePid: NSNumber(value: pid)] as CFDictionary
    guard SecCodeCopyGuestWithAttributes(nil, attributes, SecCSFlags(), &code) == errSecSuccess, let found = code else { return nil }
    return signer(of: found)
}

func selfSigner() -> Signer? {
    var code: SecCode?
    guard SecCodeCopySelf(SecCSFlags(), &code) == errSecSuccess, let found = code else { return nil }
    return signer(of: found)
}

/// The Aftermath.app this app ships in (".../Aftermath.app/Contents/"), or nil for a workspace build.
func enclosingAppContents(of path: String) -> String? {
    guard let range = path.range(of: "/Contents/Resources/", options: .backwards) else { return nil }
    return String(path[..<range.lowerBound]) + "/Contents/"
}

/// Why the launcher's caller is refused, or nil when it is the Aftermath server.
func launcherCallerRefusal() -> String? {
    let parentPid = getppid()
    guard parentPid > 1 else { return "no caller" }
    guard let me = selfSigner() else { return "this app's own signature is not valid" }
    guard let parent = signerOf(pid: parentPid), let id = parent.identifier else { return "the caller is not validly signed" }
    if let myLeaf = me.leaf {
        guard serverIdentifiers.contains(id), parent.leaf == myLeaf else { return "the caller is not the Aftermath server" }
        return nil
    }
    if let contents = me.path.flatMap(enclosingAppContents) {
        guard serverIdentifiers.contains(id), parent.path?.hasPrefix(contents) == true else { return "the caller is not this Aftermath's server" }
        return nil
    }
    guard serverIdentifiers.contains(id) || devServerIdentifiers.contains(id) else { return "the caller is not the Aftermath server" }
    return nil
}

/// Why the worker's caller is refused, or nil when it is this app's own launcher.
func workerCallerRefusal() -> String? {
    let parentPid = getppid()
    guard parentPid > 1 else { return "no caller" }
    guard let me = selfSigner(), let myHash = me.unique, me.identifier == computerUseIdentifier else {
        return "this app's own signature is not valid"
    }
    guard let parent = signerOf(pid: parentPid), parent.unique == myHash else { return "the caller is not this app's launcher" }
    return nil
}
