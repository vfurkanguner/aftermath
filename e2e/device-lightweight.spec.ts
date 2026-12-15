// Card 2026-12-11: Lightweight mode for iOS simulators (simslim, optional), through the real app.
//
// Nothing real is touched: a stand-in `xcrun` answers for a scratch simulator set (one shut-down
// simulator that `boot` boots), a stand-in device helper streams it, and a fake `simslim` logs
// every call (`AFTERMATH_TEST_SIMSLIM`; without it an e2e launch counts simslim as not installed,
// whatever the host has). The real simslim on a real simulator is checked by hand. After each
// test, nothing the stand-ins started (xcrun, helper, simslim, a shutdown guard) is left running.
//
// How this can fail (written before the code):
// - simslim installed, but the Device picker shows no Lightweight switch (the list's `simslim`
//   flag lost on the way, review round 1), or Settings still says to install it;
// - follow-up: Lightweight turned off after it was applied, and `simslim off` fails: the simulator
//   boots slim still, but the row says it "booted normally" (or says nothing);
// - the switch does not stick (not saved per simulator), or flips back on the next refresh;
// - opening a simulator with Lightweight on boots it stock: simslim not run before the boot, run
//   without Aftermath's set (`--set`), without the kept daemons (`--keep`), or after the boot on a
//   runtime that keeps a slim profile from before boot;
// - the measured memory never shows on the row of the booted, slim simulator;
// - simslim not installed: the switch shows anyway, or Settings gives no install hint.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { DeviceRpc } from "./helpers/phase12-app";
import { closeSettings, FAKE_CLAUDE_AUTH, openSettings } from "./helpers/phase9";
import { openColumn } from "./helpers/phase11";
import { makeGitRepo } from "./helpers/project";

const UI_MS = 15_000;
/** After the app quits, everything the stand-ins started is gone within this. */
const GONE_MS = 15_000;
const OPEN_MS = 60_000;
const TEST_MS = 180_000;
const UDID = "5A1E5A1E-0000-4000-8000-00000000C0DE";
const NAME = "Lite sim";
const CHAT = "Lightweight chat";
/** The kept daemons (server `SIMSLIM_KEEP`): push, universal links, Files recents, StoreKit. */
const KEEP = "com.apple.apsd,com.apple.swcd,com.apple.searchd,com.apple.storekitd";
const MEMORY = "912 MB";
const BREW = "brew install mobai-app/tap/simslim";

type StandIns = { dir: string; set: string; env: Record<string, string>; simslimLog: string };

/**
 * A scratch set with one shut-down simulator, a stand-in helper and a fake simslim (`failOff`: its
 * `off` exits 1, as a simslim that cannot undo the profile does).
 */
function standIns(opts: { failOff?: boolean } = {}): StandIns {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-lightweight-"));
  const set = join(dir, "set");
  const state = join(dir, "state");
  const simslimLog = join(dir, "simslim.log");
  writeFileSync(state, "Shutdown");
  writeFileSync(simslimLog, "");
  const xcrun = join(dir, "xcrun");
  writeFileSync(
    xcrun,
    `#!${process.execPath}
// Stand-in xcrun: one simulator that does not exist; boot/shutdown flip its state. Nothing real runs.
const fs = require("node:fs");
const args = process.argv.slice(2);
const verb = args[3];
if (verb === "list" && args.includes("runtimes")) process.stdout.write(JSON.stringify({ runtimes: [] }));
else if (verb === "list") process.stdout.write(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [{ udid: ${JSON.stringify(UDID)}, name: ${JSON.stringify(NAME)}, state: fs.readFileSync(${JSON.stringify(state)}, "utf8"), isAvailable: true }] } }));
else if (verb === "boot") fs.writeFileSync(${JSON.stringify(state)}, "Booted");
else if (verb === "shutdown") fs.writeFileSync(${JSON.stringify(state)}, "Shutdown");
process.exit(0);
`,
  );
  const helper = join(dir, "device-helper");
  writeFileSync(
    helper,
    `#!${process.execPath}
// Stand-in device helper: answers the probe, says hello, exits at stdin EOF.
if (process.argv.includes("--probe")) {
  process.stdout.write(JSON.stringify({ ok: true, xcodePath: "stand-in", simulatorKitPath: "stand-in" }) + "\\n");
  process.exit(0);
}
const body = Buffer.from(JSON.stringify({ type: "hello", xcode: "stand-in", screen: { w: 402, h: 874, scale: 3 }, input: true, orientation: "portrait" }));
const head = Buffer.alloc(5); head.writeUInt32BE(body.length + 1, 0); head[4] = 1;
process.stdout.write(Buffer.concat([head, body]));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
  );
  const simslim = join(dir, "simslim");
  writeFileSync(
    simslim,
    `#!${process.execPath}
// Fake simslim: logs its arguments; measure reports a footprint. Touches nothing.
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(simslimLog)}, JSON.stringify(args) + "\\n");
if (args.includes("measure")) process.stdout.write(${JSON.stringify(`${NAME}: 70 processes, ${MEMORY} memory footprint (phys_footprint)\n`)});
if (${opts.failOff === true} && args.includes("off")) { process.stderr.write("simslim: could not restore launchd\\n"); process.exit(1); }
process.exit(0);
`,
  );
  for (const f of [xcrun, helper, simslim]) chmodSync(f, 0o755);
  return {
    dir,
    set,
    simslimLog,
    env: { AFTERMATH_TEST_DEVICE_SET: set, AFTERMATH_TEST_XCRUN: xcrun, AFTERMATH_TEST_DEVICE_HELPER: helper, AFTERMATH_TEST_SIMSLIM: simslim },
  };
}

const simslimCalls = (s: StandIns): string[][] =>
  readFileSync(s.simslimLog, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as string[]);

let app: Launched | null = null;
let rpc: DeviceRpc | null = null;
let stand: StandIns | null = null;
const repos: string[] = [];
const roots: string[] = [];

/**
 * The processes still running whose command line names `dir`: the stand-in xcrun, helper and
 * simslim (their scripts live there) and the shutdown guards (their command is the stand-in xcrun).
 */
function leftIn(dir: string): string[] {
  const ps = spawnSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", timeout: 10_000 });
  return (ps.stdout ?? "")
    .split("\n")
    .filter((l) => l.includes(dir) && !l.includes("/bin/ps "))
    .map((l) => l.trim());
}

// Review (Test stage): a finished test closes everything it started. After the app quits, nothing
// the stand-ins started (xcrun, helper, simslim, a guard) may still run.
test.afterEach(async () => {
  try {
    rpc?.close();
    rpc = null;
    await app?.cleanup();
    app = null;
    if (stand !== null) {
      const dir = stand.dir;
      await expect.poll(() => leftIn(dir), { timeout: GONE_MS, intervals: [250] }).toEqual([]);
    }
  } finally {
    if (stand !== null) rmSync(stand.dir, { recursive: true, force: true });
    stand = null;
    for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true });
    for (const r of roots.splice(0)) removeTempRoot(r);
  }
});

/** Launches with `env` (on `dataDir` when given), makes a chat and opens its Device tab on the picker. */
async function launchWithDeviceTab(env: Record<string, string>, dataDir?: string): Promise<Page> {
  app = await launchApp({ AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...env }, dataDir === undefined ? {} : { dataDir });
  const page = app.page;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: OPEN_MS });
  rpc = await DeviceRpc.open(page);
  const repo = makeGitRepo();
  repos.push(repo);
  let added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  const thread = await rpc.ok<{ id: string }>("CreateThread", {
    projectId: (added.value as { id: string }).id,
    agent: "claude",
    model: "haiku",
    permissionMode: "auto",
    title: CHAT,
  });
  await page.getByTestId("thread-row").filter({ hasText: CHAT }).first().click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openNewDeviceTab(page);
  return page;
}

async function openNewDeviceTab(page: Page): Promise<void> {
  await openColumn(page);
  const card = page.locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await page.getByTestId("side-new-tab").click();
  await card.click();
  await expect(page.getByTestId("device-tab").last()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
}

const row = (page: Page) => page.locator(`[data-testid="device-row"][data-id="${UDID}"]`);
const lightweight = (page: Page) => page.locator(`[data-testid="device-lightweight"][data-id="${UDID}"]`);

test("device-lightweight-switch-slims-the-boot", async () => {
  test.setTimeout(TEST_MS);
  stand = standIns();
  const page = await launchWithDeviceTab(stand.env);

  // simslim installed: the row has its Lightweight switch, off for a simulator the owner opens by hand.
  await expect(row(page)).toBeVisible({ timeout: UI_MS });
  await expect(lightweight(page)).toBeVisible({ timeout: UI_MS });
  await expect(lightweight(page)).toHaveAttribute("aria-label", "Lightweight mode");
  await expect(lightweight(page)).toHaveAttribute("data-checked", "false");

  // Settings › Device gives no install hint while simslim is installed.
  const settings = await openSettings(page, "device");
  await expect(settings.getByTestId("settings-device")).toBeVisible({ timeout: UI_MS });
  await expect(settings.getByTestId("settings-simslim-hint")).toHaveCount(0);
  await closeSettings(page);

  // Turned on, it sticks across the picker's refreshes (saved per simulator).
  await lightweight(page).click();
  await expect(lightweight(page)).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  await page.waitForTimeout(3_500);
  await expect(lightweight(page)).toHaveAttribute("data-checked", "true");
  // Nothing ran yet: the switch applies at Aftermath's next boot of it.
  expect(simslimCalls(stand)).toEqual([]);

  // Opening it boots it slim: simslim before the boot, in Aftermath's set, keeping the daemons our
  // app needs, the simulator left shut down for Aftermath's own boot (a runtime newer than 18.5).
  await row(page).click();
  await expect(page.getByTestId("device-tab").last()).toHaveAttribute("data-state", "live", { timeout: OPEN_MS });
  const [on] = simslimCalls(stand);
  expect(on).toEqual(["--set", stand.set, "--boot-timeout", "4m", "on", UDID, "--keep", KEEP, "--preserve-boot-state"]);
  // Every call names Aftermath's set.
  await expect.poll(() => simslimCalls(stand!).some((a) => a.includes("measure")), { timeout: UI_MS }).toBe(true);
  for (const call of simslimCalls(stand)) expect(call.slice(0, 2)).toEqual(["--set", stand.set]);

  // Back on the picker (the simulator keeps running): its row shows the measured memory.
  await page.getByTestId("device-close").click();
  await expect(page.getByTestId("device-tab").last()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await expect(page.locator('[data-testid="device-memory"]')).toHaveText(MEMORY, { timeout: UI_MS });
  await expect(lightweight(page)).toHaveAttribute("data-checked", "true");
  await expect(page.getByTestId("device-lightweight-notice")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("lightweight-row.png") });
});

const OFF_FAILED = "Lightweight mode couldn't be turned off; it booted lightweight still.";
const ON_FAILED = "Lightweight mode couldn't be applied; it booted normally.";

test("device-lightweight-failed-off-says-still-slim", async () => {
  test.setTimeout(TEST_MS);
  stand = standIns({ failOff: true });
  // A simulator slimmed on an earlier boot whose switch the owner then turned off: the profile is
  // still written into it (`applied`), and simslim's `off` runs at Aftermath's next boot.
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "simslim.json"), JSON.stringify({ [UDID]: { on: false, applied: true } }));
  const page = await launchWithDeviceTab(stand.env, dataDir);

  await expect(row(page)).toBeVisible({ timeout: UI_MS });
  await expect(lightweight(page)).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await expect(page.getByTestId("device-lightweight-notice")).toHaveCount(0);

  // Opening it runs `simslim off` before the boot; it fails, and the boot goes on anyway.
  await row(page).click();
  await expect(page.getByTestId("device-tab").last()).toHaveAttribute("data-state", "live", { timeout: OPEN_MS });
  expect(simslimCalls(stand)[0]).toEqual(["--set", stand.set, "--boot-timeout", "4m", "off", UDID, "--preserve-boot-state"]);

  // Back on the picker: the row says it is still lightweight, not that it booted normally, and the
  // switch stays as the owner left it (off).
  await page.getByTestId("device-close").click();
  await expect(page.getByTestId("device-tab").last()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  const notice = page.getByTestId("device-lightweight-notice");
  await expect(notice).toBeVisible({ timeout: UI_MS });
  await expect(notice).toHaveAttribute("title", OFF_FAILED);
  await expect(notice).not.toHaveAttribute("title", ON_FAILED);
  await expect(lightweight(page)).toHaveAttribute("data-checked", "false");
  // The profile is still recorded as applied: the next boot tries `off` again.
  expect(JSON.parse(readFileSync(join(dataDir, "simslim.json"), "utf8"))).toEqual({ [UDID]: { on: false, applied: true } });
  await page.screenshot({ path: test.info().outputPath("lightweight-off-failed.png") });
});

test("device-lightweight-hidden-without-simslim", async () => {
  test.setTimeout(TEST_MS);
  stand = standIns();
  // simslim not installed: an e2e launch without the switch (whatever the host has).
  const { AFTERMATH_TEST_SIMSLIM: _fake, ...withoutSimslim } = stand.env;
  const page = await launchWithDeviceTab(withoutSimslim);
  await expect(row(page)).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("device-lightweight")).toHaveCount(0);
  await expect(page.getByTestId("device-memory")).toHaveCount(0);

  // The only trace: Settings › Device says how to install it.
  const settings = await openSettings(page, "device");
  const hint = settings.getByTestId("settings-simslim-hint");
  await expect(hint).toBeVisible({ timeout: UI_MS });
  await expect(hint).toContainText("Install simslim to run lighter simulators");
  await expect(hint).toContainText(BREW);
  await closeSettings(page);
  expect(simslimCalls(stand)).toEqual([]);
});
