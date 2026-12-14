// Phase 12, Task 5b fix round 1: `device_install_app` on Android. The scripted agent installs the
// typing app's .apk on its chat's own emulator through Aftermath's scoped adb, then launches it.
//
// How this can fail (written before the code):
// - the install goes through another adb server (the owner's 5037) or to another serial, or the
//   adb client started with `-P` spawns its own server;
// - an install that adb refuses is reported as done, or a missing/relative path or an iOS .app
//   is handed to adb;
// - the scope check is skipped, so a foreign device on Aftermath's server would be reachable.
//
// Evidence holds the tool outputs and the audit counts.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { buildTypingApk, PACKAGE as TYPING_PACKAGE } from "./fixtures/phase-12/typing-app/build.mjs";
import { type Launched } from "./helpers/launch";
import { storedEvents, waitTurnEnd } from "./helpers/phase9";
import { p12 } from "./helpers/phase12";
import {
  auditFileOf,
  auditOfApp,
  avdName,
  type AvdHome,
  createAvdFixtures,
  createSimSet,
  destroyAvdFixtures,
  destroySimSet,
  DeviceRpc,
  launchDeviceApp,
  type Opened,
  type SimSet,
  sweepStaleAvdHomes,
} from "./helpers/phase12-app";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport } = p12;

const INSTALL_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-install");
const INSTALL_TOOL = "mcp__aftermath-device__device_install_app";
const OPEN_ANDROID_MS = 660_000;
const TEST_MS = 1_200_000;
const TURN_MS = 240_000;
const AVD = avdName();

// One test, in the device lane (one device test at a time): serial changes nothing here.
test.describe.configure({ mode: "serial" });

let sims: SimSet | null = null;
let avds: AvdHome | null = null;
let app: Launched | null = null;
let rpc: DeviceRpc | null = null;

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup();
  if (avds !== null) destroyAvdFixtures(avds);
  if (sims !== null) destroySimSet(sims);
  writeReport();
});

test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
});

test("device-install-app-android", async () => {
  test.setTimeout(TEST_MS);
  sweepStaleAvdHomes();
  const apk = buildTypingApk();
  sims = createSimSet(0);
  avds = createAvdFixtures([AVD]);
  app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_SCRIPTED_AGENT: INSTALL_FIXTURES_DIR });
  rpc = await DeviceRpc.open(app.page);
  let added = await rpc.call("AddProject", { path: makeGitRepo() }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: makeGitRepo() }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  const thread = await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: "Install android" });
  // Unsandboxed: a sandboxed chat's installs ask the owner (proven on iOS in sim-set-agent-install).
  await rpc.ok("SetThreadSandbox", { threadId: thread.id, sandbox: "off" }, 30_000);
  await rpc.ok<Opened>("OpenDevice", { platform: "android", id: AVD, chatKey: thread.id }, OPEN_ANDROID_MS);

  const turn = async (prompt: string): Promise<{ name: string; output: string; isError: boolean }[]> => {
    const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId: thread.id, text: prompt }, 30_000);
    await waitTurnEnd(app!.dataDir, thread.id, sent.turnId, TURN_MS);
    const events = storedEvents(app!.dataDir, thread.id).filter((e) => e.turnId === sent.turnId);
    const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
    return events
      .filter((e) => e.type === "tool-call")
      .map((e) => {
        const r = results.get(String(e.body.toolCallId));
        return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
      });
  };

  // Refusals: an iOS .app on Android, a missing file, a relative path.
  const iosApp = join(avds.dir, "NotForAndroid.app");
  mkdirSync(iosApp, { recursive: true });
  const refusals: Record<string, string> = {};
  for (const [label, path] of [
    ["app-on-android", iosApp],
    ["missing", join(avds.dir, "missing.apk")],
    ["relative", "build/app.apk"],
  ] as const) {
    const calls = await turn(`install ${path}`);
    expect(calls.map((c) => c.name)).toEqual([INSTALL_TOOL]);
    expect(calls[0]!.isError, `${label} is refused`).toBe(true);
    refusals[label] = calls[0]!.output;
  }
  // Not installed yet: a launch says so.
  const before = await turn(`launch ${TYPING_PACKAGE}`);
  expect(before[0]?.isError, "not installed before").toBe(true);

  // The build: installed through Aftermath's adb on this chat's emulator, then launched.
  expect(existsSync(apk)).toBe(true);
  const installed = await turn(`install ${apk}`);
  expect(installed.map((c) => c.name)).toEqual([INSTALL_TOOL]);
  expect(installed[0]!.isError, installed[0]!.output).toBe(false);
  const launched = await turn(`launch ${TYPING_PACKAGE}`);
  expect(launched[0]?.isError, launched[0]?.output).toBe(false);

  // Every adb call named this run's emulator (`auditOfApp`'s fixture rules), the install among them.
  const list = await rpc.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
  const port = list.android.find((d) => d.avd === AVD)?.port;
  expect(port, "the emulator's console port").toBeDefined();
  const serial = `127.0.0.1:${port! + 1}`;
  const audit = auditOfApp(auditFileOf(avds), sims, avds, new Set(), new Set([serial]));
  expect(audit.violations, "the audit names only the fixtures").toEqual([]);
  expect(audit.lines.some((l) => l.who === "adb" && l.fields[1] === serial && (l.fields[2] ?? "").startsWith("install ")), "the install went through Aftermath's adb to this serial").toBe(true);
  evidence("device-install-app-android", { refusals, installed: installed[0]!.output, launched: launched[0]?.output, audit: audit.counts });
});
