import { spawn } from "node:child_process";
import type { SshConnectFailure } from "@aftermath/contracts";

/*
 * AFT-525: every SSH connection Aftermath makes is the system `ssh` binary, so the owner's config,
 * ssh-agent (1Password, Secretive…), ProxyJump bastions, ControlMaster multiplexing and known_hosts
 * apply exactly as in a terminal. Aftermath never reads a key and never types a password. The options
 * it adds on the command line (which win over the config) only make it safer and non-interactive:
 *
 * - `BatchMode=yes`: never prompt (a password or 2FA prompt fails, and is reported as `needs-input`);
 * - `StrictHostKeyChecking=yes`: an unknown or changed host key stops the connection, even when the
 *   config says `accept-new` or `no`; the owner accepts a key in a terminal, never Aftermath;
 * - `ForwardAgent=no`, `ForwardX11=no`: agents running there never get the owner's keys;
 * - `ConnectTimeout`, `ServerAliveInterval`/`CountMax`: a dead link is noticed within ~45 s;
 * - commands clear every configured forwarding (`ClearAllForwardings`); the tunnel instead asks for
 *   exactly one local forward and fails if it cannot have it (`ExitOnForwardFailure`).
 */

/** An alias is passed after `--`; still, it must look like a host name (no option, no shell). */
export const SAFE_ALIAS = /^[A-Za-z0-9_][A-Za-z0-9._@%+-]{0,254}$/;

export const SSH_BASE_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "ForwardAgent=no",
  "-o",
  "ForwardX11=no",
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
] as const;

export interface SshTarget {
  readonly alias: string;
  /** `-F <file>`: another config than ~/.ssh/config (tests). */
  readonly configFile?: string | undefined;
}

const configArgs = (t: SshTarget): string[] => (t.configFile === undefined ? [] : ["-F", t.configFile]);

/** `ssh … -- alias <command>`: runs one command there (no tty, no forwardings). */
export const sshExecArgs = (t: SshTarget, command: string): string[] => [
  ...configArgs(t),
  ...SSH_BASE_OPTIONS,
  "-o",
  "ClearAllForwardings=yes",
  "-T",
  "--",
  t.alias,
  command,
];

/**
 * `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote> -- alias`: the tunnel to the server's loopback port.
 * It has its own connection (`ControlMaster=no`, `ControlPath=none`): as a mux client of the owner's
 * ControlMaster the forward would live in the master, outliving this process and so its supervision.
 */
export const sshTunnelArgs = (t: SshTarget, localPort: number, remotePort: number): string[] => [
  ...configArgs(t),
  ...SSH_BASE_OPTIONS,
  "-o",
  "ControlMaster=no",
  "-o",
  "ControlPath=none",
  "-o",
  "ExitOnForwardFailure=yes",
  "-N",
  "-T",
  "-L",
  `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
  "--",
  t.alias,
];

/**
 * What a failed ssh run means, from its exit code and what it printed. Exit 255 is ssh's own failure
 * (connection, host key, authentication); anything else is the remote command's.
 */
export const classifySshFailure = (code: number | null, stderr: string): SshConnectFailure | undefined => {
  const text = stderr;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed|host key .* has changed/i.test(text)) return "host-key-changed";
  if (/No [A-Z0-9-]+ host key is known for|Host key verification failed|host key is not known/i.test(text)) return "host-key-unknown";
  const denied = /Permission denied \(([^)]*)\)/.exec(text);
  if (denied !== null) {
    const methods = denied[1]!.split(",").map((m) => m.trim());
    // Only a password or keyboard-interactive (2FA) left to try: it needs a person.
    return methods.includes("publickey") || methods.includes("gssapi-with-mic") ? "auth-failed" : "needs-input";
  }
  if (/Too many authentication failures|Authentication failed/i.test(text)) return "auth-failed";
  if (/Could not resolve hostname|Name or service not known|nodename nor servname|Connection refused|timed out|No route to host|Network is unreachable|Connection closed by|Connection reset|kex_exchange_identification|Broken pipe|connect to host/i.test(text))
    return "unreachable";
  return code === 255 ? "unreachable" : undefined;
};

/** A Node crash's own lines around its message: frames, the source caret, `code: …`, the closing brace, the version. */
const STACK_LINE = /^(at \S|\^+$|throw |code: '|[{}]$|Node\.js v\d|node:internal\/|file:\/\/\S+:\d+$)/;

/** Colour codes (a far side with FORCE_COLOR set paints its stack lines). */
// oxlint-disable-next-line no-control-regex
const COLOR = /\u001b\[[0-9;]*m/g;

/** The last lines ssh printed, for the failure's detail (never more than a few hundred characters). */
export const sshDetail = (stderr: string): string => {
  const lines = stderr
    .replaceAll(COLOR, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^@+$/.test(l) && !l.startsWith("Warning: Permanently added"));
  // A crash on the far side prints a Node stack: its message is what a person can use.
  const said = lines.filter((l) => !STACK_LINE.test(l));
  return (said.length > 0 ? said : lines).slice(-4).join(" · ").slice(0, 400);
};

export interface SshRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The binary could not be started (no `ssh`). */
  readonly missing: boolean;
}

/** The `ssh` binary: `AFTERMATH_SSH_BIN` (tests: a fake shim, or ssh with a test config) or `ssh` on PATH. */
export const sshBinary = (env: NodeJS.ProcessEnv = process.env): string => env.AFTERMATH_SSH_BIN ?? "ssh";

/** Runs ssh once; `stdin` is written then closed. Killed after `timeoutMs`. */
export const runSsh = (bin: string, args: readonly string[], opts: { readonly stdin?: string | Buffer; readonly timeoutMs: number }): Promise<SshRun> =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(bin, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    const done = (r: SshRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ code: null, stdout, stderr: `${stderr}\nConnection timed out (no answer in ${Math.round(opts.timeoutMs / 1000)} s)`, missing: false });
    }, opts.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e: NodeJS.ErrnoException) => done({ code: null, stdout, stderr: `${stderr}${e.message}`, missing: e.code === "ENOENT" }));
    child.on("close", (code) => done({ code, stdout, stderr, missing: false }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.stdin ?? "");
  });
