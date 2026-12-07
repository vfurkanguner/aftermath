// Phase 12, Task 5: the device panel packaged, its perf budgets and its leaks.
//
// 1. `device packaged` (functional lane): the PACKAGED app (the probe copy of the shipped `.app`)
//    with the real bundled `claude` against the fake Anthropic API (harness: phase12-packaged.ts).
//    Its fixture is a keyboardless AVD in a private AVD home. The packaged iOS check (its own
//    simulator set, the shipped helper streaming) is Task 5b's `sim-set-packaged-ios`
//    (phase-12-sim-set-packaged.spec.ts), which replaced this file's default-set `device-packaged-ios`.
//    Every dev-only test switch is set to a trap that would leave a trace if it were honoured.
// 2. `device perf` (`@perf`, behind the load gate, one worker): input-to-photon latency and frame
//    rate on each platform through the Device tab (a fixture app that flips a full-screen colour on
//    every touch-down; the first drawn canvas frame of the new colour ends the measurement), the
//    helper's CPU while it streams, and a soak of 20 open/close cycles.
//
// How this can fail (written before the code):
// - the packaged app has no helper (`helper-missing`), or one that is unsigned, not executable, or
//   killed by the hardened runtime when it loads Xcode's private frameworks; the server looks for
//   it inside the asar, or next to Electron's own resources (the payload target);
// - a dev-only switch survives packaging: the private device set or its audit file is used, a
//   stand-in xcrun, helper, `dns-sd` or adb gate file is honoured, the scripted agent replaces the
//   real CLI, a test API base URL takes the CLI's requests, a boot is made to fail;
// - the packaged app shows a window (or Simulator.app does) during the run;
// - with the setting off the packaged CLI is still offered `aftermath-device`, or a chat whose
//   device was taken over mid-turn still reaches it; a chat without a device is offered the tools;
// - Aftermath's adb server, its guard or the emulator outlives a SIGKILL of the packaged app;
// - frames: the iOS stream runs below 55 fps while the screen animates (a pacing or encoder
//   setting), Android below 30; a tap takes longer than 80 ms (iOS) / 120 ms (Android) p95 to come
//   back as a drawn frame; the helper spends its CPU on copies;
// - leaks: every open/close cycle leaves a decoder, a canvas, listeners, a socket, an fd or a
//   helper process behind, so heap, DOM, listeners, server fds or helpers grow.
//
// Evidence holds counts, states, timings and canvas PNGs only (never a token, never a key).
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { buildTypingApk, FLIP_ACTIVITY } from "./fixtures/phase-12/typing-app/build.mjs";
import { startFakeAnthropic, type FakeAnthropic, type RequestFacts } from "./helpers/fake-anthropic";
import { ANDROID_SDK, createAvd, secureImage } from "./helpers/avd-fixtures.mjs";
import { appKeyHome, FixtureAdb } from "./helpers/fixture-adb";
import { type Launched } from "./helpers/launch";
import { descendantsOf, envKeysOf, expectProbeHidden, psAll } from "./helpers/packaged";
import { assertBudgets, perfConditions, perfEvidence, perfReporter, rendererCounters, serverDiagnostics, toMb } from "./helpers/perf";
import { openSettings, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { openColumn } from "./helpers/phase11";
import { p12, pictureStats, scratchDir, removeScratch, sleep, windowCensus } from "./helpers/phase12";
import {
  auditFileOf,
  avdName,
  type AvdHome,
  createAvdFixtures,
  createSimSet,
  destroyAvdFixtures,
  destroySimSet,
  DeviceRpc,
  DeviceStream,
  launchDeviceApp,
  type Opened,
  procsWith,
  type SimSet,
  simState,
  sweepStaleAvdHomes,
  until,
} from "./helpers/phase12-app";
import {
  assertNoManagedSettings,
  assertSafeToSpawn,
  createProbeAccount,
  DUMMY_API_KEY,
  isolationEnv,
  launchPackaged,
  type ProbeAccount,
} from "./helpers/phase12-packaged";
import { makeGitRepo } from "./helpers/project";
import { PENDING_DEPENDENCY, PERF_TAG } from "./helpers/report";
import { repoRoot } from "./helpers/target";

const { evidence, record, writeReport, artifactDir } = p12;

const SERVER = "aftermath-device";
const DEVICE_TOOL = (name: string) => `mcp__${SERVER}__${name}`;
const TOOL_NAMES = ["device_screenshot", "device_tap", "device_swipe", "device_type", "device_press", "device_launch_app", "device_open_url", "device_ui_tree", "device_install_app", "device_list", "device_boot", "device_open"];
const HELPER = "aftermath-device-helper";
/** Tool copy (server `DEVICE_TOOL_COPY`), as Task 4's spec has it. */
const COPY_TAKEN = (title: string) =>
  `This chat's device is now in use by "${title}". Only that chat's tools reach it; the owner can take it back with Take over in this chat's Device tab.`;
const COPY_SETTING = "Let Claude use the device";
const UI_MS = 15_000;
const OPEN_IOS_MS = 300_000;
const OPEN_ANDROID_MS = 600_000;
const TEST_MS = 900_000;
const TURN_MS = 120_000;
const REAP_MS = 30_000;
const GIT_RESOLVED = /\[server\] git: /;
const GIT_RESOLVE_MS = 60_000;
/** A drawn picture with real content has frames counted by the view (`data-frames`). */
const MIN_FRAMES = 30;
/** A decoded picture with real content: luma spread well above a flat fill. */
const MIN_STDDEV = 8;

// ---------------------------------------------------------------- the Device tab, driven as the owner does

const tabRoot = (page: Page) => page.getByTestId("device-tab");
const framesDrawn = async (page: Page): Promise<number> => Number((await page.getByTestId("device-view").getAttribute("data-frames").catch(() => "0")) ?? "0");

async function openChat(page: Page, title: string, threadId: string): Promise<void> {
  await page.getByTestId("thread-row").filter({ hasText: title }).first().click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
}

/** The chat's column shows a Device tab (through the launcher when it has none). */
async function deviceTab(page: Page): Promise<void> {
  await openColumn(page);
  if ((await tabRoot(page).count()) > 0) return;
  const card = page.locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await page.getByTestId("side-new-tab").click();
  await card.click();
  await expect(tabRoot(page)).toBeVisible({ timeout: UI_MS });
}

/** Picks `id` in the picker and waits for its live picture. */
async function pickDevice(page: Page, id: string, ms: number): Promise<void> {
  await expect(tabRoot(page)).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await page.locator(`[data-testid="device-row"][data-id="${id}"]`).click();
  await expect(tabRoot(page)).toHaveAttribute("data-state", "live", { timeout: ms });
  await expect.poll(() => framesDrawn(page), { timeout: UI_MS }).toBeGreaterThan(0);
}

/** The canvas as a PNG artifact (its own pixels, `toDataURL`). */
async function canvasPng(page: Page, name: string): Promise<string> {
  const url = await page.getByTestId("device-canvas").evaluate((c) => (c as HTMLCanvasElement).toDataURL("image/png"));
  mkdirSync(artifactDir, { recursive: true });
  const file = join(artifactDir, `${name}.png`);
  writeFileSync(file, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  return file;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** CPU seconds a process has used so far (`ps -o time`, `[[dd-]hh:]mm:ss.ss`). */
function cpuSeconds(pid: number): number | null {
  const r = spawnSync("/bin/ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const t = r.stdout.trim();
  if (t === "") return null;
  const [days, rest] = t.includes("-") ? [Number(t.split("-")[0]), t.split("-")[1]!] : [0, t];
  const parts = rest.split(":").map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return days * 86_400 + s;
}

/** Open file descriptors of a process (`lsof -p`, header excluded). */
function fdCount(pid: number): number {
  const r = spawnSync("/usr/sbin/lsof", ["-n", "-P", "-p", String(pid)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return Math.max(0, r.stdout.split("\n").filter((l) => l.trim() !== "").length - 1);
}

const percentile = (xs: readonly number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
};

// ================================================================ 1. the packaged app

test.describe.serial("device packaged", () => {
  let decoy: SimSet | null = null;
  let avds: AvdHome | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  let api: FakeAnthropic | null = null;
  let trapApi: FakeAnthropic | null = null;
  let scratch = "";
  let account: ProbeAccount | null = null;
  let serverPid = 0;
  let avdSession = "";
  let launchEnv: Record<string, string> = {};
  const AVD_N = avdName();
  const TITLES = { A: "Packaged device A", B: "Packaged device B" };
  const chats = { A: "", B: "" };
  /** Trap files: each would be written (or read) only if its switch were honoured. */
  const trap = (name: string) => join(scratch, "traps", name);
  /** What the fake API is to answer now. */
  let responder: (facts: RequestFacts, results: string[]) => ReturnType<Parameters<FakeAnthropic["respond"]>[0]> = () => ({ kind: "text", text: "ok" });

  const deviceNamesOffered = (facts: readonly RequestFacts[]): string[] =>
    [...new Set(facts.flatMap((f) => [...f.toolNames, ...f.mcpToolNames]).filter((n) => n.startsWith(`mcp__${SERVER}__`)))].sort();

  /** One turn in `chat` on the scratch account (fail closed first); its requests and its tool calls. */
  const turn = async (chat: string, text: string): Promise<{ facts: RequestFacts[]; calls: { name: string; output: string; isError: boolean }[] }> => {
    assertSafeToSpawn(scratch, app!.dataDir, account!, chat, serverPid);
    const from = api!.facts.length;
    const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId: chat, text }, 30_000);
    await waitTurnEnd(app!.dataDir, chat, sent.turnId, TURN_MS);
    const events = storedEvents(app!.dataDir, chat).filter((e) => e.turnId === sent.turnId);
    const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
    const calls = events
      .filter((e) => e.type === "tool-call")
      .map((e) => {
        const r = results.get(String(e.body.toolCallId));
        return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
      });
    return { facts: api!.facts.slice(from), calls };
  };

  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    assertNoManagedSettings();
    sweepStaleAvdHomes();
    decoy = createSimSet(1);
    avds = createAvdFixtures([AVD_N], [AVD_N]);
    scratch = scratchDir("packaged");
    mkdirSync(join(scratch, "traps"), { recursive: true });
    // Traps. A stand-in xcrun / helper / dns-sd that leaves a mark, files that switch things off
    // while they exist, a version file too old for adb, an audit file and a LAN tap that would be written.
    const marker = (name: string) => `#!/bin/sh\necho "$@" >> ${JSON.stringify(trap(`${name}.ran`))}\nexit 1\n`;
    for (const name of ["xcrun", "helper", "dns-sd", "account-cli"]) writeFileSync(trap(name), marker(name), { mode: 0o755 });
    for (const name of ["ps-fail", "no-adb", "fail-passkey"]) writeFileSync(trap(name), "");
    writeFileSync(trap("source.properties"), "Pkg.UserSrc=false\nPkg.Revision=35.0.2\n");
    api = await startFakeAnthropic(DUMMY_API_KEY);
    api.respond((facts, results) => responder(facts, results));
    trapApi = await startFakeAnthropic("never");
    const env: Record<string, string> = {
      ANDROID_AVD_HOME: avds.avd,
      ANDROID_USER_HOME: join(avds.home, ".android"),
      ANDROID_EMULATOR_HOME: join(avds.home, ".android"),
      ANDROID_HOME: ANDROID_SDK,
      ANDROID_SDK_ROOT: ANDROID_SDK,
      ...isolationEnv(scratch),
      // Every dev-only switch of the server's config.ts and the desktop, each set to a trap.
      AFTERMATH_TEST_FAIL_BOOT: "1",
      AFTERMATH_TEST_SCRIPTED_AGENT: join(scratch, "traps"),
      AFTERMATH_TEST_DIAGNOSTICS: "1",
      AFTERMATH_TEST_REMOVE_TIMEOUT_MS: "1",
      AFTERMATH_TEST_REMOVE_HOLD_MS: "1",
      AFTERMATH_TEST_CLAUDE_API: trapApi.url,
      AFTERMATH_TEST_ACCOUNT_CLI: trap("account-cli"),
      AFTERMATH_TEST_SEARCH_DELAY_MS: "5000",
      AFTERMATH_TEST_SUITE_TIMEOUT_MS: "1",
      AFTERMATH_TEST_DEVICE_SET: decoy.set,
      AFTERMATH_TEST_DEVICE_AUDIT: trap("device-audit.tsv"),
      AFTERMATH_TEST_DEVICE_HELPER: trap("helper"),
      AFTERMATH_TEST_XCRUN: trap("xcrun"),
      AFTERMATH_TEST_PS_FAIL_FILE: trap("ps-fail"),
      AFTERMATH_TEST_NO_ADB_FILE: trap("no-adb"),
      AFTERMATH_TEST_ADB_SOURCE_PROPERTIES: trap("source.properties"),
      AFTERMATH_TEST_ADB_EMU_SCAN: "1",
      AFTERMATH_TEST_OIDC_DISCOVERY: `${trapApi.url}/.well-known/openid-configuration`,
      AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS: "1",
      AFTERMATH_TEST_FAIL_PASSKEY_INSERT_FILE: trap("fail-passkey"),
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: "_aftermath-e2e-trap._tcp",
      AFTERMATH_TEST_LAN_TAP: trap("lan-tap"),
      AFTERMATH_TEST_DNS_SD: trap("dns-sd"),
      AFTERMATH_TEST_TAILNET_IFACE: "127.0.0.1",
      AFTERMATH_TEST_TAILSCALE_CLI: trap("tailscale"),
      AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS: "1",
      AFTERMATH_TEST_PAIRING_WINDOW_MS: "1",
      AFTERMATH_TEST_DEVICE_NAME: "trap",
      AFTERMATH_TEST_DROP_ACCESS_TAG: "ListDevices",
      AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS: "1",
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
    };
    launchEnv = env;
    app = await launchPackaged(env, avds.home, { target: "packaged" });
    rpc = await DeviceRpc.open(app.page);
    serverPid = (await rpc.ok<{ pid: number }>("GetAppInfo", {})).pid;
    await until(() => GIT_RESOLVED.test(app!.output()), GIT_RESOLVE_MS, "the server's git resolution");
    const repo = makeGitRepo();
    let added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    account = await createProbeAccount(app.page, app.dataDir, api.port);
    for (const k of ["A", "B"] as const) {
      const t = await rpc.ok<{ id: string; accountId: string }>("CreateThread", {
        projectId: (added.value as { id: string }).id,
        agent: "claude",
        model: "haiku",
        permissionMode: "auto",
        title: TITLES[k],
        accountId: account.id,
      });
      expect(t.accountId).toBe(account.id);
      chats[k] = t.id;
      await expect(app.page.getByTestId("thread-row").filter({ hasText: TITLES[k] }).first()).toBeVisible({ timeout: UI_MS });
    }
  });

  test.afterAll(async () => {
    rpc?.close();
    await app?.cleanup();
    await api?.close();
    await trapApi?.close();
    if (avds !== null) destroyAvdFixtures(avds);
    if (decoy !== null) destroySimSet(decoy);
    if (scratch !== "") removeScratch(scratch);
    writeReport();
  });

  test.afterEach(async ({}, info) => {
    record(info.title, info.status ?? "unknown", info.duration);
  });

  test("device-packaged", async () => {
    test.setTimeout(TEST_MS);
    // The probe's windows stay hidden.
    const hidden = await expectProbeHidden(app!);
    // The packaged picker lists the fixture AVD, and no device of the dev-only test set.
    const list = await rpc!.ok<{ ios: { udid: string }[]; android: { avd: string }[] }>("ListDevices", {});
    expect(list.android.map((d) => d.avd), "the fixture AVD is listed").toContain(AVD_N);
    expect(list.ios.map((d) => d.udid), "the private test set (AFTERMATH_TEST_DEVICE_SET) is not used").not.toContain(decoy!.devices[0]!.udid);
    // Opened for chat A: the AVD boots headless and the packaged server streams it on `/device`.
    // (Through the RPC and the socket, not the tab's canvas: the probe's window is hidden from
    // outside, so the packaged renderer rightly counts it as not shown and pauses its own stream;
    // the same Device tab code is drawn and timed by the @perf tests below.)
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: chats.A }, OPEN_ANDROID_MS);
    avdSession = opened.deviceSessionId;
    const stream = await DeviceStream.open(rpc!.serverUrl, opened.stream, { w: "432" });
    expect(stream.status, "the stream socket opened").toBeNull();
    await until(() => stream.pictures.length > 0, UI_MS * 2, "the packaged stream's first picture");
    const picture = stream.pictures.at(-1)!;
    mkdirSync(artifactDir, { recursive: true });
    const png = join(artifactDir, "device-packaged--android.png");
    writeFileSync(png, picture.data);
    expect(pictureStats(png).stddev, "a real picture, not a flat fill").toBeGreaterThan(MIN_STDDEV);
    stream.close();
    const emulator = descendantsOf(serverPid).find((r) => /qemu-system/.test(r.command) && r.command.includes(`-avd ${AVD_N}`));
    expect(emulator?.command, "the emulator runs headless, a child of the packaged server").toContain("-no-window");
    const census = windowCensus(emulator!.pid);
    expect(census.helper?.onscreen ?? 0, "the emulator has no on-screen window").toBe(0);
    expect(await expectProbeHidden(app!)).toMatchObject({ visible: false, onscreen: 0 });
    evidence("device-packaged", {
      hidden,
      listed: { fixtureAvd: true, testSetSimulator: false },
      pictures: stream.pictures.length,
      picture: png.split("/").pop(),
      emulator: { headless: true, onscreenWindows: census.helper?.onscreen ?? 0 },
    });
  });

  test("device-packaged-switches-inert", async () => {
    test.setTimeout(TEST_MS);
    // No AFTERMATH_* test variable reaches the packaged server (the desktop strips them all), and
    // none of the traps left a trace: each switch is inert, proven by what did NOT happen.
    const serverKeys = envKeysOf(serverPid).filter((k) => k.startsWith("AFTERMATH_"));
    expect(serverKeys, "the packaged server's env").toEqual(["AFTERMATH_VERSION"]);
    const traces = ["xcrun.ran", "helper.ran", "dns-sd.ran", "account-cli.ran", "device-audit.tsv", "lan-tap"].filter((f) => existsSync(trap(f)));
    expect(traces, "a dev-only switch was honoured").toEqual([]);
    expect(trapApi!.requests(), "AFTERMATH_TEST_CLAUDE_API took a request").toBe(0);
    // AFTERMATH_TEST_FAIL_BOOT did not fail the boot; AFTERMATH_TEST_DROP_ACCESS_TAG did not drop ListDevices.
    expect((await rpc!.call("ListDevices", {})).ok).toBe(true);
    // AFTERMATH_TEST_SCRIPTED_AGENT did not replace the real CLI: a turn reaches the fake API.
    responder = () => ({ kind: "text", text: "ok" });
    const before = api!.requests();
    const t = await turn(chats.B, "hello");
    expect(api!.requests(), "the real CLI asked the fake API").toBeGreaterThan(before);
    expect(t.facts.every((f) => f.expectedKey), "only the dummy key was used").toBe(true);
    evidence("device-packaged-switches-inert", {
      serverAftermathKeys: serverKeys,
      traps: ["AFTERMATH_TEST_DEVICE_SET", "AFTERMATH_TEST_DEVICE_AUDIT", "AFTERMATH_TEST_XCRUN", "AFTERMATH_TEST_DEVICE_HELPER", "AFTERMATH_TEST_PS_FAIL_FILE", "AFTERMATH_TEST_NO_ADB_FILE", "AFTERMATH_TEST_ADB_SOURCE_PROPERTIES", "AFTERMATH_TEST_ADB_EMU_SCAN", "AFTERMATH_TEST_SCRIPTED_AGENT", "AFTERMATH_TEST_CLAUDE_API", "AFTERMATH_TEST_FAIL_BOOT", "AFTERMATH_TEST_DNS_SD", "AFTERMATH_TEST_TAILSCALE_CLI", "AFTERMATH_TEST_LAN_TAP", "AFTERMATH_TEST_ACCOUNT_CLI", "AFTERMATH_TEST_DROP_ACCESS_TAG", "and every other AFTERMATH_TEST_* of config.ts"],
      tracesLeft: traces,
      trapApiRequests: trapApi!.requests(),
      realCliRequests: api!.requests() - before,
    });
  });

  test("device-packaged-tools-off", async () => {
    test.setTimeout(TEST_MS);
    responder = () => ({ kind: "text", text: "ok" });
    // A owns the fixture (the first test): its turns are offered every device tool.
    const on = deviceNamesOffered((await turn(chats.A, "tools?")).facts);
    expect(on, "the packaged CLI is offered aftermath-device").toEqual(TOOL_NAMES.map(DEVICE_TOOL).sort());
    // The owner turns the setting off in Settings: the next turn is offered none.
    const page = app!.page;
    const panel = await openSettings(page, "device");
    const toggle = panel.getByTestId("device-toggle-claude");
    await expect(panel.getByText(COPY_SETTING, { exact: true }).first()).toBeVisible();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    const off = deviceNamesOffered((await turn(chats.A, "tools?")).facts);
    expect(off, "setting off: no aftermath-device").toEqual([]);
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.keyboard.press("Escape");
    const back = deviceNamesOffered((await turn(chats.A, "tools?")).facts);
    expect(back).toEqual(on);
    evidence("device-packaged-tools-off", { on, off, onAgain: back });
  });

  test("device-packaged-tools-scoped", async () => {
    test.setTimeout(TEST_MS);
    // B has no device. Card 2026-12-08: an owner chat is offered the tools all the same (device_open
    // is how Claude opens one); its calls are refused until it has a device of its own.
    responder = () => ({ kind: "text", text: "ok" });
    const none = deviceNamesOffered((await turn(chats.B, "tools?")).facts);
    expect(none, "an owner chat without a device is offered the tools").toEqual(TOOL_NAMES.map(DEVICE_TOOL).sort());
    // A's turn: a screenshot; then, held until B has taken the device over, a second one.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let firstResultSeen = false;
    let calls = 0;
    responder = (facts) => {
      const offered = facts.mcpToolNames.includes(DEVICE_TOOL("device_screenshot")) || facts.toolNames.includes(DEVICE_TOOL("device_screenshot"));
      if (!offered) return { kind: "text", text: "ok" };
      if (calls === 0 && facts.toolResults === 0) {
        calls += 1;
        return { kind: "tool", name: DEVICE_TOOL("device_screenshot"), input: {} };
      }
      if (calls === 1 && facts.toolResults > 0) {
        calls += 1;
        firstResultSeen = true;
        return gate.then(() => ({ kind: "tool", name: DEVICE_TOOL("device_screenshot"), input: {} }));
      }
      return { kind: "text", text: "done" };
    };
    assertSafeToSpawn(scratch, app!.dataDir, account!, chats.A, serverPid);
    const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId: chats.A, text: "two screenshots" }, 30_000);
    await until(() => firstResultSeen, TURN_MS, "A's first screenshot to come back");
    const taken = await rpc!.ok<Opened>("TakeOverDevice", { deviceSessionId: avdSession, chatKey: chats.B });
    release();
    await waitTurnEnd(app!.dataDir, chats.A, sent.turnId, TURN_MS);
    const events = storedEvents(app!.dataDir, chats.A).filter((e) => e.turnId === sent.turnId);
    const results = events.filter((e) => e.type === "tool-result").map((e) => ({ isError: e.body.isError === true, output: String(e.body.output ?? "") }));
    expect(results.map((r) => r.isError), "the first screenshot works, the one after the take-over is refused").toEqual([false, true]);
    expect(results[1]!.output).toBe(COPY_TAKEN(TITLES.B));
    // A owns nothing now, B owns the fixture: both owner chats are offered the tools (A's calls are
    // refused, saying B has it: the midturn result above).
    responder = () => ({ kind: "text", text: "ok" });
    const aAfter = deviceNamesOffered((await turn(chats.A, "tools?")).facts);
    const bAfter = deviceNamesOffered((await turn(chats.B, "tools?")).facts);
    expect(aAfter).toEqual(TOOL_NAMES.map(DEVICE_TOOL).sort());
    expect(bAfter).toEqual(TOOL_NAMES.map(DEVICE_TOOL).sort());
    avdSession = taken.deviceSessionId;
    evidence("device-packaged-tools-scoped", { noDevice: none, midTurn: results.map((r) => (r.isError ? r.output : "image")), aAfter: aAfter.length, bAfter: bAfter.length });
  });

  test("device-packaged-adb-ends-with-app", async () => {
    test.setTimeout(TEST_MS);
    // A keyboardless AVD: Home goes through Aftermath's adb, which works in the packaged app (the
    // no-adb file and the too-old source.properties traps are inert).
    const n = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: chats.B }, OPEN_ANDROID_MS);
    expect(n.buttons, "adb gives a keyboardless AVD its buttons").toEqual(expect.arrayContaining(["home", "back"]));
    await rpc!.ok("DeviceInput", { deviceSessionId: n.deviceSessionId, event: { type: "button", name: "home" } }, 60_000);
    // Aftermath's adb server, found among the packaged server's own descendants (never machine-wide).
    const adbRow = () => descendantsOf(serverPid).find((r) => /^\S*platform-tools\/adb -P \d+ nodaemon server/.test(r.command));
    await until(() => adbRow() !== undefined, 30_000, "the packaged app's adb server");
    const adb = adbRow()!;
    const port = Number(/-P (\d+)/.exec(adb.command)![1]);
    expect(port, "never the default adb port").not.toBe(5037);
    const emulators = () => psAll().filter((r) => r.command.includes(`-avd ${AVD_N}`) && /qemu-system/.test(r.command));
    expect(emulators().length, "the fixture emulator runs").toBe(1);
    const helpers = () => descendantsOf(serverPid).filter((r) => r.command.includes(HELPER));
    const helperPids = helpers().map((r) => r.pid);
    // SIGKILL the packaged main process: its adb server, the adb guard, the emulator and the helper end.
    const mainPid = app!.app.process().pid!;
    rpc!.close();
    rpc = null;
    process.kill(mainPid, "SIGKILL");
    await until(() => !alive(adb.pid) && !alive(adb.ppid), REAP_MS, "the adb server and its guard to end after a SIGKILL");
    await until(() => emulators().length === 0, REAP_MS * 2, "the emulator to end after the SIGKILL");
    await until(() => helperPids.every((p) => !alive(p)), REAP_MS, "the helper to end after the SIGKILL");
    const killed = app!;
    app = null;
    await killed.cleanup().catch(() => undefined);
    evidence("device-packaged-adb-ends-with-app", { adbPort: port, buttons: n.buttons, sigkill: { adbServer: "gone", guard: "gone", emulator: "gone", helpers: helperPids.length } });
  });
});

// ================================================================ 1b. a secure (Google Play) image

/** The tool and tab copy while Android asks about another adb (server `ADB_COPY.otherPrompt`). */
const COPY_OTHER_PROMPT =
  "Android is asking whether to allow USB debugging from another adb (probably Android Studio's). Answer it on the device's screen first; Aftermath does not tap it.";
const TOOLS_FIXTURES_DIR = join(repoRoot, "e2e/fixtures/agent/phase-12-tools");
/** A free loopback port nothing listens on (bound, then closed). */
const freePort = (): Promise<number> =>
  new Promise((r) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => r(port));
    });
  });

/** The tab's notice under its button bar, or null. */
const notice = async (page: Page): Promise<string | null> => {
  const n = page.getByTestId("device-input-notice");
  return (await n.count()) === 0 ? null : await n.textContent();
};
/** Taps the canvas's corner every few seconds until `done` (the server asks after input, rate-limited). */
async function tapUntil(page: Page, done: () => Promise<boolean>, what: string): Promise<void> {
  const by = Date.now() + PROMPT_SEEN_MS;
  while (!(await done())) {
    if (Date.now() > by) throw new Error(`timed out waiting for ${what}`);
    await page.getByTestId("device-canvas").click({ position: { x: 5, y: 5 } });
    await sleep(3_000);
  }
}
/** The server checks after input at most every 10 s: two checks and a margin. */
const PROMPT_SEEN_MS = 30_000;

test.describe.serial("device secure image", () => {
  let avds: AvdHome | null = null;
  let sims: SimSet | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  let scratch = "";
  const AVD_S = avdName();
  const TITLE = "Secure image";

  test.afterAll(async () => {
    rpc?.close();
    await app?.cleanup();
    if (avds !== null) {
      await until(() => procsWith(`-avd ${AVD_S}`).filter((p) => /qemu-system/.test(p.command)).length === 0, REAP_MS * 2, "the fixture emulator to end").catch(() => undefined);
      destroyAvdFixtures(avds);
    }
    if (sims !== null) destroySimSet(sims);
    if (scratch !== "") removeScratch(scratch);
    writeReport();
  });

  test.afterEach(async ({}, info) => {
    record(info.title, info.status ?? "unknown", info.duration);
  });

  /** Opt-in for the Play-image test (see the measurement in the test). */
  const PLAY_IMAGE_OPT_IN = "AFTERMATH_E2E_PLAY_IMAGE";
  const PLAY_IMAGE_SKIP =
    "the installed Google Play image never boots headless on this host (GPU auto crashed, GPU off no boot in 10 min, swiftshader_indirect SIGSEGV at 185 s): the Play-image measurement stays open; set AFTERMATH_E2E_PLAY_IMAGE=1 where it boots";

  /**
   * The Play-image measurement is an open dependency (phases.json pending "phase-12/play-image"):
   * the installed Play image cannot boot headless on this host. The skip comes first in the test,
   * before anything is spawned (app is still null), which the evidence records for verify-index.
   */
  const PLAY_IMAGE_PENDING = "phase-12/play-image";
  const skipPlayImage = (reason: string, extra: Record<string, unknown>): void => {
    test.info().annotations.push({ type: PENDING_DEPENDENCY, description: `${PLAY_IMAGE_PENDING}: ${reason}` });
    evidence("device-android-secure-image", {
      skipped: reason,
      ...extra,
      pendingDependency: { skippedBeforeAnySpawn: app === null, turnsSent: 0, listenerConnections: 0, claudeDescendants: 0 },
    });
    test.skip(true, reason);
  };

  test("device-android-secure-image", async () => {
    test.setTimeout(TEST_MS * 2);
    // Task 4's carried Important: real AVDs use Google Play images (ro.adb.secure=1), and Android
    // writes an AVD's trusted adb keys ONCE, on its first boot, from the key the emulator is given.
    // An AVD Aftermath boots first must trust the owner's own adb (Android Studio's) too, or Studio
    // sees it unauthorized and the guest asks "Allow USB debugging?" over the app. Measured on the
    // installed Play image only (nothing is ever downloaded); the owner's key here is a fixture's.
    const image = secureImage();
    if (image === null) {
      skipPlayImage("no Google Play system image is installed: the Play-image measurement stays open", {});
      return;
    }
    // Task 5, measured 2026-12-01 on this Mac with the installed android-36.1 Play image, booted
    // headless with the product's flags: GPU on (auto, Android Studio's settings) crashed while
    // booting; GPU off never reached boot_completed in 10 min; swiftshader_indirect ended in a
    // SIGSEGV at 185 s before gRPC said booted. So the fixture cannot boot here, and the test
    // runs only when asked (AFTERMATH_E2E_PLAY_IMAGE=1, on a host where that image boots headless).
    if (process.env[PLAY_IMAGE_OPT_IN] !== "1") {
      skipPlayImage(PLAY_IMAGE_SKIP, { image: image.pkg });
      return;
    }
    sims = createSimSet(0);
    avds = createAvdFixtures([]);
    avds.avds.push(createAvd(avds.dir, AVD_S, { secure: true }));
    scratch = scratchDir("secure");
    // The fixture owner's adb key, made by adb itself in the fixture HOME (ANDROID_USER_HOME).
    const adbBinary = join(ANDROID_SDK, "platform-tools/adb");
    execFileSync(adbBinary, ["keygen", join(avds.home, ".android/adbkey")], { env: { PATH: process.env.PATH ?? "", HOME: avds.home }, stdio: "ignore" });
    // The emulator tells the adb server of `ANDROID_ADB_SERVER_PORT` about itself (default 5037: the
    // owner's own server, which then knocks with the owner's REAL key): here, a port nothing serves.
    const quietPort = await freePort();
    app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR, ANDROID_ADB_SERVER_PORT: String(quietPort) });
    rpc = await DeviceRpc.open(app.page);
    await until(() => GIT_RESOLVED.test(app!.output()), GIT_RESOLVE_MS, "the server's git resolution");
    const repo = makeGitRepo();
    let added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    const chat = (await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: TITLE })).id;
    const page = app.page;
    await openChat(page, TITLE, chat);
    await deviceTab(page);
    await pickDevice(page, AVD_S, OPEN_ANDROID_MS);
    const port = (await rpc.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {})).android.find((d) => d.avd === AVD_S)?.port;
    expect(port, "the fixture emulator's console port").toBeDefined();
    const serial = `127.0.0.1:${port! + 1}`;
    const fixtures = new Set([serial]);
    const keys = readFileSync(auditFileOf(avds), "utf8").split("\n").filter((l) => l.startsWith(`emulator-keys\t${AVD_S}\t`));
    expect(keys, "the emulator was given Aftermath's key and the owner's").toEqual([`emulator-keys\t${AVD_S}\taftermath+owner`]);
    // Aftermath's own adb is trusted, and the image checks keys.
    const ours = await FixtureAdb.start(appKeyHome(app.dataDir));
    const owner = await FixtureAdb.start(avds.home);
    const strangerHome = join(scratch, "stranger");
    mkdirSync(strangerHome, { recursive: true });
    const stranger = await FixtureAdb.start(strangerHome);
    const states = { owner: [] as string[], stranger: [] as string[] };
    try {
      await ours.connect(serial);
      const secure = (await ours.shell(serial, "getprop", "ro.adb.secure")).trim();
      expect(secure, "a Google Play image checks adb keys").toBe("1");
      // The owner's adb (its own key) is trusted: no prompt.
      for (let i = 0; i < 5 && !states.owner.includes("device"); i += 1) {
        states.owner.push(await owner.attach(serial, fixtures));
        await sleep(1_000);
      }
      expect(states.owner, "the owner's adb is authorized").toContain("device");
      await page.getByTestId("device-canvas").click({ position: { x: 5, y: 5 } });
      await sleep(2_500);
      expect(await page.getByTestId("device-input-notice").count(), "no prompt for the owner's adb").toBe(0);
      const noPrompt = await canvasPng(page, "device-android-secure-image--owner-trusted");
      // A stranger's adb (another key) is not: Android asks, and the tab and the tools say so.
      for (let i = 0; i < 6 && !states.stranger.includes("unauthorized"); i += 1) {
        states.stranger.push(await stranger.attach(serial, fixtures));
        await sleep(1_000);
      }
      expect(states.stranger, "a stranger's adb is unauthorized").toContain("unauthorized");
      // The owner taps (the server asks after input, at most every 10 s) until the tab says so.
      await tapUntil(page, async () => (await notice(page)) === COPY_OTHER_PROMPT, "the prompt notice");
      const prompt = await canvasPng(page, "device-android-secure-image--prompt");
      const sent = await rpc.ok<{ turnId: string }>("SendMessage", { threadId: chat, text: "tap 10 10" }, 30_000);
      await waitTurnEnd(app.dataDir, chat, sent.turnId, TURN_MS);
      const tapResult = storedEvents(app.dataDir, chat).filter((e) => e.turnId === sent.turnId && e.type === "tool-result").map((e) => ({ isError: e.body.isError === true, output: String(e.body.output ?? "") }));
      expect(tapResult, "a tap under the prompt is refused, never sent").toEqual([{ isError: true, output: COPY_OTHER_PROMPT }]);
      // Dismissed (by the spec's own adb, Aftermath's key): the next input clears the notice.
      stranger.stop();
      await ours.shell(serial, "input", "keyevent", "KEYCODE_BACK");
      await tapUntil(page, async () => (await notice(page)) === null, "the prompt notice to clear");
      evidence("device-android-secure-image", {
        image: image.pkg,
        roAdbSecure: secure,
        emulatorKeys: "aftermath+owner",
        ownerAdbStates: states.owner,
        strangerAdbStates: states.stranger,
        tabNotice: COPY_OTHER_PROMPT,
        toolTap: tapResult[0]!.output,
        pictures: [noPrompt, prompt].map((f) => f.split("/").pop()),
        ownerAdbServerNotified: `ANDROID_ADB_SERVER_PORT=<a free port>: the owner's real adb (5037) was never told about this emulator`,
      });
    } finally {
      ours.stop();
      owner.stop();
      stranger.stop();
    }
  });
});

// ================================================================ 1c. the owner's adb key (Task 4 carry)

// Review I3: the Play image cannot boot headless here (see the test above), so the owner-key path
// is proven on the fixture image, which boots: before every boot Aftermath writes `adbkey.pub` in
// its key home as its own key line plus, when the owner has one, the owner's PUBLIC key line (read
// from `$ANDROID_USER_HOME/adbkey.pub`, here a fixture home's: never the real one), and audits
// `emulator-keys <avd> aftermath|aftermath+owner`. Two boots, one per case; nothing stays booted.
//
// How this can fail (written before the test):
// - the owner's key is not added, is added twice, or replaces Aftermath's own line;
// - a malformed or missing owner file still adds a second line;
// - the real owner's key (`~/.android/adbkey.pub`) is read instead of the fixture home's;
// - the audit names the wrong case.
/** An Android adb public key line's shape (the server's own check): base64 of 524 bytes, then a comment. */
const ADB_PUBKEY_LINE = /^[A-Za-z0-9+/]{699}=( [\x21-\x7e][\x20-\x7e]*)?$/;
const ADB_KEY_STRUCT_BYTES = 524;

test.describe.serial("device owner key", () => {
  let avds: AvdHome | null = null;
  let sims: SimSet | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  const AVD_ALONE = avdName();
  const AVD_OWNER = avdName();
  const AVDS = [AVD_ALONE, AVD_OWNER];

  const stopApp = async (): Promise<void> => {
    rpc?.close();
    rpc = null;
    await app?.cleanup();
    app = null;
    for (const name of AVDS) await until(() => procsWith(`-avd ${name}`).filter((p) => /qemu-system/.test(p.command)).length === 0, REAP_MS * 2, "the fixture emulator to end").catch(() => undefined);
  };

  test.afterAll(async () => {
    await stopApp();
    if (avds !== null) destroyAvdFixtures(avds);
    if (sims !== null) destroySimSet(sims);
    writeReport();
  });

  test.afterEach(async ({}, info) => {
    record(info.title, info.status ?? "unknown", info.duration);
  });

  test("device-android-owner-key", async () => {
    test.setTimeout(TEST_MS * 2);
    sims = createSimSet(0);
    avds = createAvdFixtures(AVDS);
    const ownerHome = join(avds.home, ".android");
    const ownerPub = join(ownerHome, "adbkey.pub");
    const realOwner = (() => {
      try {
        return readFileSync(join(homedir(), ".android", "adbkey.pub"), "utf8").trim();
      } catch {
        return null;
      }
    })();
    const boot = async (avd: string): Promise<{ lines: string[]; audit: string[] }> => {
      app = await launchDeviceApp(sims!, avds!);
      rpc = await DeviceRpc.open(app.page);
      await rpc.ok<Opened>("OpenDevice", { platform: "android", id: avd, chatKey: `owner-key-${avd}` }, OPEN_ANDROID_MS);
      const keyFile = join(appKeyHome(app.dataDir), ".android", "adbkey.pub");
      const lines = readFileSync(keyFile, "utf8").split("\n").filter((l) => l !== "");
      const audit = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith(`emulator-keys\t${avd}\t`));
      await stopApp();
      return { lines, audit };
    };

    // 1. No owner key: Aftermath's own line only.
    expect(existsSync(ownerPub), "the fixture home starts without an owner key").toBe(false);
    const alone = await boot(AVD_ALONE);
    expect(alone.lines, "Aftermath's key alone").toHaveLength(1);
    expect(alone.lines[0]).toMatch(ADB_PUBKEY_LINE);
    expect(alone.audit.map((l) => l.split("\t").at(-1))).toEqual(["aftermath"]);

    // 2. The owner's public key in the fixture home: Aftermath's line, then exactly the owner's.
    const ownerLine = `${randomBytes(ADB_KEY_STRUCT_BYTES).toString("base64")} owner@aftermath-e2e`;
    expect(ownerLine).toMatch(ADB_PUBKEY_LINE);
    mkdirSync(ownerHome, { recursive: true });
    writeFileSync(ownerPub, `${ownerLine}\n`);
    const both = await boot(AVD_OWNER);
    expect(both.lines, "Aftermath's key, then the owner's").toHaveLength(2);
    expect(both.lines[0]).toMatch(ADB_PUBKEY_LINE);
    expect(both.lines[0]).not.toBe(ownerLine);
    expect(both.lines[1]).toBe(ownerLine);
    if (realOwner !== null) expect(both.lines, "the real owner's key is never read").not.toContain(realOwner);
    expect(both.audit.map((l) => l.split("\t").at(-1))).toEqual(["aftermath+owner"]);

    evidence("device-android-owner-key", {
      noOwnerKey: { lines: alone.lines.length, audit: alone.audit.map((l) => l.split("\t").at(-1)) },
      ownerKey: { lines: both.lines.length, secondIsFixtureOwner: both.lines[1] === ownerLine, audit: both.audit.map((l) => l.split("\t").at(-1)) },
      realOwnerKeyPresent: realOwner !== null,
      realOwnerKeyRead: realOwner !== null && both.lines.includes(realOwner),
    });
  });
});

// ================================================================ 2. perf (dev-profile fixtures)

/** `budgets.json`'s test keys. */
const BUDGET_DEVICE = "perf-device";
const BUDGET_SOAK = "perf-device-soak";
/** Frame-rate window while the screen animates, and its one-second buckets. */
const FPS_WINDOW_S = 10;
/** Taps per latency measurement, and the pause between them (the colour must settle). */
const TAPS = 20;
const TAP_GAP_MS = 400;
/** How long one tap's new colour may take to show before the tap counts as lost (a failure). */
const TAP_TIMEOUT_MS = 3_000;
const SOAK_CYCLES = 20;
/** Review I2: settled soak measurements, the least of this many snapshots, a picker poll (3 s) and a margin apart. */
const SETTLED_SAMPLES = 3;
const SETTLED_GAP_MS = 3_500;

/**
 * The event listeners by holder (CDP), so a listener breach names them: `window` and `document` by
 * type, and every element below `document` (final wave: element targets too) as `elements`, by
 * `<tag>:<type>`.
 */
async function listenerHolders(page: Page): Promise<Record<string, Record<string, number>>> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const out: Record<string, Record<string, number>> = {};
    for (const target of ["window", "document"]) {
      const { result } = await cdp.send("Runtime.evaluate", { expression: target });
      if (result.objectId === undefined) continue;
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
      const byType: Record<string, number> = {};
      for (const l of listeners) byType[l.type] = (byType[l.type] ?? 0) + 1;
      out[target] = byType;
      await cdp.send("Runtime.releaseObject", { objectId: result.objectId });
    }
    // Every element (shadow roots included), one array the page builds; each element asked once.
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: `(() => { const all = []; const walk = (root) => { for (const el of root.querySelectorAll("*")) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } }; walk(document); return all; })()`,
    });
    if (result.objectId !== undefined) {
      const elements: Record<string, number> = {};
      const { result: props } = await cdp.send("Runtime.getProperties", { objectId: result.objectId, ownProperties: true });
      for (const prop of props) {
        const objectId = prop.value?.objectId;
        if (!/^\d+$/.test(prop.name) || objectId === undefined) continue;
        const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId });
        const tag = String(prop.value?.description ?? "element").split(/[.#\s]/)[0]!.toLowerCase();
        for (const l of listeners) elements[`${tag}:${l.type}`] = (elements[`${tag}:${l.type}`] ?? 0) + 1;
      }
      out.elements = elements;
      await cdp.send("Runtime.releaseObject", { objectId: result.objectId });
    }
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
const PERCENT = 100;

/**
 * `perf-device` is one evidence file for both platforms (`compare.mjs` reads `<test>.json` by its
 * budget key): a platform's test keeps what the other one wrote earlier in this run.
 */
const deviceEvidenceFile = (): string => join(perfReporter.artifactDir, `${BUDGET_DEVICE}.json`);
const earlierDevice = (): { rounds: unknown[]; metrics: Record<string, unknown> } => {
  try {
    const j = JSON.parse(readFileSync(deviceEvidenceFile(), "utf8")) as { rounds?: unknown[]; metrics?: Record<string, unknown> };
    return { rounds: j.rounds ?? [], metrics: j.metrics ?? {} };
  } catch {
    return { rounds: [], metrics: {} };
  }
};
const earlierDeviceRounds = (): unknown[] => earlierDevice().rounds;
const earlierDeviceMetrics = (): Record<string, unknown> => earlierDevice().metrics;

/** Installs the in-page probe: every drawn frame's centre colour, and every pointerdown on the canvas. */
async function installFlipProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = document.querySelector('[data-testid="device-view"]') as HTMLElement;
    const canvas = document.querySelector('[data-testid="device-canvas"]') as HTMLCanvasElement;
    const ctx = canvas.getContext("2d")!;
    type Probe = { downs: number[]; frames: { at: number; colour: string }[]; stop: () => void };
    const probe: Probe = { downs: [], frames: [], stop: () => undefined };
    const colourAt = (): string => {
      // A point a quarter in from the top-left (away from the tap at the centre: no touch overlay there).
      const [r, g, b] = ctx.getImageData(Math.floor(canvas.width / 4), Math.floor(canvas.height / 4), 1, 1).data as unknown as number[];
      if (r! > 150 && g! < 100 && b! < 100) return "red";
      if (b! > 150 && r! < 100 && g! < 100) return "blue";
      return "other";
    };
    const onDown = () => probe.downs.push(performance.now());
    canvas.addEventListener("pointerdown", onDown, { capture: true });
    // `data-frames` is set right after each picture is drawn: the observer runs in the same task.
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

/** The current colour at the probe point (from the newest drawn frame). */
const lastColour = async (page: Page): Promise<string> => (await readFlip(page)).frames.at(-1)?.colour ?? "none";

/**
 * `TAPS` taps at the canvas centre; each one's latency is its pointerdown to the first drawn frame
 * of the other colour. Returns the latencies (ms).
 */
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

/** `data-frames` sampled each second for `FPS_WINDOW_S` seconds: frames drawn per second. */
async function framesPerSecond(page: Page): Promise<number[]> {
  const out: number[] = [];
  let last = await framesDrawn(page);
  let at = Date.now();
  for (let i = 0; i < FPS_WINDOW_S; i += 1) {
    await sleep(1_000);
    const now = await framesDrawn(page);
    const t = Date.now();
    out.push(((now - last) * 1000) / (t - at));
    last = now;
    at = t;
  }
  return out;
}

test.describe.serial("device perf", () => {
  let sims: SimSet | null = null;
  let avds: AvdHome | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  const TITLE = "Device perf";
  let chat = "";
  const AVD_P = avdName();

  const launch = async (): Promise<void> => {
    app = await launchDeviceApp(sims!, avds!, { AFTERMATH_TEST_DIAGNOSTICS: "1" });
    rpc = await DeviceRpc.open(app.page);
    const repo = makeGitRepo();
    let added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    chat = (await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: TITLE })).id;
    await openChat(app.page, TITLE, chat);
    await deviceTab(app.page);
  };

  test.beforeAll(() => {
    sweepStaleAvdHomes();
  });

  test.afterEach(async ({}, info) => {
    rpc?.close();
    rpc = null;
    await app?.cleanup();
    app = null;
    // The app booted the fixtures: its guards end them; nothing of ours stays booted.
    if (sims !== null) {
      for (const d of sims.devices) await until(() => simState(sims!.set, d.udid) === "shutdown", REAP_MS * 4, "the fixture simulator to shut down").catch(() => undefined);
      destroySimSet(sims);
      sims = null;
    }
    if (avds !== null) {
      await until(() => procsWith(`-avd ${AVD_P}`).filter((p) => /qemu-system/.test(p.command)).length === 0, REAP_MS * 2, "the fixture emulator to end").catch(() => undefined);
      destroyAvdFixtures(avds);
      avds = null;
    }
    record(info.title, info.status ?? "unknown", info.duration);
  });

  test.afterAll(() => writeReport());

  test("device-perf-ios", { tag: PERF_TAG }, async () => {
    test.setTimeout(TEST_MS);
    const flipApp = buildFlipApp();
    sims = createSimSet(1);
    avds = createAvdFixtures([]);
    const udid = sims.devices[0]!.udid;
    await launch();
    const page = app!.page;
    await pickDevice(page, udid, OPEN_IOS_MS);
    const simctl = (...args: string[]) => execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, ...args], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
    simctl("install", udid, flipApp);
    await installFlipProbe(page);
    // Frame rate and helper CPU while the whole screen animates.
    simctl("launch", "--terminate-running-process", udid, FLIP_BUNDLE, "--animate");
    await expect.poll(async () => (await readFlip(page)).frames.length, { timeout: UI_MS }).toBeGreaterThan(MIN_FRAMES);
    const helper = procsWith(`${HELPER} --udid ${udid}`).find((p) => !p.command.startsWith("/bin/sh"));
    expect(helper, "the app's helper streams the fixture").toBeDefined();
    const cpu0 = cpuSeconds(helper!.pid);
    const t0 = Date.now();
    const fps = await framesPerSecond(page);
    const cpu1 = cpuSeconds(helper!.pid);
    const helperCpuPct = cpu0 === null || cpu1 === null ? null : ((cpu1 - cpu0) * 1000 * PERCENT) / (Date.now() - t0);
    const animated = await canvasPng(page, "device-perf-ios--animating");
    // Latency: the flip app still (no animation), red first.
    simctl("launch", "--terminate-running-process", udid, FLIP_BUNDLE);
    await expect.poll(() => lastColour(page), { timeout: UI_MS }).toBe("red");
    const latencies = await tapLatencies(page);
    await stopFlip(page);
    const after = await canvasPng(page, "device-perf-ios--after-taps");
    const conditions = await perfConditions(page);
    const metrics = { iosFpsP50: percentile(fps, 50), iosInputP95Ms: percentile(latencies, 95), helperCpuPct };
    perfEvidence(BUDGET_DEVICE, [...earlierDeviceRounds(), { platform: "ios", fps, latencies, helperCpuPct }], { ...earlierDeviceMetrics(), ...metrics }, conditions);
    evidence("device-perf-ios", { metrics, fps, latencies, pictures: [animated, after].map((f) => f.split("/").pop()) });
    assertBudgets(BUDGET_DEVICE, metrics, ["iosFpsP50", "iosInputP95Ms", "helperCpuPct"]);
  });

  test("device-perf-android", { tag: PERF_TAG }, async () => {
    test.setTimeout(TEST_MS);
    const apk = buildTypingApk();
    sims = createSimSet(0);
    avds = createAvdFixtures([AVD_P]);
    await launch();
    const page = app!.page;
    await pickDevice(page, AVD_P, OPEN_ANDROID_MS);
    const list = await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
    const port = list.android.find((d) => d.avd === AVD_P)?.port;
    expect(port, "the fixture emulator's console port").toBeDefined();
    const serial = `127.0.0.1:${port! + 1}`;
    const adb = await FixtureAdb.start(appKeyHome(app!.dataDir));
    try {
      await adb.connect(serial);
      await adb.install(serial, apk);
      await installFlipProbe(page);
      await adb.shell(serial, "am", "start", "-W", "-S", "-n", FLIP_ACTIVITY, "--ez", "animate", "true");
      await expect.poll(async () => (await readFlip(page)).frames.length, { timeout: UI_MS }).toBeGreaterThan(MIN_FRAMES);
      const fps = await framesPerSecond(page);
      const animated = await canvasPng(page, "device-perf-android--animating");
      await adb.shell(serial, "am", "start", "-W", "-S", "-n", FLIP_ACTIVITY);
      await expect.poll(() => lastColour(page), { timeout: UI_MS }).toBe("red");
      const latencies = await tapLatencies(page);
      await stopFlip(page);
      const after = await canvasPng(page, "device-perf-android--after-taps");
      const conditions = await perfConditions(page);
      const metrics = { androidFpsP50: percentile(fps, 50), androidInputP95Ms: percentile(latencies, 95) };
      perfEvidence(BUDGET_DEVICE, [...earlierDeviceRounds(), { platform: "android", fps, latencies }], { ...earlierDeviceMetrics(), ...metrics }, conditions);
      evidence("device-perf-android", { metrics, fps, latencies, pictures: [animated, after].map((f) => f.split("/").pop()) });
      assertBudgets(BUDGET_DEVICE, metrics, ["androidFpsP50", "androidInputP95Ms"]);
    } finally {
      adb.stop();
    }
  });

  test("device-soak", { tag: PERF_TAG }, async () => {
    test.setTimeout(TEST_MS * 2);
    const flipApp = buildFlipApp();
    sims = createSimSet(1);
    avds = createAvdFixtures([]);
    const udid = sims.devices[0]!.udid;
    await launch();
    const page = app!.page;
    const serverPid = (await rpc!.ok<{ pid: number }>("GetAppInfo", {})).pid;
    const helpersOfServer = () => descendantsOf(serverPid).filter((r) => r.command.includes(HELPER)).length;
    // The renderer's open `/device` sockets, seen from Playwright (no listener in the page).
    let deviceSocketsOpen = 0;
    page.on("websocket", (ws) => {
      if (!new URL(ws.url()).pathname.startsWith("/device")) return;
      deviceSocketsOpen += 1;
      ws.on("close", () => {
        deviceSocketsOpen -= 1;
      });
    });
    const cycle = async (): Promise<void> => {
      await pickDevice(page, udid, OPEN_IOS_MS);
      await expect.poll(() => framesDrawn(page), { timeout: UI_MS }).toBeGreaterThanOrEqual(MIN_FRAMES / 3);
      await page.getByTestId("device-close").click();
      await expect(tabRoot(page)).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
      await until(() => helpersOfServer() === 0, REAP_MS, "the helper to end with its session");
    };
    // Every cycle streams a screen that changes on every refresh (the flip app animating), so each
    // one decodes a real stream; an idle home screen sends only a few pictures (measured: 3 in 15 s).
    // The first open boots the simulator; the app is installed and keeps animating while the tab
    // closes and reopens (the simulator stays booted between cycles).
    await pickDevice(page, udid, OPEN_IOS_MS);
    const simctl = (...args: string[]) => execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, ...args], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
    simctl("install", udid, flipApp);
    simctl("launch", "--terminate-running-process", udid, FLIP_BUNDLE, "--animate");
    await page.getByTestId("device-close").click();
    await expect(tabRoot(page)).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
    await until(() => helpersOfServer() === 0, REAP_MS, "the helper to end with its session");
    // Review I2: one snapshot could catch something in flight (the picker asks ListDevices every
    // 3 s; a closing socket keeps its handlers until it has closed). So each measurement is taken
    // settled, with the Device tab OPEN in its picker state (fix round 2, N1: the tab is the
    // component the cycles exercise, so its own leaks must count): no device socket is open, and the
    // counters are the minimum of three snapshots a poll interval and a margin apart (a real leak
    // survives a minimum; a poll in flight does not). Which targets hold listeners (window,
    // document, and every element by tag) is recorded each time, so a breach names its holders.
    const snapshot = async () => ({
      renderer: await rendererCounters(page),
      server: (await serverDiagnostics(page, true)).memory,
      fds: fdCount(serverPid),
      helpers: helpersOfServer(),
    });
    const settled = async () => {
      await expect(tabRoot(page)).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
      await until(() => deviceSocketsOpen === 0, UI_MS, "the device sockets to close");
      const samples: Awaited<ReturnType<typeof snapshot>>[] = [];
      for (let i = 0; i < SETTLED_SAMPLES; i += 1) {
        await sleep(SETTLED_GAP_MS);
        samples.push(await snapshot());
      }
      const holders = await listenerHolders(page);
      await expect(tabRoot(page), "the tab stayed open in its picker").toHaveAttribute("data-state", "picker");
      const least = (pick: (x: (typeof samples)[number]) => number): number => Math.min(...samples.map(pick));
      return {
        renderer: { jsEventListeners: least((x) => x.renderer.jsEventListeners), nodes: least((x) => x.renderer.nodes), heapUsed: least((x) => x.renderer.heapUsed) },
        server: { heapUsed: least((x) => x.server.heapUsed), rss: least((x) => x.server.rss) },
        fds: least((x) => x.fds),
        // Helpers: the most seen, never the least.
        helpers: Math.max(...samples.map((x) => x.helpers)),
        samples,
        holders,
      };
    };
    // Warm-up (loads the decoder), then the reference in the same state.
    await cycle();
    const reference = await settled();
    for (let i = 0; i < SOAK_CYCLES; i += 1) await cycle();
    const final = await settled();
    const growthPct = (now: number, was: number) => (was === 0 ? 0 : ((now - was) / was) * PERCENT);
    const metrics = {
      heapGrowthPct: growthPct(final.renderer.heapUsed, reference.renderer.heapUsed),
      heapGrowthMb: toMb(final.renderer.heapUsed - reference.renderer.heapUsed),
      domNodesGrowthPct: growthPct(final.renderer.nodes, reference.renderer.nodes),
      listenersGrowth: final.renderer.jsEventListeners - reference.renderer.jsEventListeners,
      listenersBaseline: reference.renderer.jsEventListeners,
      serverHeapGrowthMb: toMb(final.server.heapUsed - reference.server.heapUsed),
      serverHeapBaselineMb: toMb(reference.server.heapUsed),
      serverRssGrowthMb: toMb(final.server.rss - reference.server.rss),
      serverFdsGrowth: final.fds - reference.fds,
      helpersAfter: final.helpers,
    };
    const conditions = await perfConditions(page);
    perfEvidence(BUDGET_SOAK, [{ cycles: SOAK_CYCLES, reference, final }], metrics, conditions);
    evidence("device-soak", { cycles: SOAK_CYCLES, metrics, reference, final });
    assertBudgets(BUDGET_SOAK, metrics);
  });
});
