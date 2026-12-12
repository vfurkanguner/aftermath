import Darwin
import Foundation

// aftermath-computer-use: the executable of "Aftermath Computer Use.app" (bundle id
// local.aftermath.computer-use), the only identity that ever holds Screen Recording and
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
    // Review round 4: only the Aftermath server may use this app's permissions.
    if let refusal = launcherCallerRefusal() { refuseCaller(refusal) }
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
    var pid: pid_t = 0
    guard posix_spawn(&pid, path, nil, &attr, &argv, environ) == 0 else { refuseIdentity("could not start") }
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
