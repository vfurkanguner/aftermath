import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * SSH hosts (AFT-525): the hosts this Mac's own SSH setup already knows (`~/.ssh/config`, and hosts
 * from `~/.ssh/known_hosts` without a config entry), listed in Settings › Machines. Connecting runs
 * the system `ssh` binary, so the owner's config, agent, ProxyJump, multiplexing and known_hosts
 * checks apply exactly as in a terminal. Aftermath never reads a private key, never accepts a host
 * key on its own, and opens no port on the remote's network: its own channel rides the SSH
 * connection. Browser-safe: Schema and constants only.
 */

/** Where a host came from: a `Host` block of the config, or a known_hosts line without one. */
export const SSH_HOST_SOURCES = ["config", "known-hosts"] as const;
export const SshHostSource = Schema.Literals(SSH_HOST_SOURCES);
export type SshHostSource = typeof SshHostSource.Type;

/** What connecting to it last did, as seen from this Mac. */
export const SSH_HOST_STATES = ["not-connected", "connecting", "connected", "failed"] as const;
export const SshHostState = Schema.Literals(SSH_HOST_STATES);
export type SshHostState = typeof SshHostState.Type;

/**
 * Why connecting stopped:
 * - `host-key-unknown`: the host is not in known_hosts (never accepted here; the owner checks the
 *   fingerprint and accepts it in a terminal, the way they would by hand);
 * - `host-key-changed`: the host answered with another key than the one known_hosts holds;
 * - `auth-failed`: no key the agent or config offers was accepted;
 * - `needs-input`: the host asks for a password or a second factor (open it in a terminal);
 * - `unreachable`: the name did not resolve, the connection was refused or timed out;
 * - `unsupported`: the remote OS or CPU has no Aftermath server, or Node 22+ is missing;
 * - `install-failed`: the server could not be installed or updated there;
 * - `start-failed`: the server did not start, or its pair link did not come back;
 * - `ssh-missing`: this Mac has no `ssh` binary;
 * - `not-signed-in`: this Mac has no account (the server is bound to it, as with an own server).
 */
export const SSH_CONNECT_FAILURES = [
  "host-key-unknown",
  "host-key-changed",
  "auth-failed",
  "needs-input",
  "unreachable",
  "unsupported",
  "install-failed",
  "start-failed",
  "ssh-missing",
  "not-signed-in",
] as const;
export const SshConnectFailure = Schema.Literals(SSH_CONNECT_FAILURES);
export type SshConnectFailure = typeof SshConnectFailure.Type;

/**
 * AFT-647: how the server there is kept running, as its start step said: `service` (a systemd user
 * unit with linger, or a launchd agent: restarted on a crash and after a reboot), or `until-restart`
 * (detached: it survives an SSH drop but is gone when the remote restarts; also when linger is
 * refused, since a user unit without linger stops with the SSH session), with why.
 */
export const SSH_RUNS_AS_MODES = ["service", "until-restart"] as const;
export const SSH_RUNS_AS_MANAGERS = ["systemd", "launchd", "none"] as const;
export const SshRunsAs = Schema.Struct({
  mode: Schema.Literals(SSH_RUNS_AS_MODES),
  manager: Schema.Literals(SSH_RUNS_AS_MANAGERS),
  /** Why it is not a service, or what to know about it; "" when nothing. */
  note: Schema.String,
});
export type SshRunsAs = typeof SshRunsAs.Type;

export const SshHost = Schema.Struct({
  /** The alias as typed after `ssh` (`Host` pattern, or the known_hosts name). */
  alias: Schema.String,
  /** `HostName`, when the config sets one; else null (ssh dials the alias). */
  hostName: Schema.NullOr(Schema.String),
  user: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  /** `ProxyJump`, as written (a bastion chain); null: direct. */
  proxyJump: Schema.NullOr(Schema.String),
  /** `IdentityFile` paths only (never read). */
  identityFiles: Schema.Array(Schema.String),
  source: SshHostSource,
  state: SshHostState,
  /** The failure and ssh's own words for it (the last lines it printed); null unless `failed`. */
  failure: Schema.NullOr(Schema.Struct({ reason: SshConnectFailure, detail: Schema.String })),
  /** The machine it became once connected (its host id), else null. */
  machineId: Schema.NullOr(Schema.String),
  /** How the server there runs (known once its start step ran), else null. */
  runsAs: Schema.NullOr(SshRunsAs),
});
export type SshHost = typeof SshHost.Type;

export const SshHostList = Schema.Struct({
  hosts: Schema.Array(SshHost),
  /** known_hosts lines whose names are hashed (`HashKnownHosts yes`): they cannot be listed. */
  hashedKnownHosts: Schema.Number,
  /** Config files that could not be read (an `Include` that points nowhere is not one). */
  problems: Schema.Array(Schema.String),
});
export type SshHostList = typeof SshHostList.Type;

export class SshConnectFailed extends Schema.TaggedError<SshConnectFailed>()("SshConnectFailed", {
  reason: SshConnectFailure,
  detail: Schema.String,
}) {}

/** "SSH · alias (user@host)": the label the list and the picker show. */
export const sshHostLabel = (h: Pick<SshHost, "alias" | "hostName" | "user" | "port">): string => {
  const host = h.hostName ?? h.alias;
  const target = `${h.user === null ? "" : `${h.user}@`}${host}${h.port === null || h.port === 22 ? "" : `:${h.port}`}`;
  return target === h.alias ? `SSH · ${h.alias}` : `SSH · ${h.alias} (${target})`;
};

// ---------------------------------------------------------------- copy (plan-chosen; owner may reword)

export const SSH_HOSTS_COPY = {
  title: "SSH hosts",
  note: "Hosts from this Mac's SSH config. Connecting uses your own ssh, keys and agent; Aftermath installs its server there and talks to it through the SSH connection.",
  empty: "No hosts in ~/.ssh/config yet.",
  hashed: "{n} hosts in known_hosts are hashed, so they can't be listed. Add them to ~/.ssh/config to see them here.",
  recent: "Recently used (known_hosts)",
  states: { "not-connected": "Not connected", connecting: "Connecting…", connected: "Connected", failed: "Failed" },
  connect: "Connect",
  runsAs: { service: "Runs as a service: restarts on reboot", "until-restart": "Runs until the remote restarts" },
  managers: { systemd: "systemd user unit", launchd: "launchd agent", none: "detached process" },
  remove: "Remove",
  removeTitle: "Remove {alias} from this Mac?",
  removeNote: "This Mac forgets the machine and closes its tunnel. The server's data there stays.",
  removeStop: "Stop the server there",
  removeKeep: "Leave it running",
  removeCancel: "Cancel",
  retry: "Try again",
  via: "via {jump}",
  failures: {
    "host-key-unknown": "This host's key isn't known yet. Run `ssh {alias}` in a terminal, check the fingerprint and accept it, then try again.",
    "host-key-changed": "This host's key CHANGED since you last connected. Someone may be in between. Aftermath will not connect until known_hosts is fixed.",
    "auth-failed": "It refused every key. Check that your ssh-agent (or 1Password, Secretive) has the key, or that `ssh {alias}` works in a terminal.",
    "needs-input": "It asks for a password or a second factor. Connect once with `ssh {alias}` in a terminal (ControlMaster keeps it open), then try again.",
    unreachable: "Couldn't reach it: the name didn't resolve, or the connection was refused or timed out ({detail}).",
    unsupported: "Aftermath's server can't run there: {detail}",
    "install-failed": "The server couldn't be installed there: {detail}",
    "start-failed": "The server didn't start there: {detail}",
    "ssh-missing": "This Mac has no ssh command.",
    "not-signed-in": "Sign in on this Mac first: the server there is bound to your account.",
  },
} as const;

// ---------------------------------------------------------------- RPCs

export const SshHostRpcs = RpcGroup.make(
  /** The hosts this Mac's SSH setup knows, with their connection state, at once and on every change. */
  Rpc.make("WatchSshHosts", { payload: {}, success: SshHostList, error: DbError, stream: true }),
  /**
   * Connects to one: checks the OS and CPU, installs or updates the pinned server in `~/.aftermath`,
   * starts it bound to the remote's loopback, forwards it through the SSH connection and admits this
   * Mac to it. Answers the machine id it became.
   */
  Rpc.make("ConnectSshHost", {
    payload: { alias: Schema.String },
    success: Schema.Struct({ machineId: Schema.String }),
    error: Schema.Union([NotFound, SshConnectFailed, DbError]),
  }),
  /**
   * AFT-647: removes a connected host from this Mac: its tunnel closes and its machine is forgotten.
   * `stopServer`: the service (unit or agent) and the server there are stopped and removed too (its
   * data stays); else it keeps running there. A host that cannot be reached is still removed here.
   */
  Rpc.make("RemoveSshHost", {
    payload: { alias: Schema.String, stopServer: Schema.Boolean },
    success: Schema.Struct({ stopped: Schema.Boolean, detail: Schema.String }),
    error: Schema.Union([NotFound, DbError]),
  }),
);
