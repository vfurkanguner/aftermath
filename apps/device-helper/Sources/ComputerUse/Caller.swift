import Darwin
import Foundation
import Security

// Review round 4: this app holds Screen Recording and Accessibility, and the rules (grants, tiers,
// links, audit) live in the Aftermath server. So it works only for that server: anyone else who runs
// it (an agent's Bash, a card agent, a terminal) is refused before anything is done.
//
// - The launcher serves only when its parent is the Aftermath server: a validly signed process with
//   the server's code identifier (Electron's utility helper, `co.getaftermath.helper`), signed
//   by the same certificate as this app; an ad hoc build (no certificate) instead requires the server
//   to run from inside the same Aftermath.app; a workspace build (dev) accepts Electron's dev helper.
// - The worker (`--serve`) serves only when its parent is this very executable (same code hash):
//   the launcher, which checked its own caller. Nothing else can start a worker that serves.

/// The Aftermath server's code identifier (electron-builder names the utility helper `<appId>.helper`;
/// scripts/app-identity.mjs `APP_HELPER_ID`, checked by scripts/package.mjs).
let serverIdentifiers: Set<String> = ["co.getaftermath.helper"]
/// A workspace build's server: stock Electron's helper (dev only: this app is then not in an Aftermath.app).
let devServerIdentifiers: Set<String> = ["com.github.Electron.helper"]
/// scripts/app-identity.mjs `COMPUTER_USE_BUNDLE_ID` (checked by scripts/package.mjs).
let computerUseIdentifier = "co.getaftermath.computer-use"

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

// Review round 5: the parent check alone is not enough. The server also starts commands others
// control (an MCP server from a repo's `.mcp.json`, the login shell), and one that `exec`s this app
// keeps the server as its parent. So the launcher serves only a request the server hands over on
// fd 3: a socket the server opened for this very spawn (its peer is the parent), in a handshake bound
// to this process's pid. Anything else on fd 3 (nothing, a file, a pipe the server opened for
// something else) gets no REQUEST line, and the launcher refuses.

let handshakeFd: Int32 = 3
private let handshakePrefix = "AFTERMATH-COMPUTER-USE/1"
private let handshakeWaitMs: Int32 = 5_000
private let requestMax = 1 << 20

struct CallerRefusal: Error {
    let reason: String
}

/// The request the server handed over on fd 3, or why there is none.
func serverRequest() -> Result<Data, CallerRefusal> {
    var info = stat()
    guard fstat(handshakeFd, &info) == 0, (info.st_mode & S_IFMT) == S_IFSOCK else {
        return .failure(CallerRefusal(reason: "no handshake socket"))
    }
    var peer: pid_t = 0
    var length = socklen_t(MemoryLayout<pid_t>.size)
    guard getsockopt(handshakeFd, SOL_LOCAL, LOCAL_PEERPID, &peer, &length) == 0, peer == getppid() else {
        return .failure(CallerRefusal(reason: "the handshake socket is not the server's"))
    }
    let hello = "\(handshakePrefix) HELLO \(getpid())\n"
    guard hello.withCString({ write(handshakeFd, $0, strlen($0)) }) > 0 else {
        return .failure(CallerRefusal(reason: "the handshake failed"))
    }
    // One line back: `<prefix> REQUEST <this pid> <json>`. Read in chunks (16 KB) instead of 1 byte per poll/read.
    var line = Data()
    let deadline = Date().addingTimeInterval(Double(handshakeWaitMs) / 1000)
    var chunk = [UInt8](repeating: 0, count: 16_384)
    var done = false
    while !done {
        let left = Int32(max(0, deadline.timeIntervalSinceNow * 1000))
        var poller = pollfd(fd: handshakeFd, events: Int16(POLLIN), revents: 0)
        guard left > 0, poll(&poller, 1, left) > 0 else {
            return .failure(CallerRefusal(reason: "no request from the server"))
        }
        let n = read(handshakeFd, &chunk, chunk.count)
        guard n > 0 else {
            return .failure(CallerRefusal(reason: "no request from the server"))
        }
        if let nl = chunk[0..<n].firstIndex(of: 0x0A) {
            line.append(contentsOf: chunk[0..<nl])
            done = true
        } else {
            line.append(contentsOf: chunk[0..<n])
        }
        if line.count > requestMax { return .failure(CallerRefusal(reason: "the request is too large")) }
    }
    let head = Data("\(handshakePrefix) REQUEST \(getpid()) ".utf8)
    guard line.starts(with: head) else { return .failure(CallerRefusal(reason: "the server did not hand over a request")) }
    return .success(line.dropFirst(head.count))
}
