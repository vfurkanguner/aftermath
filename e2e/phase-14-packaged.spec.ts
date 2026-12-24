// Phase 14 (remote access), Task 13: `remote-packaged`. The PACKAGED app (the probe copy of the
// shipped `.app`) turns remote access on and pairs a client; its Info.plist carries the local
// network keys macOS needs before it lets the app bind on the LAN and advertise over Bonjour.
//
// Its own file (not phase-14-hygiene): any spec that launches the probe makes global-setup demand a
// fresh package (`assertPackageFresh`), and the hygiene tests run on the dev target.
//
// How this can fail (written before the code):
// - the shipped Info.plist lacks `NSLocalNetworkUsageDescription` or `NSBonjourServices`
//   (`["_aftermath._tcp"]`): macOS then refuses the advert, and the local-network prompt has no text;
//   the probe copy loses them;
// - a dependency the remote code needs (Better Auth, jose, the passkey ceremony's bundle) is not in
//   the asar or fails to load there: sign-in, turning remote on or pairing fails only when packaged;
// - the packaged build binds somewhere other than `0.0.0.0`, or advertises another type than the
//   production `_aftermath._tcp`, or with other TXT than `v=1` and `id=<hostId>`;
// - the packaged app honours a test switch (`AFTERMATH_TEST_*` is stripped there; this test sets
//   none on A).
//
// Safety: the packaged app ignores every test switch, so on its own it would bind `0.0.0.0` and
// advertise the production type on the owner's LAN. The test wraps the probe's
// `utilityProcess.fork` (from `app.evaluate`, after the first boot, before remote access is ever
// on) and SIGKILLs the first server, so the respawned server's entry is `helpers/probe-remote-shim.cjs`
// (a packaged utility process ignores `--require`), which loads the real main after its patches: it records what the shipped code asked for and redirects the bind to loopback
// and the advert to this run's `_aftermath-e2e-<id>._tcp` (still macOS's `/usr/bin/dns-sd`). The
// record is the proof that the packaged build asks for `0.0.0.0` and `_aftermath._tcp`. No
// Google: A's owner and B's account are passkeys on the capture browser's virtual authenticator.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { dnsSdProcessesFor, firstInstance, guardPidsFor, macNames, presentAfter, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { PROBE_BONJOUR_TYPE } from "./helpers/probe";
import { type Launched, launchApp, makeTempHome, removeTempRoot } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { descendantsOf, psAll } from "./helpers/packaged";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { AUTH_URLS_GLOBAL, capturedUrls, openAddMac, openRemoteWindow, proxySession, remoteHost, turnOn } from "./helpers/phase14-pairing";
import { openSettings } from "./helpers/phase9";
import { APP_PATH, PROBE_APP, repoRoot } from "./helpers/target";
import { APP_HELPER_ID, APP_ID, COMPUTER_USE_BUNDLE_ID, identityMismatches } from "../scripts/app-identity.mjs";

const { screenshot, evidence, record, writeReport } = p14;

// ---------------------------------------------------------------- values

/** The production service type and LAN bind (contracts `BONJOUR_SERVICE_TYPE`, `LAN_BIND_HOST`). */
const PRODUCTION_TYPE = "_aftermath._tcp";
const PRODUCTION_BIND = "0.0.0.0";
const LOOPBACK = "127.0.0.1";
const BUILDER_CONFIG = join(repoRoot, "apps/desktop/electron-builder.config.mjs");
const INFO_PLIST = "Contents/Info.plist";
const SHIM = join(repoRoot, "e2e/helpers/probe-remote-shim.cjs");
const SHIM_LOADED_MS = 30_000;
const TEST_MS = 240_000;
const DISCOVERY_MS = 5_000;
const COPY_SIGN_IN_PASSKEY = "Sign in with a passkey";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const OWNER = { name: "Packaged Owner", email: "owner-packaged@e2e.aftermath.test" } as const;
const PERSON = { name: "Deniz Kaya", email: "deniz@e2e.aftermath.test" } as const;

/**
 * macOS's Local Network decisions (`/Library/Preferences/com.apple.networkextension.plist`, world
 * readable; read-only, never written): per signing identifier, `DenyMulticast` and whether the
 * user decided (`MulticastPreferenceSet`). An entry for a bundle appears when macOS first meets
 * its local-network use (the prompt); the app (`co.getaftermath`) and its helper (the
 * server's process) each have one. The test reads them only to fail on a new one (a prompt during
 * the run) and to record them; they do not decide whether the advert is judged.
 */
const NETWORK_EXTENSION_PREFS = "/Library/Preferences/com.apple.networkextension.plist";
const APP_SIGNING_IDS = [APP_ID, APP_HELPER_ID] as const;
type LocalNetworkDecision = { id: string; present: boolean; denyMulticast: boolean | null; userDecided: boolean | null };
/**
 * Remote final wave (Task 13 minor): the read fails loudly instead of open. An unreadable file, a
 * dump that is not the keyed archive this parser knows, a rule whose identifier reference does not
 * parse, or an identifier string with no rule naming it all throw: "absent" is only ever a real
 * absence, never a parse that found nothing.
 */
const localNetworkDecisions = (): LocalNetworkDecision[] => {
  let text: string;
  try {
    text = execFileSync("/usr/bin/plutil", ["-p", NETWORK_EXTENSION_PREFS], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`Local Network check: ${NETWORK_EXTENSION_PREFS} is unreadable (${error instanceof Error ? error.message : String(error)}); the check cannot judge anything`);
  }
  // The keyed archive prints as `N => {…}` objects and `N => "string"` values; an app's rule object
  // names its identifier through `"SigningIdentifier" => <…>{value = N}`.
  if (!text.includes('"$archiver"') || !text.includes('"$objects"')) {
    throw new Error(`Local Network check: ${NETWORK_EXTENSION_PREFS} is not the keyed archive this check parses (format changed)`);
  }
  const blocks = text.split(/\n {4}(?=\d+ => )/);
  const references = text.match(/"SigningIdentifier" => [^\n]*/g) ?? [];
  const unparsed = references.filter((r) => !/^"SigningIdentifier" => <[^>]*>\{value = \d+\}$/.test(r.trimEnd()));
  if (unparsed.length > 0) throw new Error(`Local Network check: a SigningIdentifier reference does not parse (format changed): ${unparsed[0]}`);
  return APP_SIGNING_IDS.map((id) => {
    const idIndex = blocks.find((b) => b.trimEnd().endsWith(`=> "${id}"`))?.match(/^(\d+) =>/)?.[1];
    const rule = idIndex === undefined ? undefined : blocks.find((b) => new RegExp(`"SigningIdentifier" => <[^>]*>\\{value = ${idIndex}\\}`).test(b));
    if (idIndex !== undefined && rule === undefined) {
      throw new Error(`Local Network check: "${id}" is in ${NETWORK_EXTENSION_PREFS} but no rule names it (format changed)`);
    }
    if (rule === undefined) return { id, present: false, denyMulticast: null, userDecided: null };
    const value = (key: string): boolean => {
      const raw = new RegExp(`"${key}" => (\\w+)`).exec(rule)?.[1];
      if (raw !== "true" && raw !== "false") throw new Error(`Local Network check: "${id}"'s rule has no boolean ${key} (format changed): ${String(raw)}`);
      return raw === "true";
    };
    return { id, present: true, denyMulticast: value("DenyMulticast"), userDecided: value("MulticastPreferenceSet") };
  });
};

/** Ends our leftover `dns-sd` processes (and guards) for `type`; the pids it signalled. */
const endLeftoverAdverts = (type: string): number[] => {
  const pids = [...new Set([...guardPidsFor(type).map((pid) => -pid), ...dnsSdProcessesFor(type).map((l) => Number(/^\s*(\d+)/.exec(l)?.[1]))])].filter(
    (pid) => Number.isInteger(pid) && pid !== 0,
  );
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  return pids;
};

type ShimRecord = { kind: string; asked?: unknown; used?: unknown; command?: string; port?: number | null; pid?: number };

let browser: CaptureBrowser | undefined;
let probe: Launched | undefined;
let probeRoot: string | undefined;
let b: Instance | undefined;

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await probe?.app.close().catch(() => undefined);
  probe = undefined;
  if (probeRoot !== undefined) removeTempRoot(probeRoot);
  probeRoot = undefined;
  await disposeInstances([b]);
  b = undefined;
  await browser?.close().catch(() => undefined);
  browser = undefined;
  stopDnsSd();
});
test.afterAll(() => writeReport());

const plistOf = (app: string): Record<string, unknown> =>
  JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, INFO_PLIST)], { encoding: "utf8" })) as Record<string, unknown>;

const shimRecords = (file: string): ShimRecord[] => {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as ShimRecord);
};

/** A passkey sign-up on `page` (Settings → Sign-in, no Google client: passkey first) through the capture browser. */
async function passkeySignUp(page: Page, urls: () => Promise<string[]>, who: { name: string; email: string }): Promise<Locator> {
  const panel = await openSettings(page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-passkey")).toHaveText(COPY_SIGN_IN_PASSKEY, { timeout: UI_MS });
  const before = (await urls()).length;
  await section.getByTestId("sign-in-passkey").click();
  await expect.poll(() => urls().then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  const ceremony = await browser!.follow((await urls()).at(-1)!);
  await browser!.addVirtualAuthenticator();
  await expect(ceremony.getByTestId("passkey-ceremony")).toHaveAttribute("data-mode", "register", { timeout: UI_MS });
  await expect(ceremony.getByTestId("passkey-go")).toBeEnabled({ timeout: UI_MS });
  await ceremony.getByTestId("passkey-name").fill(who.name);
  await ceremony.getByTestId("passkey-email").fill(who.email);
  await ceremony.getByTestId("passkey-go").click();
  await expect(ceremony.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await ceremony.close();
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${who.name} · ${who.email}`, { timeout: UI_MS });
  await page.keyboard.press("Escape");
  return section;
}

/** `codesign -dv`'s `Identifier=` line (it prints to stderr). */
const signingIdentifierOf = (path: string): string | undefined => {
  const r = spawnSync("/usr/bin/codesign", ["-dv", path], { encoding: "utf8" });
  return /^Identifier=(.+)$/m.exec(`${r.stdout}\n${r.stderr}`)?.[1];
};

/**
 * Release identity (owner decision 2026-12-15): the shipped app, the Electron helper the server runs
 * in, its GPU/Renderer/Plugin siblings and the computer-use app carry the ids of
 * scripts/app-identity.mjs, in their Info.plist and in their signature; the Swift caller check, the
 * computer-use plist and contracts agree with it. macOS keys Local Network, TCC and Keychain to
 * these, so a stray old id (`local.aftermath.*`) would be a different app to it.
 */
test("packaged-identity", () => {
  expect(APP_ID).toBe("co.getaftermath");
  expect(identityMismatches(repoRoot)).toEqual([]);
  const helpers = join(APP_PATH, "Contents/Frameworks");
  const computerUse = join(APP_PATH, "Contents/Resources/Aftermath Computer Use.app");
  const bundles: Array<[label: string, path: string, id: string]> = [
    ["app", APP_PATH, APP_ID],
    ["helper", join(helpers, "Aftermath Helper.app"), APP_HELPER_ID],
    ["helper (GPU)", join(helpers, "Aftermath Helper (GPU).app"), `${APP_HELPER_ID}.GPU`],
    ["helper (Renderer)", join(helpers, "Aftermath Helper (Renderer).app"), `${APP_HELPER_ID}.Renderer`],
    ["helper (Plugin)", join(helpers, "Aftermath Helper (Plugin).app"), `${APP_HELPER_ID}.Plugin`],
    ["computer use", computerUse, COMPUTER_USE_BUNDLE_ID],
  ];
  const seen: Record<string, { bundleId: unknown; signedAs: string | undefined }> = {};
  for (const [label, path, id] of bundles) {
    const bundleId = plistOf(path).CFBundleIdentifier;
    const signedAs = signingIdentifierOf(path);
    seen[label] = { bundleId, signedAs };
    expect(bundleId, `${label} CFBundleIdentifier`).toBe(id);
    expect(signedAs, `${label} code signing identifier`).toBe(id);
  }
  // The Local Network check above reads macOS's decisions for exactly the app and the server's helper.
  expect(APP_SIGNING_IDS).toEqual([seen.app!.signedAs, seen.helper!.signedAs]);
  evidence("packaged-identity", { bundles: seen });
});

test("remote-packaged", async () => {
  test.setTimeout(TEST_MS);
  const t = "remote-packaged";
  const namesBefore = macNames();

  // 1. Info.plist: the shipped `.app` and the probe copy carry both keys, exactly as configured.
  const config = (await import(BUILDER_CONFIG)) as { LOCAL_NETWORK_USAGE?: string; BONJOUR_SERVICES?: string[] };
  expect(config.BONJOUR_SERVICES).toEqual([PRODUCTION_TYPE]);
  expect(typeof config.LOCAL_NETWORK_USAGE === "string" && config.LOCAL_NETWORK_USAGE.length > 0).toBe(true);
  const plists: Record<string, { usage: unknown; services: unknown }> = {};
  for (const [label, app] of [["shipped", APP_PATH], ["probe", PROBE_APP]] as const) {
    const plist = plistOf(app);
    plists[label] = { usage: plist.NSLocalNetworkUsageDescription, services: plist.NSBonjourServices };
    expect(plist.NSLocalNetworkUsageDescription, `${label} NSLocalNetworkUsageDescription`).toBe(config.LOCAL_NETWORK_USAGE);
    // The probe copy appends its test-only type (helpers/probe.ts); the shipped app lists only the production one.
    expect(plist.NSBonjourServices, `${label} NSBonjourServices`).toEqual(label === "shipped" ? [PRODUCTION_TYPE] : [PRODUCTION_TYPE, PROBE_BONJOUR_TYPE]);
  }

  // 2. The probe on a scratch HOME; its first server is replaced by one that loads the shim.
  browser = await captureBrowser();
  // The probe's own listed test type, so the run matches the shipped NSBonjourServices shape. One fixed type, not a per-run one: the probe is built once, and
  // runs are serialised by the E2E lock; no other advert of it may be on the LAN when the run starts.
  const runType = PROBE_BONJOUR_TYPE;
  // Remote final wave (Task 13 minor): an advert a crashed earlier run left behind (its dns-sd and
  // guard, ours by the probe type in their argv) is ended first, then none may be seen.
  const leftovers = endLeftoverAdverts(runType);
  expect(await presentAfter(runType, DISCOVERY_MS), `no advert of ${runType} before the run (ended ${leftovers.length} leftover)`).toEqual([]);
  const localNetworkBefore = localNetworkDecisions();
  const { root, home } = makeTempHome();
  probeRoot = root;
  const recordFile = join(root, "probe-remote.jsonl");
  probe = await launchApp({ PROBE_REMOTE_RECORD: recordFile, PROBE_REMOTE_TYPE: runType }, { target: "packaged", home });
  const a = probe;
  await expect(a.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: UI_MS });
  // The probe's shell hand-off is a recording no-op; this test follows the sign-in URLs itself.
  await a.app.evaluate(({ shell, utilityProcess }, { key, shim }) => {
    const urls: string[] = [];
    (globalThis as Record<string, unknown>)[key] = urls;
    (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
      urls.push(url);
    };
    type Fork = (modulePath: string, args?: string[], options?: { execArgv?: string[] } & Record<string, unknown>) => unknown;
    const target = utilityProcess as unknown as { fork: Fork };
    const fork = target.fork.bind(utilityProcess);
    const g = globalThis as Record<string, unknown>;
    g.__t13Forks = 0;
    target.fork = (modulePath, args, options) => {
      g.__t13Forks = (g.__t13Forks as number) + 1;
      // A packaged utility process ignores `--require`: the shim is the entry, and loads the real main.
      const env = { ...((options?.env as Record<string, string> | undefined) ?? (process.env as Record<string, string>)), PROBE_SERVER_MAIN: modulePath };
      return fork(shim, args, { ...(options ?? {}), env });
    };
  }, { key: AUTH_URLS_GLOBAL, shim: SHIM });
  const firstServer = await rawRpc(a.page, "GetAppInfo", {});
  expect(firstServer.ok).toBe(true);
  const firstPid = (firstServer as { ok: true; value: { pid: number } }).value.pid;
  process.kill(firstPid, "SIGKILL");
  const loaded = await expect
    .poll(() => shimRecords(recordFile).some((r) => r.kind === "loaded"), { timeout: SHIM_LOADED_MS })
    .toBe(true)
    .then(() => true)
    .catch(() => false);
  if (!loaded) {
    const forks = await a.app.evaluate(() => (globalThis as Record<string, unknown>).__t13Forks);
    throw new Error(`the respawned packaged server did not load the shim (its entry): wrapped forks ${String(forks)}; main output tail: ${a.output().slice(-1500)}`);
  }
  await expect(a.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: SHIM_LOADED_MS });
  const respawned = await rawRpc(a.page, "GetAppInfo", {});
  expect(respawned.ok).toBe(true);
  const serverPid = (respawned as { ok: true; value: { pid: number; version: string } }).value.pid;
  expect(serverPid).not.toBe(firstPid);
  expect(shimRecords(recordFile).find((r) => r.kind === "loaded")?.pid).toBe(serverPid);
  const aUrls = () => capturedUrls(a as unknown as Instance);

  // 3. A: the owner signs up with a passkey; remote access on.
  await passkeySignUp(a.page, aUrls, OWNER);
  const aInst = a as unknown as Instance;
  const host = await turnOn(aInst);
  await screenshot(a.page, t, "a-remote-on");
  const records = shimRecords(recordFile);
  const listen = records.find((r) => r.kind === "listen");
  const advert = records.find((r) => r.kind === "advert" && Array.isArray(r.asked) && (r.asked as string[]).includes("-R"));
  expect(listen, "the packaged LAN listener asked for the production bind").toMatchObject({ asked: PRODUCTION_BIND, used: LOOPBACK });
  expect(advert, "the packaged advert asked for the production type").toBeDefined();
  const asked = advert!.asked as string[];
  expect(asked).toContain(PRODUCTION_TYPE);
  expect(asked).toContain("/usr/bin/dns-sd");
  expect(asked).toContain(String(host.port));
  expect(asked.filter((x) => /^(v|id)=/.test(x)).sort()).toEqual([`id=${host.hostId}`, "v=1"]);
  expect(advert!.used as string[]).toContain(runType);
  expect(advert!.used as string[]).not.toContain(PRODUCTION_TYPE);
  // The redirected advert runs (macOS's dns-sd, the probe's listed test type); nothing of A's runs
  // with the production type. A `dns-sd -B` browser must see it, whatever macOS's Local Network
  // entries for the app and its helper say: the advert goes through mDNSResponder's socket, and
  // `DenyMulticast` with no user decision did not hide it (advert investigation 2026-12-02,
  // measured; the "unseen" of Task 13 I3 was the browse parser dropping lines before 10:00).
  // A NEW entry for either bundle during this run means macOS prompted the owner: that fails.
  const advertProcesses = dnsSdProcessesFor(runType).filter((l) => l.includes(" -R ") && l.includes(`id=${host.hostId}`));
  expect(advertProcesses.length, "A's dns-sd -R runs with the probe's test type").toBeGreaterThan(0);
  const found = await firstInstance(runType, DISCOVERY_MS);
  const localNetworkAfter = localNetworkDecisions();
  const promptedNow = localNetworkAfter.filter((d) => d.present && !localNetworkBefore.find((x) => x.id === d.id)?.present).map((d) => d.id);
  expect(promptedNow, "macOS met Aftermath's local-network use for the first time in this run (a prompt on the owner's screen)").toEqual([]);
  expect(found, `the packaged advert is visible to dns-sd -B (Local Network entries: ${JSON.stringify(localNetworkAfter)})`).not.toBeNull();
  const tree = descendantsOf(serverPid, psAll());
  expect(tree.filter((p) => p.command.includes(PRODUCTION_TYPE))).toEqual([]);

  // 4. B (dev target): a passkey-only person pairs with the packaged host by address.
  b = await launchInstance("B", {
    env: { AFTERMATH_TEST_REMOTE_BIND: LOOPBACK, AFTERMATH_TEST_BONJOUR_TYPE: runType, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" },
  });
  await passkeySignUp(b.page, () => capturedUrls(b!), PERSON);
  const hostSection = await openSettings(a.page, "remote").then((p) => p.getByTestId("settings-remote"));
  await hostSection.getByTestId("remote-pair-open").click();
  await expect(hostSection.getByTestId("remote-pairing-window")).toBeVisible({ timeout: UI_MS });
  await remoteHost(a.page, (h) => h.pairing !== null);
  const panel = await openSettings(b.page, "remote");
  const dialog = await openAddMac(b.page, panel);
  await dialog.getByTestId("connect-address").fill(`${LOOPBACK}:${host.port}`);
  await dialog.getByTestId("connect-address-go").click();
  const screen = b.page.getByTestId("pairing-screen");
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });
  const code = (await screen.getByTestId("pairing-code").textContent())?.replace(/\s/g, "") ?? "";
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  expect((await prompt.textContent()) ?? "").toContain(code.slice(0, 3));
  await screenshot(a.page, t, "a-prompt");
  await screen.getByTestId("pairing-match").click();
  await expect(screen).toHaveAttribute("data-phase", "confirmed", { timeout: UI_MS });
  await prompt.getByTestId("pairing-prompt-approve").click();
  await expect(b.page.getByTestId("add-device-done")).toBeVisible({ timeout: UI_MS });
  await b.page.getByTestId("add-device-close").click();
  await b.page.keyboard.press("Escape");
  await a.page.keyboard.press("Escape");

  // 5. B opens A's window; a signed call goes B's server → the packaged host and back.
  const remote = await openRemoteWindow(b, host.hostId);
  const proxied = await proxySession(remote, host.hostId);
  const info = await proxied.call("GetAppInfo", {});
  proxied.close();
  expect(info.ok, "a proxied call reaches the packaged host").toBe(true);
  expect((info as { ok: true; value: { pid: number } }).value.pid).toBe(serverPid);
  await screenshot(remote, t, "b-remote-window");

  expect(macNames(), "ComputerName and LocalHostName unchanged").toEqual(namesBefore);
  evidence(t, {
    infoPlist: plists,
    runType,
    shim: shimRecords(recordFile).map((r) => ({ kind: r.kind, asked: r.asked, used: r.used })),
    host: { port: host.port, hostIdLength: host.hostId.length },
    pairedCodeDigits: code.length,
    proxiedGetAppInfo: info.ok,
    advertProcesses: advertProcesses.length,
    browseSawAdvert: found !== null,
    discoveredAfterMs: found?.afterMs ?? null,
    localNetwork: { before: localNetworkBefore, after: localNetworkAfter, promptedNow },
  });
});
