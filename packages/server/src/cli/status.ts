import { existsSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { HEADLESS_SECRETS_DIR } from "../config.js";
import { fetchStatus, type Health, healthOf, readToken } from "./client.js";
import type { CliSettings } from "./config.js";
import type { CliDirectInfo } from "./protocol.js";
import type { ServiceState } from "./service.js";
import type { System } from "./system.js";

/*
 * `aftermath status`: how clients reach this server, who it is paired with, whether the agent CLI
 * is signed in and how much disk is free. The agent sign-in is the Claude Code CLI's own
 * `auth status` exit code: its output and its credential files are never read or printed.
 */

export interface Ctx {
  readonly sys: System;
  readonly settings: CliSettings;
  readonly secretsDir: string;
}

export const secretsDirOf = (settings: CliSettings, env: NodeJS.ProcessEnv): string => env.AFTERMATH_SECRETS_DIR || join(settings.dataDir, HEADLESS_SECRETS_DIR);

/** `unknown`: the CLI is there but `auth status` did not answer in time (or could not run for another reason). */
export type AgentSignIn = "signed-in" | "signed-out" | "missing" | "unknown";

export interface StatusReport {
  readonly server: { readonly health: Health; readonly version: string | null; readonly port: number };
  readonly service: ServiceState | null;
  readonly reach: { readonly loopback: string; readonly direct: CliDirectInfo | null };
  readonly pairedAccount: { readonly name: string; readonly email: string } | null;
  readonly agent: AgentSignIn;
  readonly disk: { readonly path: string; readonly freeBytes: number } | null;
}

const AGENT_TIMEOUT_MS = 15_000;

export const agentSignIn = (sys: System): AgentSignIn => {
  const r = sys.run("claude", ["auth", "status", "--json"], { timeoutMs: AGENT_TIMEOUT_MS });
  if (r.status === null) return r.error === "ENOENT" ? "missing" : "unknown";
  return r.status === 0 ? "signed-in" : "signed-out";
};

/** Free bytes where the data dir is (or its nearest existing parent). */
export const freeDisk = (path: string): { readonly path: string; readonly freeBytes: number } | null => {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const s = statfsSync(at);
    return { path: at, freeBytes: Number(s.bavail) * Number(s.bsize) };
  } catch {
    return null;
  }
};

const directFromSettings = (s: CliSettings): CliDirectInfo | null => {
  const d = s.direct;
  if (d === undefined) return null;
  const [host, port] = d.public.split(":");
  return {
    publicAddress: host ?? d.public,
    publicPort: port === undefined ? 443 : Number(port),
    listenPort: d.port,
    tls: d.tlsCert !== undefined,
    trustProxy: d.trustProxy === true,
    machineKind: "server",
  };
};

export const gatherStatus = async (ctx: Ctx, service: ServiceState | null): Promise<StatusReport> => {
  const { sys, settings } = ctx;
  const port = settings.port;
  const health = await healthOf(sys.fetch, port);
  let live: Awaited<ReturnType<typeof fetchStatus>> | undefined;
  if (health !== "down") {
    try {
      live = await fetchStatus(sys.fetch, port, readToken(ctx.secretsDir));
    } catch {
      live = undefined;
    }
  }
  return {
    server: { health, version: live?.version ?? null, port },
    service,
    reach: { loopback: `127.0.0.1:${port}`, direct: live === undefined ? directFromSettings(settings) : live.direct },
    pairedAccount: live?.pairedAccount ?? null,
    agent: agentSignIn(sys),
    disk: freeDisk(settings.dataDir),
  };
};

export const bytesText = (n: number): string => {
  const gb = n / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(n / 1024 ** 2).toFixed(0)} MB`;
};

export const statusText = (r: StatusReport): string => {
  const lines: string[] = ["Aftermath server"];
  if (r.service !== null) lines.push(`  service   ${r.service.installed ? (r.service.running ? "running" : "stopped") : "not installed"} (${r.service.kind})`);
  const health = r.server.health === "ready" ? "ready" : r.server.health === "starting" ? "starting" : "not running";
  lines.push(`  server    ${health}${r.server.version === null ? "" : `, version ${r.server.version}`}`);
  lines.push(`  reach     loopback ${r.reach.loopback}`);
  const d = r.reach.direct;
  if (d === null) lines.push("            no direct endpoint (clients reach it through an SSH tunnel)");
  else {
    lines.push(`            direct endpoint ${d.publicAddress}:${d.publicPort} (listening on ${d.listenPort})`);
    lines.push(`            TLS ${d.tls ? "on (the server's own certificate)" : "off here: a TLS proxy in front terminates it"}, proxy ${d.trustProxy ? "trusted (X-Forwarded-For)" : "none"}`);
  }
  lines.push(`  paired    ${r.pairedAccount === null ? (r.server.health === "down" ? "unknown (server not running)" : "not paired (run: aftermath pair)") : `${r.pairedAccount.name} <${r.pairedAccount.email}>`}`);
  lines.push(
    `  agent     ${
      r.agent === "signed-in"
        ? "Claude Code signed in"
        : r.agent === "signed-out"
          ? "Claude Code not signed in (run: claude, then /login)"
          : r.agent === "unknown"
            ? "Claude Code did not answer (`claude auth status` timed out or failed; run it to see why)"
            : "Claude Code CLI not found"
    }`,
  );
  lines.push(`  disk      ${r.disk === null ? "unknown" : `${bytesText(r.disk.freeBytes)} free (${r.disk.path})`}`);
  return lines.join("\n");
};
