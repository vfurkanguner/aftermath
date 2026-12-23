import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type DbError,
  type MachineConnectFailed,
  NotFound,
  parseServerPairLink,
  serverPairLinkText,
  type SshConnectFailure,
  SshConnectFailed,
  type SshHost,
  type SshHostList,
  type SshRunsAs,
} from "@aftermath/contracts";
import { Effect, Queue, Stream } from "effect";
import {
  BOOTSTRAP_EXIT,
  type InstallSource,
  installScript,
  pairOfferOf,
  platformOf,
  probeScript,
  runsAsOf,
  SAFE_VERSION,
  scriptValues,
  startScript,
  stopScript,
  uploadCommand,
} from "./bootstrap.js";
import { nodeSshConfigFs, parseKnownHosts, parseSshConfig, type SshConfigFs } from "./config.js";
import { classifySshFailure, runSsh, SAFE_ALIAS, sshBinary, sshDetail, sshExecArgs, type SshRun, type SshTarget, sshTunnelArgs } from "./ssh-command.js";

/*
 * AFT-525: SSH hosts as machines. Lists what this Mac's SSH setup knows; connecting checks the
 * remote, installs the pinned server under ~/.aftermath, starts it on the remote's loopback, forwards
 * it through `ssh -L` and admits this Mac with the server's own pair link (as an own server, so the
 * remote then is an ordinary machine: Machines, the picker, moving chats). The tunnel is supervised:
 * when ssh exits it is started again (with backoff), after the start step re-checks the server.
 * A host-key or authentication failure stops the retries: the owner has to act.
 */

const PROBE_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 60_000;
const TUNNEL_READY_MS = 20_000;
/** How long a stopped tunnel may keep its local port before the port counts as taken. */
const PORT_FREE_MS = 3_000;
const POLL_MS = 10_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** Failures retrying cannot fix: the owner acts first. */
const FINAL: ReadonlySet<SshConnectFailure> = new Set(["host-key-changed", "host-key-unknown", "auth-failed", "needs-input", "unsupported", "ssh-missing", "not-signed-in"]);

export interface ServerSourceResult {
  readonly source?: InstallSource;
  /** For an `uploaded` source: the tarball to send over the SSH connection. */
  readonly tarball?: Buffer;
  /** Why there is none (shown as `unsupported`). */
  readonly error?: string;
}

export interface SshHostsDeps {
  readonly dataDir: string;
  /** The server version to run there: this app's own. */
  readonly version: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fs?: SshConfigFs;
  /** Admits this Mac with an own server's pair link (`MachinesService.addServer`). */
  readonly addServer: (link: string) => Effect.Effect<{ readonly machineId: string }, MachineConnectFailed | DbError>;
  /** Where the pinned server for a platform comes from. */
  readonly serverSource?: (platform: string, version: string) => Promise<ServerSourceResult>;
  /** Whether a machine is still paired here (Forget removes it); an SSH host whose machine is gone is not re-tunnelled. */
  readonly isPaired?: (machineId: string) => Promise<boolean>;
  /** Tests: another ssh runner. */
  readonly run?: (args: readonly string[], opts: { readonly stdin?: string | Buffer; readonly timeoutMs: number }) => Promise<SshRun>;
  readonly spawnTunnel?: (args: readonly string[]) => ChildProcess;
}

interface Saved {
  readonly machineId: string;
  readonly localPort: number;
}

interface Live {
  state: SshHost["state"];
  failure: SshHost["failure"];
}

const fail = (reason: SshConnectFailure, detail: string) => new SshConnectFailed({ reason, detail });

/** The default source: `AFTERMATH_SSH_SERVER_TARBALL` (a local tarball, `{platform}` in its path), else the release manifest. */
export const defaultServerSource =
  (env: NodeJS.ProcessEnv) =>
  async (platform: string, version: string): Promise<ServerSourceResult> => {
    const local = env.AFTERMATH_SSH_SERVER_TARBALL;
    if (local !== undefined && local !== "") {
      try {
        const tarball = readFileSync(local.replace("{platform}", platform));
        return { source: { kind: "uploaded", sha256: createHash("sha256").update(tarball).digest("hex") }, tarball };
      } catch {
        return { error: `no server tarball for ${platform} at ${local}` };
      }
    }
    const base = (env.AFTERMATH_RELEASE_URL ?? "https://github.com/vfurkanguner/aftermath/releases/download").replace(/\/$/, "");
    const manifestUrl = `${base}/server-${env.AFTERMATH_CHANNEL ?? "stable"}/latest.json`;
    try {
      const res = await fetch(manifestUrl, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { error: `the release manifest answered ${res.status}` };
      const m = (await res.json()) as { version?: unknown; assets?: Record<string, { url?: unknown; sha256?: unknown }> };
      if (m.version !== version) return { error: `version ${version} is not released for servers yet (latest: ${String(m.version)})` };
      const a = m.assets?.[platform];
      if (a === undefined || typeof a.url !== "string" || typeof a.sha256 !== "string") return { error: `there is no ${platform} server release` };
      return { source: { kind: "url", url: new URL(a.url, manifestUrl).toString(), sha256: a.sha256 } };
    } catch (e) {
      return { error: `the release manifest could not be read (${e instanceof Error ? e.message : String(e)})` };
    }
  };

const freeLocalPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

/** Whether nothing listens on this Mac's loopback `port` (so a listener found there later is the tunnel's own). */
export const portFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

const portAnswers = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const c = createConnection({ host: "127.0.0.1", port });
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("error", () => resolve(false));
  });

export const makeSshHostsService = (deps: SshHostsDeps) => {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const fs = deps.fs ?? nodeSshConfigFs;
  const bin = sshBinary(env);
  const configFile = env.AFTERMATH_SSH_CONFIG !== undefined && env.AFTERMATH_SSH_CONFIG !== "" ? env.AFTERMATH_SSH_CONFIG : undefined;
  const knownHostsFile = env.AFTERMATH_SSH_KNOWN_HOSTS ?? join(home, ".ssh", "known_hosts");
  const run = deps.run ?? ((args, opts) => runSsh(bin, args, opts));
  const spawnTunnel = deps.spawnTunnel ?? ((args) => spawn(bin, [...args], { stdio: ["ignore", "ignore", "pipe"] }));
  const source = deps.serverSource ?? defaultServerSource(env);
  const savedPath = join(deps.dataDir, "ssh-hosts.json");

  // ---- what is saved: each connected alias's machine and the local port its tunnel listens on

  const readSaved = (): Record<string, Saved> => {
    try {
      const v = JSON.parse(readFileSync(savedPath, "utf8")) as { hosts?: Record<string, Saved> };
      return v.hosts ?? {};
    } catch {
      return {};
    }
  };
  let saved = readSaved();
  const writeSaved = () => {
    mkdirSync(deps.dataDir, { recursive: true });
    writeFileSync(`${savedPath}.tmp`, JSON.stringify({ hosts: saved }, null, 2), { mode: 0o600 });
    renameSync(`${savedPath}.tmp`, savedPath);
  };

  const live = new Map<string, Live>();
  /** AFT-647: how each host's server runs, as its last start step said. */
  const runsAs = new Map<string, SshRunsAs>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const l of listeners) l();
  };
  const setLive = (alias: string, state: SshHost["state"], failure: SshHost["failure"] = null) => {
    live.set(alias, { state, failure });
    changed();
  };

  // ---- the list

  const list = (): SshHostList => {
    const config = parseSshConfig({ home, fs, ...(configFile === undefined ? {} : { path: configFile }) });
    const known = parseKnownHosts(fs.read(knownHostsFile) ?? "");
    const named = new Set(config.hosts.flatMap((h) => [h.alias, h.hostName ?? h.alias]));
    const entry = (alias: string, rest: Omit<SshHost, "alias" | "state" | "failure" | "machineId" | "runsAs">): SshHost => {
      const l = live.get(alias);
      const s = saved[alias];
      return {
        alias,
        ...rest,
        state: l?.state ?? (s === undefined ? "not-connected" : "connecting"),
        failure: l?.failure ?? null,
        machineId: s?.machineId ?? null,
        runsAs: runsAs.get(alias) ?? null,
      };
    };
    const hosts: SshHost[] = config.hosts.map((h) =>
      entry(h.alias, { hostName: h.hostName, user: h.user, port: h.port, proxyJump: h.proxyJump, identityFiles: h.identityFiles, source: "config" }),
    );
    // Recently used hosts without a config entry; a non-default port needs a config entry to be dialed by name.
    for (const k of known.names) {
      if (k.port !== null || named.has(k.host) || !SAFE_ALIAS.test(k.host)) continue;
      named.add(k.host);
      hosts.push(entry(k.host, { hostName: null, user: null, port: null, proxyJump: null, identityFiles: [], source: "known-hosts" }));
    }
    return { hosts, hashedKnownHosts: known.hashed, problems: [...config.problems] };
  };

  const watch: Stream.Stream<SshHostList> = Stream.callback<SshHostList>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let last = "";
        const emit = () => {
          const value = list();
          const text = JSON.stringify(value);
          if (text === last) return;
          last = text;
          Queue.offerUnsafe(queue, value);
        };
        emit();
        listeners.add(emit);
        const timer = setInterval(() => {
          void pruneForgotten();
          emit();
        }, POLL_MS);
        return () => {
          clearInterval(timer);
          listeners.delete(emit);
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  );

  // ---- the steps over ssh

  const target = (alias: string): SshTarget => ({ alias, configFile });

  /** A failed ssh run as a failure: ssh's own (255) by what it printed, else `fallback` for the step. */
  const failureOf = (r: SshRun, fallback: SshConnectFailure): SshConnectFailed => {
    if (r.missing) return fail("ssh-missing", "ssh was not found on this Mac");
    const detail = sshDetail(r.stderr) || `ssh exited with ${r.code ?? "a timeout"}`;
    const ssh = r.code === 255 || r.code === null ? classifySshFailure(r.code, r.stderr) : undefined;
    if (ssh !== undefined) return fail(ssh, detail);
    if (r.code === BOOTSTRAP_EXIT.unsupported) return fail("unsupported", detail);
    if (r.code === BOOTSTRAP_EXIT.install) return fail("install-failed", detail);
    if (r.code === BOOTSTRAP_EXIT.start) return fail("start-failed", detail);
    return fail(fallback, detail);
  };

  /** Probe, install when needed, start: answers the server's loopback port and its pair offer. */
  const prepareRemote = async (alias: string): Promise<{ directPort: number; offer: { state: string; link?: string } }> => {
    const t = target(alias);
    const probe = await run(sshExecArgs(t, "sh -s"), { stdin: probeScript(), timeoutMs: PROBE_TIMEOUT_MS });
    if (probe.code !== 0) throw failureOf(probe, "unreachable");
    const v = scriptValues(probe.stdout);
    const os = v.get("os")?.[0] ?? "";
    const arch = v.get("arch")?.[0] ?? "";
    const platform = platformOf(os, arch);
    if (platform === undefined) throw fail("unsupported", `${os || "this OS"} on ${arch || "this CPU"} has no Aftermath server (Linux or macOS, x64 or arm64)`);
    if ((v.get("node")?.[0] ?? "") === "") throw fail("unsupported", "Node 22 or later is needed there (install it, then try again)");
    if (!(v.get("installed") ?? []).includes(deps.version)) {
      const found = await source(platform, deps.version);
      if (found.source === undefined) throw fail("install-failed", found.error ?? `no server release for ${platform}`);
      if (found.source.kind === "uploaded") {
        const up = await run(sshExecArgs(t, uploadCommand(deps.version)), { stdin: found.tarball ?? Buffer.alloc(0), timeoutMs: INSTALL_TIMEOUT_MS });
        if (up.code !== 0) throw failureOf(up, "install-failed");
      }
      const installed = await run(sshExecArgs(t, "sh -s"), { stdin: installScript(deps.version, found.source), timeoutMs: INSTALL_TIMEOUT_MS });
      if (installed.code !== 0) throw failureOf(installed, "install-failed");
    }
    const started = await run(sshExecArgs(t, "sh -s"), { stdin: startScript(deps.version), timeoutMs: START_TIMEOUT_MS });
    if (started.code !== 0) throw failureOf(started, "start-failed");
    const how = runsAsOf(started.stdout);
    if (how !== undefined) {
      runsAs.set(alias, how);
      changed();
    }
    const directPort = Number(scriptValues(started.stdout).get("directPort")?.[0]);
    const offer = pairOfferOf(started.stdout);
    if (!Number.isInteger(directPort) || directPort < 1 || directPort > 65535 || offer === undefined) throw fail("start-failed", "the server did not say how to reach it");
    return { directPort, offer };
  };

  // ---- tunnels: one supervised `ssh -N -L` per connected alias

  const tunnels = new Map<string, { child: ChildProcess | undefined; wanted: boolean; attempt: number; timer: NodeJS.Timeout | undefined }>();

  const openTunnel = async (alias: string, localPort: number, directPort: number): Promise<void> => {
    const tun = tunnels.get(alias) ?? { child: undefined, wanted: true, attempt: 0, timer: undefined };
    tunnels.set(alias, tun);
    tun.wanted = true;
    const old = tun.child;
    tun.child = undefined;
    old?.kill();
    // Readiness is "something answers on the port", so the port must be free first: another program
    // listening there would pass for the tunnel while ssh fails to bind (ExitOnForwardFailure). A tunnel
    // just stopped may hold it for a moment.
    const until = Date.now() + PORT_FREE_MS;
    while (!(await portFree(localPort))) {
      if (Date.now() >= until) throw fail("unreachable", `port ${localPort} on this Mac is in use by another program; quit it, then try again`);
      await new Promise((r) => setTimeout(r, 200));
    }
    return new Promise((resolve, reject) => {
      let stderr = "";
      const child = spawnTunnel(sshTunnelArgs(target(alias), localPort, directPort));
      tun.child = child;
      child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
      let ready = false;
      const started = Date.now();
      const check = async () => {
        while (!ready && tun.child === child && child.exitCode === null && Date.now() - started < TUNNEL_READY_MS) {
          if (await portAnswers(localPort)) {
            ready = true;
            tun.attempt = 0;
            resolve();
            return;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!ready) reject(fail("unreachable", sshDetail(stderr) || "the tunnel did not open"));
      };
      child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? fail("ssh-missing", "ssh was not found on this Mac") : fail("unreachable", e.message)));
      child.on("exit", (code) => {
        if (tun.child !== child) return;
        tun.child = undefined;
        if (!ready) {
          const reason = classifySshFailure(code, stderr) ?? "unreachable";
          reject(fail(reason, sshDetail(stderr) || `ssh exited with ${code}`));
          return;
        }
        if (!tun.wanted) return;
        // It was up and dropped: try again (the start step first: the remote may have rebooted).
        const reason = classifySshFailure(code, stderr);
        if (reason !== undefined && FINAL.has(reason)) {
          setLive(alias, "failed", { reason, detail: sshDetail(stderr) });
          return;
        }
        setLive(alias, "connecting");
        scheduleReconnect(alias);
      });
      void check();
    });
  };

  const scheduleReconnect = (alias: string) => {
    const tun = tunnels.get(alias);
    if (tun === undefined || !tun.wanted) return;
    const delay = BACKOFF_MS[Math.min(tun.attempt, BACKOFF_MS.length - 1)]!;
    tun.attempt++;
    clearTimeout(tun.timer);
    tun.timer = setTimeout(() => void reconnect(alias), delay);
  };

  /** Whether the saved host's machine was forgotten under Machines (an unknown answer keeps it). */
  const forgotten = async (alias: string): Promise<boolean> => {
    const s = saved[alias];
    return s !== undefined && deps.isPaired !== undefined && !(await deps.isPaired(s.machineId).catch(() => true));
  };

  /** Drops a forgotten host here too: its tunnel closes and its row offers Connect again. */
  const dropSaved = (alias: string) => {
    const { [alias]: _gone, ...rest } = saved;
    saved = rest;
    writeSaved();
    const tun = tunnels.get(alias);
    if (tun !== undefined) {
      tun.wanted = false;
      clearTimeout(tun.timer);
      tun.child?.kill();
    }
    live.delete(alias);
    runsAs.delete(alias);
    changed();
  };

  /** Notices a Forget while the app runs (the list polls it), not only at the next start. */
  let pruning = false;
  const pruneForgotten = async () => {
    if (pruning || deps.isPaired === undefined) return;
    pruning = true;
    try {
      for (const alias of Object.keys(saved)) if (await forgotten(alias)) dropSaved(alias);
    } finally {
      pruning = false;
    }
  };

  /** Brings a saved host back (app start, or its tunnel dropped): start step, then the tunnel. */
  const reconnect = async (alias: string) => {
    const s = saved[alias];
    if (s === undefined) return;
    if (await forgotten(alias)) {
      dropSaved(alias);
      return;
    }
    try {
      setLive(alias, "connecting");
      const { directPort } = await prepareRemote(alias);
      await openTunnel(alias, s.localPort, directPort);
      setLive(alias, "connected");
    } catch (e) {
      const f = e instanceof SshConnectFailed ? e : fail("unreachable", String(e));
      setLive(alias, "failed", { reason: f.reason, detail: f.detail });
      if (!FINAL.has(f.reason)) scheduleReconnect(alias);
    }
  };

  // ---- connecting

  type Prepared = { readonly kind: "known"; readonly machineId: string } | { readonly kind: "pair"; readonly link: string; readonly localPort: number };

  const connectPromise = async (alias: string): Promise<Prepared> => {
    // Forgotten under Machines since: start over as a new host (its old tunnel closes).
    if (await forgotten(alias)) dropSaved(alias);
    const { directPort, offer } = await prepareRemote(alias);
    const localPort = saved[alias]?.localPort ?? (await freeLocalPort());
    await openTunnel(alias, localPort, directPort);
    if (offer.state === "claimed") {
      const known = saved[alias];
      // The server there keeps its pairing when this Mac forgets it, and gives no new pair link while
      // claimed: a fresh one is made there (this Mac cannot tell its own account's claim from another's).
      if (known === undefined)
        throw fail(
          "start-failed",
          `the server there is already paired (with this Mac before it was forgotten, or with another Mac or account); run \`aftermath pair --new\` there (\`ssh ${alias}\`), then Connect again`,
        );
      return { kind: "known", machineId: known.machineId };
    }
    const link = offer.link === undefined ? undefined : parseServerPairLink(offer.link);
    if (link === undefined) throw fail("start-failed", "the server's pair link could not be read");
    // Dialed through the tunnel: this Mac's loopback port, not the address the server printed.
    return { kind: "pair", link: serverPairLinkText({ ...link, address: "127.0.0.1", port: localPort }), localPort };
  };

  const connect = (alias: string): Effect.Effect<{ readonly machineId: string }, NotFound | SshConnectFailed | DbError> =>
    Effect.gen(function* () {
      if (!SAFE_ALIAS.test(alias) || !list().hosts.some((h) => h.alias === alias)) return yield* Effect.fail(new NotFound({ what: "ssh host", id: alias }));
      if (!SAFE_VERSION.test(deps.version)) return yield* Effect.fail(fail("install-failed", `this app's version (${deps.version}) cannot be installed remotely`));
      setLive(alias, "connecting");
      const prepared = yield* Effect.tryPromise({
        try: () => connectPromise(alias),
        catch: (e) => (e instanceof SshConnectFailed ? e : fail("unreachable", e instanceof Error ? e.message : String(e))),
      });
      if (prepared.kind === "known") {
        setLive(alias, "connected");
        return { machineId: prepared.machineId };
      }
      // A pair link came back: admit this Mac to the server through the tunnel.
      {
        const admitted = yield* deps.addServer(prepared.link).pipe(
          Effect.catchTag("MachineConnectFailed", (e) =>
            Effect.fail(fail(e.reason === "not-signed-in" ? "not-signed-in" : "start-failed", `the server refused this Mac (${e.reason})`)),
          ),
        );
        saved = { ...saved, [alias]: { machineId: admitted.machineId, localPort: prepared.localPort } };
        writeSaved();
        setLive(alias, "connected");
        return { machineId: admitted.machineId };
      }
    }).pipe(
      Effect.tapError((e) =>
        Effect.sync(() => {
          if (e._tag === "SshConnectFailed") {
            setLive(alias, "failed", { reason: e.reason, detail: e.detail });
            const tun = tunnels.get(alias);
            if (tun !== undefined && saved[alias] === undefined) {
              tun.wanted = false;
              tun.child?.kill();
            }
          } else if (e._tag !== "NotFound") setLive(alias, "failed", { reason: "start-failed", detail: e._tag });
        }),
      ),
    );

  /**
   * AFT-647: Remove. This Mac lets go of the host first (its tunnel closes, no reconnect restarts
   * the server); with `stopServer` the service and the server there are stopped and removed (its
   * data stays). Answers the machine it was, for the caller to forget, and whether the stop ran.
   */
  const remove = (alias: string, stopServer: boolean): Effect.Effect<{ readonly machineId: string | null; readonly stopped: boolean; readonly detail: string }, NotFound> =>
    Effect.gen(function* () {
      if (!SAFE_ALIAS.test(alias) || !list().hosts.some((h) => h.alias === alias)) return yield* Effect.fail(new NotFound({ what: "ssh host", id: alias }));
      const machineId = saved[alias]?.machineId ?? null;
      dropSaved(alias);
      if (!stopServer) return { machineId, stopped: false, detail: "" };
      const r = yield* Effect.promise(() => run(sshExecArgs(target(alias), "sh -s"), { stdin: stopScript(), timeoutMs: STOP_TIMEOUT_MS }));
      const stopped = r.code === 0 && scriptValues(r.stdout).has("stopped");
      return { machineId, stopped, detail: stopped ? "" : failureOf(r, "unreachable").detail };
    });

  /** App start: bring every saved host's tunnel back, in the background. */
  const resume = () => {
    for (const alias of Object.keys(saved)) void reconnect(alias);
  };

  const stop = () => {
    for (const tun of tunnels.values()) {
      tun.wanted = false;
      clearTimeout(tun.timer);
      tun.child?.kill();
    }
  };

  return { list, watch, connect, remove, resume, stop };
};

export type SshHostsService = ReturnType<typeof makeSshHostsService>;
