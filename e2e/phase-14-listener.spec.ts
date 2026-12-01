// Phase 14 (remote access), Task 4: host identity, the plain LAN listener, the host proof, the
// request-signature check and the Bonjour advert.
//
// How this can fail (written before the code):
// - a fresh install listens beyond loopback or advertises before anyone turned remote access on;
// - remote access turns on while this Mac is signed out (the UI offers it, or the RPC accepts it);
// - On binds, but nothing advertises, the TXT record carries more than `v` and `id` (an account, a
//   name, a key), or the advert is late (discovery must take ≤ 3 s);
// - the LAN listener answers an unsigned request, or one signed by a key it never paired, with
//   anything but a bare 401 (a body, a reason header, a 404 that tells routes apart, a 101);
// - `/hello` signs something other than `aftermath-host-v1 ‖ hostId ‖ c` (a client could not pin
//   the host), or signs with a key other than the one the owner sees;
// - the LAN app shares routes with the loopback app: Better Auth (`/api/auth/*`), the ceremony
//   (`/auth/*`) or the token-guarded `/rpc` answer there, so the loopback token works over Wi-Fi;
// - no caps: a peer holds unlimited unauthenticated sockets, or a slow header keeps one forever;
// - the port changes on Off/On or on a relaunch (paired Macs would lose the host), or the identity
//   is made again;
// - signing out leaves the listener or the advert up (a signed-out Mac stays reachable);
// - a test ever binds a non-loopback address or advertises the real `_aftermath._tcp` type: every
//   instance gets `AFTERMATH_TEST_REMOTE_BIND=127.0.0.1` and its own `_aftermath-e2e-<id>._tcp` (the
//   owner accepted that type showing on the LAN while a test runs). The packaged target ignores test
//   switches, so this spec never runs there;
// - the advert publishes host records of its own and the Mac renames itself (it happened once, with
//   a self-run mDNS responder): adverts go through macOS's mDNSResponder (`dns-sd -R`), and every
//   test fails if ComputerName or LocalHostName changed;
// - the advert outlives the app: after a quit or a SIGKILL, `dns-sd -B` must no longer see it and no
//   `dns-sd` of ours may be left.
//
// Each test runs its instance on a fresh scratch HOME, data dir and Keychain stand-in, window hidden,
// signed in (when it needs to be) through the fake issuer and a headless capture browser.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { browse as dnsSdBrowse, dnsSdProcessesFor, firstInstance, lookup, macNames, presentAfter, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { tapConnectionFor, tapLines } from "./helpers/lan-tap";
import { rawRpc } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, p14, relaunchInstance, UI_MS } from "./helpers/phase14";
import { openSettings } from "./helpers/phase9";
import { serverPid } from "./helpers/project";
import { hello, hostProofVerifies, lanRequest, lanUpgrade, makeDevice, type RawAnswer, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

/** Spec values (contracts `remote.ts`), restated here so a drift fails. */
const DISCOVERY_MS = 3_000;
const SIGN_OUT_REACH_MS = 1_000;
const UNAUTH_IN_FLIGHT_MAX = 16;
const HEADER_TIMEOUT_MS = 5_000;
/** How late after the header timeout the host may cut (its check interval plus scheduling). */
const HEADER_CUT_SLACK_MS = 1_500;
const HOST_ID = /^[a-z2-7]{26}$/;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
/** Headers a bare 401 may carry: framing only, never a reason. */
const FRAMING_HEADERS = new Set(["date", "connection", "content-length", "keep-alive", "transfer-encoding"]);
const POLL_MS = 50;
const ABSENT_WAIT_MS = 3_000;

const SECTION_TITLE = "Remote access";
const COPY_SIGN_IN_FIRST = "Sign in to turn on remote access";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

test.describe.configure({ mode: "serial" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

type RemoteHost = {
  on: boolean;
  hostId: string | null;
  hostPub: string | null;
  port: number | null;
  hostName: string;
  pairing: unknown;
  connected: unknown[];
};

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let scratch: string[] = [];

const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

test.afterEach(async () => {
  const names = macNames();
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  stopDnsSd();
  expect(names, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

test.afterAll(() => writeReport());

// The owner's Mac must keep its names (2026-12-01: a self-run mDNS responder once made it rename
// itself). Read before the first test; every test fails if they changed.
let namesBefore: ReturnType<typeof macNames> | undefined;
test.beforeAll(() => {
  namesBefore = macNames();
});


// ---------------------------------------------------------------- the rig

/** One service type per test: parallel or stale runs and a real Aftermath never see each other. */
const testType = (): { env: string } => ({ env: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp` });

/** The advert of `type` as the LAN resolves it (≤ `ms` to appear), with the ms it took to show. */
const firstAdvert = async (type: string, ms: number): Promise<{ name: string; port: number; txt: Record<string, string>; afterMs: number } | null> => {
  const found = await firstInstance(type, ms);
  if (found === null) return null;
  const resolved = await lookup(found.name, type, UI_MS);
  return resolved === null ? null : { name: found.name, port: resolved.port, txt: resolved.txt, afterMs: found.afterMs };
};

/** TCP listeners of a pid as `host:port` (lsof). */
const listenersOf = (pid: number): string[] => {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
};
const portOf = (listener: string): number => Number(listener.slice(listener.lastIndexOf(":") + 1));

const authEnv = (): Record<string, string> => {
  if (issuer === undefined) throw new Error("no fake issuer");
  return { AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" };
};

/** A remote-ready instance: loopback bind, its own service type, a LAN tap, the fake issuer. */
const launchHost = async (opts: { auth?: boolean } = {}) => {
  const type = testType();
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-lan-"));
  scratch.push(dir);
  const tap = join(dir, "lan-tap.jsonl");
  if (opts.auth !== false) {
    issuer = await startFakeIssuer();
    browser = await captureBrowser();
  }
  const env = {
    AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
    AFTERMATH_TEST_BONJOUR_TYPE: type.env,
    AFTERMATH_TEST_LAN_TAP: tap,
    ...(opts.auth === false ? {} : authEnv()),
  };
  const inst = track(await launchInstance("A", { env }));
  return { inst, type, tap };
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page);
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await expect(section.getByRole("heading", { name: SECTION_TITLE })).toBeVisible();
  return section;
};

/** Settings → Sign-in, the fake client saved, then a full Google sign-in as the owner. */
const signInOwner = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page);
  const section = panel.getByTestId("settings-sign-in");
  await section.getByTestId("google-client-id").fill(FAKE_CLIENT.clientId);
  await section.getByTestId("google-client-secret").fill(FAKE_CLIENT.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  await section.getByTestId("sign-in-google").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(0);
  const url = (await capturedUrls(inst)).at(-1)!;
  issuer!.setNextLogin("owner");
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  const owner = FAKE_ACCOUNTS.owner;
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${owner.name} · ${owner.email}`, { timeout: UI_MS });
};

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** The newest `WatchRemoteHost` value that satisfies `until` (the first one when none given). */
const remoteHost = async (page: Page, until: (h: RemoteHost) => boolean = () => true): Promise<RemoteHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as RemoteHost)), ms: UI_MS })) as RemoteHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

/** Settings → Remote access → On, then the host as the server reports it. */
const turnOn = async (inst: Instance, t: string): Promise<RemoteHost> => {
  const section = await remoteSection(inst.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  const host = await remoteHost(inst.page, (h) => h.on);
  await expect(section.getByTestId("remote-port")).toHaveText(String(host.port), { timeout: UI_MS });
  await expect(section.getByTestId("remote-host-name")).toHaveText(host.hostName);
  await screenshot(inst.page, t, "on");
  return host;
};

/** A 401 that says nothing: no body and only framing headers. */
const expectBare401 = (label: string, a: RawAnswer): { label: string; status: number; bodyBytes: number; headers: string[] } => {
  const headers = Object.keys(a.headers).sort();
  expect(a.status, label).toBe(HTTP_UNAUTHORIZED);
  expect(a.body.length, `${label}: body`).toBe(0);
  expect(headers.filter((h) => !FRAMING_HEADERS.has(h)), `${label}: reason headers`).toEqual([]);
  return { label, status: a.status, bodyBytes: a.body.length, headers };
};

const waitFor = async (check: () => boolean, ms: number): Promise<number | null> => {
  const started = Date.now();
  while (Date.now() - started <= ms) {
    if (check()) return Date.now() - started;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return null;
};

/** A raw TCP connection to the LAN port that resolves once open. */
const openRaw = (port: number): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port }, () => resolve(s));
    s.once("error", reject);
  });

/** When the socket ends (any reason), in ms after `since`; `null` while it is open. */
const endedAt = (s: Socket, since: number): (() => number | null) => {
  let at: number | null = null;
  const mark = () => {
    at ??= Date.now() - since;
  };
  s.on("close", mark);
  s.on("error", mark);
  return () => at;
};

// ---------------------------------------------------------------- tests

test("remote-off-by-default", async () => {
  const t = "remote-off-by-default";
  const { inst, type } = await launchHost({ auth: false });
  const port = await inst.serverPort();
  const pid = await serverPid(inst.page);
  const listeners = listenersOf(pid);
  // Only the loopback app (127.0.0.1 and its ::1 sign-in mirror), all on the one loopback port.
  expect(listeners.length).toBeGreaterThan(0);
  expect(listeners.every((l) => portOf(l) === port && (l.startsWith("127.0.0.1:") || l.startsWith("[::1]:")))).toBe(true);
  const host = await remoteHost(inst.page);
  expect(host).toMatchObject({ on: false, hostId: null, hostPub: null, port: null, pairing: null, connected: [] });
  const section = await remoteSection(inst.page);
  await expect(section.getByTestId("remote-access-switch")).toHaveAttribute("data-checked", "false");
  await screenshot(inst.page, t, "off");
  const seen = await presentAfter(type.env, ABSENT_WAIT_MS);
  expect(seen).toEqual([]);
  evidence(t, { listeners, loopbackPort: port, watch: host, advertsSeen: seen.length, browsedMs: ABSENT_WAIT_MS });
});

test("remote-on-needs-sign-in", async () => {
  const t = "remote-on-needs-sign-in";
  const { inst } = await launchHost();
  const section = await remoteSection(inst.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeDisabled();
  await expect(section.getByTestId("remote-access-note")).toHaveText(COPY_SIGN_IN_FIRST);
  await screenshot(inst.page, t, "signed-out");
  const refused = await rawRpc(inst.page, "SetRemoteAccess", { on: true });
  expect(refused).toEqual({ ok: false, tag: "NotSignedIn" });
  const pid = await serverPid(inst.page);
  const port = await inst.serverPort();
  const listeners = listenersOf(pid);
  expect(listeners.every((l) => portOf(l) === port)).toBe(true);
  const host = await remoteHost(inst.page);
  expect(host.on).toBe(false);
  expect(host.hostId).toBeNull();
  evidence(t, { rpc: refused, listeners, watch: host });
});

test("remote-on-listener-and-advert", async () => {
  const t = "remote-on-listener-and-advert";
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const browsing = firstAdvert(type.env, DISCOVERY_MS);
  const host = await turnOn(inst, t);
  expect(host.hostId).toMatch(HOST_ID);
  expect(host.hostPub).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Number.isInteger(host.port) && host.port! > 0).toBe(true);
  const pid = await serverPid(inst.page);
  const listeners = listenersOf(pid);
  // The test bind: the LAN listener is on loopback too, never on a LAN address.
  expect(listeners).toContain(`127.0.0.1:${host.port}`);
  expect(listeners.every((l) => l.startsWith("127.0.0.1:") || l.startsWith("[::1]:"))).toBe(true);
  const found = await browsing;
  expect(found, `no advert of ${type.env} within ${DISCOVERY_MS} ms`).not.toBeNull();
  expect(found!.port).toBe(host.port);
  expect(found!.txt).toEqual({ v: "1", id: host.hostId });
  // The system daemon advertises under the Mac's own name: we publish no host record.
  expect(found!.name).toBe(host.hostName);
  expect(found!.afterMs).toBeLessThanOrEqual(DISCOVERY_MS);
  evidence(t, {
    hostId: host.hostId,
    port: host.port,
    hostName: host.hostName,
    listeners,
    advert: { name: found!.name, type: type.env, port: found!.port, txt: found!.txt, discoveredMs: found!.afterMs },
  });
});

test("remote-unsigned-401", async () => {
  const t = "remote-unsigned-401";
  const { inst, tap } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  const hostId = host.hostId!;
  const answers: ReturnType<typeof expectBare401>[] = [];
  // Unsigned: the RPC upgrade and the three capability routes.
  answers.push(expectBare401("rpc upgrade, unsigned", await lanUpgrade(port, "/rpc")));
  for (const path of ["/files?cap=x", "/device", "/test-report"]) answers.push(expectBare401(`${path}, unsigned`, await lanRequest(port, path)));
  // Signed with a key the host never paired: same answer, route by route.
  const stranger = makeDevice();
  const sign = (method: string, path: string) => signedHeaders({ deviceKey: stranger.deviceKey, deviceId: stranger.deviceId, hostId, method, path });
  answers.push(expectBare401("rpc upgrade, unknown device", await lanUpgrade(port, "/rpc", sign("GET", "/rpc"))));
  for (const path of ["/files?cap=x", "/device", "/test-report"]) {
    answers.push(expectBare401(`${path}, unknown device`, await lanRequest(port, path, { headers: sign("GET", path) })));
  }
  // Malformed headers and a route nobody serves: still a bare 401, never a 404 or a 400.
  answers.push(expectBare401("garbage headers", await lanRequest(port, "/rpc", { headers: { "Aftermath-Device": "x", "Aftermath-Ts": "soon", "Aftermath-Nonce": "?", "Aftermath-Sig": "!" } })));
  answers.push(expectBare401("unknown route", await lanRequest(port, "/nothing-here")));
  answers.push(expectBare401("pair, window closed", await lanUpgrade(port, "/pair")));
  // The sniffer saw each refusal as a status line and no more.
  await expect.poll(() => tapLines(tap).length, { timeout: UI_MS }).toBeGreaterThan(0);
  const fileConn = tapConnectionFor(tap, "GET /files?cap=x HTTP/1.1");
  expect(fileConn).toBeDefined();
  expect(fileConn!.out.toString("latin1")).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);
  evidence(t, { port, answers, tapLines: tapLines(tap).length, unknownDevice: stranger.deviceId });
});

test("remote-host-proof", async () => {
  const t = "remote-host-proof";
  const { inst } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const c = randomBytes(16).toString("base64url");
  const answer = await hello(host.port!, c);
  expect(answer.status).toBe(HTTP_OK);
  expect(answer.json).not.toBeNull();
  expect(Object.keys(answer.json!).sort()).toEqual(["hostId", "sig"]);
  expect(answer.json!.hostId).toBe(host.hostId);
  expect(hostProofVerifies(host.hostPub!, host.hostId!, c, answer.json!.sig!)).toBe(true);
  // The proof is bound to the challenge: it does not verify for another one.
  const other = randomBytes(16).toString("base64url");
  expect(hostProofVerifies(host.hostPub!, host.hostId!, other, answer.json!.sig!)).toBe(false);
  // The client reads the host's clock from this answer (Task 8).
  expect(typeof answer.headers.date).toBe("string");
  // No challenge, an empty one or an oversized one: a bare 401.
  const refusals = [
    expectBare401("no challenge", await lanRequest(host.port!, "/hello")),
    expectBare401("empty challenge", await lanRequest(host.port!, "/hello?c=")),
    expectBare401("oversized challenge", await lanRequest(host.port!, `/hello?c=${"a".repeat(1024)}`)),
  ];
  evidence(t, { hostId: host.hostId, hostPub: host.hostPub, challenge: c, sig: answer.json!.sig, verifies: true, otherChallengeVerifies: false, refusals });
});

test("remote-no-auth-routes-on-lan", async () => {
  const t = "remote-no-auth-routes-on-lan";
  const { inst } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  const token = await inst.page.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const answers = [
    expectBare401("/api/auth/ok", await lanRequest(port, "/api/auth/ok")),
    expectBare401("/auth/begin", await lanRequest(port, "/auth/begin")),
    expectBare401("/auth/done", await lanRequest(port, "/auth/done")),
    expectBare401("/rpc?token=<loopback token>", await lanUpgrade(port, `/rpc?token=${encodeURIComponent(token)}`)),
  ];
  // Control: the same token upgrades on the loopback app, so the LAN refusal is the LAN's own.
  const loopback = await rawRpc(inst.page, "GetSignInOptions", {});
  expect(loopback.ok).toBe(true);
  // And the other way: the LAN app's routes are not on the loopback app (token or not).
  const loopbackPort = await inst.serverPort();
  const helloOnLoopback = await lanRequest(loopbackPort, `/hello?c=probe&token=${encodeURIComponent(token)}`);
  expect(helloOnLoopback.status).toBe(HTTP_NOT_FOUND);
  evidence(t, { port, answers, helloOnLoopbackStatus: helloOnLoopback.status });
});

test("remote-caps", async () => {
  const t = "remote-caps";
  const { inst } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  // Sixteen unauthenticated requests in flight: each sends half a request line and waits.
  const held: Socket[] = [];
  for (let i = 0; i < UNAUTH_IN_FLIGHT_MAX; i++) {
    const s = await openRaw(port);
    s.on("error", () => undefined);
    s.write(`GET /hello?c=held${i} HTTP/1.1\r\n`);
    held.push(s);
  }
  // The seventeenth is refused: its connection ends with no answer.
  const extra = await openRaw(port).catch(() => null);
  let extraAnswer = "";
  let extraEnded = false;
  if (extra !== null) {
    extra.on("error", () => undefined);
    extra.on("data", (d: Buffer) => (extraAnswer += d.toString("latin1")));
    const ended = endedAt(extra, Date.now());
    extra.write(`GET /hello?c=extra HTTP/1.1\r\nHost: x\r\n\r\n`);
    extraEnded = (await waitFor(() => ended() !== null, UI_MS)) !== null;
  }
  expect(extra === null || extraEnded).toBe(true);
  expect(extraAnswer.startsWith("HTTP/1.1 200")).toBe(false);
  for (const s of held) s.destroy();
  // Once those are gone, a hello answers again.
  await expect.poll(async () => (await hello(port, "after").catch(() => null))?.status ?? 0, { timeout: UI_MS }).toBe(HTTP_OK);
  // A slow header: one byte a second; the host cuts it after the header timeout.
  const slow = await openRaw(port);
  slow.on("error", () => undefined);
  const started = Date.now();
  const slowEnded = endedAt(slow, started);
  slow.write("GET /hello?c=slow HTTP/1.1\r\nX-Slow: ");
  const drip = setInterval(() => {
    if (!slow.destroyed) slow.write("a");
  }, 1_000);
  const cutAfter = await waitFor(() => slowEnded() !== null, HEADER_TIMEOUT_MS + HEADER_CUT_SLACK_MS + 2_000);
  clearInterval(drip);
  slow.destroy();
  expect(cutAfter).not.toBeNull();
  const cutMs = slowEnded()!;
  expect(cutMs).toBeGreaterThanOrEqual(HEADER_TIMEOUT_MS - POLL_MS);
  expect(cutMs).toBeLessThanOrEqual(HEADER_TIMEOUT_MS + HEADER_CUT_SLACK_MS);
  evidence(t, { port, held: held.length, seventeenthRefused: true, seventeenthAnswer: extraAnswer.split("\r\n")[0] ?? "", slowHeaderCutMs: cutMs, headerTimeoutMs: HEADER_TIMEOUT_MS });
});

test("remote-port-persisted", async () => {
  const t = "remote-port-persisted";
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const first = await turnOn(inst, t);
  const section = await remoteSection(inst.page);
  const toggle = section.getByTestId("remote-access-switch");
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  const off = await remoteHost(inst.page, (h) => !h.on);
  const pid = await serverPid(inst.page);
  expect(listenersOf(pid)).not.toContain(`127.0.0.1:${first.port}`);
  // Off keeps the identity and the port (shown, not listening).
  expect(off.hostId).toBe(first.hostId);
  expect(off.port).toBe(first.port);
  await screenshot(inst.page, t, "off");
  await toggle.click();
  const again = await remoteHost(inst.page, (h) => h.on);
  expect(again.port).toBe(first.port);
  expect(again.hostId).toBe(first.hostId);
  expect(again.hostPub).toBe(first.hostPub);
  // A relaunch: still signed in, still on, same port and identity, advertised again.
  const next = await relaunchInstance(inst);
  live = live.filter((i) => i !== inst);
  track(next);
  const browsing = firstAdvert(type.env, DISCOVERY_MS + UI_MS);
  const relaunched = await remoteHost(next.page, (h) => h.on);
  expect(relaunched.port).toBe(first.port);
  expect(relaunched.hostId).toBe(first.hostId);
  expect(relaunched.hostPub).toBe(first.hostPub);
  expect(listenersOf(await serverPid(next.page))).toContain(`127.0.0.1:${first.port}`);
  const found = await browsing;
  expect(found).not.toBeNull();
  expect(found!.txt).toEqual({ v: "1", id: first.hostId });
  const proof = await hello(first.port!, "relaunch");
  expect(hostProofVerifies(first.hostPub!, first.hostId!, "relaunch", proof.json?.sig ?? "")).toBe(true);
  await screenshot(next.page, t, "relaunched");
  evidence(t, { port: first.port, hostId: first.hostId, afterOffOn: again.port, afterRelaunch: relaunched.port, advertAfterRelaunch: found!.txt });
});

test("remote-sign-out-closes", async () => {
  const t = "remote-sign-out-closes";
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const pid = await serverPid(inst.page);
  // Watch the advert: its removal (`Rmv`, after the daemon's goodbye) is the "advert gone" moment.
  const watcher = dnsSdBrowse(type.env);
  expect(await waitFor(() => watcher.present().length > 0, DISCOVERY_MS)).not.toBeNull();
  const panel = await openSettings(inst.page);
  const started = Date.now();
  await panel.getByTestId("settings-sign-in").getByTestId("sign-out").click();
  const listenerGoneMs = await waitFor(() => !listenersOf(pid).includes(`127.0.0.1:${host.port}`), SIGN_OUT_REACH_MS + UI_MS);
  await waitFor(() => watcher.present().length === 0, SIGN_OUT_REACH_MS + 2_000);
  watcher.stop();
  expect(listenerGoneMs).not.toBeNull();
  expect(listenerGoneMs!).toBeLessThanOrEqual(SIGN_OUT_REACH_MS);
  const removed = watcher.events.find((e) => e.op === "Rmv");
  expect(removed).toBeDefined();
  const advertGoneMs = removed!.at - started;
  expect(advertGoneMs).toBeLessThanOrEqual(SIGN_OUT_REACH_MS);
  const section = await remoteSection(inst.page);
  await expect(section.getByTestId("remote-access-switch")).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await expect(section.getByTestId("remote-access-switch")).toBeDisabled();
  await expect(section.getByTestId("remote-access-note")).toHaveText(COPY_SIGN_IN_FIRST);
  const after = await remoteHost(inst.page, (h) => !h.on);
  await screenshot(inst.page, t, "signed-out");
  const seen = await presentAfter(type.env, ABSENT_WAIT_MS);
  expect(seen).toEqual([]);
  expect(dnsSdProcessesFor(type.env)).toEqual([]);
  evidence(t, { port: host.port, listenerGoneMs, advertGoneMs, watchAfter: { on: after.on }, advertsAfter: seen.length });
});

test("remote-advert-gone-after-quit-and-sigkill", async () => {
  const t = "remote-advert-gone-after-quit-and-sigkill";
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  expect(await firstAdvert(type.env, DISCOVERY_MS)).not.toBeNull();
  // Quit: the advert and its dns-sd are gone.
  const quitWatch = dnsSdBrowse(type.env);
  expect(await waitFor(() => quitWatch.present().length > 0, DISCOVERY_MS)).not.toBeNull();
  await inst.app.close();
  const quitGoneMs = await waitFor(() => quitWatch.present().length === 0, UI_MS);
  quitWatch.stop();
  expect(quitGoneMs, "the advert outlived a quit app").not.toBeNull();
  expect(await waitFor(() => dnsSdProcessesFor(type.env).length === 0, UI_MS)).not.toBeNull();
  // Relaunch (same HOME and data): remote access resumes, advertised again.
  const next = await relaunchInstance(inst);
  live = live.filter((i) => i !== inst);
  track(next);
  const resumed = await remoteHost(next.page, (h) => h.on);
  expect(resumed.port).toBe(host.port);
  expect(await firstAdvert(type.env, DISCOVERY_MS + UI_MS)).not.toBeNull();
  // SIGKILL: the whole app (main and server) dies with no JS run; the guard's stdin closes.
  const serverPidNow = await serverPid(next.page);
  const mainPid = next.app.process().pid!;
  const watcher = dnsSdBrowse(type.env);
  expect(await waitFor(() => watcher.present().length > 0, DISCOVERY_MS)).not.toBeNull();
  const killedAt = Date.now();
  process.kill(serverPidNow, "SIGKILL");
  process.kill(mainPid, "SIGKILL");
  const goneMs = await waitFor(() => watcher.present().length === 0, UI_MS);
  watcher.stop();
  expect(goneMs, "the advert outlived a SIGKILLed app").not.toBeNull();
  expect(await waitFor(() => dnsSdProcessesFor(type.env).length === 0, UI_MS)).not.toBeNull();
  const seen = await presentAfter(type.env, ABSENT_WAIT_MS);
  expect(seen).toEqual([]);
  evidence(t, { port: host.port, advertGoneAfterQuitMs: quitGoneMs, advertGoneAfterSigkillMs: goneMs, killedAt, dnsSdLeft: dnsSdProcessesFor(type.env).length, advertsAfter: seen.length });
});
