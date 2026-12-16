// Card 2026-12-08 (device panel tools in the owner's chats): asked to "open the iPhone app in the
// simulator, inside Aftermath", Claude had no device tools in the owner's chat, so it built by hand,
// booted a simulator of Xcode's default set and opened Simulator.app. Now an owner chat's turn gets
// `aftermath-device` with `device_list`, `device_boot` and `device_open`, whether or not a device is
// open yet; the Device panel's list is the only source of devices. Device lane only (a real
// simulator, Aftermath's own set as in production: no AFTERMATH_TEST_DEVICE_SET); the scripted
// agent issues the tool calls.
//
// How this can fail (written before the spec ran):
// - an owner chat with no device open is offered no device server, or no panel tools;
// - device_open boots or opens a device the panel does not list (a default-set simulator, a name
//   Claude made up) instead of refusing with the list;
// - device_open boots the device but the chat's Device tab does not show it (no tab, a tab left in
//   its picker, a second boot), or the column stays closed;
// - after device_open, device_install_app and device_launch_app do not reach that device in the
//   same chat, or install somewhere else (the default set).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { DIAGNOSTICS_ENV, FAKE_CLAUDE_AUTH, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { p12 } from "./helpers/phase12";
import { DeviceRpc, ownerSimStates } from "./helpers/phase12-app";
import { type AppRoot, auditAgainstSet, createDevRoot, defaultSetUdids, destroyRoot, setDevices } from "./helpers/phase12-sim-set";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport } = p12;

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-owner-tools");
const SERVER = "aftermath-device";
const PANEL_TOOLS = ["device_list", "device_boot", "device_open"];
const UI_MS = 15_000;
const TEST_MS = 900_000;
/** A fresh simulator's first boot (the server allows 240 s; 55 s idle here). */
const TURN_MS = 300_000;
const CHAT = "Owner device tools";
/** Server copy (`DEVICE_TOOL_COPY.notListed`'s head). */
const NOT_LISTED = (ref: string) => `"${ref}" is not a device the Device panel lists, so Aftermath does not use it.`;

// Serial on purpose: beforeAll sets up one app and device that every test continues with (device
// lane, one device test at a time).
test.describe.configure({ mode: "serial" });

let root: AppRoot | null = null;
let app: Launched | null = null;
let rpc: DeviceRpc | null = null;
let threadId = "";
let repo = "";
let sim: { udid: string; name: string } | null = null;
const auditFile = (): string => join(root!.root, "device-audit.tsv");
const P = (): Page => app!.page;

test.beforeAll(async () => {
  test.setTimeout(TEST_MS);
  root = createDevRoot();
  app = await launchApp(
    { AFTERMATH_TEST_DEVICE_AUDIT: auditFile(), AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV },
    { dataDir: root.dataDir, home: root.home },
  );
  rpc = await DeviceRpc.open(P());
  repo = makeGitRepo();
  let added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  threadId = (await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: CHAT })).id;
  await rpc.ok("SetThreadSandbox", { threadId, sandbox: "off" }, 30_000);
  // The chat is shown (its side column is where the Device tab appears).
  await P().getByTestId("thread-row").filter({ hasText: CHAT }).first().click();
  await expect(P().locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
});

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup();
  if (root !== null) destroyRoot(root);
  writeReport();
});

test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
});

type Call = { name: string; output: string; isError: boolean };

/** One scripted turn in the chat; its tool calls with their results. */
async function turn(prompt: string): Promise<Call[]> {
  const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId, text: prompt }, 30_000);
  await waitTurnEnd(app!.dataDir, threadId, sent.turnId, TURN_MS);
  const events = storedEvents(app!.dataDir, threadId).filter((e) => e.turnId === sent.turnId);
  const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
  return events
    .filter((e) => e.type === "tool-call")
    .map((e) => {
      const r = results.get(String(e.body.toolCallId));
      return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
    });
}

const installedIn = (set: string, udid: string, bundle: string): boolean =>
  spawnSync("/usr/bin/xcrun", ["simctl", "--set", set, "get_app_container", udid, bundle], { stdio: "ignore", timeout: 60_000 }).status === 0;
const bootLines = (): number =>
  existsSync(auditFile()) ? auditAgainstSet(auditFile(), root!.set, new Set(sim === null ? [] : [sim.udid])).lines.filter((l) => l.who === "exec" && l.fields.includes("boot")).length : 0;

test("owner-device-tools-listed-without-a-device", async () => {
  test.setTimeout(TEST_MS);
  // No device open in the chat yet: the owner's turn is offered the panel tools.
  const calls = await turn("tools");
  const offered = calls.find((c) => c.name === "turn_tools")?.output ?? "";
  const line = offered.split("; ").find((s) => s.startsWith(`${SERVER}: `)) ?? "";
  expect(line, "the owner chat is offered aftermath-device").not.toBe("");
  for (const name of PANEL_TOOLS) expect(line.split(": ")[1]!.split(","), `offered ${name}`).toContain(name);
  // device_list answers from the panel's list (Aftermath's own set: empty here).
  const listed = await turn("list");
  expect(listed[0]?.isError, listed[0]?.output).toBe(false);
  expect(listed[0]!.output).toContain("Devices in Aftermath's Device panel");
  evidence("owner-device-tools-listed-without-a-device", { offered: line, list: listed[0]!.output });
});

test("owner-device-tools-unlisted-device-refused", async () => {
  test.setTimeout(TEST_MS);
  // A simulator of the owner's default set (when there is one: read only), and a made-up id: neither
  // is in the panel's list, so neither is booted or opened.
  const ownerUdid = Object.keys(ownerSimStates())[0];
  const refs = [...(ownerUdid === undefined ? [] : [ownerUdid]), "00000000-0000-0000-0000-000000000000"];
  const before = ownerSimStates();
  const refusals: string[] = [];
  for (const ref of refs) {
    const calls = await turn(`open ${ref}`);
    expect(calls.map((c) => c.name)).toEqual([`mcp__${SERVER}__device_open`]);
    expect(calls[0]!.isError, `${ref.slice(0, 8)} is refused`).toBe(true);
    expect(calls[0]!.output).toContain(NOT_LISTED(ref));
    expect(calls[0]!.output, "the refusal lists the panel's devices").toContain("Devices in Aftermath's Device panel");
    refusals.push(calls[0]!.output.replaceAll(ref, "<ref>"));
  }
  expect(bootLines(), "nothing was booted").toBe(0);
  // Other sessions may boot or shut down their own simulators meanwhile: only the one tried counts.
  if (ownerUdid !== undefined) expect(ownerSimStates()[ownerUdid], "the owner's simulator is untouched").toBe(before[ownerUdid]);
  await expect(P().getByTestId("device-tab"), "no Device tab was opened").toHaveCount(0);
  evidence("owner-device-tools-unlisted-device-refused", { refused: refs.length, ownerDeviceTried: ownerUdid !== undefined, refusal: refusals[0] });
});

test("owner-device-tools-open-install-launch", async () => {
  test.setTimeout(TEST_MS);
  // A simulator of Aftermath's set, as the owner's New simulator makes it (shut down).
  const options = await rpc!.ok<{ defaultChoice: { runtime: string; deviceType: string } }>("ListSimulatorOptions", {}, 60_000);
  sim = await rpc!.ok<{ udid: string; name: string }>("CreateSimulator", { ...options.defaultChoice, name: "aftermath-e2e-owner-tools" }, 120_000);

  // Card AFT-548: the column starts closed; device_open opens it on the Device tab.
  const columnOpen = async (): Promise<boolean> => (await P().getByTestId("side-panel").getAttribute("data-open")) === "true";
  const selectedKind = async (): Promise<string | null> =>
    P().locator('[data-testid="side-tab"][aria-selected="true"]').first().getAttribute("data-kind").catch(() => null);
  if (await columnOpen()) await P().getByTestId("toggle-side-panel").click();
  await expect.poll(columnOpen, { timeout: UI_MS }).toBe(false);

  // device_open boots it for this chat and the chat's Device tab shows it live, in front.
  const opened = await turn(`open ${sim.udid}`);
  expect(opened.map((c) => c.name)).toEqual([`mcp__${SERVER}__device_open`]);
  expect(opened[0]!.isError, opened[0]!.output).toBe(false);
  expect(opened[0]!.output).toMatch(/^Booted and opened /);
  expect(setDevices(root!.set).find((d) => d.udid === sim!.udid)?.state, "booted in Aftermath's set").toBe("booted");
  const tab = P().getByTestId("device-tab");
  await expect(tab, "the chat's Device tab appeared").toHaveCount(1, { timeout: UI_MS });
  await expect(tab).toHaveAttribute("data-state", "live", { timeout: 60_000 });
  await expect.poll(async () => Number((await P().getByTestId("device-view").getAttribute("data-frames")) ?? "0"), { timeout: 60_000 }).toBeGreaterThan(0);
  expect(bootLines(), "booted once (the tab's open got the chat's session back)").toBe(1);
  await expect.poll(columnOpen, { timeout: UI_MS }).toBe(true);
  await expect.poll(selectedKind, { timeout: UI_MS }).toBe("device");

  // The owner moves to another tab: the agent's install brings the Device tab back to the front.
  await P().getByTestId("side-new-tab").click();
  await P().locator('[data-testid="side-kind-card"][data-kind="tasks"]').click();
  await expect.poll(selectedKind, { timeout: UI_MS }).toBe("tasks");

  // Install and launch in the same chat: they act on the device device_open opened.
  const build = join(repo, "build", "AftermathFlip.app");
  mkdirSync(dirname(build), { recursive: true });
  cpSync(buildFlipApp(), build, { recursive: true });
  const installed = await turn(`install ${build}`);
  expect(installed[0]?.isError, installed[0]?.output).toBe(false);
  expect(installedIn(root!.set, sim.udid, FLIP_BUNDLE), "installed on the opened simulator").toBe(true);
  await expect.poll(selectedKind, { timeout: UI_MS, message: "device_install_app shows the Device tab" }).toBe("device");
  const launched = await turn(`launch ${FLIP_BUNDLE}`);
  expect(launched[0]?.isError, launched[0]?.output).toBe(false);
  expect(defaultSetUdids().json, "the device is not in the default set").not.toContain(sim.udid);
  const audit = auditAgainstSet(auditFile(), root!.set, new Set([sim.udid]));
  expect(audit.violations, "every device call named Aftermath's set and this device").toEqual([]);

  // Opened again: the same device, the same tab, no second boot.
  const again = await turn(`open ${sim.udid}`);
  expect(again[0]?.isError, again[0]?.output).toBe(false);
  expect(again[0]!.output).toContain("already this chat's device");
  await expect(tab).toHaveCount(1);
  expect(bootLines()).toBe(1);
  evidence("owner-device-tools-open-install-launch", {
    opened: opened[0]!.output.replaceAll(sim.udid, "<udid>"),
    tab: "live",
    installed: installed[0]!.output,
    launched: launched[0]!.output,
    boots: bootLines(),
    audit: audit.counts,
  });
});
