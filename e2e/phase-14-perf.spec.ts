// Phase 14 (remote access), Task 13: the `@perf` rows (remote-access spec, "Perf budgets"). Every
// test runs on the serial perf lane behind the load gate, on a loopback rig of instances on this Mac.
//
// How this can fail (written before the code):
// - "Open Mac Studio" → the remote window's first RPC answer (its first project row) takes more than
//   300 ms p95: the link is dialled cold, the window waits on a hello it already has, the window
//   loads more than it needs;
// - a call through the client's proxy costs more than 5 ms p95 over the same call in the host's own
//   window (an extra hop that buffers, re-signs per call, or re-reads the database);
// - the host's per-request signature check plus access/grant resolution exceeds 1 ms p95 (a
//   database round trip per call, a grant query that scans);
// - a remote terminal keystroke echoes later than 30 ms p95 (the proxy batches small frames);
// - the chat token stream shows a gap over 100 ms through the proxy that the host's own window
//   does not (backpressure, Nagle, a batching timer on the link);
// - the device panel through the proxy runs more than 5 fps under the host's own window, or its
//   input-to-photon p95 is more than 20 ms over it (iOS);
// - an ungrant or a revoke takes more than 1 s p95 to close the matching streams;
// - any of the above breaks with two clients at once (the owner's Mac B and Ayşe's C);
// - idle with remote access on and no clients, the host burns CPU (> 0.5 %), re-registers or
//   withdraws its advert outside the RFC 6762 schedule (our side: no `dns-sd` restart, no extra
//   add/remove a browser sees), or the nonce set grows past the requests of the last 60 s;
// - 20 connect/disconnect cycles of a remote window leak: heap, sockets, fds or listeners on the
//   host or on the client's server, or the client renderer's heap, DOM or listeners grow;
// - remote access on but idle slows the existing idle budgets (perf-idle's rows).
//
// Owner ruling (2026-12-01): a remote non-owner opens no terminal, sets no test command, turns no
// sandbox off and uses no device tools, so the terminal and device rows type and tap as B (the
// owner's own Mac); C (Ayşe's, granted alpha) only watches, streams and is ungranted.
//
// Evidence: counts, timings and per-sample series only (never a token or a key), through the
// phase-4b perf reporter (`<test>.json`, `comparison.json`) plus phase-14 screenshots.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import WebSocket from "ws";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { captureBrowser } from "./helpers/auth-browser";
import { browse, dnsSdProcessesFor, guardPidsFor, macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { startFakeIssuer } from "./helpers/fake-oidc";
import { rawRpc } from "./helpers/observe";
import {
  appServerPid,
  assertBudgets,
  clockOffset,
  percentile,
  perfConditions,
  perfEvidence,
  perfReporter,
  rendererCounters,
  sampleProcesses,
  serverDiagnostics,
  toMb,
} from "./helpers/perf";
import { openColumn } from "./helpers/phase11";
import { createAvdFixtures, createSimSet, destroyAvdFixtures, destroySimSet, auditFileOf, type AvdHome, type SimSet, simState, until as untilSim } from "./helpers/phase12-app";
import { disposeInstances, type Instance, type InstanceName, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { deviceOf, type HostAddress, openRemoteWindow, type PairedDevice, type PairingAuth, pair, remoteHost, signInGoogle, turnOn } from "./helpers/phase14-pairing";
import { IDLE_ROUNDS, idleScenario } from "./helpers/idle-scenario";
import { signedHeaders } from "./helpers/remote-signer";
import { createThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { PERF_TAG, readBudgetsFile } from "./helpers/report";
import { target } from "./helpers/target";

const { screenshot, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- values

const AYSE_DEVICE = "Ayşe's MacBook Air";
const RIG_MS = 240_000;
const TEST_MS = 600_000;
const DEVICE_TEST_MS = 900_000;
/** Opens of the remote window: one warm-up, then the counted ones (per client). */
const OPEN_WARMUP = 1;
const OPEN_SAMPLES = 10;
/** Round trips: warm-up, then counted, interleaved host / proxy. */
const RTT_WARMUP = 10;
const RTT_SAMPLES = 100;
const ECHO_SAMPLES = 30;
/** The shell's prompt settles before the first keystroke. */
const SHELL_SETTLE_MS = 1_500;
const ECHO_TIMEOUT_MS = 2_000;
const REVOKE_SAMPLES = 10;
/** Spec: "no gap > 100 ms that the host's own window doesn't show". */
const CHAT_GAP_MS = 100;
/** The scripted agent's streaming fixture (text chunks every 15 ms). */
const STREAM_FIXTURE = "stream-perf";
const TURN_MS = 120_000;
/** Idle: windows of host CPU and advert behaviour, after remote access settled. */
const IDLE_SETTLE_MS = 10_000;
/**
 * The host goes quiet after the rig's sign-ins, pairing and B's quit: measured 20 s windows read
 * 1.3 % (10-30 s after), then 0.65 % flat. The idle window starts after this.
 */
const IDLE_AFTER_SETUP_MS = 30_000;
const IDLE_WINDOW_MS = 30_000;
const SAMPLE_EVERY_MS = 1_000;
const PERCENT = 100;
/** contracts `REMOTE_NONCE_TTL_MS`: a nonce is kept 60 s. */
const NONCE_TTL_MS = 60_000;
/** Signed requests per second the nonce run drives, for longer than one TTL. */
const NONCE_RATE_PER_S = 20;
const NONCE_DRIVE_MS = NONCE_TTL_MS + 15_000;
/** A request is counted toward the trailing window if it completed within it, with this much slack for the in-flight request. */
const NONCE_WINDOW_SLACK_MS = 1_000;
const NONCE_SAMPLE_MS = 1_000;
const MS_PER_SECOND = 1_000;
/** perf-soak's shape: 20 connect/disconnect cycles after one warm-up, settled least-of-three. */
const SOAK_CYCLES = 20;
const SETTLED_SAMPLES = 3;
const SETTLED_GAP_MS = 1_500;
const SETTLE_MS = 2_000;
/**
 * Before each settled read, B's renderer heap must be at rest: two GC'd reads `SETTLED_GAP_MS`
 * apart within `STEADY_DELTA_MB`. Full run 3 (2026-12-02) read the base while B's renderer was
 * still building its post-launch working set: with no cycle at all its heap climbs ~8 MB over the
 * first ~4 s after the rig is ready, then creeps < 0.01 MB/s, while each connect/disconnect cycle
 * adds ~0.01 MB. A base read inside that climb (the least of three reads 20.7, 24.5, 25.3 MB)
 * charged the launch to the cycles (20.5 % of a 22 MB base). The threshold sits far below the
 * climb's per-gap step (2.6 MB) and above the at-rest creep (< 0.04 MB per gap).
 */
const STEADY_DELTA_MB = 0.25;
/** How long B's renderer may take to come to rest before a settled read; past it the test fails. */
const STEADY_MAX_MS = 60_000;
/** Device rows (iOS only: they compare with `perf-device.ios*`). */
const FPS_WINDOW_S = 10;
const TAPS = 20;
const TAP_GAP_MS = 150;
const TAP_TIMEOUT_MS = 3_000;
const MIN_FRAMES = 30;
const OPEN_IOS_MS = 300_000;
const REAP_MS = 30_000;

const BUDGET = "perf-remote";
const BUDGET_TWO = "perf-remote-two-clients";
const BUDGET_IDLE = "perf-remote-idle";
const BUDGET_SOAK = "perf-remote-soak";
const BUDGET_EXISTING = "perf-remote-idle-existing";
const CORE_ROWS = ["openToFirstRpcP95Ms", "proxyOverheadP95Ms", "hostCheckP95Ms", "terminalEchoP95Ms", "chatExtraGapsOver100Ms", "revokeCloseP95Ms"];
const DEVICE_ROWS = ["deviceFpsDeficit", "deviceInputExtraP95Ms"];
/** The local device rows the remote ones are relative to (spec: "local budget - 5 / + 20 ms"). */
const IOS_FPS_ROW = "perf-device.iosFpsP50";
const IOS_INPUT_ROW = "perf-device.iosInputP95Ms";

// ---------------------------------------------------------------- RPC sockets (host's own, client proxy, signed LAN)

type Exit = { ok: true; value: unknown } | { ok: false; tag: string };
type Stream = {
  values: unknown[];
  /** `performance.now()` of each value's arrival, parallel to `values`. */
  times: number[];
  ended: Promise<Exit & { at: number }>;
  waitFor: (until: (values: unknown[]) => boolean, ms?: number) => Promise<void>;
  interrupt: () => void;
};
type Rpc = { call: (tag: string, payload: unknown) => Promise<Exit>; stream: (tag: string, payload: unknown) => Stream; close: () => void };
const RPC_TIMEOUT_MS = 15_000;

const toExit = (exit: { _tag: string; value?: unknown; cause?: unknown }): Exit => {
  if (exit._tag === "Success") return { ok: true, value: exit.value };
  const causes = (Array.isArray(exit.cause) ? exit.cause : [exit.cause]) as { _tag?: string; error?: { _tag?: string } }[];
  const fail = causes.find((c) => c?._tag === "Fail");
  return { ok: false, tag: fail?.error?._tag ?? (causes.some((c) => c?._tag === "Interrupt") ? "Interrupt" : "defect") };
};

/** One Effect-RPC WebSocket (the renderer's protocol), calls and streams sharing it. */
async function rpcSocket(url: string, headers: Record<string, string> = {}): Promise<Rpc> {
  const ws = new WebSocket(url, { headers, perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_q, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    ws.once("error", reject);
  });
  type L = { onChunk: (v: unknown[]) => void; onExit: (e: Exit) => void };
  const listeners = new Map<string, L>();
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = raw as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown } };
      if (m._tag === "Ping") {
        ws.send(JSON.stringify({ _tag: "Pong" }));
        continue;
      }
      const l = listeners.get(String(m.requestId));
      if (l === undefined) continue;
      if (m._tag === "Chunk") {
        ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
        l.onChunk(m.values ?? []);
      } else if (m._tag === "Exit" && m.exit !== undefined) {
        listeners.delete(String(m.requestId));
        l.onExit(toExit(m.exit));
      }
    }
  });
  ws.once("close", () => {
    for (const [id, l] of listeners) {
      listeners.delete(id);
      l.onExit({ ok: false, tag: "SocketClosed" });
    }
  });
  let next = 0;
  const send = (tag: string, payload: unknown, l: L): string => {
    const id = String(++next);
    listeners.set(id, l);
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  };
  const interruptId = (id: string) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
  };
  const call = (tag: string, payload: unknown) =>
    new Promise<Exit>((resolve, reject) => {
      let id = "";
      let done = false;
      const timer = setTimeout(() => reject(new Error(`${tag}: no answer within ${RPC_TIMEOUT_MS} ms`)), RPC_TIMEOUT_MS);
      const finish = (e: Exit) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(e);
      };
      id = send(tag, payload, {
        onChunk: (v) => {
          listeners.delete(id);
          interruptId(id);
          finish({ ok: true, value: v[0] });
        },
        onExit: finish,
      });
    });
  const stream = (tag: string, payload: unknown): Stream => {
    const values: unknown[] = [];
    const times: number[] = [];
    const waiters = new Set<() => void>();
    let isEnded = false;
    let resolveEnd!: (e: Exit & { at: number }) => void;
    const ended = new Promise<Exit & { at: number }>((r) => {
      resolveEnd = r;
    });
    const id = send(tag, payload, {
      onChunk: (chunk) => {
        const at = performance.now();
        for (const v of chunk) {
          values.push(v);
          times.push(at);
        }
        for (const w of waiters) w();
      },
      onExit: (e) => {
        isEnded = true;
        resolveEnd({ ...e, at: Date.now() });
        for (const w of waiters) w();
      },
    });
    const waitFor = (until: (v: unknown[]) => boolean, ms = RPC_TIMEOUT_MS) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`${tag}: condition not met within ${ms} ms (${values.length} values)`));
        }, ms);
        const check = () => {
          if (until(values)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          } else if (isEnded) {
            clearTimeout(timer);
            waiters.delete(check);
            void ended.then((e) => reject(new Error(`${tag} ended (${e.ok ? "success" : e.tag}) before the condition held, after ${values.length} values`)));
          }
        };
        waiters.add(check);
        check();
      });
    return { values, times, ended, waitFor, interrupt: () => interruptId(id) };
  };
  return { call, stream, close: () => ws.close() };
}

const windowAuth = (page: Page): Promise<{ serverUrl: string; token: string }> =>
  page.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);

/** The host's own window's socket (`/rpc?token=` on its loopback server). */
async function hostRpc(page: Page): Promise<Rpc> {
  const { serverUrl, token } = await windowAuth(page);
  const url = new URL("/rpc", serverUrl);
  url.protocol = "ws:";
  url.searchParams.set("token", token);
  return rpcSocket(url.toString());
}

/** A remote window's socket through its own client's proxy (`/remote/<hostId>/rpc?token=`). */
async function proxyRpc(remote: Page, hostId: string): Promise<Rpc> {
  const { serverUrl, token } = await windowAuth(remote);
  const url = new URL(`/remote/${hostId}/rpc`, serverUrl);
  url.protocol = "ws:";
  url.searchParams.set("token", token);
  return rpcSocket(url.toString());
}

const ok = <T>(e: Exit, label: string): T => {
  if (!e.ok) throw new Error(`${label}: ${e.tag}`);
  return e.value as T;
};

// ---------------------------------------------------------------- the rig

type Rig = { a: Instance; b: Instance; c: Instance | null; host: HostAddress; alpha: string; type: string; bDevice: PairedDevice; cDevice: PairedDevice | null };

let auth: PairingAuth | undefined;
let live: Instance[] = [];
let sockets: Rpc[] = [];
let sims: SimSet | null = null;
let avds: AvdHome | null = null;
let namesBefore: ReturnType<typeof macNames> | undefined;

test.beforeAll(() => {
  namesBefore = macNames();
});
test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of sockets) s.close();
  sockets = [];
  await disposeInstances(live);
  live = [];
  await auth?.browser.close().catch(() => undefined);
  await auth?.issuer.close().catch(() => undefined);
  auth = undefined;
  stopDnsSd();
  // The app's guards shut the fixture simulator it booted: nothing of ours stays booted.
  if (sims !== null) {
    for (const d of sims.devices) await untilSim(() => simState(sims!.set, d.udid) === "shutdown", REAP_MS * 4, "the fixture simulator to shut down").catch(() => undefined);
    destroySimSet(sims);
    sims = null;
  }
  if (avds !== null) {
    destroyAvdFixtures(avds);
    avds = null;
  }
});
test.afterAll(() => {
  expect(macNames(), "ComputerName and LocalHostName unchanged by the run").toEqual(namesBefore);
  writeReport();
});

const track = (s: Rpc): Rpc => {
  sockets.push(s);
  return s;
};

const query = (inst: Instance, sql: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(inst.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

async function rig(o: { c: boolean; aEnv?: Record<string, string> }): Promise<Rig> {
  auth = { issuer: await startFakeIssuer(), browser: await captureBrowser() };
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const env = (extra: Record<string, string> = {}) => ({
    AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
    AFTERMATH_TEST_BONJOUR_TYPE: type,
    AFTERMATH_TEST_OIDC_DISCOVERY: auth!.issuer.discoveryUrl,
    AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
    ...extra,
  });
  const launch = async (name: InstanceName, extra?: Record<string, string>) => {
    const inst = await launchInstance(name, { env: env(extra) });
    live.push(inst);
    return inst;
  };
  const a = await launch("A", o.aEnv);
  const b = await launch("B");
  const c = o.c ? await launch("C", { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE }) : null;
  await signInGoogle(auth, a, "owner");
  await signInGoogle(auth, b, "owner");
  if (c !== null) await signInGoogle(auth, c, "ayse");
  const host = await turnOn(a);
  const alpha = String(query(a, `SELECT id FROM projects ORDER BY rowid LIMIT 1`)[0]!.id);
  await pair(auth, a, b, host, "owner", []);
  if (c !== null) await pair(auth, a, c, host, "ayse", [alpha]);
  return { a, b, c, host, alpha, type, bDevice: deviceOf(a, b, host.hostId), cDevice: c === null ? null : deviceOf(a, c, host.hostId) };
}

// ---------------------------------------------------------------- measurements

/** Records the page-clock time a remote window first shows a project row (A's workspace, answered through the proxy). */
const FIRST_ROW_SCRIPT = `(() => {
  const mark = () => {
    if (window.__aftermathFirstRow !== undefined) return true;
    if (document.querySelector('[data-testid="project-row"]') === null) return false;
    window.__aftermathFirstRow = performance.timeOrigin + performance.now();
    return true;
  };
  const start = () => {
    if (mark()) return;
    const o = new MutationObserver(() => { if (mark()) o.disconnect(); });
    o.observe(document, { childList: true, subtree: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();`;

/** The client's main window: the page-clock time of the last pointerdown (the Connect click). */
async function armDownClock(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __remoteDownAt?: number; __remoteDownArmed?: boolean };
    w.__remoteDownAt = undefined;
    if (w.__remoteDownArmed === true) return;
    window.addEventListener("pointerdown", (e) => (w.__remoteDownAt = performance.timeOrigin + e.timeStamp), { capture: true });
    w.__remoteDownArmed = true;
  });
}

/** Settings → Other Macs → Connect: ms from the click's pointerdown to the remote window's first project row (test clock). */
async function openOnce(client: Instance, hostId: string): Promise<{ ms: number; remote: Page }> {
  const panel = await openSettings(client.page);
  const row = panel.getByTestId("settings-paired-hosts").locator(`[data-testid="paired-host-row"][data-host-id="${hostId}"]`);
  const button = row.getByTestId("paired-host-connect");
  await expect(button).toBeEnabled({ timeout: UI_MS });
  await armDownClock(client.page);
  const opened = client.app.waitForEvent("window", { timeout: UI_MS });
  await button.click();
  const remote = await opened;
  const firstAt = (await (
    await remote.waitForFunction(() => (window as unknown as { __aftermathFirstRow?: number }).__aftermathFirstRow ?? false, undefined, { timeout: UI_MS })
  ).jsonValue()) as number;
  const downAt = (await client.page.evaluate(() => (window as unknown as { __remoteDownAt?: number }).__remoteDownAt ?? null)) as number | null;
  expect(downAt, "the Connect click's pointerdown was seen").not.toBeNull();
  const ms = firstAt - (await clockOffset(remote)) - (downAt! - (await clockOffset(client.page)));
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await client.page.keyboard.press("Escape");
  return { ms, remote };
}

async function openSamples(clients: Instance[], hostId: string): Promise<{ samples: Record<string, number[]> }> {
  const samples: Record<string, number[]> = {};
  for (const c of clients) {
    await c.app.context().addInitScript(FIRST_ROW_SCRIPT);
    samples[c.name] = [];
  }
  for (let i = 0; i < OPEN_WARMUP + OPEN_SAMPLES; i += 1) {
    for (const c of clients) {
      const { ms, remote } = await openOnce(c, hostId);
      if (i >= OPEN_WARMUP) samples[c.name]!.push(ms);
      await remote.close();
    }
  }
  return { samples };
}

/** Interleaved GetAppInfo round trips: the host's own socket, then each proxy. */
async function roundTrips(host: Rpc, proxies: Record<string, Rpc>): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = { host: [] };
  for (const name of Object.keys(proxies)) out[name] = [];
  const once = async (s: Rpc): Promise<number> => {
    const t0 = performance.now();
    ok(await s.call("GetAppInfo", {}), "GetAppInfo");
    return performance.now() - t0;
  };
  for (let i = 0; i < RTT_WARMUP + RTT_SAMPLES; i += 1) {
    const h = await once(host);
    if (i >= RTT_WARMUP) out.host!.push(h);
    for (const [name, p] of Object.entries(proxies)) {
      const ms = await once(p);
      if (i >= RTT_WARMUP) out[name]!.push(ms);
    }
  }
  return out;
}

/** B (the owner's Mac) opens a terminal on A through its proxy and types; every watcher's echo time per keystroke. */
async function terminalEchoes(owner: Rpc, watchers: Record<string, Rpc>, alpha: string): Promise<Record<string, number[]>> {
  const { terminalId } = ok<{ terminalId: string }>(await owner.call("OpenTerminal", { projectId: alpha, cols: 80, rows: 24 }), "OpenTerminal");
  const streams: Record<string, Stream> = {};
  for (const [name, s] of Object.entries(watchers)) streams[name] = s.stream("AttachTerminal", { terminalId });
  await new Promise((r) => setTimeout(r, SHELL_SETTLE_MS));
  const out: Record<string, number[]> = {};
  for (const name of Object.keys(streams)) out[name] = [];
  const dataOf = (v: unknown): string => String((v as { data?: string }).data ?? "");
  for (let i = 0; i < ECHO_SAMPLES; i += 1) {
    const ch = String.fromCharCode("a".charCodeAt(0) + (i % 26));
    const marks = Object.fromEntries(Object.entries(streams).map(([n, s]) => [n, s.values.length]));
    const t0 = performance.now();
    const written = owner.call("WriteTerminal", { terminalId, data: ch });
    for (const [name, s] of Object.entries(streams)) {
      const from = marks[name]!;
      await s.waitFor((v) => v.slice(from).some((x) => dataOf(x).includes(ch)), ECHO_TIMEOUT_MS);
      const idx = s.values.findIndex((x, k) => k >= from && dataOf(x).includes(ch));
      out[name]!.push(s.times[idx]! - t0);
    }
    ok(await written, "WriteTerminal");
  }
  // Clear the typed line (Ctrl-U); the shell stays for the owner.
  await owner.call("WriteTerminal", { terminalId, data: "\u0015" });
  for (const s of Object.values(streams)) s.interrupt();
  return out;
}

/**
 * One streamed turn watched from the host's own socket and through each proxy. A remote gap over
 * 100 ms between two consecutive events counts only when the host's own gap between the same two
 * events is not over 100 ms. Returns the extra gaps per client and the series sizes.
 */
async function chatGaps(r: Rig, host: Rpc, proxies: Record<string, Rpc>): Promise<{ extra: Record<string, number>; events: number; hostGapsOver: number; maxRemoteGapMs: Record<string, number> }> {
  const thread = await createThread(r.a.page, r.alpha, `perf remote ${randomBytes(3).toString("hex")}`);
  const watch = (s: Rpc) => s.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const hostStream = watch(host);
  const remote: Record<string, Stream> = {};
  for (const [name, p] of Object.entries(proxies)) remote[name] = watch(p);
  const turnId = await sendRpc(r.a.page, thread.id, `${STREAM_FIXTURE} remote`);
  const end = await waitTurnEnd(r.a.dataDir, thread.id, turnId, TURN_MS);
  const seqOf = (v: unknown) => Number((v as { seq?: number }).seq ?? -1);
  const reached = (v: unknown[]) => v.some((x) => seqOf(x) >= end.seq);
  await hostStream.waitFor(reached, UI_MS);
  for (const s of Object.values(remote)) await s.waitFor(reached, UI_MS);
  const firstArrival = (s: Stream): Map<number, number> => {
    const m = new Map<number, number>();
    s.values.forEach((v, i) => {
      const seq = seqOf(v);
      if (!m.has(seq)) m.set(seq, s.times[i]!);
    });
    return m;
  };
  const hostTimes = firstArrival(hostStream);
  const extra: Record<string, number> = {};
  const maxRemoteGapMs: Record<string, number> = {};
  let events = 0;
  let hostGapsOver = 0;
  for (const [name, s] of Object.entries(remote)) {
    const times = firstArrival(s);
    const seqs = [...times.keys()].filter((q) => hostTimes.has(q)).sort((x, y) => x - y);
    events = Math.max(events, seqs.length);
    let n = 0;
    let max = 0;
    hostGapsOver = 0;
    for (let k = 1; k < seqs.length; k += 1) {
      const remoteGap = times.get(seqs[k]!)! - times.get(seqs[k - 1]!)!;
      const hostGap = hostTimes.get(seqs[k]!)! - hostTimes.get(seqs[k - 1]!)!;
      max = Math.max(max, remoteGap);
      if (hostGap > CHAT_GAP_MS) hostGapsOver += 1;
      if (remoteGap > CHAT_GAP_MS && hostGap <= CHAT_GAP_MS) n += 1;
    }
    extra[name] = n;
    maxRemoteGapMs[name] = max;
  }
  hostStream.interrupt();
  for (const s of Object.values(remote)) s.interrupt();
  expect(events, "the turn streamed through every socket").toBeGreaterThan(10);
  return { extra, events, hostGapsOver, maxRemoteGapMs };
}

const setGrants = async (r: Rig, accountId: string, projectIds: string[]) => {
  const e = await rawRpc(r.a.page, "SetGrants", { accountId, projectIds });
  if (!e.ok) throw new Error(`SetGrants: ${e.tag}`);
};

/** C's stream of an alpha thread through C's proxy, then an ungrant: ms until the stream ended (`REVOKE_SAMPLES`), then one device revoke. */
async function revokeCloses(r: Rig, cProxy: Rpc, others: Stream[]): Promise<{ ungrant: number[]; revoke: number }> {
  const thread = await createThread(r.a.page, r.alpha, "perf revoke");
  // One turn, so a subscription has events to replay: "open" is seen, not assumed.
  await waitTurnEnd(r.a.dataDir, thread.id, await sendRpc(r.a.page, thread.id, "echo revoke"), TURN_MS);
  const out: number[] = [];
  for (let i = 0; i < REVOKE_SAMPLES; i += 1) {
    await setGrants(r, r.cDevice!.accountId, [r.alpha]);
    const s = cProxy.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
    await s.waitFor((v) => v.length > 0);
    const t0 = Date.now();
    await setGrants(r, r.cDevice!.accountId, []);
    const end = await s.ended;
    expect(end.ok, "C's stream ends with a failure").toBe(false);
    out.push(end.at - t0);
  }
  await setGrants(r, r.cDevice!.accountId, [r.alpha]);
  const s = cProxy.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  await s.waitFor((v) => v.length > 0);
  const t0 = Date.now();
  ok(await rawRpc(r.a.page, "RevokeDevice", { deviceId: r.cDevice!.deviceId }), "RevokeDevice");
  const end = await s.ended;
  // The owner's streams are untouched by C's ungrants and revoke.
  for (const o of others) expect(await Promise.race([o.ended.then(() => "ended"), new Promise((res) => setTimeout(() => res("open"), 0))])).toBe("open");
  return { ungrant: out, revoke: end.at - t0 };
}

/** The host's signature check + access/grant resolution, p95 each (server-side timing rings, GetDiagnostics). */
async function hostCheck(r: Rig): Promise<{ p95: number; signature: unknown; access: unknown; nonces: number }> {
  const d = (await serverDiagnostics(r.a.page, false)) as unknown as {
    remote?: { nonces: number; signatureCheckMs: { count: number; p95Ms: number }; accessCheckMs: { count: number; p95Ms: number } };
  };
  expect(d.remote, "GetDiagnostics reports the remote checks").toBeDefined();
  expect(d.remote!.signatureCheckMs.count).toBeGreaterThan(0);
  expect(d.remote!.accessCheckMs.count).toBeGreaterThan(0);
  return { p95: d.remote!.signatureCheckMs.p95Ms + d.remote!.accessCheckMs.p95Ms, signature: d.remote!.signatureCheckMs, access: d.remote!.accessCheckMs, nonces: d.remote!.nonces };
}

/** `<budget>.json` holds every test of a shared key: a later test keeps what an earlier one wrote. */
const earlier = (key: string): { rounds: unknown[]; metrics: Record<string, unknown> } => {
  try {
    const j = JSON.parse(readFileSync(join(perfReporter.artifactDir, `${key}.json`), "utf8")) as { rounds?: unknown[]; metrics?: Record<string, unknown> };
    return { rounds: j.rounds ?? [], metrics: j.metrics ?? {} };
  } catch {
    return { rounds: [], metrics: {} };
  }
};

async function judge(key: string, page: Page, metrics: Record<string, number | null>, rounds: unknown[], rows: string[]): Promise<void> {
  const before = earlier(key);
  perfEvidence(key, [...before.rounds, ...rounds], { ...before.metrics, ...metrics }, await perfConditions(page));
  assertBudgets(key, metrics, rows);
}

/** The core rows with `clients` remote windows open (B always; C too for two clients). */
async function coreRows(r: Rig, two: boolean): Promise<{ metrics: Record<string, number>; rounds: unknown[] }> {
  const clients = two ? [r.b, r.c!] : [r.b];
  const open = await openSamples(clients, r.host.hostId);
  const windows: Record<string, Page> = {};
  for (const c of clients) windows[c.name] = await openRemoteWindow(c, r.host.hostId);
  await screenshot(windows.B!, two ? "perf-remote-two-clients" : "perf-remote", "b-remote-window");
  const host = track(await hostRpc(r.a.page));
  const proxies: Record<string, Rpc> = {};
  for (const c of clients) proxies[c.name] = track(await proxyRpc(windows[c.name]!, r.host.hostId));
  const rtt = await roundTrips(host, proxies);
  const overheads = Object.keys(proxies).map((n) => percentile(rtt[n]!, 95) - percentile(rtt.host!, 95));
  // A terminal has one attached viewer (a newer attach ends the older one's stream), and a
  // non-owner opens none (owner ruling): B types and watches; with two clients, C streams a
  // stream-perf turn through its own proxy meanwhile (review M1), and must have received it.
  let cBusy: Stream | null = null;
  if (two) {
    const busyThread = await createThread(r.a.page, r.alpha, "perf two clients busy");
    cBusy = proxies.C!.stream("SubscribeThread", { threadId: busyThread.id, afterSeq: 0 });
    await sendRpc(r.a.page, busyThread.id, `${STREAM_FIXTURE} beside the terminal`);
    await cBusy.waitFor((v) => v.length > 0, UI_MS);
  }
  const cBefore = cBusy?.values.length ?? 0;
  const echoes = await terminalEchoes(proxies.B!, { B: proxies.B! }, r.alpha);
  if (cBusy !== null) expect(cBusy.values.length, "C's stream carried the turn while B typed").toBeGreaterThan(cBefore);
  cBusy?.interrupt();
  const gaps = await chatGaps(r, host, proxies);
  // Revoke rows need a non-owner: C. With one client, B's window closes first (C alone connected).
  let c = r.c;
  let cWindow = windows.C;
  if (!two) {
    await windows.B!.close();
    if (c === null) throw new Error("the single-client revoke rows need C");
    cWindow = await openRemoteWindow(c, r.host.hostId);
  }
  const cProxy = track(await proxyRpc(cWindow!, r.host.hostId));
  const ownerStreams = two ? [proxies.B!.stream("WatchWorkspace", {})] : [];
  const revoke = await revokeCloses(r, cProxy, ownerStreams);
  const check = await hostCheck(r);
  const allOpens = Object.values(open.samples).flat();
  const allEchoes = Object.values(echoes).flat();
  const metrics = {
    openToFirstRpcP95Ms: percentile(allOpens, 95),
    proxyOverheadP95Ms: Math.max(...overheads),
    hostCheckP95Ms: check.p95,
    terminalEchoP95Ms: percentile(allEchoes, 95),
    chatExtraGapsOver100Ms: Object.values(gaps.extra).reduce((s, n) => s + n, 0),
    revokeCloseP95Ms: percentile([...revoke.ungrant, revoke.revoke], 95),
  };
  const rounds = [
    {
      clients: clients.map((x) => x.name),
      opens: open.samples,
      rtt: { hostP95: percentile(rtt.host!, 95), ...Object.fromEntries(Object.keys(proxies).map((n) => [`${n}P95`, percentile(rtt[n]!, 95)])) },
      echoes,
      chat: gaps,
      revoke,
      hostCheck: { signature: check.signature, access: check.access },
    },
  ];
  return { metrics, rounds };
}

// ---------------------------------------------------------------- device (iOS)

const tabRoot = (page: Page) => page.getByTestId("device-tab");
const framesDrawn = async (page: Page): Promise<number> => Number((await page.getByTestId("device-view").getAttribute("data-frames").catch(() => "0")) ?? "0");

async function openChatDevice(page: Page, title: string, udid: string): Promise<void> {
  await page.getByTestId("thread-row").filter({ hasText: title }).first().click();
  await openColumn(page);
  if ((await tabRoot(page).count()) === 0) {
    const card = page.locator('[data-testid="side-kind-card"][data-kind="device"]');
    if ((await card.count()) === 0) await page.getByTestId("side-new-tab").click();
    await card.click();
  }
  await expect(tabRoot(page)).toBeVisible({ timeout: UI_MS });
  if ((await tabRoot(page).getAttribute("data-state")) !== "live") {
    await expect(tabRoot(page)).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
    await page.locator(`[data-testid="device-row"][data-id="${udid}"]`).click();
  }
  await expect(tabRoot(page)).toHaveAttribute("data-state", "live", { timeout: OPEN_IOS_MS });
  await expect.poll(() => framesDrawn(page), { timeout: UI_MS }).toBeGreaterThan(0);
}

/** phase-12-perf's probe: every drawn frame's colour at a fixed point, every pointerdown on the canvas. */
async function installFlipProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = document.querySelector('[data-testid="device-view"]') as HTMLElement;
    const canvas = document.querySelector('[data-testid="device-canvas"]') as HTMLCanvasElement;
    const ctx = canvas.getContext("2d")!;
    type Probe = { downs: number[]; frames: { at: number; colour: string }[]; stop: () => void };
    const probe: Probe = { downs: [], frames: [], stop: () => undefined };
    const colourAt = (): string => {
      const [r, g, b] = ctx.getImageData(Math.floor(canvas.width / 4), Math.floor(canvas.height / 4), 1, 1).data as unknown as number[];
      if (r! > 150 && g! < 100 && b! < 100) return "red";
      if (b! > 150 && r! < 100 && g! < 100) return "blue";
      return "other";
    };
    const onDown = () => probe.downs.push(performance.now());
    canvas.addEventListener("pointerdown", onDown, { capture: true });
    const observer = new MutationObserver(() => probe.frames.push({ at: performance.now(), colour: colourAt() }));
    observer.observe(root, { attributes: true, attributeFilter: ["data-frames"] });
    probe.stop = () => {
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onDown, { capture: true });
    };
    (window as unknown as { __flip: Probe }).__flip = probe;
  });
}
type FlipRead = { downs: number[]; frames: { at: number; colour: string }[] };
const readFlip = (page: Page): Promise<FlipRead> =>
  page.evaluate(() => {
    const p = (window as unknown as { __flip: FlipRead }).__flip;
    return { downs: [...p.downs], frames: [...p.frames] };
  });
const stopFlip = (page: Page): Promise<void> => page.evaluate(() => (window as unknown as { __flip: { stop: () => void } }).__flip.stop());
const lastColour = async (page: Page): Promise<string> => (await readFlip(page)).frames.at(-1)?.colour ?? "none";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function framesPerSecond(page: Page): Promise<number[]> {
  const out: number[] = [];
  let last = await framesDrawn(page);
  let at = Date.now();
  for (let i = 0; i < FPS_WINDOW_S; i += 1) {
    await sleep(MS_PER_SECOND);
    const now = await framesDrawn(page);
    const t = Date.now();
    out.push(((now - last) * MS_PER_SECOND) / (t - at));
    last = now;
    at = t;
  }
  return out;
}

async function tapLatencies(page: Page): Promise<number[]> {
  const box = (await page.getByTestId("device-canvas").boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const out: number[] = [];
  for (let i = 0; i < TAPS; i += 1) {
    const before = await readFlip(page);
    const was = before.frames.at(-1)?.colour;
    expect(["red", "blue"], `before tap ${i}: the flip app is in front`).toContain(was);
    const want = was === "red" ? "blue" : "red";
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    const by = Date.now() + TAP_TIMEOUT_MS;
    let latency: number | null = null;
    while (latency === null && Date.now() < by) {
      await sleep(20);
      const now = await readFlip(page);
      const down = now.downs[before.downs.length];
      if (down === undefined) continue;
      const frame = now.frames.slice(before.frames.length).find((f) => f.at >= down && f.colour === want);
      if (frame !== undefined) latency = frame.at - down;
    }
    expect(latency, `tap ${i}: the ${want} frame within ${TAP_TIMEOUT_MS} ms`).not.toBeNull();
    out.push(latency!);
    await sleep(TAP_GAP_MS);
  }
  return out;
}

/** fps while the flip app animates, then tap latencies with it still; on `page` (A's own window or B's remote one). */
async function deviceSeries(page: Page, simctl: (...a: string[]) => void, udid: string): Promise<{ fps: number[]; taps: number[] }> {
  await installFlipProbe(page);
  simctl("launch", "--terminate-running-process", udid, FLIP_BUNDLE, "--animate");
  await expect.poll(async () => (await readFlip(page)).frames.length, { timeout: UI_MS }).toBeGreaterThan(MIN_FRAMES);
  const fps = await framesPerSecond(page);
  simctl("launch", "--terminate-running-process", udid, FLIP_BUNDLE);
  await expect.poll(() => lastColour(page), { timeout: UI_MS }).toBe("red");
  const taps = await tapLatencies(page);
  await stopFlip(page);
  return { fps, taps };
}

async function deviceRows(two: boolean): Promise<{ r: Rig; metrics: Record<string, number>; rounds: unknown[] }> {
  const flipApp = buildFlipApp();
  sims = createSimSet(1);
  avds = createAvdFixtures([]);
  const udid = sims.devices[0]!.udid;
  const r = await rig({ c: two, aEnv: { AFTERMATH_TEST_DEVICE_SET: sims.set, AFTERMATH_TEST_DEVICE_AUDIT: auditFileOf(avds) } });
  const title = "Remote device perf";
  await createThread(r.a.page, r.alpha, title);
  const simctl = (...args: string[]) => {
    execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, ...args], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  };
  // A's own window: the local reference, same simulator, same app, this run's conditions.
  await openChatDevice(r.a.page, title, udid);
  simctl("install", udid, flipApp);
  const local = await deviceSeries(r.a.page, simctl, udid);
  // B's remote window on the same chat: the device stream through B's proxy.
  const remote = await openRemoteWindow(r.b, r.host.hostId);
  await openChatDevice(remote, title, udid);
  let cValues = 0;
  let cWatch: Stream | null = null;
  if (two) {
    // C streams the chat meanwhile (a turn running through its proxy); its stream is live before
    // B's measurement starts (review M2).
    const cWindow = await openRemoteWindow(r.c!, r.host.hostId);
    const cProxy = track(await proxyRpc(cWindow, r.host.hostId));
    const thread = await createThread(r.a.page, r.alpha, "perf device two clients");
    cWatch = cProxy.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
    await sendRpc(r.a.page, thread.id, `${STREAM_FIXTURE} beside the device`);
    await cWatch.waitFor((v) => v.length > 0, UI_MS);
  }
  const far = await deviceSeries(remote, simctl, udid);
  if (cWatch !== null) {
    cValues = cWatch.values.length;
    expect(cValues, "C's stream carried the turn while B measured").toBeGreaterThan(1);
  }
  await screenshot(remote, two ? "perf-remote-two-clients" : "perf-remote", "b-remote-device");
  const localFps = percentile(local.fps, 50);
  const remoteFps = percentile(far.fps, 50);
  const localInput = percentile(local.taps, 95);
  const remoteInput = percentile(far.taps, 95);
  // Review I1: the spec's line is against the local BUDGET (fps >= 55 - 5, input <= 80 + 20). The
  // local series must itself hold perf-device.ios*, and each row takes the worse of "against this
  // run's local measurement" and "against the local budget".
  const budgets = readBudgetsFile() as Record<string, { min?: number; max?: number }>;
  const fpsFloor = budgets[IOS_FPS_ROW]?.min;
  const inputCeiling = budgets[IOS_INPUT_ROW]?.max;
  expect(typeof fpsFloor === "number" && typeof inputCeiling === "number", `budgets.json has ${IOS_FPS_ROW}.min and ${IOS_INPUT_ROW}.max`).toBe(true);
  expect.soft(localFps, `A's own Device tab holds ${IOS_FPS_ROW} (>= ${fpsFloor})`).toBeGreaterThanOrEqual(fpsFloor!);
  expect.soft(localInput, `A's own Device tab holds ${IOS_INPUT_ROW} (<= ${inputCeiling})`).toBeLessThanOrEqual(inputCeiling!);
  const metrics = {
    deviceFpsDeficit: Math.max(0, localFps - remoteFps, fpsFloor! - remoteFps),
    deviceInputExtraP95Ms: Math.max(0, remoteInput - localInput, remoteInput - inputCeiling!),
  };
  return {
    r,
    metrics,
    rounds: [
      {
        platform: "ios",
        budgets: { fpsFloor, inputCeiling },
        local: { fps: local.fps, taps: local.taps, fpsP50: localFps, inputP95: localInput },
        remote: { fps: far.fps, taps: far.taps, fpsP50: remoteFps, inputP95: remoteInput },
        ...(two ? { cStreamValues: cValues } : {}),
      },
    ],
  };
}

// ---------------------------------------------------------------- process probes (idle, soak)

const cpuSecondsOf = (pid: number): number | null => {
  try {
    const t = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const parts = t.split(":").map(Number);
    return parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts.length === 2 ? parts[0]! * 60 + parts[1]! : parts[0]!;
  } catch {
    return null;
  }
};

const fdCount = (pid: number): number => spawnSync("/usr/sbin/lsof", ["-nP", "-p", String(pid)], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.trim() !== "").length - 1;

/** TCP sockets of `pid` in `state` (ESTABLISHED, LISTEN), optionally only those on `port`. */
const tcpOf = (pid: number, state: string, port?: number): number =>
  spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), port === undefined ? "-iTCP" : `-iTCP:${port}`, `-sTCP:${state}`], { encoding: "utf8" })
    .stdout.split("\n")
    .slice(1)
    .filter((l) => l.trim() !== "").length;

// ---------------------------------------------------------------- tests

test("perf-remote", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const r = await rig({ c: true });
  const { metrics, rounds } = await coreRows(r, false);
  await judge(BUDGET, r.a.page, metrics, rounds, CORE_ROWS);
});

test("perf-remote-device", { tag: PERF_TAG }, async () => {
  test.setTimeout(DEVICE_TEST_MS);
  const { r, metrics, rounds } = await deviceRows(false);
  await judge(BUDGET, r.a.page, metrics, rounds, DEVICE_ROWS);
});

test("perf-remote-two-clients", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const r = await rig({ c: true });
  const { metrics, rounds } = await coreRows(r, true);
  await judge(BUDGET_TWO, r.a.page, metrics, rounds, CORE_ROWS);
});

test("perf-remote-two-clients-device", { tag: PERF_TAG }, async () => {
  test.setTimeout(DEVICE_TEST_MS);
  const { r, metrics, rounds } = await deviceRows(true);
  await judge(BUDGET_TWO, r.a.page, metrics, rounds, DEVICE_ROWS);
});

test("perf-remote-idle", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const r = await rig({ c: false });
  // No clients: B quits (its device stays paired; this process signs as it for the nonce run).
  await r.b.app.close();
  live = live.filter((i) => i !== r.b);
  await sleep(IDLE_AFTER_SETUP_MS);
  const serverPid = await appServerPid(r.a.page);
  const advertPids = () => [...guardPidsFor(r.type), ...dnsSdProcessesFor(r.type).map((l) => Number(l.trim().split(/\s+/)[0]))];
  const advertBefore = new Set(advertPids());
  expect(advertBefore.size, "A's advert runs").toBeGreaterThan(0);
  const browser = browse(r.type);
  await sleep(SAMPLE_EVERY_MS * 3);
  const eventsBefore = browser.events.length;
  // A blind browse would count 0 (a parser that drops lines read 0 before 10:00, advert
  // investigation 2026-12-02): the browser must first have seen A's advert come up.
  expect(browser.events.filter((e) => e.op === "Add").length, `the browse saw A's advert of ${r.type} before the window`).toBeGreaterThan(0);
  const pids = [serverPid, ...advertBefore];
  // perf-idle's shape (review M6): `IDLE_ROUNDS` windows, the median judged. A process of the set
  // that is gone at a window's end (an advert restart) fails the round with its name, never a null.
  type Round = { hostCpuPct: number; serverPct: number; series: Awaited<ReturnType<ReturnType<typeof sampleProcesses>["stop"]>> };
  const rounds: Round[] = [];
  for (let round = 0; round < IDLE_ROUNDS; round += 1) {
    const cpu0 = pids.map(cpuSecondsOf);
    const t0 = Date.now();
    const sampler = sampleProcesses(r.a.app, serverPid, SAMPLE_EVERY_MS);
    await sleep(IDLE_WINDOW_MS);
    const series = await sampler.stop();
    const elapsed = Date.now() - t0;
    const cpu1 = pids.map(cpuSecondsOf);
    const gone = pids.filter((_p, i) => cpu0[i] === null || cpu1[i] === null);
    expect(gone, `round ${round}: every host process (server, advert guard, dns-sd) lived through the window`).toEqual([]);
    const pct = (i: number) => ((cpu1[i]! - cpu0[i]!) * MS_PER_SECOND * PERCENT) / elapsed;
    rounds.push({ hostCpuPct: pids.reduce((s, _p, i) => s + pct(i), 0), serverPct: pct(0), series });
  }
  const series = rounds.map((x) => x.series);
  const hostCpuPct = percentile(rounds.map((x) => x.hostCpuPct), 50);
  // Informational split: the server alone, and the advert's processes (guard, dns-sd).
  const hostCpuPctServer = percentile(rounds.map((x) => x.serverPct), 50);
  const hostCpuPctAdvert = percentile(rounds.map((x) => x.hostCpuPct - x.serverPct), 50);
  const advertAfter = advertPids();
  const restarts = advertAfter.filter((p) => !advertBefore.has(p)).length;
  const windowEvents = browser.events.slice(eventsBefore);
  browser.stop();
  const mdnsSendsOverSchedule = restarts + windowEvents.length;

  // The nonce set: signed requests at a steady rate for longer than one TTL, the set's size each second.
  const sent: number[] = [];
  const sizes: { at: number; size: number; window: number }[] = [];
  const nonceSize = async () => ((await serverDiagnostics(r.a.page, false)) as unknown as { remote: { nonces: number } }).remote.nonces;
  const signedGet = () =>
    new Promise<number>((resolve, reject) => {
      const path = `/files?cap=${randomBytes(8).toString("hex")}`;
      const headers = { ...signedHeaders({ deviceKey: r.bDevice.deviceKey, deviceId: r.bDevice.deviceId, hostId: r.host.hostId, method: "GET", path }), connection: "close" };
      const q = httpRequest({ host: "127.0.0.1", port: r.host.port, path, method: "GET", headers, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      q.on("error", reject);
      q.end();
    });
  const statuses = new Map<number, number>();
  const driveEnd = Date.now() + NONCE_DRIVE_MS;
  const sampling = (async () => {
    while (Date.now() < driveEnd + NONCE_SAMPLE_MS * 2) {
      const size = await nonceSize();
      const at = Date.now();
      sizes.push({ at, size, window: sent.filter((s) => s > at - NONCE_TTL_MS - NONCE_WINDOW_SLACK_MS && s <= at).length });
      await sleep(NONCE_SAMPLE_MS);
    }
  })();
  const gapMs = MS_PER_SECOND / NONCE_RATE_PER_S;
  while (Date.now() < driveEnd) {
    const started = Date.now();
    const status = await signedGet();
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    sent.push(Date.now());
    const wait = gapMs - (Date.now() - started);
    if (wait > 0) await sleep(wait);
  }
  await sampling;
  // Reference (informational): the same server's idle CPU with remote access turned off, so a miss
  // says whether remote access is what costs it.
  ok(await rawRpc(r.a.page, "SetRemoteAccess", { on: false }), "SetRemoteAccess off");
  await sleep(IDLE_SETTLE_MS);
  const off0 = cpuSecondsOf(serverPid);
  const offAt = Date.now();
  await sleep(IDLE_WINDOW_MS);
  const off1 = cpuSecondsOf(serverPid);
  const hostCpuPctRemoteOff = off0 === null || off1 === null ? null : ((off1 - off0) * MS_PER_SECOND * PERCENT) / (Date.now() - offAt);
  const metrics = {
    hostCpuPct,
    hostCpuPctRemoteOff,
    hostCpuPctServer,
    hostCpuPctAdvert,
    mdnsSendsOverSchedule,
    nonceSetMax: Math.max(...sizes.map((s) => s.size)),
    requestsPer60sMax: Math.max(...sizes.map((s) => s.window)),
  };
  // The set did record them (a dead instrument never passes): it held at least one TTL's worth.
  expect(metrics.nonceSetMax).toBeGreaterThan(NONCE_RATE_PER_S * (NONCE_TTL_MS / MS_PER_SECOND) * 0.5);
  await judge(BUDGET_IDLE, r.a.page, metrics, [{ idleWindowMs: IDLE_WINDOW_MS, series, advert: { before: advertBefore.size, browseEventsBefore: eventsBefore, restarts, windowEvents }, nonces: { requests: sent.length, statuses: Object.fromEntries(statuses), sizes: sizes.map((s) => [s.size, s.window]) } }], ["hostCpuPct", "mdnsSendsOverSchedule", "nonceSetMax"]);
});

test("perf-remote-idle-existing", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  // perf-idle's rows, with remote access on and a paired Mac that is not connected.
  // perf-idle's own scenario (helpers/idle-scenario, shared with phase-4b's perf-idle): A has its
  // project already (the rig adds it). Where perf-idle's add-project step leaves one draft panel,
  // A's dock is empty after the rig's Settings rounds, so a new tab (⌘T) gives it that one draft.
  const r = await rig({ c: false });
  await r.b.app.close();
  live = live.filter((i) => i !== r.b);
  expect((await remoteHost(r.a.page, (h) => h.on)).on, "remote access is on for the whole scenario").toBe(true);
  const drafts = r.a.page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
  const { calibrations, windows, metrics } = await idleScenario(r.a, {
    beforeDrafts: async () => {
      if ((await drafts.count()) === 0) await r.a.page.keyboard.press("Meta+KeyT");
      await expect(drafts).toHaveCount(1, { timeout: UI_MS });
    },
    afterTurns: (p) => screenshot(p, BUDGET_EXISTING, "four-panels"),
  });
  expect((await remoteHost(r.a.page, (h) => h.on)).on, "remote access is still on").toBe(true);
  await judge(BUDGET_EXISTING, r.a.page, metrics, [{ calibrations }, ...windows], ["rafCallsPerSec", "rendererCpuPct", "mainCpuPct", "serverCpuPct", "longTasks"]);
});

test("perf-remote-soak", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const r = await rig({ c: false });
  const aServer = await appServerPid(r.a.page);
  const bServer = await appServerPid(r.b.page);
  const cycle = async () => {
    const remote = await openRemoteWindow(r.b, r.host.hostId);
    const p = await proxyRpc(remote, r.host.hostId);
    ok(await p.call("GetAppInfo", {}), "GetAppInfo");
    const w = p.stream("WatchWorkspace", {});
    await w.waitFor((v) => v.length > 0);
    p.close();
    await remote.close();
  };
  type Snap = {
    hostHeapMb: number;
    clientHeapMb: number;
    hostFds: number;
    clientFds: number;
    hostSockets: number;
    clientSockets: number;
    hostListeners: number;
    clientListeners: number;
    renderer: { heapUsed: number; nodes: number; jsEventListeners: number };
  };
  const snapOnce = async (): Promise<Snap> => ({
    hostHeapMb: toMb((await serverDiagnostics(r.a.page, true)).memory.heapUsed),
    clientHeapMb: toMb((await serverDiagnostics(r.b.page, true)).memory.heapUsed),
    hostFds: fdCount(aServer),
    clientFds: fdCount(bServer),
    hostSockets: tcpOf(aServer, "ESTABLISHED"),
    clientSockets: tcpOf(bServer, "ESTABLISHED"),
    hostListeners: tcpOf(aServer, "LISTEN"),
    clientListeners: tcpOf(bServer, "LISTEN"),
    renderer: await rendererCounters(r.b.page),
  });
  /** Waits until two GC'd reads of B's renderer heap agree within `STEADY_DELTA_MB` (see the constant). */
  const atRest = async (): Promise<void> => {
    const deadline = Date.now() + STEADY_MAX_MS;
    let last = toMb((await rendererCounters(r.b.page)).heapUsed);
    for (;;) {
      await sleep(SETTLED_GAP_MS);
      const now = toMb((await rendererCounters(r.b.page)).heapUsed);
      if (Math.abs(now - last) < STEADY_DELTA_MB) return;
      if (Date.now() > deadline) throw new Error(`B's renderer heap never came to rest (last reads ${last.toFixed(2)} and ${now.toFixed(2)} MB)`);
      last = now;
    }
  };
  /** Least of `SETTLED_SAMPLES` snapshots, field by field (closes and GCs settle at their own pace), once B's renderer is at rest. */
  const settled = async (): Promise<Snap> => {
    await sleep(SETTLE_MS);
    await atRest();
    const snaps: Snap[] = [];
    for (let i = 0; i < SETTLED_SAMPLES; i += 1) {
      snaps.push(await snapOnce());
      if (i + 1 < SETTLED_SAMPLES) await sleep(SETTLED_GAP_MS);
    }
    const least = (pick: (s: Snap) => number) => Math.min(...snaps.map(pick));
    return {
      hostHeapMb: least((s) => s.hostHeapMb),
      clientHeapMb: least((s) => s.clientHeapMb),
      hostFds: least((s) => s.hostFds),
      clientFds: least((s) => s.clientFds),
      hostSockets: least((s) => s.hostSockets),
      clientSockets: least((s) => s.clientSockets),
      hostListeners: least((s) => s.hostListeners),
      clientListeners: least((s) => s.clientListeners),
      renderer: { heapUsed: least((s) => s.renderer.heapUsed), nodes: least((s) => s.renderer.nodes), jsEventListeners: least((s) => s.renderer.jsEventListeners) },
    };
  };
  await cycle();
  const base = await settled();
  for (let i = 0; i < SOAK_CYCLES; i += 1) await cycle();
  const end = await settled();
  await screenshot(r.b.page, BUDGET_SOAK, "b-after-cycles");
  const heapGrowthMb = toMb(end.renderer.heapUsed - base.renderer.heapUsed);
  const metrics = {
    heapGrowthPct: ((end.renderer.heapUsed - base.renderer.heapUsed) / base.renderer.heapUsed) * PERCENT,
    heapGrowthMb,
    domNodesGrowthPct: ((end.renderer.nodes - base.renderer.nodes) / base.renderer.nodes) * PERCENT,
    listenersBaseline: base.renderer.jsEventListeners,
    listenersGrowth: end.renderer.jsEventListeners - base.renderer.jsEventListeners,
    hostHeapBaselineMb: base.hostHeapMb,
    hostHeapGrowthMb: end.hostHeapMb - base.hostHeapMb,
    clientHeapBaselineMb: base.clientHeapMb,
    clientHeapGrowthMb: end.clientHeapMb - base.clientHeapMb,
    hostFdsGrowth: end.hostFds - base.hostFds,
    clientFdsGrowth: end.clientFds - base.clientFds,
    hostSocketsGrowth: end.hostSockets - base.hostSockets,
    clientSocketsGrowth: end.clientSockets - base.clientSockets,
    hostListenersGrowth: end.hostListeners - base.hostListeners,
    clientListenersGrowth: end.clientListeners - base.clientListeners,
  };
  await judge(BUDGET_SOAK, r.a.page, metrics, [{ cycles: SOAK_CYCLES, base, end }], [
    "heapGrowthPct",
    "domNodesGrowthPct",
    "listenersGrowth",
    "hostHeapGrowthMb",
    "clientHeapGrowthMb",
    "hostFdsGrowth",
    "clientFdsGrowth",
    "hostSocketsGrowth",
    "clientSocketsGrowth",
    "hostListenersGrowth",
    "clientListenersGrowth",
  ]);
});
