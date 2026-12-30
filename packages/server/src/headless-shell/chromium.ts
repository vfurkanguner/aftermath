import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

/*
 * One headless Chromium, driven over a pipe of its own (`--remote-debugging-pipe`): no debugging port
 * another process could open. It ends with the pipe, so also with a server that was killed.
 */

/** Chromium's own sandbox could not start: said, never worked around with `--no-sandbox`. */
export const NO_SANDBOX_TEXT =
  "Chromium's own sandbox cannot run on this host (it needs unprivileged user namespaces, as bubblewrap does), and Aftermath never runs it without one";

const START_TIMEOUT_MS = 15_000;
/** The most one message may hold (a long PDF, in base64); past it the browser is ended. */
const MESSAGE_MAX = 256 * 1024 * 1024;
const STDERR_KEPT = 8_000;
const PROFILE_PREFIX = "aftermath-browser-";

export interface CdpEvent {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
}

export interface Chromium {
  /** Sends one command; rejects on its error, after `timeoutMs`, or when the browser or session ends. */
  readonly send: (method: string, params: Record<string, unknown>, sessionId: string | undefined, timeoutMs: number) => Promise<unknown>;
  readonly onEvent: (listener: (event: CdpEvent) => void) => void;
  /** Rejects what a session that is gone still owes. */
  readonly endSession: (sessionId: string, why: string) => void;
  readonly onExit: (listener: () => void) => void;
  readonly kill: () => void;
}

export type LaunchChromium = (path: string, proxyPort: number) => Promise<Chromium>;

export const chromiumArgs = (proxyPort: number, profile: string, platform: NodeJS.Platform = process.platform): string[] => [
  "--headless",
  "--remote-debugging-pipe",
  `--user-data-dir=${profile}`,
  // Every request goes to the filtering proxy, loopback ones too, and no name is resolved here.
  `--proxy-server=http://127.0.0.1:${proxyPort}`,
  "--proxy-bypass-list=<-loopback>",
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  // What would go around a proxy: QUIC (WebTransport too) and WebRTC's UDP.
  "--disable-quic",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-domain-reliability",
  "--disable-sync",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-breakpad",
  "--disable-client-side-phishing-detection",
  "--no-pings",
  "--no-first-run",
  "--no-default-browser-check",
  "--metrics-recording-only",
  // A page brought back from memory, or loaded ahead, would pass the allowlist's check by.
  "--disable-features=BackForwardCache,Prerender2,MediaRouter,OptimizationHints,Translate,AsyncDns,DnsOverHttps",
  "--mute-audio",
  "--hide-scrollbars",
  "--disable-gpu",
  // A small machine: few processes, small heaps.
  "--renderer-process-limit=4",
  "--js-flags=--max-old-space-size=512",
  "--disk-cache-size=33554432",
  ...(platform === "linux" ? ["--disable-dev-shm-usage", "--password-store=basic"] : ["--use-mock-keychain"]),
];

/** Profiles of servers that are gone (killed before they could remove theirs). */
const sweepProfiles = (): void => {
  for (const name of readdirSync(tmpdir())) {
    const pid = name.startsWith(PROFILE_PREFIX) ? Number(name.slice(PROFILE_PREFIX.length).split("-")[0]) : 0;
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") rmSync(join(tmpdir(), name), { recursive: true, force: true });
    }
  }
};

export const launchChromium: LaunchChromium = async (path, proxyPort) => {
  try {
    sweepProfiles();
  } catch {
    // What is left there only takes room.
  }
  const profile = mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`));
  const child = spawn(path, chromiumArgs(proxyPort, profile), {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    cwd: profile,
    // Nothing of the server's environment (tokens, keys) but what a program needs to start.
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: process.env["LANG"] ?? "C.UTF-8", HOME: profile, XDG_CACHE_HOME: profile, XDG_CONFIG_HOME: profile, TMPDIR: tmpdir() },
  });
  const listeners: ((event: CdpEvent) => void)[] = [];
  const exits: (() => void)[] = [];
  const pending = new Map<number, { readonly sessionId: string | undefined; readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }>();
  let seq = 0;
  let ended = false;
  let stderr = "";

  const kill = (): void => void child.kill("SIGKILL");
  const atExit = (): void => {
    kill();
    rmSync(profile, { recursive: true, force: true });
  };
  process.once("exit", atExit);
  const end = (): void => {
    if (ended) return;
    ended = true;
    process.off("exit", atExit);
    kill();
    for (const p of [...pending.values()]) p.reject(new Error("the browser stopped"));
    // Its helpers may still write there for a moment.
    void import("node:fs/promises").then(({ rm }) => rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })).catch(() => undefined);
    for (const l of exits) l();
  };
  child.once("error", end);
  child.once("exit", end);
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString("utf8")}`.slice(-STDERR_KEPT);
  });

  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  input.on("error", end);
  output.on("error", end);
  output.on("close", end);
  let parts: Buffer[] = [];
  let size = 0;
  const receive = (text: string): void => {
    let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const p = pending.get(message.id);
      if (message.error === undefined) p?.resolve(message.result);
      else p?.reject(new Error(message.error.message ?? "the browser refused"));
    } else if (message.method !== undefined) {
      const event = { method: message.method, params: message.params ?? {}, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }) };
      for (const l of listeners) l(event);
    }
  };
  output.on("data", (chunk: Buffer) => {
    let from = 0;
    for (let at = chunk.indexOf(0); at >= 0; at = chunk.indexOf(0, from)) {
      parts.push(chunk.subarray(from, at));
      const text = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      from = at + 1;
      receive(text);
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
      size += chunk.length - from;
      if (size > MESSAGE_MAX) end();
    }
  });

  const send: Chromium["send"] = (method, params, sessionId, timeoutMs) =>
    new Promise((resolve, reject) => {
      if (ended) return reject(new Error("the browser stopped"));
      seq += 1;
      const id = seq;
      const timer = setTimeout(() => settle(() => reject(new Error(`${method} did not answer`))), timeoutMs);
      const settle = (then: () => void): void => {
        clearTimeout(timer);
        pending.delete(id);
        then();
      };
      pending.set(id, { sessionId, resolve: (v) => settle(() => resolve(v)), reject: (e) => settle(() => reject(e)) });
      input.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    });

  try {
    await send("Browser.getVersion", {}, undefined, START_TIMEOUT_MS);
  } catch {
    end();
    throw new Error(/no usable sandbox|sandbox_linux|zygote_host|namespace/i.test(stderr) ? NO_SANDBOX_TEXT : "Chromium did not start on this host");
  }
  return {
    send,
    onEvent: (l) => void listeners.push(l),
    endSession: (sessionId, why) => {
      for (const p of [...pending.values()]) if (p.sessionId === sessionId) p.reject(new Error(why));
    },
    onExit: (l) => (ended ? l() : void exits.push(l)),
    kill: end,
  };
};
