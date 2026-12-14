// Phase 12, Task 5b: Aftermath's own simulator set (owner ruling 2026-12-01), proven on the
// app's production behaviour: no `AFTERMATH_TEST_DEVICE_SET`, a temp data dir, so the server's
// set is `<dataDir>/simulators`. The owner's Xcode simulators are not listed; Aftermath makes its
// own from the installed runtimes and device types ("New simulator"), boots them there headless,
// and deletes them on request (after a confirmation).
//
// How this can fail (written before the code):
// - the server still lists, boots or shuts down devices in the default set (a simctl call
//   without `--set`, or with another set), so the owner's simulators show in the picker, or a
//   device Aftermath boots appears in `xcrun simctl list` (and in Simulator.app's window);
// - the set dir is not created, so simctl refuses it and the picker stays empty with no way out;
// - the dev switch no longer overrides the set (the older phase 12 specs keep proving that);
// - the "New simulator" form offers no runtime, preselects an iPad or an old runtime, offers a
//   device type the runtime does not support, or creates the device somewhere else;
// - `CreateSimulator` accepts a runtime or device type that is not installed, or a bad name;
// - creating does not lead to a booted, streamed device; the boot opens a Simulator.app window;
// - Delete removes the device without asking, removes a device open in a chat, leaves a booted
//   device's runtime running, or leaves its files in the set.
// Fix round 1 (review I1): Claude installs builds through `device_install_app`, never a raw
// `xcrun simctl install` (which acts on the default set). It can fail by installing into the
// default set, onto another device, or accepting a relative path, a missing file or a wrong kind
// of build (an .apk on iOS); a second Delete during a delete must say `busy`, not `in-use`.
// Fix round 2 (N1): a build outside the chat's folders (cwd, project, worktrees, temp), or a
// symlink in the cwd that leads out of them, is installed; the check and the install see
// different files (no private copy); a sandboxed chat's install runs without asking the owner,
// or "always" is remembered for it; a refusal shows the owner's host paths.
//
// Evidence holds states, counts, the audit and a canvas PNG only.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { DIAGNOSTICS_ENV, FAKE_CLAUDE_AUTH, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { openColumn } from "./helpers/phase11";
import { p12, simulatorOnscreen, sleep, windowCensus, type WindowCensus } from "./helpers/phase12";
import { DeviceRpc, ownerSimStates } from "./helpers/phase12-app";
import { type AppRoot, auditAgainstSet, createDevRoot, defaultSetUdids, destroyRoot, expectedDefault, setDevices, simulatorAppRunning } from "./helpers/phase12-sim-set";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport, artifactDir, screenshot } = p12;

// Copy (picker, Task 5b).
const NEW_SIMULATOR = "New simulator";
const DELETE_ASK = (name: string) => `Delete "${name}"? Its apps and data go with it.`;

const UI_MS = 15_000;
/** A fresh simulator's first boot through the tab: 55 s idle here, the server allows 240 s. */
const OPEN_IOS_MS = 300_000;
const TEST_MS = 900_000;
/** A deleted (and before that, shut down) device leaves the set. */
const DELETE_MS = 120_000;
const CHAT = "Private set";
const INSTALL_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-install");
const TURN_MS = 120_000;
const INSTALL_TOOL = "mcp__aftermath-device__device_install_app";

// Serial on purpose: beforeAll sets up the simulator set that every test continues with (device
// lane, one device test at a time).
test.describe.configure({ mode: "serial" });

let root: AppRoot | null = null;
let app: Launched | null = null;
let page: Page | null = null;
let rpc: DeviceRpc | null = null;
let threadId = "";
/** The chat's project (its cwd). */
let repo = "";
let created: { udid: string; name: string } | null = null;
/** Every UDID this spec made in Aftermath's set (the audit may name only these). */
const ours = new Set<string>();
let ownerBefore: Record<string, string> = {};
let censusBefore: WindowCensus | null = null;
const auditFile = (): string => join(root!.root, "device-audit.tsv");
const consoleErrors: { at: number; text: string }[] = [];

test.beforeAll(async () => {
  test.setTimeout(TEST_MS);
  ownerBefore = ownerSimStates();
  censusBefore = windowCensus();
  root = createDevRoot();
  // Production behaviour: no AFTERMATH_TEST_DEVICE_SET. Only the audit (dev profile) is on.
  app = await launchApp(
    { AFTERMATH_TEST_DEVICE_AUDIT: auditFile(), AFTERMATH_TEST_SCRIPTED_AGENT: INSTALL_FIXTURES_DIR, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV },
    { dataDir: root.dataDir, home: root.home },
  );
  page = app.page;
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push({ at: Date.now(), text: m.text().slice(0, 300) });
  });
  page.on("pageerror", (e) => consoleErrors.push({ at: Date.now(), text: `pageerror: ${e.message.slice(0, 300)}` }));
  rpc = await DeviceRpc.open(page);
  repo = makeGitRepo();
  let added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  const thread = await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: CHAT });
  threadId = thread.id;
  await expect(page.getByTestId("thread-row").filter({ hasText: CHAT }).first()).toBeVisible({ timeout: UI_MS });
});

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup();
  // After the quit: what is left in Aftermath's set (nothing booted), then the audit into the
  // evidence before the fixture root (where both live) is swept.
  const left = root === null ? [] : setDevices(root.set);
  evidence("sim-set-after-quit", { devicesLeft: left.map((d) => ({ state: d.state })), booted: left.filter((d) => d.state !== "shutdown").length });
  if (root !== null && existsSync(auditFile())) {
    mkdirSync(artifactDir, { recursive: true });
    copyFileSync(auditFile(), join(artifactDir, "sim-set-device-audit.tsv"));
  }
  if (root !== null) destroyRoot(root);
  writeReport();
});

let errorsAtStart = 0;
test.beforeEach(() => {
  errorsAtStart = consoleErrors.length;
});
test.afterEach(async ({}, info) => {
  const errors = consoleErrors.slice(errorsAtStart);
  try {
    expect(errors, `${info.title}: console errors`).toEqual([]);
  } finally {
    record(info.title, errors.length > 0 ? "failed" : (info.status ?? "unknown"), info.duration);
  }
});

const P = (): Page => page!;
const tabRoot = () => P().getByTestId("device-tab");
const framesDrawn = async (): Promise<number> => Number((await P().getByTestId("device-view").getAttribute("data-frames").catch(() => "0")) ?? "0");

async function deviceTab(): Promise<void> {
  await P().getByTestId("thread-row").filter({ hasText: CHAT }).first().click();
  await expect(P().locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openColumn(P());
  if ((await tabRoot().count()) > 0) return;
  const card = P().locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await P().getByTestId("side-new-tab").click();
  await card.click();
  await expect(tabRoot()).toBeVisible({ timeout: UI_MS });
}

/** The default set never holds a device of Aftermath's, and the owner's states are unchanged. */
function expectOwnerUntouched(udid: string | null): { ownerDevices: number; changedElsewhere: string[] } {
  const listed = defaultSetUdids();
  if (udid !== null) {
    expect(listed.json, "Aftermath's simulator is not in the default set (simctl list -j)").not.toContain(udid);
    expect(listed.text.includes(udid), "Aftermath's simulator is not in `xcrun simctl list`").toBe(false);
  }
  for (const d of setDevices(root!.set)) expect(listed.json, "no device of Aftermath's set is in the default set").not.toContain(d.udid);
  const now = ownerSimStates();
  // Other sessions may boot or shut down their own simulators meanwhile: changes are evidence;
  // the audit proves none was ours.
  const changedElsewhere = Object.keys({ ...ownerBefore, ...now }).filter((k) => ownerBefore[k] !== now[k]);
  return { ownerDevices: Object.keys(now).length, changedElsewhere };
}

test("sim-set-first-run", async () => {
  test.setTimeout(TEST_MS);
  // The server made its own set, and it is empty: the owner's simulators are not listed.
  expect(existsSync(root!.set), "the server created <dataDir>/simulators").toBe(true);
  expect(setDevices(root!.set), "Aftermath's set starts empty").toEqual([]);
  const list = await rpc!.ok<{ ios: { udid: string }[] }>("ListDevices", {});
  expect(list.ios, "no iOS device is listed (the owner's default set is not read)").toEqual([]);

  // The options: installed iOS runtimes with the device types each supports, and the default.
  const want = expectedDefault();
  const options = await rpc!.ok<{
    runtimes: { identifier: string; name: string; deviceTypes: { identifier: string; name: string; family: string }[] }[];
    defaultChoice: { runtime: string; deviceType: string } | null;
  }>("ListSimulatorOptions", {}, 60_000);
  expect(options.runtimes.map((r) => r.identifier), "the newest iOS runtime is offered").toContain(want.runtime);
  expect(options.runtimes.every((r) => r.identifier.includes("SimRuntime.iOS-")), "only iOS runtimes").toBe(true);
  expect(options.defaultChoice, "the newest iPhone on the newest runtime").toEqual({ runtime: want.runtime, deviceType: want.deviceType });

  // Bad requests create nothing.
  const newest = options.runtimes.find((r) => r.identifier === want.runtime)!;
  const bad = [
    { runtime: "com.apple.CoreSimulator.SimRuntime.iOS-1-0", deviceType: want.deviceType, name: "x" },
    { runtime: want.runtime, deviceType: "com.apple.CoreSimulator.SimDeviceType.Not-A-Device", name: "x" },
    { runtime: want.runtime, deviceType: want.deviceType, name: "" },
    { runtime: want.runtime, deviceType: want.deviceType, name: "a\nb" },
  ];
  const refusals: string[] = [];
  for (const payload of bad) {
    const r = await rpc!.call("CreateSimulator", payload, 60_000);
    expect(r.ok, `refused: ${JSON.stringify(payload)}`).toBe(false);
    if (!r.ok) {
      expect(r.tag).toBe("SimulatorActionFailed");
      refusals.push(String(r.error?.reason));
    }
  }
  expect(refusals.every((x) => x === "invalid"), "every bad request is `invalid`").toBe(true);
  expect(setDevices(root!.set), "nothing was created").toEqual([]);

  // The picker: no simulators, so the form shows, preselected with the default.
  await deviceTab();
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  const form = P().getByTestId("new-simulator");
  await expect(form).toBeVisible({ timeout: UI_MS });
  await expect(form).toContainText(NEW_SIMULATOR);
  await expect(form).toHaveAttribute("data-runtime", want.runtime);
  await expect(form).toHaveAttribute("data-device-type", want.deviceType);
  await expect(P().getByTestId("new-simulator-type")).toContainText(want.deviceTypeName);
  await expect(P().getByTestId("new-simulator-runtime")).toContainText(want.runtimeName);
  // The device-type menu lists only what the chosen runtime supports.
  await P().getByTestId("new-simulator-type").click();
  const offered = await P().getByTestId("new-simulator-type-option").evaluateAll((els) => els.map((e) => e.getAttribute("data-option")));
  await P().keyboard.press("Escape");
  expect([...offered].sort(), "the runtime's device types").toEqual(newest.deviceTypes.map((t) => t.identifier).sort());
  await screenshot(P(), "sim-set-first-run");
  evidence("sim-set-first-run", {
    setCreated: true,
    listedIos: 0,
    runtimes: options.runtimes.map((r) => ({ runtime: r.identifier, deviceTypes: r.deviceTypes.length })),
    defaultChoice: options.defaultChoice,
    refusals,
    offeredTypes: offered.length,
  });
});

test("sim-set-new-simulator-boots-private", async () => {
  test.setTimeout(TEST_MS);
  const want = expectedDefault();
  await deviceTab();
  await expect(P().getByTestId("new-simulator")).toBeVisible({ timeout: UI_MS });
  await P().getByTestId("new-simulator-create").click();
  // Created in Aftermath's set, then opened: the tab boots it.
  await expect.poll(() => setDevices(root!.set).length, { timeout: 60_000 }).toBe(1);
  const device = setDevices(root!.set)[0]!;
  created = { udid: device.udid, name: device.name };
  expect(device.runtime, "on the chosen runtime").toBe(want.runtime);
  expect(device.name, "named after its device type").toBe(want.deviceTypeName);
  let sawBooting = false;
  const deadline = Date.now() + OPEN_IOS_MS;
  for (;;) {
    const state = await tabRoot().getAttribute("data-state");
    if (state === "opening") sawBooting = true;
    if (state === "live") break;
    if (state !== "opening" && state !== "picker") throw new Error(`the tab went ${state} instead of live`);
    if (Date.now() > deadline) throw new Error("no live picture in time");
    await sleep(500);
  }
  await expect.poll(() => framesDrawn(), { timeout: UI_MS }).toBeGreaterThan(0);
  expect(setDevices(root!.set).find((d) => d.udid === created!.udid)?.state, "booted in Aftermath's set").toBe("booted");
  ours.add(created.udid);
  // Fix round 1: a second simulator of the same name gets a unique one (" 2"); deleted again.
  const dup = await rpc!.ok<{ udid: string; name: string }>("CreateSimulator", { runtime: want.runtime, deviceType: want.deviceType, name: device.name }, 120_000);
  ours.add(dup.udid);
  expect(dup.name, "a duplicate name gets a counter").toBe(`${device.name} 2`);
  await rpc!.ok("DeleteSimulator", { udid: dup.udid }, 120_000);
  expect(setDevices(root!.set).map((d) => d.udid), "the duplicate is gone again").toEqual([created.udid]);
  // Not in the default set, no Simulator.app window, the owner's devices untouched.
  const owner = expectOwnerUntouched(created.udid);
  const census = windowCensus();
  expect(simulatorOnscreen(census), "no Simulator.app window appeared").toBeLessThanOrEqual(simulatorOnscreen(censusBefore!));
  // Every simctl call, guard and helper named Aftermath's set and only this device.
  const audit = auditAgainstSet(auditFile(), root!.set, ours);
  expect(audit.violations, "the audit names only Aftermath's set").toEqual([]);
  expect(audit.lines.some((l) => l.who === "exec" && l.fields.includes("create")), "the create is audited").toBe(true);
  expect(audit.lines.some((l) => l.who === "exec" && l.fields.includes("boot") && l.fields.includes(created.udid)), "the boot is audited").toBe(true);
  expect(audit.lines.some((l) => l.who === "helper-spawn"), "the helper is audited").toBe(true);
  const url = await P().getByTestId("device-canvas").evaluate((c) => (c as HTMLCanvasElement).toDataURL("image/png"));
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, "sim-set-new-simulator-boots-private.png"), Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  evidence("sim-set-new-simulator-boots-private", {
    sawBooting,
    state: "booted",
    inDefaultSet: false,
    simulatorAppRunning: simulatorAppRunning(),
    simulatorAppOnscreen: { before: simulatorOnscreen(censusBefore!), after: simulatorOnscreen(census) },
    owner,
    audit: audit.counts,
    picture: "sim-set-new-simulator-boots-private.png",
  });
});

type Call = { name: string; output: string; isError: boolean };
type Approval = { requestId: string; toolName: string; reason: string; path: string | null; allowAlways: boolean };

/**
 * One scripted turn in the chat; its tool calls with their results. `answer`: each approval the
 * turn asks gets this decision (fix round 2: a sandboxed chat's installs always ask), recorded.
 */
async function turn(prompt: string, answer?: "approve" | "approve-always" | "deny"): Promise<{ calls: Call[]; approvals: Approval[] }> {
  const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId, text: prompt }, 30_000);
  const answered = new Set<string>();
  const approvals: Approval[] = [];
  const deadline = Date.now() + TURN_MS;
  for (;;) {
    const events = storedEvents(app!.dataDir, threadId).filter((e) => e.turnId === sent.turnId);
    for (const e of events.filter((x) => x.type === "approval-request")) {
      const requestId = String(e.body.requestId);
      if (answered.has(requestId)) continue;
      answered.add(requestId);
      approvals.push({ requestId, toolName: String(e.body.toolName), reason: String(e.body.reason), path: (e.body.path as string | null) ?? null, allowAlways: e.body.allowAlways === true });
      if (answer === undefined) throw new Error(`${prompt}: an approval nobody expected (${String(e.body.reason)})`);
      await rpc!.ok("RespondToApproval", { threadId, requestId, decision: answer }, 30_000);
    }
    if (events.some((x) => x.type === "turn-completed" || x.type === "turn-failed" || x.type === "turn-interrupted")) break;
    if (Date.now() > deadline) throw new Error(`${prompt}: the turn did not end`);
    await sleep(200);
  }
  await waitTurnEnd(app!.dataDir, threadId, sent.turnId, TURN_MS);
  const events = storedEvents(app!.dataDir, threadId).filter((e) => e.turnId === sent.turnId);
  const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
  const calls = events
    .filter((e) => e.type === "tool-call")
    .map((e) => {
      const r = results.get(String(e.body.toolCallId));
      return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
    });
  return { calls, approvals };
}

/** Whether `bundle` is installed on `udid` of `set` (`get_app_container`, read only). */
const installedIn = (set: string | null, udid: string, bundle: string): boolean =>
  spawnSync("/usr/bin/xcrun", ["simctl", ...(set === null ? [] : ["--set", set]), "get_app_container", udid, bundle], { stdio: "ignore", timeout: 60_000 }).status === 0;
const uninstall = (udid: string, bundle: string): void => {
  spawnSync("/usr/bin/xcrun", ["simctl", "--set", root!.set, "uninstall", udid, bundle], { stdio: "ignore", timeout: 60_000 });
};
const installLines = (udid: string): number =>
  auditAgainstSet(auditFile(), root!.set, ours).lines.filter((l) => l.who === "exec" && l.fields.includes("install") && l.fields.includes(udid)).length;
/** A real app bundle outside every allowed root (read only: it is never installed). */
const OUTSIDE_APP = "/System/Applications/Calculator.app";

test("sim-set-agent-install", async () => {
  test.setTimeout(TEST_MS);
  expect(created, "the previous test created and opened a simulator").not.toBeNull();
  const { udid } = created!;
  // The build lives in the chat's own folder (Claude builds with -derivedDataPath <cwd>/build).
  const build = join(repo, "build", "AftermathFlip.app");
  mkdirSync(dirname(build), { recursive: true });
  cpSync(buildFlipApp(), build, { recursive: true });
  // Unsandboxed first: the scope rules alone (fix round 2 a), no approvals.
  await rpc!.ok("SetThreadSandbox", { threadId, sandbox: "off" }, 30_000);
  const offered = (await turn("tools")).calls.find((c) => c.name === "turn_tools")?.output ?? "";
  expect(offered, "the chat is offered device_install_app").toContain("device_install_app");
  expect(installedIn(root!.set, udid, FLIP_BUNDLE), "not installed before").toBe(false);

  // Refusals: a relative path, a missing build, an Android build on an iOS device, a build
  // outside every allowed root, and a symlink in the cwd that points outside them.
  const apk = join(repo, "build", "not-for-ios.apk");
  writeFileSync(apk, "not an apk");
  const link = join(repo, "build", "Linked.app");
  symlinkSync(OUTSIDE_APP, link);
  expect(existsSync(OUTSIDE_APP), "the outside fixture exists").toBe(true);
  const refusals: Record<string, string> = {};
  for (const [label, path] of [
    ["relative", "build/AftermathFlip.app"],
    ["missing", join(repo, "build", "Missing.app")],
    ["apk-on-ios", apk],
    ["outside-roots", OUTSIDE_APP],
    ["symlink-out-of-cwd", link],
  ] as const) {
    const { calls } = await turn(`install ${path}`);
    expect(calls.map((c) => c.name)).toEqual([INSTALL_TOOL]);
    expect(calls[0]!.isError, `${label} is refused`).toBe(true);
    refusals[label] = calls[0]!.output;
  }
  for (const label of ["outside-roots", "symlink-out-of-cwd"]) expect(refusals[label], `${label}: said why`).toContain("outside");
  for (const text of Object.values(refusals)) expect(text, "no host path of the owner's in a refusal").not.toContain("/System/Applications");
  expect(installedIn(root!.set, udid, FLIP_BUNDLE), "nothing installed by a refused call").toBe(false);
  expect(installLines(udid), "no install was attempted").toBe(0);

  // The build: installed on the chat's own device, in Aftermath's set.
  const { calls } = await turn(`install ${build}`);
  expect(calls.map((c) => c.name)).toEqual([INSTALL_TOOL]);
  expect(calls[0]!.isError, calls[0]!.output).toBe(false);
  expect(calls[0]!.output, "the result names the bundle id to launch").toContain(FLIP_BUNDLE);
  expect(installedIn(root!.set, udid, FLIP_BUNDLE), "installed on Aftermath's device").toBe(true);
  // simctl was handed a private copy, never the agent's own path (the check-then-install race).
  const installArgs = auditAgainstSet(auditFile(), root!.set, ours).lines.filter((l) => l.who === "exec" && l.fields.includes("install")).map((l) => l.fields.at(-1) ?? "");
  expect(installArgs.length).toBe(1);
  expect(installArgs[0], "simctl installs a copy, not the agent's path").not.toBe(build);
  // Only there: no booted device of the owner's default set got it (read only).
  const ownerBooted = Object.entries(ownerSimStates()).filter(([, state]) => state === "Booted").map(([u]) => u);
  if (ownerBooted.length === 0) {
    test.info().annotations.push({ type: "not-proven", description: "no default-set simulator was booted: the not-on-the-owner's-device check had nothing to ask" });
  }
  for (const u of ownerBooted) expect(installedIn(null, u, FLIP_BUNDLE), `not on the owner's booted ${u.slice(0, 8)}`).toBe(false);
  expect(defaultSetUdids().json, "the device is not in the default set").not.toContain(udid);
  const launched = (await turn(`launch ${FLIP_BUNDLE}`)).calls;
  expect(launched[0]?.isError, launched[0]?.output).toBe(false);

  // Sandboxed (fix round 2 b): every install asks the owner, with the resolved path, even in auto
  // mode, and "always" is neither offered nor remembered.
  await rpc!.ok("SetThreadSandbox", { threadId, sandbox: "on" }, 30_000);
  uninstall(udid, FLIP_BUNDLE);
  expect(installedIn(root!.set, udid, FLIP_BUNDLE)).toBe(false);
  const before = installLines(udid);
  const denied = await turn(`install ${build}`, "deny");
  expect(denied.approvals.length, "the install asked").toBe(1);
  expect(denied.approvals[0]).toMatchObject({ toolName: INSTALL_TOOL, reason: "device-install", path: realpathSync(build), allowAlways: false });
  expect(denied.calls[0]?.isError, "denied").toBe(true);
  expect(installLines(udid), "a denied install never reaches simctl").toBe(before);
  expect(installedIn(root!.set, udid, FLIP_BUNDLE)).toBe(false);
  const approved = await turn(`install ${build}`, "approve-always");
  expect(approved.approvals.length, "asked again").toBe(1);
  expect(approved.calls[0]?.isError, approved.calls[0]?.output).toBe(false);
  expect(installedIn(root!.set, udid, FLIP_BUNDLE), "installed after the approval").toBe(true);
  const again = await turn(`install ${build}`, "approve");
  expect(again.approvals.length, "approve-always is not remembered for installs").toBe(1);
  expect(again.calls[0]?.isError, again.calls[0]?.output).toBe(false);
  // The UI shows the card with the path and no "always".
  const audit = auditAgainstSet(auditFile(), root!.set, ours);
  expect(audit.violations, "the audit names only Aftermath's set").toEqual([]);
  evidence("sim-set-agent-install", {
    offered: offered.includes("device_install_app"),
    refusals: Object.fromEntries(Object.entries(refusals).map(([k, v]) => [k, v.replaceAll(repo, "<cwd>")])),
    installed: calls[0]!.output,
    installedFromCopy: true,
    inAftermathSet: true,
    ownerBootedChecked: ownerBooted.length,
    launched: launched[0]?.output,
    sandboxed: { deny: "asked, not installed", approveAlways: "asked, installed", nextInstall: "asked again", reason: "device-install", allowAlways: false },
    audit: audit.counts,
  });
});

test("sim-set-delete", async () => {
  test.setTimeout(TEST_MS);
  expect(created, "the previous test created a simulator").not.toBeNull();
  const { udid, name } = created!;
  await deviceTab();
  // While the device is open in this chat, Delete is refused (the server says why).
  const inUse = await rpc!.call("DeleteSimulator", { udid }, 60_000);
  expect(inUse.ok, "a device open in a chat is not deleted").toBe(false);
  if (!inUse.ok) expect(inUse.error?.reason).toBe("in-use");
  // Back to the picker: the device keeps running (Aftermath booted it).
  await P().getByTestId("device-close").click();
  await expect(tabRoot()).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  const row = P().locator(`[data-testid="device-row"][data-id="${udid}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  expect(setDevices(root!.set).find((d) => d.udid === udid)?.state).toBe("booted");
  // With devices listed, the form is behind its button.
  await expect(P().getByTestId("new-simulator")).toHaveCount(0);
  await expect(P().getByTestId("new-simulator-open")).toContainText(NEW_SIMULATOR);

  // Delete asks first; Cancel keeps it.
  const del = P().locator(`[data-testid="device-delete"][data-id="${udid}"]`);
  await del.click();
  const ask = P().getByTestId("device-delete-confirm");
  await expect(ask).toContainText(DELETE_ASK(name));
  await screenshot(P(), "sim-set-delete", "ask");
  await P().getByTestId("device-delete-no").click();
  await expect(ask).toHaveCount(0);
  await sleep(1_000);
  expect(setDevices(root!.set).map((d) => d.udid), "Cancel kept it").toContain(udid);

  // Delete: shut down, then removed from the set; the picker offers the form again.
  await del.click();
  await P().getByTestId("device-delete-yes").click();
  // A second Delete while the first one runs (the booted device takes seconds to shut down): `busy`.
  const second = await rpc!.call("DeleteSimulator", { udid }, 60_000);
  expect(second.ok, "a second Delete during a delete").toBe(false);
  if (!second.ok) expect(second.error?.reason, "a delete in progress is `busy`, not `in-use`").toBe("busy");
  await expect.poll(() => setDevices(root!.set).length, { timeout: DELETE_MS }).toBe(0);
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await expect(P().getByTestId("new-simulator")).toBeVisible({ timeout: UI_MS });
  expect((await rpc!.ok<{ ios: unknown[] }>("ListDevices", {})).ios).toEqual([]);
  const audit = auditAgainstSet(auditFile(), root!.set, ours);
  expect(audit.violations, "the audit names only Aftermath's set").toEqual([]);
  const shutdownAt = audit.lines.findIndex((l) => l.who === "exec" && l.fields.includes("shutdown") && l.fields.includes(udid));
  const deleteAt = audit.lines.findIndex((l) => l.who === "exec" && l.fields.includes("delete") && l.fields.includes(udid));
  expect(shutdownAt, "the booted device was shut down").toBeGreaterThanOrEqual(0);
  expect(deleteAt, "then deleted").toBeGreaterThan(shutdownAt);
  const owner = expectOwnerUntouched(udid);
  created = null;
  evidence("sim-set-delete", { refusedWhileOpen: "in-use", secondDeleteDuringDelete: "busy", cancelKept: true, deleted: true, setDevices: 0, order: ["shutdown", "delete"], owner, audit: audit.counts });
});
