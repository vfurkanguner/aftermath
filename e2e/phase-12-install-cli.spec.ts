// Phase 12, Task 5b fix round 3 (R2-1): the REAL bundled `claude` against the fake Messages API
// (no paid model is ever called), a sandboxed chat whose account's own settings allow
// `device_install_app` (a user-level rule; measured: the CLI honours it and skips `canUseTool`, while
// a project `.claude/settings.json` rule was not honoured here, see the report). Aftermath's
// PreToolUse hook for the install tool must still send the call to the approval gate, which asks
// the owner (reason `device-install`). The owner denies; nothing is installed.
//
// How this can fail (written before the code): the adapter's PreToolUse hook only matches the
// write tools, so the allow rule wins and the install runs with no ask (a sandboxed chat's build
// then runs on the host, outside the sandbox).
//
// Evidence holds the approval's reason, the tool result's error flag and request counts.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic";
import { launchApp, type Launched } from "./helpers/launch";
import { FAKE_CLAUDE_AUTH, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { p12 } from "./helpers/phase12";
import { DeviceRpc, type Opened } from "./helpers/phase12-app";
import { assertSafeToSpawn, createProbeAccount, DUMMY_API_KEY, isolationEnv } from "./helpers/phase12-packaged";
import { type AppRoot, createDevRoot, destroyRoot } from "./helpers/phase12-sim-set";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport } = p12;

const INSTALL_TOOL = "mcp__aftermath-device__device_install_app";
const ALLOW = { permissions: { allow: [INSTALL_TOOL] } };
const OPEN_IOS_MS = 300_000;
const TURN_MS = 180_000;
const TEST_MS = 900_000;
const TEST_API_LOG = "sdk (test api)";
const CONNECTED_MS = 30_000;

let root: AppRoot | null = null;
let app: Launched | null = null;
let rpc: DeviceRpc | null = null;
let api: FakeAnthropic | null = null;

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup();
  await api?.close();
  if (root !== null) destroyRoot(root);
  writeReport();
});

test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
});

test("device-install-cli-allow-rule-still-asks", async () => {
  test.setTimeout(TEST_MS);
  root = createDevRoot();
  api = await startFakeAnthropic(DUMMY_API_KEY);
  app = await launchApp(
    { ...isolationEnv(root.root), AFTERMATH_TEST_CLAUDE_API: api.url, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH },
    { dataDir: root.dataDir, home: root.home },
  );
  // Fail closed: the real CLI must only ever talk to the stand-in.
  await expect.poll(() => app!.output().includes(TEST_API_LOG), { timeout: CONNECTED_MS }).toBe(true);
  rpc = await DeviceRpc.open(app.page);
  const serverPid = (await rpc.ok<{ pid: number }>("GetAppInfo", {})).pid;
  const repo = makeGitRepo();
  const build = join(repo, "build", "AftermathFlip.app");
  mkdirSync(join(repo, "build"), { recursive: true });
  cpSync(buildFlipApp(), build, { recursive: true });
  let added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok && added.tag === "NotGitRepo") added = await rpc.call("AddProject", { path: repo }, 60_000);
  if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
  const account = await createProbeAccount(app.page, app.dataDir, api.port);
  // The account allows the install tool outright: the CLI then skips `canUseTool` for it.
  const settingsFile = join(account.configDir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, "utf8")), ...ALLOW }, null, 2) + "\n");
  const thread = await rpc.ok<{ id: string; sandbox: string }>("CreateThread", {
    projectId: (added.value as { id: string }).id,
    agent: "claude",
    model: "haiku",
    permissionMode: "auto",
    title: "Install through the CLI",
    accountId: account.id,
  });
  expect(thread.sandbox, "the chat is sandboxed").toBe("on");
  // A simulator open in this chat (Aftermath's own set), so the turn gets aftermath-device.
  const options = await rpc.ok<{ defaultChoice: { runtime: string; deviceType: string } }>("ListSimulatorOptions", {}, 60_000);
  const sim = await rpc.ok<{ udid: string }>("CreateSimulator", { ...options.defaultChoice, name: "aftermath-e2e-cli" }, 120_000);
  await rpc.ok<Opened>("OpenDevice", { platform: "ios", id: sim.udid, chatKey: thread.id }, OPEN_IOS_MS);

  let asked = 0;
  api.respond((facts) => {
    const offered = facts.mcpToolNames.includes(INSTALL_TOOL) || facts.toolNames.includes(INSTALL_TOOL);
    if (!offered) return { kind: "text", text: "no device tools" };
    if (facts.toolResults === 0) {
      asked += 1;
      return { kind: "tool", name: INSTALL_TOOL, input: { path: build } };
    }
    return { kind: "text", text: "done" };
  });
  assertSafeToSpawn(root.root, app.dataDir, account, thread.id, serverPid, ALLOW);
  const sent = await rpc.ok<{ turnId: string }>("SendMessage", { threadId: thread.id, text: "install the build" }, 30_000);
  // The gate asks, despite the allow rule; the owner denies.
  let request: { requestId: string; reason: string; path: string | null } | undefined;
  await expect
    .poll(
      () => {
        const e = storedEvents(app!.dataDir, thread.id).find((x) => x.turnId === sent.turnId && x.type === "approval-request");
        request = e === undefined ? undefined : { requestId: String(e.body.requestId), reason: String(e.body.reason), path: (e.body.path as string | null) ?? null };
        const ended = storedEvents(app!.dataDir, thread.id).some((x) => x.turnId === sent.turnId && (x.type === "turn-completed" || x.type === "turn-failed"));
        return request !== undefined || ended;
      },
      { timeout: TURN_MS },
    )
    .toBe(true);
  expect(asked, "the fake model called the install tool").toBe(1);
  expect(request, "the install asked the owner, past the account's allow rule").toBeDefined();
  expect(request!.reason).toBe("device-install");
  await rpc.ok("RespondToApproval", { threadId: thread.id, requestId: request!.requestId, decision: "deny" }, 30_000);
  await waitTurnEnd(app.dataDir, thread.id, sent.turnId, TURN_MS);
  const set = root.set;
  const installed = spawnSync("/usr/bin/xcrun", ["simctl", "--set", set, "get_app_container", sim.udid, FLIP_BUNDLE], { stdio: "ignore" }).status === 0;
  expect(installed, "a denied install installs nothing").toBe(false);
  evidence("device-install-cli-allow-rule-still-asks", {
    cli: "the bundled claude, fake Messages API",
    allowRule: "the account's settings.json allows device_install_app (user level)",
    approval: { reason: request!.reason, shownPath: request!.path === null ? null : "<repo>/build/AftermathFlip.app" },
    decision: "deny",
    installed,
    apiRequests: api.facts.length,
  });
});
