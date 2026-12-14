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
// signed in (when it needs to be) to an Aftermath account through the fake auth Worker and a
// headless capture browser.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { advertGuardPidsFor, browse as dnsSdBrowse, type DnsSdOptions, dnsSdProcessesFor, firstInstance, guardPidsFor, lookup, type MacNames, macNameGuard, macNames, morningTimeZone, presentAfter, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { tapConnectionFor, tapLines } from "./helpers/lan-tap";
import { rawRpc } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, p14, relaunchInstance, UI_MS } from "./helpers/phase14";
import { openSettings } from "./helpers/phase9";
import { serverPid } from "./helpers/project";
import { hello, hostProofVerifies, lanRequest, lanUpgrade, makeDevice, type RawAnswer, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

/** Spec values (contracts `remote.ts`), restated here so a drift fails. */
const DISCOVERY_MS = 3_000;
const SIGN_OUT_REACH_MS = 1_000;
/** RFC 6762 §10.1: a querier keeps a goodbye (TTL 0) record for one more second before dropping it. */
const MDNS_GOODBYE_HOLD_MS = 1_000;
const UNAUTH_IN_FLIGHT_MAX = 16;
const HEADER_TIMEOUT_MS = 5_000;
/** How late after the header timeout the host may cut (its check interval plus scheduling). */
const HEADER_CUT_SLACK_MS = 1_500;
const HOST_ID = /^[a-z2-7]{26}$/;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_SWITCHING_PROTOCOLS = 101;
/** A path no LAN route serves: a signed request there reaches the router and gets 404. */
const SIGNED_PROBE_PATH = "/no-such-route";
/** The churner: this many connections every tick, each dropped after `CHURN_HOLD_MS` (≈ 2 000/s). */
const CHURN_BATCH = 20;
const CHURN_TICK_MS = 10;
const CHURN_HOLD_MS = 50;
const CHURN_PROBES = 20;
/** The probes are spread over ≈ 3 s of churn. */
const CHURN_PROBE_GAP_MS = 150;
const CHURN_MIN_CONNECTIONS = 2_000;
/** contracts `ADVERT_RETRY_DELAYS_MS`: the first delay, and the whole ladder. */
const ADVERT_FIRST_RETRY_MS = 1_000;
const ADVERT_RETRY_TOTAL_MS = 1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 5 * 3_000;
const RETRY_TEST_SLACK_MS = 90_000;
/** `AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS` for the in-flight cap test. */
const VERIFY_DELAY_MS = 2_000;
const IN_FLIGHT_SETTLE_MS = 300;
/** `contracts` `DB_FILE`. */
const DB_FILE = "aftermath.db";
/** Headers a bare 401 may carry: framing only, never a reason. */
const FRAMING_HEADERS = new Set(["date", "connection", "content-length", "keep-alive", "transfer-encoding"]);
const POLL_MS = 50;
const ABSENT_WAIT_MS = 3_000;

const SECTION_TITLE = "Remote access";
const COPY_SIGN_IN_FIRST = "Sign in to turn on remote access";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

// In order, one test at a time ("default", not parallel): its tests advertise this Mac over Bonjour
// (dns-sd), and two of its adverts at once could collide and have macOS rename the Mac. Not serial:
// each test sets up and tears down its own rig, so one failure must not skip the tests after it.
// The rename guard keeps its baseline, flag and checks in files (`macNameGuard`), so they outlive
// the worker restart a failure causes.
test.describe.configure({ mode: "default" });
const SPEC = "phase-14-listener";
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

type RemoteHost = {
  on: boolean;
  hostId: string | null;
  hostPub: string | null;
  port: number | null;
  hostName: string;
  pairing: unknown;
  connected: unknown[];
  problem: "advert-retrying" | "advert-failed" | null;
  notice: "identity-reset" | null;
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
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  stopDnsSd();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
  // After teardown (adverts withdrawn, guards ended) and a settling wait: a conflict takes seconds
  // to turn into a rename (2.7 s in the 2026-12-01 incident), so a read before it would miss one.
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const after = macNames();
  guard().check(info.title, namesBefore, after);
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});

// The owner's Mac must keep its names (2026-12-01: a self-run mDNS responder once made it rename
// itself). Read before the first test; checked after every test's teardown and once at the end. A
// change stops the rest of the spec: no further advert runs on a Mac that just renamed itself.
const NAMES_SETTLE_MS = 5_000;
const guard = () => macNameGuard(test.info().project.outputDir, SPEC);
let namesBefore: MacNames;
test.beforeAll(() => {
  namesBefore = guard().baseline();
});
test.beforeEach(() => {
  test.skip(guard().renamed(), "this Mac's names changed during an earlier test: no further adverts");
});
test.afterAll(async () => {
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const final = macNames();
  evidence("phase-14-listener-mac-names", { before: namesBefore, perTest: guard().checks(), final, unchanged: JSON.stringify(final) === JSON.stringify(namesBefore) && !guard().renamed() });
  writeReport();
  expect(final, "this Mac's names changed by the end of the spec").toEqual(namesBefore);
});

// ---------------------------------------------------------------- the rig

/** One service type per test: parallel or stale runs and a real Aftermath never see each other. */
const testType = (): { env: string } => ({ env: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp` });

/** The advert of `type` as the LAN resolves it (≤ `ms` to appear), with the ms it took to show. */
const firstAdvert = async (
  type: string,
  ms: number,
  opts: DnsSdOptions = {},
): Promise<{ name: string; target: string; port: number; txt: Record<string, string>; afterMs: number } | null> => {
  const found = await firstInstance(type, ms, opts);
  if (found === null) return null;
  const resolved = await lookup(found.name, type, UI_MS, opts);
  return resolved === null ? null : { name: found.name, target: resolved.target, port: resolved.port, txt: resolved.txt, afterMs: found.afterMs };
};

/** TCP listeners of a pid as `host:port` (lsof). */
const listenersOf = (pid: number): string[] => {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
};
const portOf = (listener: string): number => Number(listener.slice(listener.lastIndexOf(":") + 1));

const authEnv = (): Record<string, string> => {
  if (issuer === undefined) throw new Error("no fake auth Worker");
  return { AFTERMATH_AUTH_URL: issuer.authUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" };
};

/** A remote-ready instance: loopback bind, its own service type, a LAN tap, the fake auth Worker. */
const launchHost = async (opts: { auth?: boolean; env?: Record<string, string> } = {}) => {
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
    ...(opts.env ?? {}),
  };
  const inst = track(await launchInstance("A", { env }));
  return { inst, type, tap, dir };
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "remote");
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await expect(section.getByRole("heading", { name: SECTION_TITLE })).toBeVisible();
  return section;
};

/** Settings → Sign-in, then a full Aftermath account sign-in as the owner. */
const signInOwner = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  await section.getByTestId("sign-in-aftermath").click();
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

/**
 * A raw TCP connection to the LAN port that resolves once open. It reads (and drops) what the host
 * sends: a paused socket never sees the host's FIN, so it would never report `close`.
 */
const openRaw = (port: number): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port }, () => resolve(s));
    s.once("error", reject);
    s.resume();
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
  // The SRV target is the Mac's own mDNS host name, which only the system daemon publishes: the
  // advert brings no host record of ours. The instance name is the Computer Name.
  expect(found!.target).toBe(`${macNames().localHostName}.local.`);
  expect(found!.name).toBe(host.hostName);
  expect(found!.afterMs).toBeLessThanOrEqual(DISCOVERY_MS);
  evidence(t, {
    hostId: host.hostId,
    port: host.port,
    hostName: host.hostName,
    listeners,
    advert: { name: found!.name, target: found!.target, type: type.env, port: found!.port, txt: found!.txt, discoveredMs: found!.afterMs },
  });
});

/**
 * Remote advert investigation (2026-12-02): `dns-sd -B` space-pads an hour before 10, and the
 * browse parser read only lines starting with a non-space, so before 10:00 no advert was ever seen.
 * The browse prints in a zone where it is 0x:xx now, so this holds at any hour of the run.
 */
test("remote-advert-seen-before-ten", async () => {
  const t = "remote-advert-seen-before-ten";
  const morning = morningTimeZone();
  expect(morning.hour, `${morning.zone} is not before 10:00 now`).toBeLessThan(10);
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const browsing = firstAdvert(type.env, DISCOVERY_MS, { tz: morning.zone });
  const host = await turnOn(inst, t);
  const found = await browsing;
  expect(found, `no advert of ${type.env} within ${DISCOVERY_MS} ms (browse in ${morning.zone})`).not.toBeNull();
  expect(found!.name).toBe(host.hostName);
  expect(found!.port).toBe(host.port);
  expect(found!.txt).toEqual({ v: "1", id: host.hostId });
  evidence(t, { zone: morning.zone, hour: morning.hour, advert: { name: found!.name, port: found!.port, txt: found!.txt, discoveredMs: found!.afterMs } });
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
  // `contract`: the host's contract version (added with the iPhone host side, ffb3720fe), read by a
  // client before it links. Nothing else rides on the unauthenticated answer.
  expect(Object.keys(answer.json!).sort()).toEqual(["contract", "hostId", "sig"]);
  expect(typeof (answer.json as Record<string, unknown>).contract, "the contract version is a string").toBe("string");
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
  // Signed by a paired device (seeded), so the guard lets them through: absent routes answer 404,
  // which proves they are not mounted (a refusal would be 401).
  const device = makeDevice();
  seedPairedDevice(join(inst.dataDir, DB_FILE), device);
  const signedFor = (method: string, path: string) =>
    signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: host.hostId!, method, path });
  const absent: { path: string; status: number }[] = [];
  for (const path of ["/api/auth/ok", "/auth/begin", "/auth/done"]) {
    const answer = await lanRequest(port, path, { headers: signedFor("GET", path) });
    expect(answer.status, `${path} answered as if mounted`).toBe(HTTP_NOT_FOUND);
    absent.push({ path, status: answer.status });
  }
  // `/rpc` is the LAN app's own route since Task 9: a paired device's signed upgrade is served
  // (its access is then the access table's), an unknown device's is a bare 401 like an unsigned
  // one, and the loopback token is never what admits it (unsigned with the token: 401 above).
  const rpcSigned = await lanUpgrade(port, "/rpc", signedFor("GET", "/rpc"));
  expect(rpcSigned.status, "a paired device's signed /rpc upgrade").toBe(HTTP_SWITCHING_PROTOCOLS);
  const stranger = makeDevice();
  answers.push(
    expectBare401(
      "/rpc signed by an unknown device",
      await lanUpgrade(port, "/rpc", signedHeaders({ deviceKey: stranger.deviceKey, deviceId: stranger.deviceId, hostId: host.hostId!, method: "GET", path: "/rpc" })),
    ),
  );
  // Control: the same token upgrades on the loopback app, so the LAN refusal is the LAN's own.
  const loopback = await rawRpc(inst.page, "GetSignInOptions", {});
  expect(loopback.ok).toBe(true);
  // And the other way: the LAN app's routes are not on the loopback app (token or not).
  const loopbackPort = await inst.serverPort();
  const helloOnLoopback = await lanRequest(loopbackPort, `/hello?c=probe&token=${encodeURIComponent(token)}`);
  expect(helloOnLoopback.status).toBe(HTTP_NOT_FOUND);
  evidence(t, { port, answers, signedAbsent: absent, signedRpcStatus: rpcSigned.status, helloOnLoopbackStatus: helloOnLoopback.status });
});

test("remote-caps", async () => {
  const t = "remote-caps";
  const { inst } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  // A paired device (seeded: pairing is Task 5): its signed requests must get through every cap.
  const device = makeDevice();
  seedPairedDevice(join(inst.dataDir, DB_FILE), device);
  const signedProbe = async (label: string) => {
    const started = Date.now();
    const answer = await lanRequest(port, SIGNED_PROBE_PATH, {
      headers: signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: host.hostId!, method: "GET", path: SIGNED_PROBE_PATH }),
    });
    // Past the guard: no route there yet, so 404 (a refusal would be 401).
    expect(answer.status, `${label}: a signed request is refused`).toBe(HTTP_NOT_FOUND);
    return { label, status: answer.status, ms: Date.now() - started };
  };
  const probes = [await signedProbe("idle")];
  // 1. Keep-alive /hello from a keyless peer: every unsigned answer ends its connection.
  const keepAlive: Socket[] = [];
  const keepAliveEnded: (() => number | null)[] = [];
  for (let i = 0; i < UNAUTH_IN_FLIGHT_MAX; i++) {
    const s = await openRaw(port);
    s.on("error", () => undefined);
    keepAliveEnded.push(endedAt(s, Date.now()));
    s.write(`GET /hello?c=keep${i} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`);
    keepAlive.push(s);
  }
  expect(await waitFor(() => keepAliveEnded.every((e) => e() !== null), UI_MS), "a keep-alive /hello connection stayed open").not.toBeNull();
  probes.push(await signedProbe("after 16 keep-alive hellos"));
  // 2. Slow bodies: a POST that promises a gigabyte and trickles it. Refused at once, connection ended.
  const slowBodies: Socket[] = [];
  const slowBodyEnded: (() => number | null)[] = [];
  for (let i = 0; i < UNAUTH_IN_FLIGHT_MAX; i++) {
    const s = await openRaw(port);
    s.on("error", () => undefined);
    slowBodyEnded.push(endedAt(s, Date.now()));
    s.write(`POST /files?cap=x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000\r\n\r\nab`);
    slowBodies.push(s);
  }
  const drips = setInterval(() => {
    for (const s of slowBodies) if (!s.destroyed) s.write("a");
  }, 500);
  const slowBodiesEndedMs = await waitFor(() => slowBodyEnded.every((e) => e() !== null), UI_MS);
  clearInterval(drips);
  expect(slowBodiesEndedMs, "a slow-body connection stayed open").not.toBeNull();
  probes.push(await signedProbe("after 16 slow bodies"));
  // 3. Sixteen held half-written requests: a 17th connection evicts the oldest; nothing locks out.
  const held: Socket[] = [];
  const heldEnded: (() => number | null)[] = [];
  for (let i = 0; i < UNAUTH_IN_FLIGHT_MAX; i++) {
    const s = await openRaw(port);
    s.on("error", () => undefined);
    heldEnded.push(endedAt(s, Date.now()));
    s.write(`GET /hello?c=held${i} HTTP/1.1\r\n`);
    held.push(s);
  }
  probes.push(await signedProbe("with 16 held"));
  expect(await waitFor(() => heldEnded[0]!() !== null, UI_MS), "the oldest held connection was not evicted").not.toBeNull();
  const helloWhileHeld = await hello(port, "whileheld");
  expect(helloWhileHeld.status).toBe(HTTP_OK);
  for (const s of [...keepAlive, ...slowBodies, ...held]) s.destroy();
  // 4. Churn: a keyless peer opens and drops connections as fast as it can; every one of 20
  // signed requests from the paired device still gets through.
  let churning = true;
  let churned = 0;
  const churn = async () => {
    while (churning) {
      for (let i = 0; i < CHURN_BATCH; i++) {
        const c = connect({ host: "127.0.0.1", port });
        c.on("error", () => undefined);
        c.resume();
        setTimeout(() => c.destroy(), CHURN_HOLD_MS);
        churned += 1;
      }
      await new Promise((r) => setTimeout(r, CHURN_TICK_MS));
    }
  };
  const churner = churn();
  const churnProbes: { status: number; ms: number }[] = [];
  for (let i = 0; i < CHURN_PROBES; i++) {
    const started = Date.now();
    const answer = await lanRequest(port, SIGNED_PROBE_PATH, {
      headers: signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: host.hostId!, method: "GET", path: SIGNED_PROBE_PATH }),
    }).catch(() => ({ status: 0 }));
    churnProbes.push({ status: answer.status, ms: Date.now() - started });
    await new Promise((r) => setTimeout(r, CHURN_PROBE_GAP_MS));
  }
  churning = false;
  await churner;
  // The probes spanned the churn: thousands of connections, not a handful.
  expect(churned).toBeGreaterThanOrEqual(CHURN_MIN_CONNECTIONS);
  expect(churnProbes.map((p) => p.status), "a signed request was lost to the churn").toEqual(Array(CHURN_PROBES).fill(HTTP_NOT_FOUND));
  // 4. A replayed signed request (same nonce): refused.
  const replayHeaders = signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: host.hostId!, method: "GET", path: SIGNED_PROBE_PATH });
  expect((await lanRequest(port, SIGNED_PROBE_PATH, { headers: replayHeaders })).status).toBe(HTTP_NOT_FOUND);
  expectBare401("replayed signed request", await lanRequest(port, SIGNED_PROBE_PATH, { headers: replayHeaders }));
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
  evidence(t, {
    port,
    signedProbes: probes,
    keepAliveHellosClosed: keepAlive.length,
    slowBodiesClosedMs: slowBodiesEndedMs,
    heldEvictedOldest: true,
    helloWhileHeld: helloWhileHeld.status,
    replayRefused: true,
    churn: { connections: churned, probes: churnProbes },
    slowHeaderCutMs: cutMs,
    headerTimeoutMs: HEADER_TIMEOUT_MS,
  });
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
  // serverPid closed the Settings modal (it covers the status line): reopen it.
  await (await remoteSection(inst.page)).getByTestId("remote-access-switch").click();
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
  const panel = await openSettings(inst.page, "accounts");
  const started = Date.now();
  await panel.getByTestId("settings-sign-in").getByTestId("sign-out").click();
  // Both watched at once from the click: the listener closing, and the advert's withdrawal (its
  // registering dns-sd gone: the daemon sends the goodbye then).
  let listenerGoneMs: number | null = null;
  let withdrawnMs: number | null = null;
  await waitFor(() => {
    listenerGoneMs ??= listenersOf(pid).includes(`127.0.0.1:${host.port}`) ? null : Date.now() - started;
    withdrawnMs ??= dnsSdProcessesFor(type.env).length === 0 ? Date.now() - started : null;
    return listenerGoneMs !== null && withdrawnMs !== null;
  }, SIGN_OUT_REACH_MS + UI_MS);
  await waitFor(() => watcher.present().length === 0, SIGN_OUT_REACH_MS + MDNS_GOODBYE_HOLD_MS + UI_MS);
  watcher.stop();
  expect(listenerGoneMs).not.toBeNull();
  expect(listenerGoneMs!).toBeLessThanOrEqual(SIGN_OUT_REACH_MS);
  expect(withdrawnMs).not.toBeNull();
  expect(withdrawnMs!).toBeLessThanOrEqual(SIGN_OUT_REACH_MS);
  // A browser drops the instance one second after the goodbye (RFC 6762 §10.1: a goodbye record is
  // kept with TTL 1 s), so the LAN's view lags the withdrawal by that hold.
  const removed = watcher.events.find((e) => e.op === "Rmv");
  expect(removed).toBeDefined();
  const advertGoneMs = removed!.at - started;
  expect(advertGoneMs).toBeLessThanOrEqual(SIGN_OUT_REACH_MS + MDNS_GOODBYE_HOLD_MS);
  const section = await remoteSection(inst.page);
  await expect(section.getByTestId("remote-access-switch")).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await expect(section.getByTestId("remote-access-switch")).toBeDisabled();
  await expect(section.getByTestId("remote-access-note")).toHaveText(COPY_SIGN_IN_FIRST);
  const after = await remoteHost(inst.page, (h) => !h.on);
  await screenshot(inst.page, t, "signed-out");
  const seen = await presentAfter(type.env, ABSENT_WAIT_MS);
  expect(seen).toEqual([]);
  expect(dnsSdProcessesFor(type.env)).toEqual([]);
  evidence(t, { port: host.port, listenerGoneMs, withdrawnMs, advertGoneMs, mdnsGoodbyeHoldMs: MDNS_GOODBYE_HOLD_MS, watchAfter: { on: after.on }, advertsAfter: seen.length });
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

test("remote-advert-guard-killed", async () => {
  const t = "remote-advert-guard-killed";
  const { inst, type } = await launchHost();
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  expect(await firstAdvert(type.env, DISCOVERY_MS)).not.toBeNull();
  const device = makeDevice();
  seedPairedDevice(join(inst.dataDir, DB_FILE), device);
  const probe = async () =>
    (
      await lanRequest(port, SIGNED_PROBE_PATH, {
        headers: signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: host.hostId!, method: "GET", path: SIGNED_PROBE_PATH }),
      }).catch(() => ({ status: 0 }))
    ).status;
  const pid = await serverPid(inst.page);
  // Kill only the guard: the server ends its orphaned dns-sd, keeps the listener, and registers the
  // advert again after the first retry delay.
  const guards = guardPidsFor(type.env);
  expect(guards.length).toBe(1);
  const killedAt = Date.now();
  process.kill(guards[0]!, "SIGKILL");
  const retrying = await remoteHost(inst.page, (h) => h.problem === "advert-retrying");
  expect(retrying.on).toBe(true);
  // Throughout: the listener stays, and a signed request gets through.
  const statuses: number[] = [];
  let listenerAlways = true;
  const backAfter = await waitFor(() => {
    if (!listenersOf(pid).includes(`127.0.0.1:${port}`)) listenerAlways = false;
    const now = guardPidsFor(type.env);
    return now.length === 1 && now[0] !== guards[0];
  }, ADVERT_FIRST_RETRY_MS + DISCOVERY_MS + UI_MS);
  statuses.push(await probe());
  expect(backAfter, "the advert was not registered again").not.toBeNull();
  const back = await remoteHost(inst.page, (h) => h.on && h.problem === null);
  const found = await firstAdvert(type.env, DISCOVERY_MS);
  expect(found).not.toBeNull();
  expect(found!.txt).toEqual({ v: "1", id: host.hostId });
  const backMs = Date.now() - killedAt;
  expect(backMs).toBeLessThanOrEqual(ADVERT_FIRST_RETRY_MS + DISCOVERY_MS + UI_MS);
  statuses.push(await probe());
  expect(listenerAlways, "the listener closed while the advert was retried").toBe(true);
  expect(statuses).toEqual([HTTP_NOT_FOUND, HTTP_NOT_FOUND]);
  const section = await remoteSection(inst.page);
  await expect(section.getByTestId("remote-access-switch")).toHaveAttribute("data-checked", "true");
  await expect(section.getByTestId("remote-access-problem")).toHaveCount(0);
  await screenshot(inst.page, t, "advert-back");
  evidence(t, { port, retrying: retrying.problem, backMs, listenerAlways, probes: statuses, watchAfter: { on: back.on, problem: back.problem } });
});

test("remote-advert-retries-exhausted", async () => {
  const t = "remote-advert-retries-exhausted";
  test.setTimeout(ADVERT_RETRY_TOTAL_MS + RETRY_TEST_SLACK_MS);
  // A dns-sd stand-in the server reads at every start: the real one first, then one that fails.
  const stubDir = mkdtempSync(join(tmpdir(), "aftermath-e2e-dnssd-"));
  scratch.push(stubDir);
  const stub = join(stubDir, "dns-sd");
  const writeStub = (body: string) => {
    writeFileSync(`${stub}.tmp`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    renameSync(`${stub}.tmp`, stub);
  };
  writeStub('exec /usr/bin/dns-sd "$@"');
  const { inst, type } = await launchHost({ env: { AFTERMATH_TEST_DNS_SD: stub } });
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  expect(await firstAdvert(type.env, DISCOVERY_MS)).not.toBeNull();
  writeStub("exit 1");
  // The advert's one guard (`dns-sd -R`). A signed-in host also browses its own type under a guard of
  // the same kind (bonjour.ts `-B`), which this must not count or kill: killing the browse leaves the
  // advert up and the host never reaches advert-retrying.
  await expect.poll(() => advertGuardPidsFor(type.env).length, { timeout: UI_MS, message: "one advert guard for this host's type" }).toBe(1);
  const guards = advertGuardPidsFor(type.env);
  expect(guards.length).toBe(1);
  process.kill(guards[0]!, "SIGKILL");
  await remoteHost(inst.page, (h) => h.problem === "advert-retrying");
  const failed = await streamValues(inst.page, "WatchRemoteHost", {}, {
    until: (v) => v.some((x) => (x as RemoteHost).problem === "advert-failed"),
    ms: ADVERT_RETRY_TOTAL_MS + UI_MS,
  });
  const last = (failed as RemoteHost[]).at(-1)!;
  expect(last.problem).toBe("advert-failed");
  // Still On, still listening, the saved choice untouched: a relaunch tries again.
  expect(last.on).toBe(true);
  const pid = await serverPid(inst.page);
  expect(listenersOf(pid)).toContain(`127.0.0.1:${port}`);
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  const enabled = (db.prepare("SELECT enabled FROM remote_host WHERE id = 1").get() as { enabled: number }).enabled;
  db.close();
  expect(enabled).toBe(1);
  const section = await remoteSection(inst.page);
  await expect(section.getByTestId("remote-access-problem")).toHaveAttribute("data-problem", "advert-failed", { timeout: UI_MS });
  await expect(section.getByTestId("remote-access-switch")).toHaveAttribute("data-checked", "true");
  await screenshot(inst.page, t, "not-discoverable");
  expect(await presentAfter(type.env, ABSENT_WAIT_MS)).toEqual([]);
  evidence(t, { port, problem: last.problem, on: last.on, enabledSaved: enabled });
});

test("remote-caps-in-flight", async () => {
  const t = "remote-caps-in-flight";
  // Every device lookup waits: sixteen unauthenticated requests stay in flight, the 17th is refused.
  const { inst } = await launchHost({ env: { AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS: String(VERIFY_DELAY_MS) } });
  await signInOwner(inst);
  const host = await turnOn(inst, t);
  const port = host.port!;
  const stranger = makeDevice();
  const sign = () => signedHeaders({ deviceKey: stranger.deviceKey, deviceId: stranger.deviceId, hostId: host.hostId!, method: "GET", path: SIGNED_PROBE_PATH });
  const waiting = Array.from({ length: UNAUTH_IN_FLIGHT_MAX }, () => {
    const started = Date.now();
    return lanRequest(port, SIGNED_PROBE_PATH, { headers: sign() }).then((a) => ({ status: a.status, ms: Date.now() - started }));
  });
  await new Promise((r) => setTimeout(r, IN_FLIGHT_SETTLE_MS));
  const started = Date.now();
  const seventeenth = await lanRequest(port, SIGNED_PROBE_PATH, { headers: sign() });
  const seventeenthMs = Date.now() - started;
  const sixteen = await Promise.all(waiting);
  expectBare401("17th in flight", seventeenth);
  // Refused at once, without its lookup; the sixteen waited for theirs.
  expect(seventeenthMs).toBeLessThan(VERIFY_DELAY_MS);
  expect(sixteen.every((r) => r.status === HTTP_UNAUTHORIZED && r.ms >= VERIFY_DELAY_MS - POLL_MS)).toBe(true);
  evidence(t, { port, verifyDelayMs: VERIFY_DELAY_MS, seventeenthMs, sixteen });
});
