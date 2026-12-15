import Darwin
import Foundation

// aftermath-computer-use: the executable of "Aftermath Computer Use.app" (bundle id
// co.getaftermath.computer-use), the only identity that ever holds Screen Recording and
// Accessibility for computer use (owner decision 2026-12-12).
//
// macOS (TCC) charges a process's permissions to its *responsible* app: anything Aftermath starts
// (the server, agent CLIs, their Bash, card agents) runs as Aftermath. So Aftermath itself never
// asks for or holds these permissions, and this app takes them on its own account:
//
//   aftermath-computer-use           launcher: spawns `aftermath-computer-use --serve` with its
//                                    responsibility disclaimed (the child is responsible for itself,
//                                    so TCC checks THIS bundle), passes stdin/stdout through, and
//                                    exits with the child's status.
//   aftermath-computer-use --serve   one JSON request on stdin, one JSON answer (Computer.swift); it
//                                    refuses to act unless it is its own responsible process.
//
// Both refuse with {"ok":false,"error":"identity"} rather than ever acting on Aftermath's account,
// and with {"ok":false,"error":"caller"} when anyone but the Aftermath server (or, for the worker,
// this app's own launcher) started them (Caller.swift).

private typealias DisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
private typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t

private func symbol<T>(_ name: String, as _: T.Type) -> T? {
    guard let handle = dlopen(nil, RTLD_NOW), let found = dlsym(handle, name) else { return nil }
    return unsafeBitCast(found, to: T.self)
}

private func refuseIdentity(_ detail: String) -> Never {
    print("{\"ok\":false,\"error\":\"identity\",\"detail\":\"\(detail)\"}")
    exit(0)
}

/// Started by anyone but the Aftermath server (Caller.swift): nothing is read or done.
private func refuseCaller(_ detail: String) -> Never {
    print("{\"ok\":false,\"error\":\"caller\",\"detail\":\"\(detail)\"}")
    exit(0)
}

/// True when this process is its own responsible process (its permissions are this bundle's).
func isOwnResponsibleProcess() -> Bool {
    guard let responsible = symbol("responsibility_get_pid_responsible_for_pid", as: ResponsibleFn.self) else { return false }
    return responsible(getpid()) == getpid()
}

private func launch() -> Never {
    // Review round 4: only the Aftermath server may use this app's permissions (its signature)...
    if let refusal = launcherCallerRefusal() { refuseCaller(refusal) }
    // ...round 5: and only a request it handed over on its own handshake socket (Caller.swift).
    let request: Data
    switch serverRequest() {
    case .success(let data): request = data
    case .failure(let refusal): refuseCaller(refusal.reason)
    }
    guard let disclaim = symbol("responsibility_spawnattrs_setdisclaim", as: DisclaimFn.self) else {
        refuseIdentity("this macOS cannot start the helper on its own account")
    }
    let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    guard disclaim(&attr, 1) == 0 else { refuseIdentity("could not disclaim responsibility") }
    // The child keeps this process group: the server's Stop kills the whole group at once.
    var argv: [UnsafeMutablePointer<CChar>?] = [strdup(path), strdup("--serve"), nil]
    defer { for arg in argv { free(arg) } }
    // The worker reads the request from a pipe only this launcher writes; it never sees fd 3.
    var fds: [Int32] = [0, 0]
    guard pipe(&fds) == 0 else { refuseIdentity("could not start") }
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    posix_spawn_file_actions_adddup2(&actions, fds[0], 0)
    posix_spawn_file_actions_addclose(&actions, fds[0])
    posix_spawn_file_actions_addclose(&actions, fds[1])
    posix_spawn_file_actions_addclose(&actions, handshakeFd)
    var pid: pid_t = 0
    guard posix_spawn(&pid, path, &actions, &attr, &argv, environ) == 0 else { refuseIdentity("could not start") }
    close(fds[0])
    request.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            let n = write(fds[1], raw.baseAddress!.advanced(by: offset), raw.count - offset)
            if n <= 0 { break }
            offset += n
        }
    }
    close(fds[1])
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    // WIFEXITED / WEXITSTATUS (macros Swift does not import).
    exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
}

if CommandLine.arguments.dropFirst().first == "--serve" {
    // Never act on another app's account (Aftermath's), even if started some other way.
    guard isOwnResponsibleProcess() else { refuseIdentity("not its own responsible process") }
    // Only this app's own launcher (which checked its caller) may start a worker that serves.
    if let refusal = workerCallerRefusal() { refuseCaller(refusal) }
    runComputer()
}
launch()
