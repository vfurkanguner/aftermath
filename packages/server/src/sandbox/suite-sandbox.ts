import { realpathSync, statSync } from "node:fs";
import type { SandboxPolicy } from "@aftermath/contracts";

/*
 * Cloud 1: how a sandboxed card thread's suite (and the merge queue's checks) is confined, per
 * platform. macOS keeps its seatbelt profile (`seatbeltProfile` in `kanban/test-run.ts`, ruling
 * K-R13); Linux runs the same policy under bubblewrap:
 *
 * - the whole file system read-only (`--ro-bind / /`), a fresh `/dev` and `/proc`, and `/run`
 *   emptied (the session bus and other daemons' sockets live there);
 * - `allowWrite` bound writable, then `denyWrite` bound read-only over it (a later mount wins on
 *   its subtree, as the later rule wins in SBPL);
 * - `denyRead`: a directory is covered by an empty tmpfs, a file by `/dev/null`; then `allowRead`
 *   re-opened inside it from the host (writable only where `allowWrite` says so), and the
 *   `denyWrite` entries inside a re-opened path bound read-only again;
 * - its own PID, IPC and UTS namespaces; the network stays (ports, the app under test), as on macOS,
 *   but for a background job while the project's allowed hosts are on (`localOnly`): that one gets a
 *   network of its own with loopback alone, as nothing here filters by host;
 * - DNS keeps working on a host whose `/etc/resolv.conf` points into `/run` (systemd-resolved's
 *   stub on Ubuntu and Debian): that one file is bound back, read-only, after `/run` is emptied.
 *
 * Where it is weaker than seatbelt (the VM or container is the boundary there,
 * `infra/cloud-host/README.md`): unix sockets are not refused (seatbelt denies connecting to them;
 * here a socket in `/tmp` or the home folder, or an abstract one, can be reached), and an
 * `allowWrite` path inside a `denyRead` folder that `allowRead` does not re-open is hidden by that
 * folder's tmpfs (writes there succeed but are thrown away, where seatbelt writes them to disk).
 *
 * bubblewrap needs unprivileged user namespaces (or a setuid `bwrap`); in a container that means
 * a seccomp profile that allows them (`infra/cloud-host/README.md`). A missing or refused `bwrap`
 * makes the suite fail to start: the run ends with an error, never unsandboxed.
 */

export const BWRAP = "/usr/bin/bwrap";

export type SuiteSandbox =
  | { readonly kind: "seatbelt"; readonly profile: string }
  | { readonly kind: "bwrap"; readonly args: ReadonlyArray<string> };

const SEP = "/";

/** Whether `child` is `parent` or inside it (both absolute, no trailing slash but the root). */
export const atOrUnder = (child: string, parent: string): boolean =>
  child === parent || parent === SEP || child.startsWith(`${parent}${SEP}`);

type Kind = "dir" | "file" | "missing";
const kindOfPath = (path: string): Kind => {
  try {
    return statSync(path).isDirectory() ? "dir" : "file";
  } catch {
    return "missing";
  }
};

const RESOLV_CONF = "/etc/resolv.conf";
const RUN_DIR = "/run";
const realPathOf = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/** Dedupe, order kept. */
const unique = (paths: ReadonlyArray<string>): string[] => [...new Set(paths)];

/**
 * The bubblewrap arguments for `policy` (before the command). `kindOf` says whether a path is a
 * directory, a file or missing (the real file system by default; tests pass their own).
 * `localOnly`: no network but its own loopback.
 */
export const bwrapArgs = (
  policy: SandboxPolicy,
  kindOf: (path: string) => Kind = kindOfPath,
  realOf: (path: string) => string | undefined = realPathOf,
  localOnly = false,
): string[] => {
  const writable = (path: string) =>
    policy.allowWrite.some((w) => atOrUnder(path, w)) && !policy.denyWrite.some((d) => atOrUnder(path, d));
  const args: string[] = [
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    ...(localOnly ? ["--unshare-net"] : []),
    "--ro-bind",
    SEP,
    SEP,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/run",
  ];
  const resolver = realOf(RESOLV_CONF);
  if (resolver !== undefined && resolver !== RESOLV_CONF && atOrUnder(resolver, RUN_DIR)) args.push("--ro-bind-try", resolver, resolver);
  // `-try`: a policy entry that does not exist (a cache dir never made) is skipped, not an error.
  for (const path of unique(policy.allowWrite)) args.push("--bind-try", path, path);
  for (const path of unique(policy.denyWrite)) args.push("--ro-bind-try", path, path);
  for (const path of unique(policy.denyRead)) {
    const kind = kindOf(path);
    if (kind === "dir") args.push("--tmpfs", path);
    // A file is shadowed by `/dev/null`; a missing one cannot be read anyway (and cannot be made:
    // its parent is read-only unless writable, in which case it is not a credential location).
    else if (kind === "file") args.push("--ro-bind", "/dev/null", path);
  }
  const reopened = unique(policy.allowRead).filter((path) => policy.denyRead.some((d) => atOrUnder(path, d)));
  for (const path of reopened) args.push(writable(path) ? "--bind-try" : "--ro-bind-try", path, path);
  // A write root inside a re-opened path was hidden by the denial, then covered by the re-open
  // (read-only when the re-opened path is not itself writable): bind it writable again on top.
  for (const path of unique(policy.allowWrite)) {
    if (writable(path) && reopened.some((r) => atOrUnder(path, r) && path !== r)) args.push("--bind-try", path, path);
  }
  for (const path of unique(policy.denyWrite)) {
    if (reopened.some((r) => atOrUnder(path, r) && path !== r)) args.push("--ro-bind-try", path, path);
  }
  return args;
};

/**
 * Whether bubblewrap can make its namespaces here (Linux): a container whose seccomp or AppArmor
 * profile refuses unprivileged user namespaces cannot run a sandboxed suite (or the agent's
 * sandboxed Bash). Checked once at a headless boot, for the log; runs fail closed either way.
 */
export const bwrapWorks = (spawn: (file: string, args: ReadonlyArray<string>) => { readonly status: number | null }): boolean =>
  spawn(BWRAP, ["--ro-bind", SEP, SEP, "--unshare-pid", "--", "/bin/true"]).status === 0;

/** The browsers a sandboxed suite may name in its `e2e doctor` report, per platform. */
export const sandboxBrowsersFor = (platform: NodeJS.Platform): ReadonlyArray<string> =>
  // macOS: only WebKit runs inside seatbelt without turning its own sandbox off (ruling K-R13,
  // security review I1). Linux: bubblewrap's namespaces confine every process the suite starts,
  // the browser included, whether or not Chromium's own sandbox is on.
  platform === "linux" ? ["chromium", "webkit"] : ["webkit"];

/**
 * The `[file, argv]` that runs `shell shellArgv` inside `sandbox` (or unconfined when there is none).
 */
export const sandboxedArgv = (
  sandbox: SuiteSandbox | undefined,
  shell: string,
  shellArgv: ReadonlyArray<string>,
): readonly [string, string[]] => {
  if (sandbox === undefined) return [shell, [...shellArgv]];
  if (sandbox.kind === "seatbelt") return ["/usr/bin/sandbox-exec", ["-p", sandbox.profile, shell, ...shellArgv]];
  return [BWRAP, [...sandbox.args, "--", shell, ...shellArgv]];
};
