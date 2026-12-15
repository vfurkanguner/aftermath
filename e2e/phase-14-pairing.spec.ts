// Phase 14 (remote access), Task 5: pairing the owner's own Mac. Discovery (or a typed address),
// the 6-digit comparison code, a nonce-bound Aftermath account ID token (from the auth Worker, spec
// 2026-12-11), the owner classification, the host prompt and Approve.
//
// How this can fail (written before the code):
// - discovery is slow (> 3 s after the host is discoverable), lists a host twice, lists nothing on
//   a second client, or needs an in-process mDNS responder (one renamed this Mac once: discovery
//   must be query-only through macOS's mDNSResponder, and every test fails if the Mac's names change);
// - a typed `127.0.0.1:<port>` does not pair when discovery sees nothing;
// - the two Macs show different codes (one side hashes other inputs), or a code that is not 6 digits;
// - the client's ID token is not fresh (no browser round) or not bound to this pairing (the nonce
//   is not `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`), so the host cannot
//   tell the owner from a replay; or the host classes the owner without a verified `sub` match
//   (the host owner's own Worker `sub`);
// - the prompt does not say `You (another Mac) · verified by Aftermath account`, shows a project list for the
//   owner's own Mac, or appears only in Settings rather than over any view;
// - Approve stores nothing (no `paired_devices` on the host, no `paired_hosts` on the client), the
//   client does not list the host as paired, or the window stays open after one approval;
// - the window never closes by itself, or `/pair` still upgrades after it closed;
// - a really paired device behaves differently from the rows earlier tests seeded (the seeded
//   rows prove nothing about pairing if they differ);
// - an ID token lands in a data dir, a log or the output.
//
//
// Task 6: another person, and the refusals. How this can fail (written before the code):
// - another person's prompt does not say `Ayşe · verified by Aftermath account · Ayşe's MacBook Air ·
//   Another person`, ticks a project by itself, or an approval grants more (or other) projects than ticked;
// - a passkey-only account shows as verified, or as the owner; the "Same person as …" / "New account"
//   choice is missing when no verified `sub` matched, or offered when one did (a verified match must
//   land on its own account); "Same person as" puts the device on another account than chosen;
// - an account ID token sniffed off the LAN (another pairing's) is accepted in a new pairing: the
//   nonce binds it to that pairing's device key and host nonce, so it must fail;
// - a Deny or a timeout leaves anything behind (a pin on the client, a device or account on the
//   host), or the denied device's signed requests are answered;
// - "Codes don't match" cancels only one side, or leaves no `deny` audit row;
// - a second requester while one is pending is not told `busy` (or evicts the first);
// - three refusals do not close the window; `/pair` or `/rpc` answers an unsigned request outside it;
// - the client stores a pin without its user's "Codes match" (a rogue host advertising under the
//   real Mac's name answers `paired` at once), or the host approves before the client confirmed.
//
// Each instance runs on its own scratch HOME, data dir and Keychain stand-in, window hidden, signed
// in through the fake auth Worker and a headless capture browser; hosts bind loopback and advertise a
// per-test `_aftermath-e2e-<id>._tcp` type.
import { createDecipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { type AddressInfo, createServer } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, request, test } from "@playwright/test";
import { CAPTURE_BROWSERS_DIR, captureBrowser, captureBrowserExecutable, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, streamValues } from "./helpers/board";
import { type MacNames, macNameGuard, macNames, morningTimeZone, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { DESKTOP_CLIENT_ID, FAKE_ACCOUNTS, type FakeAccountName, type FakeIssuer, IOS_CLIENT_ID, startFakeIssuer } from "./helpers/fake-oidc";
import { tapPairMessages } from "./helpers/lan-tap";
import { expectEndsOnWorkerDone } from "./helpers/worker-done";
import { rawRpc } from "./helpers/observe";
import {
  DATA_KEY_FILE,
  disposeInstances,
  type Instance,
  type InstanceName,
  KEYCHAIN_DIR,
  launchInstance,
  openStandIn,
  p14,
  scanForSecrets,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import { addProjectRpc, openSettings } from "./helpers/phase9";
import { openAddMac } from "./helpers/phase14-pairing";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { noiseRequest, remoteSession } from "./helpers/remote-rpc";
import { lanRequest, lanUpgrade, makeDevice, type RawAnswer, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

/** Spec values (contracts `remote.ts`), restated so a drift fails. */
const DISCOVERY_MS = 3_000;
const PAIR_PATH = "/pair";
/** Machines reads the account directory on watch, then at most this often (server `DIRECTORY_EVERY_MS`). */
const DIRECTORY_REFRESH_MS = 60 * 1000;
const CODE = /^[0-9]{6}$/;
/** `AFTERMATH_TEST_PAIRING_WINDOW_MS` for the expiry test, and how late the close may come. */
const SHORT_WINDOW_MS = 4_000;
const WINDOW_CLOSE_SLACK_MS = 1_500;
const HTTP_SWITCHING = 101;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const FRAMING_HEADERS = new Set(["date", "connection", "content-length", "keep-alive", "transfer-encoding"]);
const SIGNED_PROBE_PATH = "/no-such-route";
const DB_FILE = "aftermath.db";
const POLL_MS = 50;
const NAMES_SETTLE_MS = 5_000;

/** Copy (spec, exact). */
const COPY_PAIR_A_DEVICE = "Pair a device";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
/** Plan-chosen: the ceremony page after the pairing's account round. */
const PAGE_PAIR_VERIFIED = "Your Aftermath account confirmed you";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_DEVICE_CONNECTING = "A device is trying to pair…";
const COPY_YOU = "You (another Mac)";
const COPY_ANOTHER_PERSON = "Another person";
const COPY_VERIFIED = "verified by Aftermath account";
const COPY_NOT_VERIFIED = "not verified";
const COPY_NEW_ACCOUNT = "New account";
const COPY_SAME_AS = (name: string): string => `Same person as ${name}`;
const COPY_CODES_MATCH = "Codes match";
const COPY_CODES_DONT_MATCH = "Codes don't match";
const COPY_SIGN_IN_PASSKEY = "Sign in with a passkey";
/** The prompt's first line: `{name} · {verification} · {device} · {class}` (spec proof 6). */
const whoLine = (name: string, verification: string, device: string, kind: string): string => `${name} · ${verification} · ${device} · ${kind}`;

/** Task 6's rig: C's device name (`AFTERMATH_TEST_DEVICE_NAME`), and the passkey-only account. */
const AYSE_DEVICE = "Ayşe's MacBook Air";
const DENIZ_DEVICE = "Deniz's MacBook Pro";
const DENIZ = { name: "Deniz Kaya", email: "deniz@e2e.aftermath.test" } as const;
/** The wire (spec, exact): what a raw peer speaks on `/pair`. */
const PAIR_CONTEXT = "aftermath-pair-v1";
const PAIR_NONCE_BYTES = 32;
const CODE_MODULUS = 1_000_000n;
const CODE_DIGITS = 6;
const RAW_APP_VERSION = "0.0.0-e2e";
/** `deny`: the audit event of every refusal (spec: "Every pair, deny, … is appended"). */
const AUDIT_DENY = "deny";
/** A window's one summary row of peer-side failures (busy, a drop before the code, a wrong commitment). */
const PEER_FAILURES = "peer-failures";
/** Deny-and-timeout: long enough for an account round, short enough to wait out. */
const DENY_TIMEOUT_WINDOW_MS = 12_000;

// In order, one test at a time ("default", not parallel): its tests advertise this Mac over Bonjour
// (dns-sd), and two of its adverts at once could collide and have macOS rename the Mac. Not serial:
// each test sets up and tears down its own rig, so one failure must not skip the tests after it.
// The rename guard keeps its baseline, flag and checks in files (`macNameGuard`), so they outlive
// the worker restart a failure causes.
test.describe.configure({ mode: "default" });
const SPEC = "phase-14-pairing";
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

type Pairing = { closesAt: number; connecting: boolean; pending: unknown } | null;
type RemoteHost = { on: boolean; hostId: string | null; hostPub: string | null; port: number | null; hostName: string; pairing: Pairing };
type Discovered = { hostId: string; name: string; addresses: string[]; port: number; paired: boolean };

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

// ---------------------------------------------------------------- the Mac-name guard

// The owner's Mac must keep its names (2026-12-01: a self-run mDNS responder once made it rename
// itself). Read before the first test; checked after every test's teardown and once at the end.
const guard = () => macNameGuard(test.info().project.outputDir, SPEC);
let namesBefore: MacNames;
test.beforeAll(() => {
  namesBefore = guard().baseline();
});
test.beforeEach(() => {
  test.skip(guard().renamed(), "this Mac's names changed during an earlier test: no further adverts");
});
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
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const after = macNames();
  guard().check(info.title, namesBefore, after);
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(async () => {
  const final = macNames();
  evidence("phase-14-pairing-mac-names", { before: namesBefore, perTest: guard().checks(), final, unchanged: JSON.stringify(final) === JSON.stringify(namesBefore) && !guard().renamed() });
  writeReport();
  expect(final, "this Mac's names changed by the end of the spec").toEqual(namesBefore);
});

// ---------------------------------------------------------------- the rig

const testType = (): string => `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;

/** The fake auth Worker and the capture browser, once per test. */
const startAuth = async (): Promise<void> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
};

/**
 * An instance on loopback, browsing/advertising `type`, signing in through the fake auth Worker
 * (`AFTERMATH_AUTH_URL`). `worker: false` launches it with no Worker: the only setup where a Mac
 * with no owner offers passkey-first sign-up.
 */
const launch = async (name: InstanceName, type: string, extra: Record<string, string> = {}, opts: { worker?: boolean } = {}): Promise<Instance> =>
  track(
    await launchInstance(name, {
      env: {
        AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
        AFTERMATH_TEST_BONJOUR_TYPE: type,
        ...(opts.worker === false ? {} : { AFTERMATH_AUTH_URL: issuer!.authUrl }),
        AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
        ...extra,
      },
    }),
  );

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Settings → Sign-in → Sign in, a full Aftermath account sign-in as the owner. */
const signInOwner = (inst: Instance): Promise<void> => signInAs(inst, "owner");

/** Settings → Sign-in → Sign in, a full Aftermath account sign-in through the fake Worker as `who`. */
const signInAs = async (inst: Instance, who: FakeAccountName): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-aftermath").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  issuer!.setNextLogin(who);
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  const account = FAKE_ACCOUNTS[who];
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${account.name} · ${account.email}`, { timeout: UI_MS });
};

/** `deniz` signs up passkey-first on `inst` (launched with no Worker): a passkey-only account. */
const signUpDeniz = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-passkey")).toHaveText(COPY_SIGN_IN_PASSKEY, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-passkey").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await browser!.addVirtualAuthenticator();
  await expect(page.getByTestId("passkey-ceremony")).toHaveAttribute("data-mode", "register", { timeout: UI_MS });
  await expect(page.getByTestId("passkey-go")).toBeEnabled({ timeout: UI_MS });
  await page.getByTestId("passkey-name").fill(DENIZ.name);
  await page.getByTestId("passkey-email").fill(DENIZ.email);
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${DENIZ.name} · ${DENIZ.email}`, { timeout: UI_MS });
};

const remoteHost = async (page: Page, until: (h: RemoteHost) => boolean = () => true, ms = UI_MS): Promise<RemoteHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as RemoteHost)), ms })) as RemoteHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "remote");
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

/** Settings → Remote access → On; the host as the server reports it (advert registered). */
const turnOn = async (inst: Instance): Promise<RemoteHost & { hostId: string; hostPub: string; port: number }> => {
  const section = await remoteSection(inst.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  const host = await remoteHost(inst.page, (h) => h.on);
  return host as RemoteHost & { hostId: string; hostPub: string; port: number };
};

/** A: Settings → Remote access → `Pair a device`; the window as the server reports it. */
const openWindow = async (a: Instance): Promise<{ closesAt: number; openedAt: number }> => {
  const section = await remoteSection(a.page);
  const open = section.getByTestId("remote-pair-open");
  await expect(open).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  const openedAt = Date.now();
  await open.click();
  await expect(section.getByTestId("remote-pairing-window")).toBeVisible({ timeout: UI_MS });
  const host = await remoteHost(a.page, (h) => h.pairing !== null);
  return { closesAt: host.pairing!.closesAt, openedAt };
};

/** B: Settings → Other Macs → the Connect dialog. */
const connectDialog = async (inst: Instance): Promise<Locator> => {
  const panel = await openSettings(inst.page, "remote");
  await expect(panel.getByTestId("settings-paired-hosts")).toBeVisible({ timeout: UI_MS });
  return openAddMac(inst.page, panel);
};

/**
 * The client's side up to the code: the Connect dialog, A picked (`pick`: the discovered row or the
 * typed address), the account round when `login` names an account (none for a passkey-only client),
 * then the code. Returns the screen and the code it shows.
 */
const reachCode = async (
  t: string,
  client: Instance,
  host: RemoteHost & { hostId: string; port: number },
  pick: "discovered" | "address",
  login: FakeAccountName | null,
): Promise<{ screen: Locator; code: string }> => {
  const dialog = await connectDialog(client);
  const urlsBefore = (await capturedUrls(client)).length;
  if (pick === "discovered") {
    const row = dialog.locator(`[data-testid="discovered-host"][data-host-id="${host.hostId}"]`);
    await expect(row).toBeVisible({ timeout: DISCOVERY_MS + UI_MS });
    await screenshot(client.page, t, `${client.name.toLowerCase()}-discovered`);
    await row.click();
  } else {
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${host.port}`);
    await screenshot(client.page, t, `${client.name.toLowerCase()}-address-typed`);
    await dialog.getByTestId("connect-address-go").click();
  }
  const screen = client.page.getByTestId("pairing-screen");
  if (login !== null) {
    // The client's fresh, nonce-bound ID token: a browser round through the capture browser.
    await expect.poll(() => capturedUrls(client).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
    await expect(screen).toHaveAttribute("data-phase", "browser", { timeout: UI_MS });
    await screenshot(client.page, t, `${client.name.toLowerCase()}-signing-in`);
    issuer!.setNextLogin(login);
    const round = await browser!.follow((await capturedUrls(client)).at(-1)!);
    // The round ends on the Worker's own /done page (it opens aftermath://signed-in), not on localhost.
    await expectEndsOnWorkerDone(round, issuer!, "pair-verified", PAGE_PAIR_VERIFIED, UI_MS);
    await round.close();
  }
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });
  await expect(screen.getByTestId("pairing-confirm-on")).toHaveText(`Confirm on ${host.hostName}`);
  await expect(screen.getByTestId("pairing-mismatch")).toHaveText(COPY_CODES_DONT_MATCH);
  await expect(screen.getByTestId("pairing-match")).toHaveText(COPY_CODES_MATCH);
  const code = (await screen.getByTestId("pairing-code").textContent())?.replace(/\s/g, "") ?? "";
  expect(code).toMatch(CODE);
  // UI 14: the Add a device stepper follows the pairing (Get it ready, Pick the Mac done).
  await expect(dialog).toHaveAttribute("data-step", "confirm");
  await expect(dialog.locator('[data-slot="stepper-step"][data-state="done"]')).toHaveCount(2);
  await screenshot(client.page, t, `${client.name.toLowerCase()}-code`);
  return { screen, code };
};

type PromptView = { who: string; email: string | null; device: string; code: string; projects: { id: string; checked: boolean; disabled: boolean }[] };

/** A's prompt as the owner sees it. */
const readPrompt = async (a: Instance): Promise<{ prompt: Locator; view: PromptView }> => {
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  const email = prompt.getByTestId("pairing-prompt-email");
  const rows = prompt.getByTestId("pairing-prompt-project");
  const projects: PromptView["projects"] = [];
  for (let i = 0; i < (await rows.count()); i++) {
    const row = rows.nth(i);
    projects.push({ id: (await row.getAttribute("data-project-id")) ?? "", checked: await row.isChecked(), disabled: await row.isDisabled() });
  }
  return {
    prompt,
    view: {
      who: (await prompt.getByTestId("pairing-prompt-who").textContent()) ?? "",
      email: (await email.count()) === 0 ? null : ((await email.textContent()) ?? ""),
      device: (await prompt.getByTestId("pairing-prompt-device").textContent()) ?? "",
      code: (await prompt.getByTestId("pairing-prompt-code").textContent())?.replace(/\s/g, "") ?? "",
      projects,
    },
  };
};

/**
 * Both sides confirm: the client's "Codes match" (A's Approve is disabled until it arrives), then
 * A's Approve; the client ends paired and the window closes.
 */
const confirmAndApprove = async (t: string, a: Instance, client: Instance, screen: Locator, prompt: Locator): Promise<Pairing> => {
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeDisabled();
  await expect(prompt.getByTestId("pairing-prompt-waiting")).toBeVisible();
  await screen.getByTestId("pairing-match").click();
  await expect(screen).toHaveAttribute("data-phase", "confirmed", { timeout: UI_MS });
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-waiting")).toHaveCount(0);
  // UI 14: A's prompt shows the same steps (at "Confirm the code") and the countdown.
  await expect(prompt.getByTestId("pairing-prompt-steps").locator('[data-state="current"]')).toHaveAttribute("data-step", "confirm");
  await expect(prompt.getByTestId("pairing-prompt-countdown")).toHaveText(/closes in \d:\d\d/);
  await screenshot(a.page, t, "a-prompt-confirmed");
  await approve.click();
  await expect(screen).toHaveAttribute("data-phase", "paired", { timeout: UI_MS });
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  // UI 14: the client's Add a device dialog ends on Done.
  await expect(client.page.getByTestId("add-device-dialog")).toHaveAttribute("data-step", "done", { timeout: UI_MS });
  await screenshot(client.page, t, `${client.name.toLowerCase()}-paired`);
  return (await remoteHost(a.page, (h) => h.pairing === null)).pairing;
};

/**
 * The whole owner pairing, from A's open window to Approve. `pick` chooses A in B's Connect dialog
 * (the discovered row or the typed address). Returns both codes and what each side showed.
 */
const pairOwnerMac = async (
  t: string,
  a: Instance,
  b: Instance,
  host: RemoteHost & { hostId: string; port: number },
  pick: "discovered" | "address",
  opts: { expectRevoked?: boolean } = {},
): Promise<{ codeA: string; codeB: string; who: string; email: string | null; device: string; projects: number; windowAfter: Pairing }> => {
  await openWindow(a);
  await screenshot(a.page, t, "a-window-open");
  const { screen, code: codeB } = await reachCode(t, b, host, pick, "owner");
  const { prompt, view } = await readPrompt(a);
  expect(view.code).toBe(codeB);
  expect(view.who).toBe(whoLine(FAKE_ACCOUNTS.owner.name, COPY_VERIFIED, macNames().computerName, COPY_YOU));
  expect(view.email).toBe(FAKE_ACCOUNTS.owner.email);
  expect(view.device).toBe(macNames().computerName);
  expect(view.projects).toHaveLength(0);
  await expect(prompt.getByTestId("pairing-prompt-projects")).toHaveCount(0);
  await expect(prompt.getByTestId("pairing-prompt-account-choice")).toHaveCount(0);
  await expect(prompt.getByTestId("pairing-prompt-revoked")).toHaveCount(opts.expectRevoked === true ? 1 : 0);
  await screenshot(a.page, t, "a-prompt");
  const windowAfter = await confirmAndApprove(t, a, b, screen, prompt);
  return { codeA: view.code, codeB, who: view.who, email: view.email, device: view.device, projects: view.projects.length, windowAfter };
};

type Row = Record<string, unknown>;
const query = (dbFile: string, sql: string, ...params: (string | number)[]): Row[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Row[];
  } finally {
    db.close();
  }
};

/** A 401 that says nothing: no body and only framing headers. */
const expectBare401 = (label: string, a: RawAnswer): void => {
  expect(a.status, label).toBe(HTTP_UNAUTHORIZED);
  expect(a.body.length, `${label}: body`).toBe(0);
  expect(Object.keys(a.headers).filter((h) => !FRAMING_HEADERS.has(h)), `${label}: reason headers`).toEqual([]);
};

/**
 * B's device key for its pairing with `hostId`, opened the way B's server opens it: the Keychain
 * stand-in holds the data key (base64), and `paired_hosts.device_key_sealed` is
 * `v1.<iv>.<ciphertext>.<tag>` (AES-256-GCM, base64url) over the key's pkcs8 DER.
 */
const deviceKeyOf = (b: Instance, hostId: string): { deviceId: string; deviceKey: KeyObject } => {
  const [row] = query(join(b.dataDir, DB_FILE), `SELECT device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts WHERE host_id = ?`, hostId);
  if (row === undefined) throw new Error("B has no paired_hosts row");
  const dataKey = Buffer.from(openStandIn(join(b.keychainDir, STAND_IN_KEY_FILE), join(b.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const [version, iv, ct, tag] = String(row.sealed).split(".");
  expect(version).toBe("v1");
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  const der = Buffer.concat([decipher.update(Buffer.from(ct!, "base64url")), decipher.final()]);
  return { deviceId: String(row.deviceId), deviceKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }) };
};

const waitFor = async (check: () => Promise<boolean>, ms: number): Promise<number | null> => {
  const started = Date.now();
  while (Date.now() - started <= ms) {
    if (await check()) return Date.now() - started;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return null;
};

// ---------------------------------------------------------------- tests

// Harness fix (2026-12-13): e2e/.browsers is git-ignored, so a card worktree never had the capture
// browser and the board's adapter skipped this whole spec there ("needs the capture browser in
// e2e/.browsers"). The adapter now copies it from the main checkout before it selects tests
// (scripts/board-e2e/capture-browser.mjs). This spec running in a card worktree is that copy at
// work; this test checks the copy is this checkout's own (never the owner's Playwright cache) and
// really launches and shows a page.
test("capture-browser-in-this-checkout", async () => {
  const executable = captureBrowserExecutable();
  expect(executable.startsWith(`${CAPTURE_BROWSERS_DIR}/chromium_headless_shell-`), executable).toBe(true);
  expect(CAPTURE_BROWSERS_DIR).toBe(join(dirname(fileURLToPath(import.meta.url)), ".browsers"));
  expect(existsSync(executable), `capture browser missing at ${executable}`).toBe(true);
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>capture</title><h1>Capture browser ready</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    browser = await captureBrowser();
    const page = await browser.follow(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await expect(page.getByRole("heading", { name: "Capture browser ready" })).toBeVisible({ timeout: UI_MS });
  } finally {
    server.close();
  }
});

test("discovery-lists-host", async () => {
  const t = "discovery-lists-host";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", type);
  const c = await launch("C", type);
  await signInOwner(a);
  const dialogs = [await connectDialog(b), await connectDialog(c)];
  await screenshot(b.page, t, "b-before");
  const host = await turnOn(a);
  const onAt = Date.now();
  const rowOf = (d: Locator) => d.locator(`[data-testid="discovered-host"][data-host-id="${host.hostId}"]`);
  const seenMs = await Promise.all(
    dialogs.map((d) => waitFor(async () => (await rowOf(d).count()) === 1 && (await rowOf(d).isVisible()), DISCOVERY_MS).then((ms) => (ms === null ? null : Date.now() - onAt))),
  );
  await screenshot(b.page, t, "b-lists-a");
  await screenshot(c.page, t, "c-lists-a");
  const names = await Promise.all(dialogs.map((d) => rowOf(d).getByTestId("discovered-host-name").textContent()));
  const discoveredB = (await streamValues(b.page, "WatchDiscoveredHosts", {}, { until: (v) => (v.at(-1) as Discovered[] | undefined)?.some((h) => h.hostId === host.hostId) === true, ms: UI_MS })).at(-1) as Discovered[];
  evidence(t, { hostId: host.hostId, hostName: host.hostName, port: host.port, seenMs: { B: seenMs[0], C: seenMs[1] }, names, discoveredB });
  expect(seenMs[0], "B lists A within 3 s").not.toBeNull();
  expect(seenMs[1], "C lists A within 3 s").not.toBeNull();
  expect(seenMs.every((ms) => ms !== null && ms <= DISCOVERY_MS)).toBe(true);
  expect(names).toEqual([host.hostName, host.hostName]);
  const entry = discoveredB.find((h) => h.hostId === host.hostId);
  expect(entry).toMatchObject({ hostId: host.hostId, name: host.hostName, port: host.port, paired: false });
  expect(entry!.addresses.length).toBeGreaterThan(0);
});

test("discovery-manual-address", async () => {
  const t = "discovery-manual-address";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  // B browses a type nobody advertises: discovery sees nothing, the typed address must do.
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  const dialog = await connectDialog(b);
  await new Promise((r) => setTimeout(r, DISCOVERY_MS));
  await expect(dialog.getByTestId("discovered-host")).toHaveCount(0);
  await expect(dialog.getByTestId("connect-discovered-empty")).toBeVisible();
  await screenshot(b.page, t, "b-nothing-discovered");
  await dialog.getByTestId("add-device-close").click();
  const result = await pairOwnerMac(t, a, b, host, "address");
  const listed = await rawRpc(b.page, "ListPairedHosts", {});
  evidence(t, { address: `127.0.0.1:${host.port}`, codes: { A: result.codeA, B: result.codeB }, listed });
  expect(listed).toEqual({ ok: true, value: [{ hostId: host.hostId, name: host.hostName, pairedAs: "owner" }] });
});

/**
 * Remote advert investigation (2026-12-02): the app's own browse (`bonjour.ts`) read only `dns-sd -B`
 * lines starting with a non-space, and `dns-sd` space-pads an hour before 10, so from 00:00 to 09:59
 * no Mac discovered any host. Both instances run `dns-sd` in a zone where it is 0x:xx now (a stand-in
 * that sets `TZ` and runs the real one), so this holds at any hour of the run.
 */
test("pairing-discovers-before-ten", async () => {
  const t = "pairing-discovers-before-ten";
  const morning = morningTimeZone();
  expect(morning.hour, `${morning.zone} is not before 10:00 now`).toBeLessThan(10);
  const stub = join(scratchDir(), "dns-sd");
  writeFileSync(stub, `#!/bin/sh\nTZ=${morning.zone}\nexport TZ\nexec /usr/bin/dns-sd "$@"\n`, { mode: 0o755 });
  await startAuth();
  const type = testType();
  const a = await launch("A", type, { AFTERMATH_TEST_DNS_SD: stub });
  const b = await launch("B", type, { AFTERMATH_TEST_DNS_SD: stub });
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  const result = await pairOwnerMac(t, a, b, host, "discovered");
  expect(result.windowAfter).toBeNull();
  const listed = await rawRpc(b.page, "ListPairedHosts", {});
  expect(listed).toEqual({ ok: true, value: [{ hostId: host.hostId, name: host.hostName, pairedAs: "owner" }] });
  evidence(t, { zone: morning.zone, hour: morning.hour, codes: { A: result.codeA, B: result.codeB }, listed });
});

test("pairing-owner-mac", async () => {
  const t = "pairing-owner-mac";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", type);
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  const result = await pairOwnerMac(t, a, b, host, "discovered");
  expect(result.windowAfter).toBeNull();

  // B lists A as paired.
  await b.page.getByTestId("add-device-close").click();
  const paired = b.page.locator(`[data-testid="paired-host-row"][data-host-id="${host.hostId}"]`);
  await expect(paired).toBeVisible({ timeout: UI_MS });
  await expect(paired.getByTestId("paired-host-name")).toHaveText(host.hostName);
  await screenshot(b.page, t, "b-paired-list");
  const listed = await rawRpc(b.page, "ListPairedHosts", {});
  expect(listed).toEqual({ ok: true, value: [{ hostId: host.hostId, name: host.hostName, pairedAs: "owner" }] });

  // The rows: A's account and device, B's pinned host.
  const devices = query(
    join(a.dataDir, DB_FILE),
    `SELECT d.id AS deviceId, d.name AS deviceName, d.device_pub AS devicePub, d.revoked_at AS revokedAt,
       a.kind AS kind, a.name AS accountName, a.email AS email, a.google_sub AS googleSub, a.verified AS verified
     FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id`,
  );
  const hosts = query(
    join(b.dataDir, DB_FILE),
    `SELECT host_id AS hostId, name, host_pub AS hostPub, device_id AS deviceId, last_addresses AS lastAddresses, paired_as AS pairedAs,
       substr(device_key_sealed, 1, 3) AS sealedPrefix FROM paired_hosts`,
  );
  const audit = query(join(a.dataDir, DB_FILE), `SELECT event, account_id AS accountId, device_id AS deviceId, detail FROM remote_audit ORDER BY id`);
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({
    deviceName: macNames().computerName,
    revokedAt: null,
    kind: "owner",
    accountName: FAKE_ACCOUNTS.owner.name,
    email: FAKE_ACCOUNTS.owner.email,
    googleSub: FAKE_ACCOUNTS.owner.sub,
    verified: 1,
  });
  expect(hosts).toHaveLength(1);
  expect(hosts[0]).toMatchObject({ hostId: host.hostId, name: host.hostName, hostPub: host.hostPub, deviceId: devices[0]!.deviceId, pairedAs: "owner", sealedPrefix: "v1." });
  // `last_addresses` holds `{ address, port }` routes since Task 7 (6d72278).
  expect(JSON.parse(String(hosts[0]!.lastAddresses))).toContainEqual(expect.objectContaining({ address: "127.0.0.1" }));
  expect(audit.some((r) => r.event === "pair" && r.deviceId === devices[0]!.deviceId)).toBe(true);

  // No Worker ID or refresh token anywhere on either Mac (the refresh tokens live sealed in the Keychain only).
  const idTokens = issuer!.lastIdTokens();
  const workerTokens = [...idTokens, ...issuer!.refreshTokens()];
  const hits = { A: scanForSecrets(a, workerTokens), B: scanForSecrets(b, workerTokens) };
  evidence(t, {
    codes: { A: result.codeA, B: result.codeB, equal: result.codeA === result.codeB },
    prompt: { who: result.who, email: result.email, device: result.device, projects: result.projects },
    windowAfterApprove: result.windowAfter,
    devices: devices.map((d) => ({ ...d, devicePub: "<pub>" })),
    hosts: hosts.map((h) => ({ ...h, hostPub: "<pub>" })),
    audit,
    idTokensSeenByIssuer: idTokens.length,
    secretHits: hits,
  });
  expect(idTokens.length).toBeGreaterThanOrEqual(2);
  expect(hits).toEqual({ A: [], B: [] });
});

test("pairing-seeded-equals-paired", async () => {
  // Earlier phase-14 tests seed `remote_accounts` + `paired_devices` rows instead of pairing. This
  // proves a really paired device and a seeded one get the same answers from the host.
  const t = "pairing-seeded-equals-paired";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  const paired = deviceKeyOf(b, host.hostId);
  const seededKeys = makeDevice();
  // A Mac, as B is (Noise: a Mac's signed requests travel only inside Noise).
  seedPairedDevice(join(a.dataDir, DB_FILE), seededKeys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" }, "mac");
  const seeded = { deviceId: seededKeys.deviceId, deviceKey: seededKeys.deviceKey };

  const behaviour = async (device: { deviceId: string; deviceKey: KeyObject }) => {
    const via = { port: host.port, hostId: host.hostId, device };
    // In plaintext a Mac's signed request is a bare 401, its signature valid or not.
    const plaintext = await lanRequest(host.port, SIGNED_PROBE_PATH, { headers: signedHeaders({ ...device, hostId: host.hostId, method: "GET", path: SIGNED_PROBE_PATH }) });
    const headers = signedHeaders({ ...device, hostId: host.hostId, method: "GET", path: SIGNED_PROBE_PATH });
    const probe = await noiseRequest(via, SIGNED_PROBE_PATH, headers);
    const replay = await noiseRequest(via, SIGNED_PROBE_PATH, headers);
    const otherHost = await noiseRequest(via, SIGNED_PROBE_PATH, signedHeaders({ ...device, hostId: `x${host.hostId.slice(1)}`, method: "GET", path: SIGNED_PROBE_PATH }));
    const session = await remoteSession({ port: host.port, hostId: host.hostId, device });
    try {
      const self = (await session.stream("WatchRemoteSelf", {}).waitFor((v) => v.length > 0))[0] as { type: string; isOwner: boolean; grants: string[] };
      const info = await session.call("GetAppInfo", {});
      const hostOnly = await session.call("WatchRemoteHost", {});
      return {
        plaintext: plaintext.status,
        probe: probe.status,
        replay: replay.status,
        otherHost: otherHost.status,
        self: { type: self.type, isOwner: self.isOwner, grants: self.grants },
        appInfo: info.ok,
        hostOnly: hostOnly.ok ? "ok" : hostOnly.tag,
        bare401: [replay, otherHost].every((r) => r.body.length === 0),
      };
    } finally {
      session.close();
    }
  };
  const fromPaired = await behaviour(paired);
  const fromSeeded = await behaviour(seeded);
  evidence(t, { paired: fromPaired, seeded: fromSeeded });
  expect(fromPaired.plaintext).toBe(HTTP_UNAUTHORIZED);
  expect(fromPaired.probe).toBe(HTTP_NOT_FOUND);
  expect(fromPaired.replay).toBe(HTTP_UNAUTHORIZED);
  expect(fromPaired.self.isOwner).toBe(true);
  expect(fromPaired).toEqual(fromSeeded);
});

test("pairing-window-expires", async () => {
  const t = "pairing-window-expires";
  await startAuth();
  const a = await launch("A", testType(), { AFTERMATH_TEST_PAIRING_WINDOW_MS: String(SHORT_WINDOW_MS) });
  await signInOwner(a);
  const host = await turnOn(a);
  // Outside the window `/pair` is like any unsigned route.
  const before = await lanUpgrade(host.port, PAIR_PATH);
  expectBare401("before the window", before);
  const { closesAt, openedAt } = await openWindow(a);
  const during = await lanUpgrade(host.port, PAIR_PATH);
  expect(during.status).toBe(HTTP_SWITCHING);
  // A peer that holds the slot without a code shows as "A device is trying to pair…" (review M3).
  const holder = new WebSocket(`ws://127.0.0.1:${host.port}${PAIR_PATH}`);
  await new Promise<void>((resolve, reject) => {
    holder.once("open", () => resolve());
    holder.once("error", reject);
  });
  const section0 = await remoteSection(a.page);
  await expect(section0.getByTestId("remote-pairing-connecting")).toHaveText(COPY_DEVICE_CONNECTING, { timeout: UI_MS });
  const held = await remoteHost(a.page, (h) => h.pairing?.connecting === true);
  await screenshot(a.page, t, "open");
  holder.close();
  const closed = await remoteHost(a.page, (h) => h.pairing === null, SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS + UI_MS);
  const closedAfterMs = Date.now() - openedAt;
  const section = await remoteSection(a.page);
  await expect(section.getByTestId("remote-pair-open")).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  await expect(section.getByTestId("remote-pairing-window")).toHaveCount(0);
  await screenshot(a.page, t, "closed");
  const after = await lanUpgrade(host.port, PAIR_PATH);
  const afterGet = await lanRequest(host.port, PAIR_PATH);
  evidence(t, {
    windowMs: SHORT_WINDOW_MS,
    closesInMs: closesAt - openedAt,
    closedAfterMs,
    statuses: { before: before.status, during: during.status, after: after.status, afterGet: afterGet.status },
    pairingAfter: closed.pairing,
    connectingWhileHeld: held.pairing?.connecting ?? null,
  });
  expect(closesAt - openedAt).toBeLessThanOrEqual(SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS);
  expect(closedAfterMs).toBeLessThanOrEqual(SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS + UI_MS);
  expectBare401("after the window", after);
  expectBare401("GET after the window", afterGet);
});

test("pairing-other-client-not-owner", async () => {
  // Review I1: the Worker's `sub` is the same for every client. A requester holds a fresh token
  // bound to this pairing, with the owner's `sub` but minted for the Worker's other client
  // (`aftermath-ios`, another `aud`). A (it verifies `aftermath-desktop` only) must say "not
  // verified" and never class it owner. (The desktop app always asks as `aftermath-desktop`, so
  // the requester is a raw peer with a token the test minted at the fake Worker.)
  const t = "pairing-other-client-not-owner";
  await startAuth();
  const a = await launch("A", testType());
  await signInOwner(a);
  const host = await turnOn(a);
  await openWindow(a);
  let token: string | undefined;
  const raw = await rawToCode(host.port, {
    deviceName: "C's iPhone",
    name: FAKE_ACCOUNTS.owner.name,
    email: FAKE_ACCOUNTS.owner.email,
    mint: async (nonce) => (token = await mintIdToken(IOS_CLIENT_ID, IOS_REDIRECT, "owner", nonce)),
  });
  expect(raw.refused).toBeUndefined();
  // The token really carried the owner's `sub`, this pairing's nonce and the other client as `aud`.
  const claims = JSON.parse(Buffer.from(token!.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; aud: string | string[]; nonce: string };
  expect(claims.sub).toBe(FAKE_ACCOUNTS.owner.sub);
  expect(claims.aud).toBe(IOS_CLIENT_ID);
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-who")).toHaveText(whoLine(FAKE_ACCOUNTS.owner.name, COPY_NOT_VERIFIED, "C's iPhone", COPY_ANOTHER_PERSON));
  await expect(prompt.getByTestId("pairing-prompt-projects")).toBeVisible();
  const pending = await pendingOf(a);
  expect(pending.code).toBe(raw.code);
  await screenshot(a.page, t, "a-prompt-not-verified");
  await prompt.getByTestId("pairing-prompt-deny").click();
  expect(await raw.peer.next()).toEqual({ refused: "denied" });
  raw.peer.close();

  // Control: the same raw round with a token for the desktop client is verified and classed owner
  // (so the refusal above is the `aud`, not the minting).
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  const control = await rawToCode(host.port, {
    deviceName: "C's MacBook",
    name: FAKE_ACCOUNTS.owner.name,
    email: FAKE_ACCOUNTS.owner.email,
    mint: (nonce) => mintIdToken(DESKTOP_CLIENT_ID, DESKTOP_REDIRECT, "owner", nonce),
  });
  expect(control.refused).toBeUndefined();
  const controlPending = await pendingOf(a, (p) => p.code === control.code);
  await screenshot(a.page, t, "a-prompt-control-owner");
  await a.page.getByTestId("pairing-prompt").getByTestId("pairing-prompt-deny").click();
  await control.peer.next();
  control.peer.close();
  const accounts = query(join(a.dataDir, DB_FILE), `SELECT kind FROM remote_accounts`);
  evidence(t, {
    tokenClaims: { sub: "<owner sub>", aud: claims.aud },
    pending: { ...pending, code: "<code>" },
    control: { aud: DESKTOP_CLIENT_ID, kind: controlPending.kind, verification: controlPending.verification },
    accountsOnA: accounts,
  });
  expect(pending).toMatchObject({ kind: "person", verification: "none" });
  expect(controlPending).toMatchObject({ kind: "owner", verification: "account" });
  expect(accounts).toEqual([]);
});

test("pairing-revoked-owner-stays-dead", async () => {
  // Review I2: an approval never clears `revoked_at`. Revoking the owner account (stamping only the
  // account, as Task 10 might) kills its devices; pairing the owner again makes a new account, and
  // the old devices stay dead.
  const t = "pairing-revoked-owner-stays-dead";
  await startAuth();
  const a = await launch("A", testType());
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  await b.page.getByTestId("add-device-close").click();
  const oldDevice = deviceKeyOf(b, host.hostId);
  const probe = (device: { deviceId: string; deviceKey: KeyObject }) =>
    noiseRequest({ port: host.port, hostId: host.hostId, device }, SIGNED_PROBE_PATH, signedHeaders({ ...device, hostId: host.hostId, method: "GET", path: SIGNED_PROBE_PATH })).then((r) => r.status);
  const oldBefore = await probe(oldDevice);
  const db = new DatabaseSync(join(a.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(`UPDATE remote_accounts SET revoked_at = ? WHERE kind = 'owner'`).run(new Date().toISOString());
  } finally {
    db.close();
  }
  const oldRevoked = await probe(oldDevice);
  await pairOwnerMac(`${t}-again`, a, b, host, "address", { expectRevoked: true });
  const newDevice = deviceKeyOf(b, host.hostId);
  const newAfter = await probe(newDevice);
  const oldAfter = await probe(oldDevice);
  const accounts = query(
    join(a.dataDir, DB_FILE),
    `SELECT id, kind, google_sub AS googleSub, revoked_at IS NOT NULL AS revoked FROM remote_accounts ORDER BY created_at, rowid`,
  );
  const devices = query(join(a.dataDir, DB_FILE), `SELECT id, account_id AS accountId, revoked_at IS NOT NULL AS revoked FROM paired_devices ORDER BY paired_at, rowid`);
  evidence(t, {
    statuses: { oldBefore, oldAfterRevoke: oldRevoked, newAfterRepair: newAfter, oldAfterRepair: oldAfter },
    accounts: accounts.map((r) => ({ ...r, googleSub: r.googleSub === null ? null : "<owner sub>" })),
    devices,
  });
  expect(oldBefore).toBe(HTTP_NOT_FOUND);
  expect(oldRevoked).toBe(HTTP_UNAUTHORIZED);
  expect(newAfter).toBe(HTTP_NOT_FOUND);
  expect(oldAfter).toBe(HTTP_UNAUTHORIZED);
  expect(newDevice.deviceId).not.toBe(oldDevice.deviceId);
  expect(accounts).toHaveLength(2);
  expect(accounts[0]).toMatchObject({ kind: "owner", googleSub: null, revoked: 1 });
  expect(accounts[1]).toMatchObject({ kind: "owner", googleSub: FAKE_ACCOUNTS.owner.sub, revoked: 0 });
  expect(devices.map((d) => d.accountId)).toEqual([accounts[0]!.id, accounts[1]!.id]);
});

test("pairing-identity-changed-refused", async () => {
  // Review I3: a rogue host on the LAN answers with A's host id and its own key, and "pairs" at once.
  // B already pinned A: it must refuse before sending anything more, and keep A's pin.
  const t = "pairing-identity-changed-refused";
  await startAuth();
  const a = await launch("A", testType());
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  await b.page.getByTestId("add-device-close").click();
  const pinSql = `SELECT host_id AS hostId, host_pub AS hostPub, device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts`;
  const pinBefore = query(join(b.dataDir, DB_FILE), pinSql);

  const rogueKey = (generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as { x: string }).x;
  const seen: string[] = [];
  const rogue = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PAIR_PATH });
  await new Promise<void>((resolve) => rogue.once("listening", () => resolve()));
  rogue.on("connection", (ws) => {
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as Record<string, unknown>;
      seen.push(Object.keys(m).sort().join(","));
      if (m.v !== undefined) {
        ws.send(JSON.stringify({ hostId: host.hostId, hostPub: rogueKey, hostNonce: randomBytes(32).toString("base64url"), hostName: host.hostName }));
      } else {
        ws.send(JSON.stringify({ paired: true, deviceId: "rogue-device-0001", pairedAs: "owner" }));
      }
    });
  });
  try {
    const roguePort = (rogue.address() as AddressInfo).port;
    const dialog = await connectDialog(b);
    const urlsBefore = (await capturedUrls(b)).length;
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${roguePort}`);
    await dialog.getByTestId("connect-address-go").click();
    const screen = b.page.getByTestId("pairing-screen");
    await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
    const result = b.page.getByTestId("pairing-result");
    await expect(result).toHaveAttribute("data-reason", "identity-changed");
    await expect(result).toHaveText(`${host.hostName}'s identity changed — forget it, then pair again`);
    await screenshot(b.page, t, "b-refused");
    const pinAfter = query(join(b.dataDir, DB_FILE), pinSql);
    const browserRounds = (await capturedUrls(b)).length - urlsBefore;
    evidence(t, { rogueSaw: seen, browserRoundsStarted: browserRounds, pinUnchanged: JSON.stringify(pinAfter) === JSON.stringify(pinBefore), pins: pinAfter.length });
    expect(seen).toEqual(["account,appVersion,commit,deviceName,devicePub,v"]);
    expect(browserRounds).toBe(0);
    expect(pinAfter).toEqual(pinBefore);
    expect(pinAfter).toHaveLength(1);
  } finally {
    await new Promise<void>((resolve) => rogue.close(() => resolve()));
  }
});

// ---------------------------------------------------------------- Task 6: another person and the refusals

/** Scratch dirs (tap files, extra repos), removed after each test. */
const scratch: string[] = [];
test.afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-pair-"));
  scratch.push(dir);
  return dir;
};

type PendingRequest = {
  requestId: string;
  kind: string;
  verification: string;
  matchedAccountId: string | null;
  account: { name: string; email: string | null };
  deviceName: string;
  code: string;
  clientConfirmed: boolean;
};
const pendingIn = (h: RemoteHost): PendingRequest | null => (h.pairing?.pending ?? null) as PendingRequest | null;
const pendingOf = async (a: Instance, until: (p: PendingRequest) => boolean = () => true): Promise<PendingRequest> =>
  pendingIn(
    await remoteHost(a.page, (h) => {
      const p = pendingIn(h);
      return p !== null && until(p);
    }),
  )!;

/** A's fixture project (alpha) and a second one (beta). */
const twoProjects = async (a: Instance): Promise<{ alpha: string; beta: string }> => {
  const workspace = (await streamValues(a.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as { projects: { project: { id: string } }[] };
  const alpha = workspace.projects[0]!.project.id;
  const repo = makeBoardRepo();
  scratch.push(join(repo, ".."));
  const beta = await addProjectRpc(a.page, repo);
  return { alpha, beta };
};

/** A person account the host already has (paired from another Mac earlier), with its grants. */
const seedAccount = (a: Instance, o: { name: string; email: string; googleSub?: string; grants?: string[] }): string => {
  const db = new DatabaseSync(join(a.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const id = `acct-${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO remote_accounts (id, kind, name, email, google_sub, verified, created_at) VALUES (?, 'person', ?, ?, ?, ?, ?)`).run(
      id,
      o.name,
      o.email,
      o.googleSub ?? null,
      o.googleSub === undefined ? 0 : 1,
      now,
    );
    for (const projectId of o.grants ?? []) db.prepare(`INSERT INTO remote_grants (account_id, project_id, granted_at) VALUES (?, ?, ?)`).run(id, projectId, now);
    return id;
  } finally {
    db.close();
  }
};

const grantsOf = (a: Instance, accountId: string): string[] =>
  query(join(a.dataDir, DB_FILE), `SELECT project_id AS p FROM remote_grants WHERE account_id = ? ORDER BY project_id`, accountId).map((r) => String(r.p));
const auditOf = (a: Instance): { event: string; reason: unknown }[] =>
  query(join(a.dataDir, DB_FILE), `SELECT event, detail FROM remote_audit ORDER BY id`).map((r) => ({
    event: String(r.event),
    reason: (JSON.parse(String(r.detail ?? "{}")) as { reason?: unknown }).reason ?? null,
  }));
/** The window summary rows of peer-side failures (review M2), their counts. */
const summaryOf = (a: Instance): { busy: unknown; dropped: unknown; commitment: unknown }[] =>
  query(join(a.dataDir, DB_FILE), `SELECT detail FROM remote_audit WHERE event = ? ORDER BY id`, AUDIT_DENY)
    .map((r) => JSON.parse(String(r.detail ?? "{}")) as { reason?: string; busy?: number; dropped?: number; commitment?: number })
    .filter((d) => d.reason === PEER_FAILURES)
    .map((d) => ({ busy: d.busy, dropped: d.dropped, commitment: d.commitment }));
const pinsOf = (inst: Instance): Row[] => query(join(inst.dataDir, DB_FILE), `SELECT host_id AS hostId, paired_as AS pairedAs FROM paired_hosts`);

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();
/** The code, computed by the test from the wire values (contracts `sas`, restated). */
const codeOf = (hostPub: string, devicePub: string, hostNonce: string, clientNonce: string): string =>
  (BigInt(`0x${sha256([PAIR_CONTEXT, hostPub, devicePub, hostNonce, clientNonce].join("\n")).toString("hex")}`) % CODE_MODULUS)
    .toString()
    .padStart(CODE_DIGITS, "0");

/** The ID token's `nonce` for a pairing (server `sas.ts` `idTokenNonce`, restated). */
const idTokenNonce = (devicePub: string, hostNonce: string): string => sha256([PAIR_CONTEXT, devicePub, hostNonce].join("\n")).toString("base64url");

/** The Worker clients' own redirects (fake-oidc.ts): where a code is handed back, never followed here. */
const DESKTOP_REDIRECT = "http://localhost/api/auth/oauth2/callback/aftermath";
const IOS_REDIRECT = "aftermath://auth/callback";
const MINT_MAX_HOPS = 10;

/**
 * A fresh ID token from the fake Worker as `who`, for `clientId` (with its own redirect), carrying
 * `nonce`: what that client's app would get from its own sign-in round (no app involved).
 */
const mintIdToken = async (clientId: string, redirectUri: string, who: FakeAccountName, nonce: string): Promise<string> => {
  const ctx = await request.newContext();
  try {
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL("/auth", issuer!.authUrl);
    const params: Record<string, string> = {
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: "openid email profile",
      code_challenge: sha256(verifier).toString("base64url"),
      code_challenge_method: "S256",
      nonce,
      state: randomBytes(8).toString("hex"),
    };
    for (const [k, v] of Object.entries(params)) authorize.searchParams.set(k, v);
    issuer!.setNextLogin(who);
    let next = authorize.toString();
    for (let hop = 0; hop < MINT_MAX_HOPS && !next.startsWith(redirectUri); hop++) {
      const res = await ctx.get(next, { maxRedirects: 0 });
      const location = res.headers()["location"];
      if (location === undefined) throw new Error(`mint for ${clientId}: ${res.status()} at ${new URL(next).pathname}, no redirect`);
      next = new URL(location, next).toString();
    }
    const code = next.startsWith(redirectUri) ? new URL(next).searchParams.get("code") : null;
    if (code === null) throw new Error(`mint for ${clientId}: no code (last: ${next.split("?")[0]})`);
    const res = await ctx.post(new URL("/token", issuer!.authUrl).toString(), {
      form: { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier },
    });
    const body = (await res.json()) as { id_token?: unknown };
    if (typeof body.id_token !== "string") throw new Error(`mint for ${clientId}: token endpoint answered ${res.status()} without an ID token`);
    return body.id_token;
  } finally {
    await ctx.dispose();
  }
};

type RawMessage = Record<string, unknown>;
type RawPeer = {
  send(message: unknown): void;
  /** The next message, or undefined once closed (or after `ms`). */
  next(ms?: number): Promise<RawMessage | undefined>;
  close(): void;
  devicePub: string;
  deviceKey: KeyObject;
};

/** A requester speaking `/pair` itself (no app): what an unpaired peer on the LAN can do. */
const rawPeer = async (port: number): Promise<RawPeer> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${PAIR_PATH}`);
  const inbox: RawMessage[] = [];
  const waiters: ((m: RawMessage | undefined) => void)[] = [];
  let closed = false;
  ws.on("message", (data) => {
    const m = JSON.parse(data.toString()) as RawMessage;
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(m);
    else inbox.push(m);
  });
  ws.on("close", () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter(undefined);
  });
  // A host that hangs up (a refusal, a closed window) is an answer, not a crash of the run.
  ws.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    send: (message) => ws.send(JSON.stringify(message)),
    next: (ms = UI_MS) => {
      if (inbox.length > 0) return Promise.resolve(inbox.shift());
      if (closed) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const done = (m: RawMessage | undefined) => {
          clearTimeout(timer);
          resolve(m);
        };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(done);
          if (i >= 0) waiters.splice(i, 1);
          resolve(undefined);
        }, ms);
        waiters.push(done);
      });
    },
    close: () => ws.close(),
    devicePub: (publicKey.export({ format: "jwk" }) as { x: string }).x,
    deviceKey: privateKey,
  };
};

/**
 * A raw requester up to its code: `hello` (with `token` too, as the spec's step 1 has it), the host's
 * answer, then `token` as step 3 when given, then the reveal. `refused` when the host said no at once.
 */
const rawToCode = async (
  port: number,
  o: { deviceName: string; name: string; email?: string | null; token?: string; mint?: (nonce: string) => Promise<string>; badCommit?: boolean },
): Promise<{ peer: RawPeer; refused?: unknown; code?: string; hostNonce?: string }> => {
  const peer = await rawPeer(port);
  const clientNonce = randomBytes(PAIR_NONCE_BYTES).toString("base64url");
  peer.send({
    v: 1,
    deviceName: o.deviceName,
    appVersion: RAW_APP_VERSION,
    account: { name: o.name, email: o.email ?? null, clientAccountId: `raw-${randomBytes(4).toString("hex")}` },
    devicePub: peer.devicePub,
    ...(o.token === undefined ? {} : { accountIdToken: o.token }),
    // `badCommit`: the reveal will not match (an active attacker's tell, never a user's choice).
    commit: sha256(o.badCommit === true ? `${clientNonce}x` : clientNonce).toString("base64url"),
  });
  const host = await peer.next();
  if (host === undefined || host.refused !== undefined) return { peer, refused: host?.refused ?? "closed" };
  // `mint`: a fresh token bound to this pairing (its nonce needs the host's), as step 3.
  const token = o.mint === undefined ? o.token : await o.mint(idTokenNonce(peer.devicePub, String(host.hostNonce)));
  if (token !== undefined) peer.send({ accountIdToken: token });
  peer.send({ clientNonce });
  return { peer, code: codeOf(String(host.hostPub), peer.devicePub, String(host.hostNonce), clientNonce), hostNonce: String(host.hostNonce) };
};

const decide = (a: Instance, requestId: string, decision: "approve" | "deny", grants: string[] = []) =>
  rawRpc(a.page, "DecidePairing", { requestId, decision, grants });

/** A signed request from a key the host never paired (or no longer does): its answer. */
const signedProbe = (port: number, hostId: string, deviceKey: KeyObject, deviceId: string) =>
  lanRequest(port, SIGNED_PROBE_PATH, { headers: signedHeaders({ deviceKey, deviceId, hostId, method: "GET", path: SIGNED_PROBE_PATH }) });

test("pairing-person-ayse", async () => {
  const t = "pairing-person-ayse";
  await startAuth();
  const a = await launch("A", testType());
  const c = await launch("C", testType(), { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  await signInOwner(a);
  await signInAs(c, "ayse");
  const host = await turnOn(a);
  const { alpha, beta } = await twoProjects(a);
  // A person the host already knows (no Worker `sub`): Ayşe is not them, so the choice is offered.
  const earlier = seedAccount(a, { name: DENIZ.name, email: DENIZ.email });
  await openWindow(a);
  const { screen, code } = await reachCode(t, c, host, "address", "ayse");
  const { prompt, view } = await readPrompt(a);
  const pending = await pendingOf(a);
  expect(view.code).toBe(code);
  expect(view.who).toBe(whoLine(FAKE_ACCOUNTS.ayse.name, COPY_VERIFIED, AYSE_DEVICE, COPY_ANOTHER_PERSON));
  expect(view.who).toBe("Ayşe · verified by Aftermath account · Ayşe's MacBook Air · Another person");
  expect(view.email).toBe(FAKE_ACCOUNTS.ayse.email);
  expect(view.device).toBe(AYSE_DEVICE);
  expect(pending).toMatchObject({ kind: "person", verification: "account", matchedAccountId: null, clientConfirmed: false });
  // The project checklist: every project, none ticked.
  expect(view.projects.map((p) => p.id).sort()).toEqual([alpha, beta].sort());
  expect(view.projects.every((p) => !p.checked && !p.disabled)).toBe(true);
  // No verified match: "New account" (chosen) or "Same person as …" the known person.
  const choice = prompt.getByTestId("pairing-prompt-account-choice");
  await expect(choice.getByTestId("pairing-prompt-new-account")).toHaveText(COPY_NEW_ACCOUNT);
  await expect(choice.getByTestId("pairing-prompt-new-account").locator("input")).toBeChecked();
  const earlierRow = choice.locator(`[data-testid="pairing-prompt-same-as"][data-account-id="${earlier}"]`);
  await expect(earlierRow.getByTestId("pairing-prompt-same-as-name")).toHaveText(COPY_SAME_AS(DENIZ.name));
  await expect(earlierRow.getByTestId("pairing-prompt-same-as-verification")).toHaveText(COPY_NOT_VERIFIED);
  // A verified request linked to an unverified account: no warning (it is about self-asserted names).
  await expect(prompt.getByTestId("pairing-prompt-link-warning")).toHaveCount(0);
  await screenshot(a.page, t, "a-prompt");
  await prompt.locator(`[data-testid="pairing-prompt-project"][data-project-id="${alpha}"]`).check();
  await screenshot(a.page, t, "a-prompt-alpha-ticked");
  await confirmAndApprove(t, a, c, screen, prompt);

  const accounts = query(join(a.dataDir, DB_FILE), `SELECT id, kind, name, email, google_sub AS googleSub, verified FROM remote_accounts ORDER BY created_at, rowid`);
  const ayse = accounts.find((r) => r.googleSub === FAKE_ACCOUNTS.ayse.sub);
  expect(accounts).toHaveLength(2);
  expect(ayse).toMatchObject({ kind: "person", name: FAKE_ACCOUNTS.ayse.name, email: FAKE_ACCOUNTS.ayse.email, verified: 1 });
  const grantsFirst = grantsOf(a, String(ayse!.id));
  expect(grantsFirst).toEqual([alpha]);
  expect(grantsOf(a, earlier)).toEqual([]);
  expect(pinsOf(c)).toEqual([{ hostId: host.hostId, pairedAs: "person" }]);

  // Ayşe pairs a second time: the verified `sub` matches her account, so no choice; her grant shows
  // ticked (already granted) and the new device lands on the same account. Her first device holds
  // an open stream meanwhile: the grant this pairing adds reaches it as `access-changed` (review M6).
  await c.page.getByTestId("add-device-close").click();
  const firstDevice = deviceKeyOf(c, host.hostId);
  const session = await remoteSession({ port: host.port, hostId: host.hostId, device: firstDevice });
  const self = session.stream("WatchRemoteSelf", {});
  const selfFirst = (await self.waitFor((v) => v.length > 0))[0] as { type: string; grants: string[] };
  expect(selfFirst).toMatchObject({ type: "self", grants: [alpha] });
  await openWindow(a);
  const again = await reachCode(`${t}-again`, c, host, "address", "ayse");
  const second = await readPrompt(a);
  const pendingAgain = await pendingOf(a);
  expect(pendingAgain.matchedAccountId).toBe(ayse!.id);
  await expect(second.prompt.getByTestId("pairing-prompt-account-choice")).toHaveCount(0);
  expect(second.view.projects.find((p) => p.id === alpha)).toMatchObject({ checked: true, disabled: true });
  expect(second.view.projects.find((p) => p.id === beta)).toMatchObject({ checked: false, disabled: false });
  await second.prompt.locator(`[data-testid="pairing-prompt-project"][data-project-id="${beta}"]`).check();
  await screenshot(a.page, t, "a-prompt-matched");
  await confirmAndApprove(`${t}-again`, a, c, again.screen, second.prompt);
  const changed = (await self.waitFor((v) => v.some((x) => (x as { type: string }).type === "access-changed"))).find(
    (x) => (x as { type: string }).type === "access-changed",
  );
  self.interrupt();
  session.close();
  const devices = query(join(a.dataDir, DB_FILE), `SELECT account_id AS accountId, name FROM paired_devices ORDER BY paired_at, rowid`);
  const accountsAfter = query(join(a.dataDir, DB_FILE), `SELECT id FROM remote_accounts`);
  const audit = auditOf(a);
  evidence(t, {
    prompt: view,
    pending: { ...pending, code: "<code>" },
    codes: { A: view.code, C: code },
    accounts: accounts.map((r) => ({ ...r, googleSub: r.googleSub === null ? null : "<ayse sub>" })),
    grantsAfterFirst: grantsFirst,
    secondPrompt: second.view,
    devices,
    grantsAfterSecond: grantsOf(a, String(ayse!.id)),
    openStream: { first: selfFirst, changed },
    audit,
  });
  expect(changed).toEqual({ type: "access-changed", granted: [beta], removed: [] });
  expect(accountsAfter).toHaveLength(2);
  expect(devices).toEqual([
    { accountId: ayse!.id, name: AYSE_DEVICE },
    { accountId: ayse!.id, name: AYSE_DEVICE },
  ]);
  expect(grantsOf(a, String(ayse!.id))).toEqual([alpha, beta].sort());
  expect(audit.filter((r) => r.event === "pair")).toHaveLength(2);
});

test("pairing-deniz-not-verified", async () => {
  const t = "pairing-deniz-not-verified";
  await startAuth();
  const a = await launch("A", testType());
  // No Worker on C: passkey-first sign-up is offered only then.
  const c = await launch("C", testType(), { AFTERMATH_TEST_DEVICE_NAME: DENIZ_DEVICE }, { worker: false });
  await signInOwner(a);
  await signUpDeniz(c);
  const host = await turnOn(a);
  const { alpha, beta } = await twoProjects(a);
  const ayse = seedAccount(a, { name: FAKE_ACCOUNTS.ayse.name, email: FAKE_ACCOUNTS.ayse.email, googleSub: FAKE_ACCOUNTS.ayse.sub, grants: [alpha] });
  const deniz = seedAccount(a, { name: DENIZ.name, email: DENIZ.email, grants: [beta] });
  await openWindow(a);
  const urlsBefore = (await capturedUrls(c)).length;
  const { screen, code } = await reachCode(t, c, host, "address", null);
  // A passkey-only account has no account round.
  expect((await capturedUrls(c)).length).toBe(urlsBefore);
  const { prompt, view } = await readPrompt(a);
  const pending = await pendingOf(a);
  expect(view.code).toBe(code);
  expect(view.who).toBe(whoLine(DENIZ.name, COPY_NOT_VERIFIED, DENIZ_DEVICE, COPY_ANOTHER_PERSON));
  expect(view.email).toBe(DENIZ.email);
  expect(pending).toMatchObject({ kind: "person", verification: "none", matchedAccountId: null });
  expect(view.projects.every((p) => !p.checked && !p.disabled)).toBe(true);
  const choice = prompt.getByTestId("pairing-prompt-account-choice");
  await expect(choice).toBeVisible();
  await expect(choice.getByTestId("pairing-prompt-new-account").locator("input")).toBeChecked();
  const labels = (await choice.getByTestId("pairing-prompt-same-as-name").allTextContents()).sort();
  expect(labels).toEqual([COPY_SAME_AS(FAKE_ACCOUNTS.ayse.name), COPY_SAME_AS(DENIZ.name)].sort());
  await screenshot(a.page, t, "a-prompt-choice");
  // Review M5: linking this self-asserted name to account-verified Ayşe shows the warning.
  const warning = prompt.getByTestId("pairing-prompt-link-warning");
  await expect(warning).toHaveCount(0);
  await choice.locator(`[data-testid="pairing-prompt-same-as"][data-account-id="${ayse}"] input`).check();
  await expect(warning).toHaveText(`Not verified: “${DENIZ.name}” is the name the other Mac gave, not one an Aftermath account confirmed`);
  await screenshot(a.page, t, "a-prompt-link-warning");
  // "Same person as Deniz Kaya": that account's grant (beta) shows ticked; the owner adds alpha.
  await choice.locator(`[data-testid="pairing-prompt-same-as"][data-account-id="${deniz}"] input`).check();
  const projectBox = (id: string) => prompt.locator(`[data-testid="pairing-prompt-project"][data-project-id="${id}"]`);
  await expect(projectBox(beta)).toBeChecked();
  await expect(projectBox(beta)).toBeDisabled();
  await expect(projectBox(alpha)).not.toBeChecked();
  await expect(warning).toHaveCount(0);
  await projectBox(alpha).check();
  await screenshot(a.page, t, "a-prompt-same-as-deniz");
  await confirmAndApprove(t, a, c, screen, prompt);

  const accounts = query(join(a.dataDir, DB_FILE), `SELECT id, name, google_sub AS googleSub, verified FROM remote_accounts ORDER BY created_at, rowid`);
  const devices = query(join(a.dataDir, DB_FILE), `SELECT account_id AS accountId, name FROM paired_devices`);
  evidence(t, {
    prompt: view,
    sameAsLabels: labels,
    pending: { ...pending, code: "<code>" },
    accounts: accounts.map((r) => ({ ...r, googleSub: r.googleSub === null ? null : "<sub>" })),
    devices,
    grants: { deniz: grantsOf(a, deniz), ayse: grantsOf(a, ayse) },
    pins: pinsOf(c),
  });
  expect(accounts).toHaveLength(2);
  expect(devices).toEqual([{ accountId: deniz, name: DENIZ_DEVICE }]);
  expect(grantsOf(a, deniz)).toEqual([alpha, beta].sort());
  expect(grantsOf(a, ayse)).toEqual([alpha]);
  expect(accounts.find((r) => r.id === deniz)).toMatchObject({ googleSub: null, verified: 0 });
  expect(pinsOf(c)).toEqual([{ hostId: host.hostId, pairedAs: "person" }]);
});

test("pairing-sniffed-token-replay", async () => {
  const t = "pairing-sniffed-token-replay";
  await startAuth();
  const tap = join(scratchDir(), "lan-tap.jsonl");
  const a = await launch("A", testType(), { AFTERMATH_TEST_LAN_TAP: tap });
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  // The sniffer's view of B's pairing: B's fresh ID token travelled in the clear.
  const sent = tapPairMessages(tap, PAIR_PATH)
    .flat()
    .map((m) => JSON.parse(m) as RawMessage);
  const sniffed = sent.find((m) => typeof m.accountIdToken === "string")?.accountIdToken as string | undefined;
  expect(sniffed, "B's ID token on the tap").toBeDefined();
  const claims = JSON.parse(Buffer.from(sniffed!.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; aud: string };
  expect(claims.sub).toBe(FAKE_ACCOUNTS.owner.sub);
  expect(claims.aud).toBe(DESKTOP_CLIENT_ID);

  // C replays it in its own pairing (in hello and as its step 3), naming itself as the owner.
  await openWindow(a);
  const raw = await rawToCode(host.port, { deviceName: "C's MacBook", name: FAKE_ACCOUNTS.owner.name, email: FAKE_ACCOUNTS.owner.email, token: sniffed });
  expect(raw.refused).toBeUndefined();
  const pending = await pendingOf(a);
  const { prompt, view } = await readPrompt(a);
  await screenshot(a.page, t, "a-prompt-replay");
  expect(pending).toMatchObject({ kind: "person", verification: "none", matchedAccountId: null });
  expect(pending.code).toBe(raw.code);
  expect(view.who).toBe(whoLine(FAKE_ACCOUNTS.owner.name, COPY_NOT_VERIFIED, "C's MacBook", COPY_ANOTHER_PERSON));
  await prompt.getByTestId("pairing-prompt-deny").click();
  const answer = await raw.peer.next();
  const accounts = query(join(a.dataDir, DB_FILE), `SELECT kind FROM remote_accounts`);
  evidence(t, {
    tapPairConnections: tapPairMessages(tap, PAIR_PATH).length,
    sniffedClaims: { sub: "<owner sub>", aud: claims.aud },
    replayPending: { ...pending, code: "<code>" },
    replayAnswer: answer,
    accountsOnA: accounts,
  });
  expect(answer).toEqual({ refused: "denied" });
  expect(accounts).toEqual([{ kind: "owner" }]);
});

test("pairing-deny-and-timeout", async () => {
  const t = "pairing-deny-and-timeout";
  await startAuth();
  const a = await launch("A", testType(), { AFTERMATH_TEST_PAIRING_WINDOW_MS: String(DENY_TIMEOUT_WINDOW_MS) });
  const c = await launch("C", testType(), { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  await signInOwner(a);
  await signInAs(c, "ayse");
  const host = await turnOn(a);

  // Deny: C is told, and nothing stays on either side.
  await openWindow(a);
  const { screen } = await reachCode(t, c, host, "address", "ayse");
  const { prompt } = await readPrompt(a);
  await prompt.getByTestId("pairing-prompt-deny").click();
  await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
  await expect(c.page.getByTestId("pairing-result")).toHaveAttribute("data-reason", "denied");
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await screenshot(c.page, t, "c-denied");
  const afterDeny = { pinsOnC: pinsOf(c), devicesOnA: query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices`), accountsOnA: query(join(a.dataDir, DB_FILE), `SELECT id FROM remote_accounts`) };
  await c.page.getByTestId("add-device-close").click();
  await rawRpc(a.page, "ClosePairingWindow", {});
  await remoteHost(a.page, (h) => h.pairing === null);

  // Timeout: a requester waits at its code until the window closes.
  const { openedAt } = await openWindow(a);
  const raw = await rawToCode(host.port, { deviceName: AYSE_DEVICE, name: FAKE_ACCOUNTS.ayse.name });
  const pending = await pendingOf(a);
  expect(pending.code).toBe(raw.code);
  raw.peer.send({ confirm: "match" });
  await screenshot(a.page, t, "a-pending-before-timeout");
  const answer = await raw.peer.next(DENY_TIMEOUT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS + UI_MS);
  const answeredAfterMs = Date.now() - openedAt;
  await remoteHost(a.page, (h) => h.pairing === null);
  await screenshot(a.page, t, "a-window-closed");
  // Later signed requests from the timed-out device key get the bare 401.
  const probes = [
    await signedProbe(host.port, host.hostId, raw.peer.deviceKey, `dev-${randomBytes(8).toString("hex")}`),
    await lanUpgrade(host.port, "/rpc", signedHeaders({ deviceKey: raw.peer.deviceKey, deviceId: `dev-${randomBytes(8).toString("hex")}`, hostId: host.hostId, method: "GET", path: "/rpc" })),
  ];
  const devices = query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices WHERE device_pub = ?`, raw.peer.devicePub);
  const audit = auditOf(a);
  evidence(t, { afterDeny, timeoutAnswer: answer, answeredAfterMs, windowMs: DENY_TIMEOUT_WINDOW_MS, probeStatuses: probes.map((p) => p.status), devicesForRawKey: devices.length, audit });
  expect(afterDeny).toEqual({ pinsOnC: [], devicesOnA: [], accountsOnA: [] });
  expect(answer).toEqual({ refused: "timeout" });
  probes.forEach((p, i) => expectBare401(`signed probe ${i}`, p));
  expect(devices).toEqual([]);
  expect(query(join(a.dataDir, DB_FILE), `SELECT id FROM remote_accounts`)).toEqual([]);
  expect(audit.filter((r) => r.event === AUDIT_DENY).map((r) => r.reason)).toEqual(["denied", "timeout"]);
});

test("pairing-codes-dont-match", async () => {
  const t = "pairing-codes-dont-match";
  await startAuth();
  const a = await launch("A", testType());
  const c = await launch("C", testType(), { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  await signInOwner(a);
  await signInAs(c, "ayse");
  const host = await turnOn(a);
  await openWindow(a);
  const { screen } = await reachCode(t, c, host, "address", "ayse");
  const { prompt } = await readPrompt(a);
  await screen.getByTestId("pairing-mismatch").click();
  await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
  const result = c.page.getByTestId("pairing-result");
  await expect(result).toHaveAttribute("data-reason", "mismatch");
  await expect(result).toHaveText("Pairing cancelled: the codes didn't match");
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await screenshot(c.page, t, "c-cancelled");
  await screenshot(a.page, t, "a-cancelled");
  // The window stays open (one refusal of three), with nothing pending.
  const state = await remoteHost(a.page, (h) => h.pairing !== null && h.pairing.pending === null && !h.pairing.connecting);
  const audit = auditOf(a);
  evidence(t, { pairing: state.pairing, audit, pinsOnC: pinsOf(c), devicesOnA: query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices`) });
  expect(audit).toEqual([{ event: AUDIT_DENY, reason: "mismatch" }]);
  expect(pinsOf(c)).toEqual([]);
  expect(query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices`)).toEqual([]);
  expect(query(join(a.dataDir, DB_FILE), `SELECT id FROM remote_accounts`)).toEqual([]);
});

test("pairing-one-pending", async () => {
  const t = "pairing-one-pending";
  await startAuth();
  const a = await launch("A", testType());
  await signInOwner(a);
  const host = await turnOn(a);
  await openWindow(a);
  const first = await test.step("first requester reaches its code", () => rawToCode(host.port, { deviceName: "First Mac", name: "First" }));
  expect(first.refused, "the first requester is answered").toBeUndefined();
  const pending = await test.step("A shows the first request", () => pendingOf(a));
  expect(pending.code).toBe(first.code);
  // A second requester while one is pending: `busy`, and the first is untouched.
  const second = await test.step("second requester", () => rawToCode(host.port, { deviceName: "Second Mac", name: "Second" }));
  const stillPending = await test.step("first still pending", () => pendingOf(a));
  // The host's Approve needs the client's "Codes match" first: before it, nothing is stored.
  const early = await test.step("approve before confirm", () => decide(a, pending.requestId, "approve"));
  const devicesEarly = query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices`);
  const { prompt } = await readPrompt(a);
  await expect(prompt.getByTestId("pairing-prompt-approve")).toBeDisabled();
  await screenshot(a.page, t, "a-pending-unconfirmed");
  first.peer.send({ confirm: "match" });
  await pendingOf(a, (p) => p.clientConfirmed);
  await expect(prompt.getByTestId("pairing-prompt-approve")).toBeEnabled({ timeout: UI_MS });
  // A confirmed client still waits for the owner: no answer without Approve.
  const unanswered = await first.peer.next(1_000);
  await prompt.getByTestId("pairing-prompt-deny").click();
  const firstAnswer = await first.peer.next();
  // The busy requester is a peer-side failure: one summary row when the window closes (review M2).
  const auditOpen = auditOf(a);
  await rawRpc(a.page, "ClosePairingWindow", {});
  await remoteHost(a.page, (h) => h.pairing === null);
  const audit = auditOf(a);
  const summary = summaryOf(a);
  evidence(t, { secondAnswer: second.refused, firstStillPending: stillPending.requestId === pending.requestId, earlyApprove: early, devicesEarly, unanswered: unanswered ?? null, firstAnswer, auditOpen, audit, summary });
  expect(second.refused).toBe("busy");
  expect(stillPending.requestId).toBe(pending.requestId);
  expect(early).toMatchObject({ ok: false, tag: "PairingNotConfirmed" });
  expect(devicesEarly).toEqual([]);
  expect(unanswered).toBeUndefined();
  expect(firstAnswer).toEqual({ refused: "denied" });
  expect(auditOpen).toEqual([{ event: AUDIT_DENY, reason: "denied" }]);
  expect(audit).toEqual([
    { event: AUDIT_DENY, reason: "denied" },
    { event: AUDIT_DENY, reason: PEER_FAILURES },
  ]);
  expect(summary).toEqual([{ busy: 1, dropped: 0, commitment: 0 }]);
});

test("pairing-three-refusals-close", async () => {
  const t = "pairing-three-refusals-close";
  await startAuth();
  const a = await launch("A", testType());
  await signInOwner(a);
  const host = await turnOn(a);
  await openWindow(a);
  const windows: (Pairing | undefined)[] = [];
  const answers: unknown[] = [];
  const deniedProbes: RawAnswer[] = [];
  // A wrong commitment first: refused `mismatch`, but it never counts and has its own reason (review M3).
  const cheat = await rawToCode(host.port, { deviceName: "Cheat", name: "Cheat", badCommit: true });
  const cheatAnswer = await cheat.peer.next();
  const afterCheat = (await remoteHost(a.page, (h) => h.pairing !== null && h.pairing.pending === null && !h.pairing.connecting)).pairing;
  for (let i = 0; i < 3; i++) {
    const raw = await rawToCode(host.port, { deviceName: `Requester ${i + 1}`, name: `Requester ${i + 1}` });
    const pending = await pendingOf(a, (p) => p.code === raw.code);
    // Two Denies, then the requester's own "Codes don't match": each counts.
    if (i < 2) await decide(a, pending.requestId, "deny");
    else raw.peer.send({ reject: "mismatch" });
    answers.push(await raw.peer.next());
    // Review M7: a refused requester's key is never paired: its signed requests get the bare 401.
    deniedProbes.push(await signedProbe(host.port, host.hostId, raw.peer.deviceKey, `dev-${randomBytes(8).toString("hex")}`));
    windows.push((await remoteHost(a.page, (h) => i < 2 ? h.pairing !== null && h.pairing.pending === null && !h.pairing.connecting : h.pairing === null)).pairing);
  }
  await screenshot(a.page, t, "a-window-closed");
  const after = await lanUpgrade(host.port, PAIR_PATH);
  const audit = auditOf(a);
  const summary = summaryOf(a);
  expect(cheatAnswer).toEqual({ refused: "mismatch" });
  expect(afterCheat).not.toBeNull();
  expect(summary).toEqual([{ busy: 0, dropped: 0, commitment: 1 }]);
  evidence(t, { cheatAnswer, summary, answers, windowsAfterEach: windows.map((w) => (w === null ? "closed" : "open")), afterStatus: after.status, deniedKeyStatuses: deniedProbes.map((p) => p.status), audit });
  deniedProbes.forEach((p, i) => expectBare401(`refused requester ${i + 1}'s key`, p));
  expect(answers).toEqual([{ refused: "denied" }, { refused: "denied" }, { refused: "mismatch" }]);
  expect(windows.map((w) => w === null)).toEqual([false, false, true]);
  expectBare401("after three refusals", after);
  expect(audit).toEqual([
    { event: AUDIT_DENY, reason: "denied" },
    { event: AUDIT_DENY, reason: "denied" },
    { event: AUDIT_DENY, reason: "mismatch" },
    { event: AUDIT_DENY, reason: PEER_FAILURES },
  ]);
});

test("pairing-unsigned-outside-window", async () => {
  const t = "pairing-unsigned-outside-window";
  await startAuth();
  const a = await launch("A", testType());
  await signInOwner(a);
  const host = await turnOn(a);
  const stranger = makeDevice();
  const unsigned = async () => ({
    pairUpgrade: await lanUpgrade(host.port, PAIR_PATH),
    pairGet: await lanRequest(host.port, PAIR_PATH),
    rpcUpgrade: await lanUpgrade(host.port, "/rpc"),
    unknownKey: await signedProbe(host.port, host.hostId, stranger.deviceKey, stranger.deviceId),
  });
  const before = await unsigned();
  await openWindow(a);
  const during = await lanUpgrade(host.port, PAIR_PATH);
  const section = await remoteSection(a.page);
  await section.getByTestId("remote-pair-close").click();
  await remoteHost(a.page, (h) => h.pairing === null);
  await screenshot(a.page, t, "a-window-stopped");
  const after = await unsigned();
  evidence(t, {
    before: Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.status])),
    duringPairUpgrade: during.status,
    after: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.status])),
  });
  for (const [k, v] of Object.entries(before)) expectBare401(`before: ${k}`, v);
  expect(during.status).toBe(HTTP_SWITCHING);
  for (const [k, v] of Object.entries(after)) expectBare401(`after: ${k}`, v);
});

test("pairing-rogue-host-unconfirmed", async () => {
  // A rogue host advertises a fresh host id under the real Mac's name and answers `paired` the moment
  // the code is revealed, before B's user said "Codes match". B must never store a pin for it.
  const t = "pairing-rogue-host-unconfirmed";
  await startAuth();
  const b = await launch("B", testType());
  await signInOwner(b);
  const rogueKey = (generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as { x: string }).x;
  const rogueId = `R${randomBytes(15).toString("hex").toUpperCase()}`;
  const seen: string[] = [];
  const rogue = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PAIR_PATH });
  await new Promise<void>((resolve) => rogue.once("listening", () => resolve()));
  rogue.on("connection", (ws) => {
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as Record<string, unknown>;
      seen.push(Object.keys(m).sort().join(","));
      if (m.v !== undefined) {
        ws.send(JSON.stringify({ hostId: rogueId, hostPub: rogueKey, hostNonce: randomBytes(32).toString("base64url"), hostName: macNames().computerName }));
      } else if (m.clientNonce !== undefined) {
        ws.send(JSON.stringify({ paired: true, deviceId: "rogue-device-0001", pairedAs: "owner" }));
      }
    });
  });
  try {
    const roguePort = (rogue.address() as AddressInfo).port;
    const dialog = await connectDialog(b);
    const urlsBefore = (await capturedUrls(b)).length;
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${roguePort}`);
    await dialog.getByTestId("connect-address-go").click();
    const screen = b.page.getByTestId("pairing-screen");
    // B has an Aftermath account, so its round runs (the rogue's nonce); then the reveal, then the rogue's `paired`.
    await expect.poll(() => capturedUrls(b).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
    issuer!.setNextLogin("owner");
    const round = await browser!.follow((await capturedUrls(b)).at(-1)!);
    // The round ends on the Worker's own /done page (it opens aftermath://signed-in), not on localhost.
    await expectEndsOnWorkerDone(round, issuer!, "pair-verified", PAGE_PAIR_VERIFIED, UI_MS);
    await round.close();
    await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
    await screenshot(b.page, t, "b-refused");
    const listed = await rawRpc(b.page, "ListPairedHosts", {});
    evidence(t, { rogueSaw: seen, phase: await screen.getAttribute("data-phase"), reason: await b.page.getByTestId("pairing-result").getAttribute("data-reason"), pins: pinsOf(b), listed });
    expect(pinsOf(b)).toEqual([]);
    expect(listed).toEqual({ ok: true, value: [] });
    expect(seen.some((s) => s.includes("confirm"))).toBe(false);
  } finally {
    await new Promise<void>((resolve) => rogue.close(() => resolve()));
  }
});

// ---------------------------------------------------------------- 2026-12-11: say why it failed

/** Copy (plan-chosen, contracts `PAIRING_COPY`), restated so a drift fails. */
/** The old generic refusal (UI 14: never shown for a Mac that cannot be reached). */
const COPY_ACCEPTING = "isn't waiting for a pairing";
const COPY_COULD_NOT_REACH = (name: string): string => `Couldn't reach ${name}`;
const COPY_CONN_REFUSED = "Nothing answered on that port (connection refused). Is remote access on there?";
const COPY_OPEN_LOCAL_NETWORK = "Open Local Network settings";
const COPY_INCOMPATIBLE = (name: string): string => `${name} runs a version of Aftermath that can't pair with this one. Update both Macs, then try again`;

/** A loopback port nothing listens on (bound, then closed): connecting to it is refused. */
const closedPort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

test("pairing-unreachable-says-why", async () => {
  // A Mac that cannot be reached is not "isn't accepting pairings": the OS's reason, what to check,
  // and a way to the Local Network permission.
  const t = "pairing-unreachable-says-why";
  await startAuth();
  const b = await launch("B", testType());
  await signInOwner(b);
  const port = await closedPort();
  const dialog = await connectDialog(b);
  await dialog.getByTestId("connect-address").fill(`127.0.0.1:${port}`);
  await dialog.getByTestId("connect-address-go").click();
  const screen = b.page.getByTestId("pairing-screen");
  await expect(screen).toHaveAttribute("data-phase", "failed", { timeout: UI_MS });
  const result = b.page.getByTestId("pairing-result");
  await expect(result).toHaveAttribute("data-failure", "unreachable");
  await expect(result).toHaveAttribute("data-error", "refused");
  await expect(result).toContainText(COPY_COULD_NOT_REACH(`127.0.0.1:${port}`));
  await expect(result).not.toContainText(COPY_ACCEPTING);
  await expect(b.page.getByTestId("pairing-os-error")).toHaveText(COPY_CONN_REFUSED);
  const help = b.page.getByTestId("pairing-unreachable-help");
  await expect(help).toContainText("Local Network");
  await expect(help).toContainText("firewall");
  await expect(help).toContainText("client isolation");
  await expect(help).toContainText("Tailscale");
  // UI 14: the Local Network check carries its Settings button unless macOS is known to allow it
  // (`allowed`: ruled out, nothing to open). This Mac's state depends on the run's network.
  const localNetwork = b.page.locator('[data-testid="pairing-check"][data-check="local-network"]');
  await expect(localNetwork).toHaveCount(1);
  if ((await localNetwork.getAttribute("data-status")) === "ok") {
    await expect(b.page.getByTestId("pairing-open-local-network")).toHaveCount(0);
  } else {
    await expect(b.page.getByTestId("pairing-open-local-network")).toHaveText(COPY_OPEN_LOCAL_NETWORK);
  }
  await screenshot(b.page, t, "b-unreachable");
  evidence(t, { address: `127.0.0.1:${port}`, result: await result.textContent() });
});

// ---------------------------------------------------------------- UI 14: one guided flow, staged fixes

test("ui14-unreachable-host-staged-fixes", async () => {
  // UI 14: an unreachable Mac shows the staged checks, most likely cause first (refused: remote access
  // on the other Mac), each with its fix; Try again dials again; "Type an address" goes back to the
  // address field. Screenshots in every theme.
  const t = "ui14-unreachable-host-staged-fixes";
  await startAuth();
  const b = await launch("B", testType());
  await signInOwner(b);
  const port = await closedPort();
  const dialog = await connectDialog(b);
  await expect(dialog.getByTestId("add-device-stepper")).toBeVisible();
  await dialog.getByTestId("connect-address").fill(`127.0.0.1:${port}`);
  await dialog.getByTestId("connect-address-go").click();
  const screen = b.page.getByTestId("pairing-screen");
  await expect(screen).toHaveAttribute("data-phase", "failed", { timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "find");
  const checks = dialog.getByTestId("pairing-check");
  await expect(checks).toHaveCount(5);
  await expect(checks.first()).toHaveAttribute("data-check", "remote-on");
  await expect(checks.first()).toHaveAttribute("data-status", "fail");
  expect(await checks.evaluateAll((els) => els.map((e) => e.getAttribute("data-check")))).toEqual(["remote-on", "firewall", "local-network", "wifi", "tailscale"]);
  await expect(dialog.getByTestId("pairing-check-fix")).toHaveCount(5);
  await expect(dialog.getByTestId("pairing-result")).not.toContainText(COPY_ACCEPTING);
  for (const theme of DS_THEMES) {
    await applyTheme(b.page, theme);
    await screenshot(b.page, t, `b-unreachable-${theme.id}`);
  }
  await applyTheme(b.page, DS_THEMES[0]);
  // Try again: a fresh attempt at the same address (it fails the same way).
  await dialog.getByTestId("pairing-retry").click();
  await expect(screen).toHaveAttribute("data-phase", "failed", { timeout: UI_MS });
  // Type an address: back to the field.
  await dialog.getByTestId("pairing-type-address").click();
  await expect(dialog.getByTestId("connect-address")).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
});

test("ui14-machines-connect-unpaired-mac-opens-mac-path", async () => {
  // UI 14: a Mac of this account that this Mac has not paired with yet (listed from the account
  // directory) offers Connect in Machines; it opens Add a device on the Another Mac path.
  const t = "ui14-machines-connect-unpaired-mac-opens-mac-path";
  test.setTimeout(DIRECTORY_REFRESH_MS + 4 * UI_MS + 60_000);
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", type);
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  // A published itself to the account directory when remote access came on.
  await expect.poll(() => issuer!.macs().map((m) => m.hostId), { timeout: UI_MS }).toContain(host.hostId);

  const panel = await openSettings(b.page, "machines");
  const row = panel.locator(`[data-testid="machine-row"][data-machine-id="${host.hostId}"]`);
  // The directory is read on watch and at most once a minute after.
  await expect(row).toHaveAttribute("data-kind", "mac", { timeout: DIRECTORY_REFRESH_MS + UI_MS });
  const connect = row.getByTestId("machine-pair");
  await expect(connect).toBeVisible();
  await connect.click();
  const dialog = b.page.getByTestId("add-device-dialog");
  await expect(dialog).toHaveAttribute("data-path", "mac", { timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "ready");
  await expect(dialog.getByTestId("add-device-stepper")).toBeVisible();
  await screenshot(b.page, t, "b-mac-path-from-machines");
  await dialog.getByTestId("add-device-next").click();
  await expect(dialog).toHaveAttribute("data-step", "find", { timeout: UI_MS });
  await expect(dialog.getByTestId("connect-address")).toBeVisible();
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
});

test("ui14-fake-host-not-waiting-says-how-to-open", async () => {
  // UI 14: a Mac (here a scripted host) that is on but not waiting for a pairing says so by name, and
  // how to open its "Pair a device" window — never a generic "not accepting pairings".
  const t = "ui14-fake-host-not-waiting-says-how-to-open";
  await startAuth();
  const b = await launch("B", testType());
  await signInOwner(b);
  const fake = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PAIR_PATH });
  await new Promise<void>((resolve) => fake.once("listening", () => resolve()));
  fake.on("connection", (ws) => ws.once("message", () => ws.send(JSON.stringify({ refused: "closed" }), () => ws.close())));
  try {
    const port = (fake.address() as AddressInfo).port;
    const dialog = await connectDialog(b);
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${port}`);
    await dialog.getByTestId("connect-address-go").click();
    await expect(b.page.getByTestId("pairing-screen")).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
    const result = b.page.getByTestId("pairing-result");
    await expect(result).toHaveAttribute("data-reason", "closed");
    await expect(result).toContainText(`127.0.0.1:${port} isn't waiting for a pairing`);
    await expect(b.page.getByTestId("pairing-closed-fix")).toContainText("Pair a device");
    await expect(dialog.getByTestId("pairing-retry")).toBeVisible();
    for (const theme of DS_THEMES) {
      await applyTheme(b.page, theme);
      await screenshot(b.page, t, `b-not-waiting-${theme.id}`);
    }
    await applyTheme(b.page, DS_THEMES[0]);
  } finally {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test("pairing-incompatible-version", async () => {
  // A host that does not speak this hello's version says so; the owner is told to update, not blamed on the window.
  const t = "pairing-incompatible-version";
  await startAuth();
  const b = await launch("B", testType());
  await signInOwner(b);
  const rogue = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PAIR_PATH });
  await new Promise<void>((resolve) => rogue.once("listening", () => resolve()));
  rogue.on("connection", (ws) => ws.once("message", () => ws.send(JSON.stringify({ refused: "version" }), () => ws.close())));
  try {
    const port = (rogue.address() as AddressInfo).port;
    const dialog = await connectDialog(b);
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${port}`);
    await dialog.getByTestId("connect-address-go").click();
    await expect(b.page.getByTestId("pairing-screen")).toHaveAttribute("data-phase", "failed", { timeout: UI_MS });
    const result = b.page.getByTestId("pairing-result");
    await expect(result).toHaveAttribute("data-failure", "incompatible");
    await expect(result).toHaveText(COPY_INCOMPATIBLE(`127.0.0.1:${port}`));
    await screenshot(b.page, t, "b-incompatible");
  } finally {
    await new Promise<void>((resolve) => rogue.close(() => resolve()));
  }
});

test("discovery-hides-this-mac", async () => {
  // Both Macs advertise; each lists the other and never itself (picking itself only led to its own refusal).
  const t = "discovery-hides-this-mac";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const c = await launch("C", type);
  await signInOwner(a);
  await signInOwner(c);
  const hostA = await turnOn(a);
  const hostC = await turnOn(c);
  const dialog = await connectDialog(a);
  const row = (hostId: string) => dialog.locator(`[data-testid="discovered-host"][data-host-id="${hostId}"]`);
  await expect(row(hostC.hostId)).toHaveCount(1, { timeout: UI_MS });
  // A's own advert is live (C lists it) by now, yet A never shows it.
  const discoveredC = (await streamValues(c.page, "WatchDiscoveredHosts", {}, { until: (v) => (v.at(-1) as Discovered[] | undefined)?.some((h) => h.hostId === hostA.hostId) === true, ms: UI_MS })).at(-1) as Discovered[];
  await new Promise((r) => setTimeout(r, DISCOVERY_MS));
  await expect(row(hostA.hostId)).toHaveCount(0);
  const discoveredA = (await streamValues(a.page, "WatchDiscoveredHosts", {}, { until: (v) => (v.at(-1) as Discovered[] | undefined)?.some((h) => h.hostId === hostC.hostId) === true, ms: UI_MS })).at(-1) as Discovered[];
  await screenshot(a.page, t, "a-lists-only-c");
  evidence(t, { hostA: hostA.hostId, hostC: hostC.hostId, discoveredA, discoveredC });
  expect(discoveredA.map((h) => h.hostId)).not.toContain(hostA.hostId);
  expect(discoveredC.map((h) => h.hostId)).not.toContain(hostC.hostId);
  expect(discoveredC.map((h) => h.hostId)).toContain(hostA.hostId);
});
