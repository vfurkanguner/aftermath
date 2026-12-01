// Phase 14 (remote access) × Task 5b fix round 3: what only the owner may do, per the owner's
// ruling of 2026-12-01 ("Hayır, sadece ben"): another person with a remote project grant (C,
// Ayşe) never turns a thread's sandbox off, never puts it in a mode that skips asking, never
// answers a `device-install` approval, and never gets Claude's device tools (Claude in a person's
// chats always runs sandboxed and asking). The owner (this Mac's window, A; or the owner's own
// remote Mac, B) keeps all of it.
//
// How this can fail (written before the code):
// - `SetThreadSandbox off` or `SetPermissionMode auto` from C goes through (the class is
//   `project`, so the access guard alone admits C on a granted thread);
// - C approves an owner's turn's install (the answer path only checks the grant), or the owner's
//   own Mac (B) is refused too;
// - C's chat turn, or a card run C started (a move into In progress), is offered `aftermath-device`
//   because the device is open on that thread: a board run carries no caller, so it counts as local;
// - the owner's turns lose the tools (the gate is too wide).
//
// Rig: as phase-14-access (A signed in as the owner, remote access on; B the owner's paired Mac,
// C Ayşe's, granted the fixture project only; B and C call A's LAN `/rpc` with their device keys).
// A runs the scripted agent with Task 5b's install fixtures (`tools`, `install`, `Continue`).
// A's simulator is made in A's own set and shut down and deleted at the end.
//
// Evidence holds tags, reasons and tool lists only.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, rpcCard, rpcMove, streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { rawRpc } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { addProjectRpc, openSettings, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { makeDevice, seedPairedDevice } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { evidence, record, writeReport } = p14;

test.describe.configure({ mode: "serial" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

const DB_FILE = "aftermath.db";
const PERSON_NAME = "Ayşe";
const INSTALL_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-install");
const DEVICE_SERVER = "aftermath-device";
const INSTALL_TOOL = `mcp__${DEVICE_SERVER}__device_install_app`;
/** A fresh simulator's first boot (55 s idle here; the server allows 240 s). */
const OPEN_IOS_MS = 300_000;
const TURN_MS = 120_000;
const TEST_MS = 900_000;
/** A card run starts after its undo window. */
const CARD_RUN_MS = 120_000;
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

type Device = ReturnType<typeof makeDevice> & { accountId: string };
type Rig = { a: Instance; port: number; hostId: string; alpha: string; alphaPath: string; b: Device; c: Device };

let live: Instance[] = [];
let sessions: RemoteSession[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of sessions) s.close();
  sessions = [];
  for (const inst of live) {
    // The app's guard shuts down the simulator it booted when it quits; then the set is emptied.
    const set = join(inst.dataDir, "simulators");
    await inst.cleanup().catch(() => undefined);
    if (existsSync(set)) {
      for (const step of ["shutdown", "delete"]) spawnSync("/usr/bin/xcrun", ["simctl", "--set", set, step, "all"], { stdio: "ignore", timeout: 120_000 });
    }
  }
  await disposeInstances(live);
  live = [];
  await browser?.close();
  browser = undefined;
  await issuer?.close();
  issuer = undefined;
});
test.afterAll(() => writeReport());

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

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
  await inst.page.keyboard.press("Escape");
};

const localValue = async <T>(page: Page, tag: string, payload: unknown, label = tag): Promise<T> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${label} failed on A: ${exit.tag}`);
  return exit.value as T;
};

type WorkspaceView = { projects: { project: { id: string; name: string; path: string } }[] };

const rig = async (): Promise<Rig> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      AFTERMATH_TEST_SCRIPTED_AGENT: INSTALL_FIXTURES_DIR,
    },
  });
  live.push(a);
  await signInOwner(a);
  await localValue(a.page, "SetRemoteAccess", { on: true });
  const hosts = (await streamValues(a.page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => (x as { on: boolean }).on), ms: UI_MS })) as { on: boolean; hostId: string | null; port: number | null }[];
  const host = [...hosts].reverse().find((h) => h.on)!;
  const workspace = (await streamValues(a.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView;
  const alpha = workspace.projects[0]!.project;
  const dbFile = join(a.dataDir, DB_FILE);
  const bKeys = makeDevice();
  const cKeys = makeDevice();
  const b: Device = { ...bKeys, ...seedPairedDevice(dbFile, bKeys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" }) };
  const c: Device = { ...cKeys, ...seedPairedDevice(dbFile, cKeys, { name: PERSON_NAME, kind: "person" }) };
  await localValue(a.page, "SetGrants", { accountId: c.accountId, projectIds: [alpha.id] });
  return { a, port: host.port!, hostId: host.hostId!, alpha: alpha.id, alphaPath: alpha.path, b, c };
};

const connect = async (r: Rig, d: Device): Promise<RemoteSession> => {
  const s = await remoteSession({ port: r.port, hostId: r.hostId, device: d });
  sessions.push(s);
  return s;
};

const ok = <T>(exit: RemoteExit, label: string): T => {
  if (!exit.ok) throw new Error(`${label}: ${exit.tag} ${JSON.stringify(exit.error)}`);
  return exit.value as T;
};
const refusedWith = (exit: RemoteExit, tag: string, label: string): void => {
  expect(exit.ok, `${label}: must be refused`).toBe(false);
  if (!exit.ok) expect(exit.tag, `${label}: tag`).toBe(tag);
};

const threadRow = (r: Rig, threadId: string): { sandbox: string; permissionMode: string } => {
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare("SELECT sandbox, permission_mode AS permissionMode FROM threads WHERE id = ?").get(threadId) as { sandbox: string; permissionMode: string };
  } finally {
    db.close();
  }
};

/** The `turn_tools` probe's output of a turn (the scripted agent's list of this turn's tool servers). */
const toolsOf = (r: Rig, threadId: string, turnId: string): string => {
  const events = storedEvents(r.a.dataDir, threadId).filter((e) => e.turnId === turnId);
  const call = events.find((e) => e.type === "tool-call" && e.body.name === "turn_tools");
  const result = events.find((e) => e.type === "tool-result" && call !== undefined && e.body.toolCallId === call.body.toolCallId);
  return String(result?.body.output ?? "");
};

const newThread = (r: Rig, title: string): Promise<{ id: string }> =>
  localValue<{ id: string }>(r.a.page, "CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "auto", title });

// ---------------------------------------------------------------- tests

test("owner-only-settings", async () => {
  const t = "owner-only-settings";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const thread = await newThread(r, "Owner-only settings");
  // C (Ayşe): never off, never a mode that skips asking; on and ask are hers to set.
  await localValue(r.a.page, "SetPermissionMode", { threadId: thread.id, mode: "ask" });
  refusedWith(await c.call("SetThreadSandbox", { threadId: thread.id, sandbox: "off" }), "OwnerOnlySetting", "C: sandbox off");
  refusedWith(await c.call("SetPermissionMode", { threadId: thread.id, mode: "auto" }), "OwnerOnlySetting", "C: auto mode");
  expect(threadRow(r, thread.id), "nothing changed").toEqual({ sandbox: "on", permissionMode: "ask" });
  ok(await c.call("SetThreadSandbox", { threadId: thread.id, sandbox: "on" }), "C: sandbox on");
  ok(await c.call("SetPermissionMode", { threadId: thread.id, mode: "ask" }), "C: ask mode");
  // B (the owner's own Mac) may.
  ok(await b.call("SetThreadSandbox", { threadId: thread.id, sandbox: "off" }), "B: sandbox off");
  ok(await b.call("SetPermissionMode", { threadId: thread.id, mode: "auto" }), "B: auto mode");
  expect(threadRow(r, thread.id)).toEqual({ sandbox: "off", permissionMode: "auto" });
  evidence(t, { c: { sandboxOff: "OwnerOnlySetting", auto: "OwnerOnlySetting", sandboxOn: "ok", ask: "ok" }, b: { sandboxOff: "ok", auto: "ok" } });
});

test("owner-only-device", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-device";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const thread = await newThread(r, "Device chat");
  // The owner opens a simulator in this chat (A's own set).
  const options = await localValue<{ defaultChoice: { runtime: string; deviceType: string } | null }>(r.a.page, "ListSimulatorOptions", {});
  const sim = await localValue<{ udid: string }>(r.a.page, "CreateSimulator", { ...options.defaultChoice!, name: "aftermath-e2e-owner-only" });
  const openExit = await Promise.race([
    rawRpc(r.a.page, "OpenDevice", { platform: "ios", id: sim.udid, chatKey: thread.id }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("OpenDevice timed out")), OPEN_IOS_MS)),
  ]);
  if (!openExit.ok) throw new Error(`OpenDevice failed: ${openExit.tag}`);
  const session = (openExit.value as { deviceSessionId: string }).deviceSessionId;

  // 1. The owner's turn has the device tools; C's turn in the same chat has none.
  const ownerTurn = await sendRpc(r.a.page, thread.id, "tools");
  await waitTurnEnd(r.a.dataDir, thread.id, ownerTurn, TURN_MS);
  expect(toolsOf(r, thread.id, ownerTurn), "the owner's turn has aftermath-device").toContain(`${DEVICE_SERVER}:`);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "tools" }), "C SendMessage").turnId;
  await waitTurnEnd(r.a.dataDir, thread.id, personTurn, TURN_MS);
  const personTools = toolsOf(r, thread.id, personTurn);
  expect(personTools, "C's turn is not offered aftermath-device").not.toContain(`${DEVICE_SERVER}:`);

  // 2. An owner's install in a sandboxed chat asks; C cannot answer it, B (the owner's Mac) can.
  const build = join(r.alphaPath, "build", "AftermathFlip.app");
  mkdirSync(dirname(build), { recursive: true });
  cpSync(buildFlipApp(), build, { recursive: true });
  const installTurn = await sendRpc(r.a.page, thread.id, `install ${build}`);
  let request: { requestId: string; reason: string } | undefined;
  await expect
    .poll(
      () => {
        const e = storedEvents(r.a.dataDir, thread.id).find((x) => x.turnId === installTurn && x.type === "approval-request");
        request = e === undefined ? undefined : { requestId: String(e.body.requestId), reason: String(e.body.reason) };
        return request !== undefined;
      },
      { timeout: TURN_MS },
    )
    .toBe(true);
  expect(request!.reason).toBe("device-install");
  refusedWith(await c.call("RespondToApproval", { threadId: thread.id, requestId: request!.requestId, decision: "approve" }), "ApprovalOwnerOnly", "C: answer an install");
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: request!.requestId, decision: "approve" }), "B: answer an install");
  await waitTurnEnd(r.a.dataDir, thread.id, installTurn, TURN_MS);
  const installed = storedEvents(r.a.dataDir, thread.id).find((e) => e.turnId === installTurn && e.type === "tool-result");
  expect(installed?.body.isError, String(installed?.body.output)).toBe(false);
  const set = join(r.a.dataDir, "simulators");
  expect(spawnSync("/usr/bin/xcrun", ["simctl", "--set", set, "get_app_container", sim.udid, FLIP_BUNDLE], { stdio: "ignore" }).status, "installed after B's approval").toBe(0);

  // 3. A card run C starts gets no device tools, even with the device open on the card's thread.
  const card = await rpcCard(r.a.page, r.alpha, "tools");
  await rpcMove(r.a.page, card.id, "in_progress");
  const cardThread = await (async () => {
    let id: string | null = null;
    await expect
      .poll(
        async () => {
          id = (await localValue<{ card: { threadId: string | null; column: string } }>(r.a.page, "GetCard", { cardId: card.id })).card.threadId;
          return id !== null && storedEvents(r.a.dataDir, id).some((e) => e.type === "turn-completed");
        },
        { timeout: CARD_RUN_MS },
      )
      .toBe(true);
    return id!;
  })();
  const ownerCardTurns = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  await expect.poll(async () => (await localValue<{ card: { column: string } }>(r.a.page, "GetCard", { cardId: card.id })).card.column, { timeout: CARD_RUN_MS }).not.toBe("in_progress");
  await localValue(r.a.page, "TakeOverDevice", { deviceSessionId: session, chatKey: cardThread });
  ok(await c.call("MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 }), "C: move the card into In progress");
  let cTurn = "";
  await expect
    .poll(
      () => {
        const ended = storedEvents(r.a.dataDir, cardThread).find((e) => !ownerCardTurns.has(e.turnId) && e.type === "turn-completed");
        cTurn = ended?.turnId ?? "";
        return cTurn !== "";
      },
      { timeout: CARD_RUN_MS },
    )
    .toBe(true);
  const cardTools = toolsOf(r, cardThread, cTurn);
  expect(cardTools, "the card run C started has a tool list").not.toBe("");
  expect(cardTools, "the card run C started is not offered aftermath-device").not.toContain(`${DEVICE_SERVER}:`);
  expect(cardTools).not.toContain(INSTALL_TOOL);
  evidence(t, {
    ownerTurnTools: toolsOf(r, thread.id, ownerTurn).includes(`${DEVICE_SERVER}:`),
    personTurnTools: personTools.includes(`${DEVICE_SERVER}:`),
    installApproval: { c: "ApprovalOwnerOnly", b: "approved", installed: true },
    cardRunByC: { deviceTools: cardTools.includes(`${DEVICE_SERVER}:`) },
  });
});
