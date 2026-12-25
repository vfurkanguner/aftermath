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
// Fix round 4 (written before the code; how each can fail):
// - R3-1: an install on an UNSANDBOXED ask-mode thread asks with reason `ask-mode`, so the
//   owner-only flag (keyed on the reason) is off and C answers it; C's "always" on an owner's ask
//   is remembered, and the owner's next call runs unasked.
// - R3-2: C's `UpdateCard { permissionMode: auto }` flips an owner's card; C's CreateThread /
//   CreateCard start in `auto` (the default); a card C's turn makes through the board tools copies
//   the owner's thread's `auto`; C's card's thread inherits the card's `auto`. Ruling taken: a
//   non-owner's create is made in `ask` (not refused); an update to `auto` is refused.
// - R3-3: on the REAL CLI, an allow rule in the account's settings.json skips `canUseTool`, so a
//   non-owner's Write runs unasked (`forceAsk` only lived in the gate).
// - R2-2 proofs: the sandbox the gate uses is read live (turned off mid-turn, the turn's second
//   install skips its ask); a non-owner's turn on an `auto` thread runs a write unasked; a
//   non-owner's turn on an `off` thread runs Bash unsandboxed.
// - The card check passes vacuously when `TakeOverDevice` did not move the device: the owner's
//   own run on that card thread must get the tools.
// - Redaction: a host path after `:` (`file:///…`) reaches the agent.
//
// Rig: as phase-14-access (A signed in as the owner, remote access on; B the owner's paired Mac,
// C Ayşe's, granted the fixture project only; B and C call A's LAN `/rpc` with their device keys).
// A runs the scripted agent with Task 5b's install fixtures (`tools`, `install`, `install2`,
// `write`, `createcard`, `Continue`), except the `owner-only-cli-*` tests, where A runs the REAL
// bundled `claude` against the fake Messages API on a scratch account (phase-12-install-cli's
// isolation: `assertSafeToSpawn` before every turn). A's simulator is made in A's own set and shut
// down and deleted at the end.
//
// Evidence holds tags, reasons and tool lists only.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { BUNDLE_ID as FLIP_BUNDLE, buildFlipApp } from "./fixtures/phase-12/flip-app-ios/build.mjs";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, rpcCard, rpcMove, streamValues } from "./helpers/board";
import { startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { writeSharedMcp } from "./helpers/mcp-share";
import { rawRpc } from "./helpers/observe";
import { avdName, createAvdFixtures, destroyAvdFixtures, DeviceRpc, procsWith, simState } from "./helpers/phase12-app";
import { avdEnv } from "./helpers/avd-fixtures.mjs";
import { openThreadPanel } from "./helpers/phase10";
import { openRemoteWindow, pair, signInAccount } from "./helpers/phase14-pairing";
import { redactHostPaths } from "../packages/server/src/device/redact";
import { assertNoManagedSettings, assertSafeToSpawn, createProbeAccount, DUMMY_API_KEY, isolationEnv, type ProbeAccount } from "./helpers/phase12-packaged";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { FAKE_CLAUDE_AUTH, makeOutsideDir, openSettings, removeDir, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { makeDevice, seedPairedDevice } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { evidence, record, writeReport } = p14;

// Serial for now: owner-only, on real simulators and emulators in the device lane (one worker, so
// parallel would save no time). Not yet audited for test independence, so the order stays.
test.describe.configure({ mode: "serial" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

const DB_FILE = "aftermath.db";
const PERSON_NAME = "Ayşe";
const INSTALL_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-install");
const DEVICE_SERVER = "aftermath-device";
const INSTALL_TOOL = `mcp__${DEVICE_SERVER}__device_install_app`;
const BOARD_CREATE_TOOL = "mcp__aftermath-board__board_create_card";
/** A fresh simulator's first boot (55 s idle here; the server allows 240 s). */
const OPEN_IOS_MS = 300_000;
const TURN_MS = 120_000;
const TEST_MS = 900_000;
/** A card run starts after its undo window. */
const CARD_RUN_MS = 120_000;
const POLL_MS = 200;
/** `e2e/fixtures/mcp/stub-server.mjs`: a stdio MCP stub whose one tool is named by argv[2]. */
const MCP_STUB_SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/mcp/stub-server.mjs");
const stubServer = (tool: string) => ({ type: "stdio", command: process.execPath, args: [MCP_STUB_SERVER, tool] });
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const TERMINALS = ["turn-completed", "turn-failed", "turn-interrupted"];
/** The CLI tier's ready line (the real CLI only ever talks to the stand-in). */
const TEST_API_LOG = "sdk (test api)";
const CONNECTED_MS = 30_000;
const NOT_PERMITTED = /operation not permitted/i;
/** Host-path spellings a tool error must never carry (round 4: also after a `:`, as in `file:///`). */
const HOST_PATH_MARKS = ["/Users/", "/private/", "/var/folders/", "/Volumes/"];

type Device = ReturnType<typeof makeDevice> & { accountId: string };
type Rig = { a: Instance; port: number; hostId: string; alpha: string; alphaPath: string; b: Device; c: Device };
type Ask = { requestId: string; reason: string; allowAlways: boolean; toolName?: string };

let live: Instance[] = [];
let sessions: RemoteSession[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let api: FakeAnthropic | undefined;
const scratch: string[] = [];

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
  await api?.close();
  api = undefined;
  for (const dir of scratch.splice(0)) removeDir(dir);
});
test.afterAll(() => writeReport());

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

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
  await inst.page.keyboard.press("Escape");
};

const localValue = async <T>(page: Page, tag: string, payload: unknown, label = tag): Promise<T> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${label} failed on A: ${exit.tag}`);
  return exit.value as T;
};

type WorkspaceView = { projects: { project: { id: string; name: string; path: string } }[] };

/** `env` adds to A's switches (the CLI tests turn the scripted agent off with an empty value). */
const rig = async (env: Record<string, string> = {}): Promise<Rig> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_AUTH_URL: issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      AFTERMATH_TEST_SCRIPTED_AGENT: INSTALL_FIXTURES_DIR,
      ...env,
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
/** Round 4: soft, so one red run against the pre-fix code shows every round-4 failure, not the first. */
const softRefusedWith = (exit: RemoteExit, tag: string, label: string): void => {
  expect.soft(exit.ok ? "accepted" : exit.tag, `${label}: must be refused`).toBe(tag);
};

const readDb = <T>(r: Rig, query: string, ...params: string[]): T => {
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(query).get(...params) as T;
  } finally {
    db.close();
  }
};

const threadRow = (r: Rig, threadId: string): { sandbox: string; permissionMode: string } =>
  readDb(r, "SELECT sandbox, permission_mode AS permissionMode FROM threads WHERE id = ?", threadId);
/** AFT-651: a thread's agent, model and account. */
const agentRow = (r: Rig, threadId: string): { agent: string; model: string; accountId: string } =>
  readDb(r, "SELECT agent, model, account_id AS accountId FROM threads WHERE id = ?", threadId);
const alwaysAllowed = (r: Rig, threadId: string): string[] =>
  JSON.parse(readDb<{ tools: string }>(r, "SELECT always_allowed_tools AS tools FROM threads WHERE id = ?", threadId).tools) as string[];
const cardMode = (r: Rig, cardId: string): string =>
  readDb<{ mode: string }>(r, "SELECT permission_mode AS mode FROM cards WHERE id = ?", cardId).mode;
const cardByTitle = (r: Rig, title: string): { id: string; permissionMode: string } | undefined =>
  readDb(r, "SELECT id, permission_mode AS permissionMode FROM cards WHERE title = ?", title);

/** The `turn_tools` probe's output of a turn (the scripted agent's list of this turn's tool servers). */
const toolsOf = (r: Rig, threadId: string, turnId: string): string => {
  const events = storedEvents(r.a.dataDir, threadId).filter((e) => e.turnId === turnId);
  const call = events.find((e) => e.type === "tool-call" && e.body.name === "turn_tools");
  const result = events.find((e) => e.type === "tool-result" && call !== undefined && e.body.toolCallId === call.body.toolCallId);
  return String(result?.body.output ?? "");
};

const asksOf = (r: Rig, threadId: string, turnId: string): Ask[] =>
  storedEvents(r.a.dataDir, threadId)
    .filter((e) => e.turnId === turnId && e.type === "approval-request")
    .map((e) => ({ requestId: String(e.body.requestId), reason: String(e.body.reason), allowAlways: e.body.allowAlways === true, toolName: String(e.body.toolName) }));
const turnEnded = (r: Rig, threadId: string, turnId: string): boolean =>
  storedEvents(r.a.dataDir, threadId).some((e) => e.turnId === turnId && TERMINALS.includes(e.type));
const resolutionOf = (r: Rig, threadId: string, requestId: string): string | undefined => {
  const e = storedEvents(r.a.dataDir, threadId).find((x) => x.type === "approval-resolved" && x.body.requestId === requestId);
  return e === undefined ? undefined : String(e.body.decision);
};

/** The turn's `n`-th approval request (1-based), or undefined when the turn ended without one. */
const nthAsk = async (r: Rig, threadId: string, turnId: string, n = 1, ms = TURN_MS): Promise<Ask | undefined> => {
  await expect.poll(() => asksOf(r, threadId, turnId).length >= n || turnEnded(r, threadId, turnId), { timeout: ms, intervals: [POLL_MS] }).toBe(true);
  return asksOf(r, threadId, turnId)[n - 1];
};

/** Answers every ask of the turn from A (this Mac), or from `by` (a remote session), until the turn ends; the reasons asked. */
const answerAll = async (r: Rig, threadId: string, turnId: string, decision: "approve" | "deny", ms = TURN_MS, by?: RemoteSession): Promise<string[]> => {
  const answered = new Set<string>();
  const reasons: string[] = [];
  const answers: string[] = [];
  const deadline = Date.now() + ms;
  for (;;) {
    for (const ask of asksOf(r, threadId, turnId)) {
      if (answered.has(ask.requestId)) continue;
      answered.add(ask.requestId);
      reasons.push(ask.reason);
      // A request cancelled meanwhile answers ApprovalNotPending: nothing to do.
      if (resolutionOf(r, threadId, ask.requestId) === undefined) {
        const payload = { threadId, requestId: ask.requestId, decision };
        const exit = await (by === undefined ? rawRpc(r.a.page, "RespondToApproval", payload) : by.call("RespondToApproval", payload));
        answers.push(exit.ok ? "ok" : exit.tag);
      }
    }
    if (turnEnded(r, threadId, turnId)) return reasons;
    if (Date.now() > deadline) {
      const kinds = storedEvents(r.a.dataDir, threadId).filter((e) => e.turnId === turnId).map((e) => (e.type === "tool-call" ? `call:${String(e.body.name)}` : e.type === "tool-result" ? `result:${String(e.body.output ?? "").slice(0, 120)}` : e.type));
      throw new Error(`turn ${turnId} did not end; asks ${JSON.stringify(reasons)}, answers ${JSON.stringify(answers)}, events ${JSON.stringify(kinds)}`);
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
};

const resultOf = (r: Rig, threadId: string, turnId: string, nth = 1): { isError: boolean; output: string } | undefined => {
  const e = storedEvents(r.a.dataDir, threadId).filter((x) => x.turnId === turnId && x.type === "tool-result")[nth - 1];
  return e === undefined ? undefined : { isError: e.body.isError === true, output: String(e.body.output ?? "") };
};

/** The owner's, shared with everyone on the project: a thread starts private. */
const newThread = async (r: Rig, title: string): Promise<{ id: string }> => {
  const thread = await localValue<{ id: string }>(r.a.page, "CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "auto", title });
  await localValue(r.a.page, "SetThreadShared", { threadId: thread.id, shared: true });
  return thread;
};

const cardThreadOf = async (r: Rig, cardId: string): Promise<string> => {
  let id: string | null = null;
  await expect
    .poll(
      async () => {
        id = (await localValue<{ card: { threadId: string | null } }>(r.a.page, "GetCard", { cardId })).card.threadId;
        return id !== null;
      },
      { timeout: CARD_RUN_MS },
    )
    .toBe(true);
  return id!;
};

// ---------------------------------------------------------------- tests

test("owner-only-settings", async () => {
  test.setTimeout(TEST_MS);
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

  // AFT-651: C may change the chat's model (same agent), never its agent or account (whose
  // credentials it runs on); B may.
  refusedWith(await c.call("SetThreadAgent", { threadId: thread.id, agent: "codex", model: "default" }), "OwnerOnlySetting", "C: switch to Codex");
  refusedWith(
    await c.call("SetThreadAgent", { threadId: thread.id, agent: "claude", model: "haiku", accountId: "codex-default" }),
    "OwnerOnlySetting",
    "C: another account",
  );
  ok(await c.call("SetThreadAgent", { threadId: thread.id, agent: "claude", model: "sonnet" }), "C: another Claude model");
  // B's switch on a chat of its own: `thread` stays on Claude for the turns below.
  const bSwitch = await newThread(r, "B switches agent");
  ok(await b.call("SetThreadAgent", { threadId: bSwitch.id, agent: "codex", model: "default" }), "B: switch to Codex");
  expect(agentRow(r, bSwitch.id), "B's switch took").toEqual({ agent: "codex", model: "default", accountId: "codex-default" });
  expect(agentRow(r, thread.id), "C's refusals left the agent and account; her model change took").toMatchObject({ agent: "claude", model: "sonnet" });
  expect(agentRow(r, thread.id).accountId, "C never moved the chat to Codex's account").not.toBe("codex-default");

  // R3-2 (fix round 4). UpdateCard: C moves a card toward asking only; B may set auto.
  const ownerCard = await rpcCard(r.a.page, r.alpha, "owner card", { permissionMode: "ask" });
  softRefusedWith(await c.call("UpdateCard", { cardId: ownerCard.id, permissionMode: "auto" }), "OwnerOnlySetting", "C: card auto");
  expect.soft(cardMode(r, ownerCard.id), "C's card update changed nothing").toBe("ask");
  ok(await c.call("UpdateCard", { cardId: ownerCard.id, permissionMode: "ask" }), "C: card ask");
  ok(await c.call("UpdateCard", { cardId: ownerCard.id, title: "owner card renamed" }), "C: card title (no mode)");
  ok(await b.call("UpdateCard", { cardId: ownerCard.id, permissionMode: "auto" }), "B: card auto");
  expect(cardMode(r, ownerCard.id)).toBe("auto");
  // CreateThread / CreateCard from C are made asking (auto asked for, or the default); B's are not.
  const cThread = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "auto", title: "C's chat" }), "C CreateThread");
  expect.soft(threadRow(r, cThread.id).permissionMode, "C's chat starts asking").toBe("ask");
  const bThread = ok<{ id: string }>(await b.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "auto", title: "B's chat" }), "B CreateThread");
  expect(threadRow(r, bThread.id).permissionMode).toBe("auto");
  const cCard = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: "tools" }), "C CreateCard (default mode)");
  expect.soft(cardMode(r, cCard.id), "C's card (default mode) starts asking").toBe("ask");
  const cCardAuto = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "backlog", title: "C asks for auto", permissionMode: "auto" }), "C CreateCard auto");
  expect.soft(cardMode(r, cCardAuto.id), "C's card (auto asked for) starts asking").toBe("ask");
  const bCard = ok<{ id: string }>(await b.call("CreateCard", { projectId: r.alpha, column: "backlog", title: "B's card" }), "B CreateCard");
  expect(cardMode(r, bCard.id)).toBe("auto");
  // Board tools on C's turn, on the owner's auto thread: the card the turn makes asks too.
  const childTitle = `childcard-${randomBytes(3).toString("hex")}`;
  const cTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: `createcard ${childTitle}` }), "C SendMessage createcard").turnId;
  const boardAsks = await answerAll(r, thread.id, cTurn, "approve");
  expect(boardAsks, "C's board tool call asked (forceAsk)").toEqual(["ask-mode"]);
  const child = cardByTitle(r, childTitle);
  expect(child, "C's turn made the card").toBeDefined();
  expect.soft(child!.permissionMode, "the card C's turn made starts asking, not the thread's auto").toBe("ask");
  // The card-to-thread carry-over: C's card's thread (made when the owner starts it) asks.
  await rpcMove(r.a.page, cCard.id, "in_progress");
  const cCardThread = await cardThreadOf(r, cCard.id);
  expect.soft(threadRow(r, cCardThread).permissionMode, "C's card's thread asks").toBe("ask");
  evidence(t, {
    c: { sandboxOff: "OwnerOnlySetting", auto: "OwnerOnlySetting", sandboxOn: "ok", ask: "ok", cardAuto: "OwnerOnlySetting", cardAsk: "ok" },
    b: { sandboxOff: "ok", auto: "ok", cardAuto: "ok" },
    createdByC: { thread: "ask", cardDefault: "ask", cardAuto: "ask", boardToolCard: child!.permissionMode, cardThread: threadRow(r, cCardThread).permissionMode },
    createdByB: { thread: "auto", card: "auto" },
    ruling: "a non-owner's create (auto or default) is made in ask; an update to auto is refused",
  });
});

/** The main scripted fixtures (`hang`, `echo`): the queue test needs a turn that keeps running. */
const AGENT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
/** A thread's queue as the host stores it, oldest first: text and who queued it. */
const queueRows = (r: Rig, threadId: string): { id: string; text: string; accountId: string | null }[] => {
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, text, actor FROM queued_messages WHERE thread_id = ? ORDER BY position").all(threadId) as {
      id: string;
      text: string;
      actor: string | null;
    }[];
    return rows.map((q) => ({ id: q.id, text: q.text, accountId: q.actor === null ? null : (JSON.parse(q.actor) as { accountId: string }).accountId }));
  } finally {
    db.close();
  }
};
const queuePaused = (r: Rig, threadId: string): string | undefined =>
  readDb<{ reason: string } | undefined>(r, "SELECT reason FROM queue_pauses WHERE thread_id = ?", threadId)?.reason;
/** The thread's user messages, oldest first: text and the account they were sent as (null: this Mac). */
const sentAs = (r: Rig, threadId: string): { text: string; accountId: string | null }[] => {
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT body, actor FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq")
      .all(threadId) as { body: string; actor: string | null }[];
    return rows.map((m) => ({
      text: String((JSON.parse(m.body) as { text: unknown }).text),
      accountId: m.actor === null ? null : (JSON.parse(m.actor) as { accountId: string }).accountId,
    }));
  } finally {
    db.close();
  }
};

/*
 * The chat queue (review round 1, item 1): a queued message's turn runs as whoever queued it, so a
 * non-owner (C) may edit, remove or send now only what they queued; the owner's (A here, B its
 * remote Mac) stays out of their reach. Refused as `OwnerOnlySetting`, nothing changed.
 */
test("owner-only-queue", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-queue";
  const r = await rig({ AFTERMATH_TEST_SCRIPTED_AGENT: AGENT_FIXTURES_DIR });
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const thread = await newThread(r, "Owner-only queue");
  await localValue(r.a.page, "SendMessage", { threadId: thread.id, text: "hang" });
  const owners = await localValue<{ id: string }>(r.a.page, "QueueMessage", { threadId: thread.id, text: "echo owner's" });
  const hers = ok<{ id: string }>(await c.call("QueueMessage", { threadId: thread.id, text: "echo hers" }), "C: queue");
  const hersToo = ok<{ id: string }>(await c.call("QueueMessage", { threadId: thread.id, text: "echo hers too" }), "C: queue again");
  expect(queueRows(r, thread.id).map((q) => q.text)).toEqual(["echo owner's", "echo hers", "echo hers too"]);
  expect(queueRows(r, thread.id)[1]!.accountId).toBe(r.c.accountId);

  // C never takes or removes the owner's message.
  refusedWith(await c.call("TakeQueuedMessage", { threadId: thread.id, id: owners.id }), "OwnerOnlySetting", "C: take owner's");
  refusedWith(await c.call("RemoveQueuedMessage", { threadId: thread.id, id: owners.id }), "OwnerOnlySetting", "C: remove owner's");
  expect(queueRows(r, thread.id).map((q) => q.text), "nothing taken").toEqual(["echo owner's", "echo hers", "echo hers too"]);

  // Stopped: the queue pauses, its first message the owner's. C cannot release it.
  await localValue(r.a.page, "InterruptTurn", { threadId: thread.id });
  await expect.poll(() => queuePaused(r, thread.id), { timeout: UI_MS }).toBe("interrupted");
  refusedWith(await c.call("SendQueuedNow", { threadId: thread.id }), "OwnerOnlySetting", "C: send owner's now");
  await new Promise((done) => setTimeout(done, 1_000));
  expect(queuePaused(r, thread.id), "still paused").toBe("interrupted");
  expect(sentAs(r, thread.id).map((m) => m.text), "nothing sent").toEqual(["hang"]);

  // Her own: take and remove are hers.
  const taken = ok<{ text: string }>(await c.call("TakeQueuedMessage", { threadId: thread.id, id: hers.id }), "C: take hers");
  expect(taken.text).toBe("echo hers");
  ok(await c.call("RemoveQueuedMessage", { threadId: thread.id, id: hersToo.id }), "C: remove hers");
  expect(queueRows(r, thread.id).map((q) => q.text)).toEqual(["echo owner's"]);

  // The owner's remote Mac may send it now; it goes as the owner's (this Mac's), never as C's.
  ok(await b.call("SendQueuedNow", { threadId: thread.id }), "B: send now");
  await expect.poll(() => sentAs(r, thread.id).length, { timeout: TURN_MS }).toBe(2);
  expect(sentAs(r, thread.id)[1]).toEqual({ text: "echo owner's", accountId: null });
  expect(queueRows(r, thread.id)).toEqual([]);
  evidence(t, { refused: ["TakeQueuedMessage", "RemoveQueuedMessage", "SendQueuedNow"], sent: sentAs(r, thread.id) });
});

test("owner-only-device", async () => {
  test.setTimeout(TEST_MS * 2);
  const t = "owner-only-device";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const thread = await newThread(r, "Device chat");
  // The owner opens a simulator in this chat (A's own set).
  // A's own socket with per-call timeouts (a boot takes up to minutes).
  const local = await DeviceRpc.open(r.a.page);
  const options = await local.ok<{ defaultChoice: { runtime: string; deviceType: string } | null }>("ListSimulatorOptions", {}, 60_000);
  const sim = await local.ok<{ udid: string }>("CreateSimulator", { ...options.defaultChoice!, name: "aftermath-e2e-owner-only" }, 120_000);
  const session = (await local.ok<{ deviceSessionId: string }>("OpenDevice", { platform: "ios", id: sim.udid, chatKey: thread.id }, OPEN_IOS_MS)).deviceSessionId;
  local.close();
  const set = join(r.a.dataDir, "simulators");
  const isInstalled = (bundle: string) => spawnSync("/usr/bin/xcrun", ["simctl", "--set", set, "get_app_container", sim.udid, bundle], { stdio: "ignore" }).status === 0;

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
  const request = await nthAsk(r, thread.id, installTurn);
  expect(request, "the sandboxed install asked").toBeDefined();
  expect(request!.reason).toBe("device-install");
  refusedWith(await c.call("RespondToApproval", { threadId: thread.id, requestId: request!.requestId, decision: "approve" }), "ApprovalOwnerOnly", "C: answer an install");
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: request!.requestId, decision: "approve" }), "B: answer an install");
  await waitTurnEnd(r.a.dataDir, thread.id, installTurn, TURN_MS);
  const installed = resultOf(r, thread.id, installTurn);
  expect(installed?.isError, installed?.output).toBe(false);
  expect(isInstalled(FLIP_BUNDLE), "installed after B's approval").toBe(true);

  // 3. R2-2 (round 4 proof): the sandbox the gate decides by is fixed when the turn starts. The
  // owner turns the sandbox off while the turn's first install waits; its second install still asks.
  const fixedTurn = await sendRpc(r.a.page, thread.id, `install2 ${build}`);
  const firstOfTwo = await nthAsk(r, thread.id, fixedTurn, 1);
  expect(firstOfTwo?.reason).toBe("device-install");
  await localValue(r.a.page, "SetThreadSandbox", { threadId: thread.id, sandbox: "off" });
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: firstOfTwo!.requestId, decision: "approve" }), "B: first of two");
  const secondOfTwo = await nthAsk(r, thread.id, fixedTurn, 2);
  expect(secondOfTwo, "the turn's second install asked again: the turn started sandboxed").toBeDefined();
  expect(secondOfTwo!.reason).toBe("device-install");
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: secondOfTwo!.requestId, decision: "approve" }), "B: second of two");
  await waitTurnEnd(r.a.dataDir, thread.id, fixedTurn, TURN_MS);
  expect(threadRow(r, thread.id)).toEqual({ sandbox: "off", permissionMode: "auto" });

  // 4. R3-1: on the UNSANDBOXED thread in ask mode an install asks with reason `ask-mode`, and is
  // still the owner's to answer (C's approve and approve-always are both refused).
  await localValue(r.a.page, "SetPermissionMode", { threadId: thread.id, mode: "ask" });
  const askModeInstall = await sendRpc(r.a.page, thread.id, `install ${build}`);
  const askModeRequest = await nthAsk(r, thread.id, askModeInstall);
  expect(askModeRequest?.reason, "an unsandboxed ask-mode install asks").toBe("ask-mode");
  const pending = (requestId: string) => resolutionOf(r, thread.id, requestId) === undefined;
  softRefusedWith(await c.call("RespondToApproval", { threadId: thread.id, requestId: askModeRequest!.requestId, decision: "approve" }), "ApprovalOwnerOnly", "C: approve an unsandboxed install");
  if (pending(askModeRequest!.requestId)) {
    softRefusedWith(await c.call("RespondToApproval", { threadId: thread.id, requestId: askModeRequest!.requestId, decision: "approve-always" }), "ApprovalOwnerOnly", "C: approve-always an unsandboxed install");
  }
  expect.soft(alwaysAllowed(r, thread.id), "C's answers remembered nothing").not.toContain(INSTALL_TOOL);
  if (pending(askModeRequest!.requestId)) {
    ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: askModeRequest!.requestId, decision: "approve" }), "B: approve an unsandboxed install");
  }
  await waitTurnEnd(r.a.dataDir, thread.id, askModeInstall, TURN_MS);
  expect(resultOf(r, thread.id, askModeInstall)?.isError).toBe(false);

  // 5. R3-1, then final-wave I1 (owner ruling 2026-12-02): an owner's turn's ask is the owner's
  // alone, so C's "always" is refused outright and remembers nothing; the owner answers once and
  // the owner's next call asks again.
  const writeOnce = await sendRpc(r.a.page, thread.id, "write");
  const writeAsk = await nthAsk(r, thread.id, writeOnce);
  expect(writeAsk?.reason).toBe("ask-mode");
  expect(writeAsk?.allowAlways, "the owner's own ask offers always").toBe(true);
  refusedWith(await c.call("RespondToApproval", { threadId: thread.id, requestId: writeAsk!.requestId, decision: "approve-always" }), "ApprovalOwnerOnly", "C: approve-always an owner's write");
  await localValue(r.a.page, "RespondToApproval", { threadId: thread.id, requestId: writeAsk!.requestId, decision: "approve" });
  await waitTurnEnd(r.a.dataDir, thread.id, writeOnce, TURN_MS);
  expect.soft(resolutionOf(r, thread.id, writeAsk!.requestId), "the owner's single approval").toBe("approve");
  expect.soft(alwaysAllowed(r, thread.id), "C's always is not remembered").not.toContain("Write");
  const writeAgain = await sendRpc(r.a.page, thread.id, "write");
  const writeAgainAsk = await nthAsk(r, thread.id, writeAgain);
  expect.soft(writeAgainAsk, "the owner's next write asks again").toBeDefined();
  if (writeAgainAsk !== undefined) await localValue(r.a.page, "RespondToApproval", { threadId: thread.id, requestId: writeAgainAsk.requestId, decision: "deny" });
  await waitTurnEnd(r.a.dataDir, thread.id, writeAgain, TURN_MS);

  // 6. R2-2 (round 4 proof): on an `auto` thread the owner's write runs unasked, C's asks (never always).
  await localValue(r.a.page, "SetPermissionMode", { threadId: thread.id, mode: "auto" });
  const ownerAutoWrite = await sendRpc(r.a.page, thread.id, "write");
  await waitTurnEnd(r.a.dataDir, thread.id, ownerAutoWrite, TURN_MS);
  expect(asksOf(r, thread.id, ownerAutoWrite), "the owner's auto turn is not asked").toEqual([]);
  const personAutoWrite = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "write" }), "C SendMessage write").turnId;
  const personAsk = await nthAsk(r, thread.id, personAutoWrite);
  expect(personAsk, "C's write on an auto thread asks").toBeDefined();
  expect(personAsk!).toMatchObject({ reason: "ask-mode", allowAlways: false });
  await localValue(r.a.page, "RespondToApproval", { threadId: thread.id, requestId: personAsk!.requestId, decision: "deny" });
  await waitTurnEnd(r.a.dataDir, thread.id, personAutoWrite, TURN_MS);

  // 7. Redaction: a failed install's simulator error reaches the agent without a host path, a
  // `file:///…` URL's included. A build with no executable: simctl refuses it.
  const broken = join(r.alphaPath, "build", "Broken.app");
  cpSync(build, broken, { recursive: true });
  const plist = readFileSync(join(broken, "Info.plist"));
  const executable = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist.toString("utf8"))?.[1];
  if (executable !== undefined) rmSync(join(broken, executable), { force: true });
  const brokenTurn = await sendRpc(r.a.page, thread.id, `install ${broken}`);
  await waitTurnEnd(r.a.dataDir, thread.id, brokenTurn, TURN_MS);
  const brokenResult = resultOf(r, thread.id, brokenTurn);
  expect(brokenResult?.isError, `a build without its executable is refused: ${brokenResult?.output ?? ""}`).toBe(true);
  const leaked = HOST_PATH_MARKS.filter((mark) => brokenResult!.output.includes(mark));
  expect.soft(leaked, `no host path in the tool error: ${brokenResult!.output}`).toEqual([]);

  // 8. A card run C starts gets no device tools, even with the device open on the card's thread;
  // the owner's own run there does (so the takeover worked and C's case is not vacuous).
  const card = await rpcCard(r.a.page, r.alpha, "tools");
  await rpcMove(r.a.page, card.id, "in_progress");
  const cardThread = await cardThreadOf(r, card.id);
  await expect.poll(() => storedEvents(r.a.dataDir, cardThread).some((e) => e.type === "turn-completed"), { timeout: CARD_RUN_MS }).toBe(true);
  const columnOf = async () => (await localValue<{ card: { column: string } }>(r.a.page, "GetCard", { cardId: card.id })).card.column;
  await expect.poll(columnOf, { timeout: CARD_RUN_MS }).not.toBe("in_progress");
  await localValue(r.a.page, "TakeOverDevice", { deviceSessionId: session, chatKey: cardThread });
  const newCompletedTurn = async (seen: Set<string>): Promise<string> => {
    let turn = "";
    await expect
      .poll(
        () => {
          const ended = storedEvents(r.a.dataDir, cardThread).find((e) => !seen.has(e.turnId) && e.type === "turn-completed");
          turn = ended?.turnId ?? "";
          return turn !== "";
        },
        { timeout: CARD_RUN_MS },
      )
      .toBe(true);
    return turn;
  };
  const beforeC = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  ok(await c.call("MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 }), "C: move the card into In progress");
  const cTurn = await newCompletedTurn(beforeC);
  const cardTools = toolsOf(r, cardThread, cTurn);
  expect(cardTools, "the card run C started has a tool list").not.toBe("");
  expect(cardTools, "the card run C started is not offered aftermath-device").not.toContain(`${DEVICE_SERVER}:`);
  expect(cardTools).not.toContain(INSTALL_TOOL);
  await expect.poll(columnOf, { timeout: CARD_RUN_MS }).not.toBe("in_progress");
  const beforeOwner = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  await rpcMove(r.a.page, card.id, "in_progress");
  const ownerCardTurn = await newCompletedTurn(beforeOwner);
  const ownerCardTools = toolsOf(r, cardThread, ownerCardTurn);
  expect(ownerCardTools, "the owner's run on the card thread has aftermath-device (positive control)").toContain(`${DEVICE_SERVER}:`);
  // 9. Final-wave I6: a running device stays reachable to C, only through the attributed take-over
  // (a boot is never C's: owner-only-device-boot). The session is the owner's: C's open is in use;
  // C takes it over; C's open from that chat is then the same session, granted to C.
  const cOpen = await c.call("OpenDevice", { platform: "ios", id: sim.udid, chatKey: cardThread });
  expect(cOpen.ok ? "opened" : cOpen.tag, "C's open of the owner's running session").toBe("DeviceInUse");
  ok(await c.call("TakeOverDevice", { deviceSessionId: session, chatKey: cardThread }), "C: take over");
  const cReopen = ok<{ deviceSessionId: string }>(await c.call("OpenDevice", { platform: "ios", id: sim.udid, chatKey: cardThread }), "C: open after the take-over");
  expect(cReopen.deviceSessionId, "the same running session, nothing booted again").toBe(session);
  evidence(t, {
    cRunningDevice: { open: "DeviceInUse", takeOver: "ok", reopen: "same session" },
    ownerTurnTools: toolsOf(r, thread.id, ownerTurn).includes(`${DEVICE_SERVER}:`),
    personTurnTools: personTools.includes(`${DEVICE_SERVER}:`),
    installApproval: { c: "ApprovalOwnerOnly", b: "approved", installed: true },
    sandboxFixedAtTurnStart: { first: firstOfTwo!.reason, second: secondOfTwo!.reason },
    unsandboxedAskModeInstall: { reason: askModeRequest!.reason, cApprove: "ApprovalOwnerOnly", cApproveAlways: "ApprovalOwnerOnly", b: "approved" },
    nonOwnerAlways: { c: "ApprovalOwnerOnly", recorded: resolutionOf(r, thread.id, writeAsk!.requestId), remembered: alwaysAllowed(r, thread.id).includes("Write"), ownerAskedAgain: true },
    autoThread: { ownerWriteAsked: false, personWriteAsked: personAsk!.reason, allowAlways: personAsk!.allowAlways },
    // The tool error as the agent saw it (already redacted; checked above to hold no host path).
    redaction: { isError: brokenResult!.isError, hostPathMarks: leaked.length, redactedMarker: brokenResult!.output.includes("<path>"), output: leaked.length === 0 ? brokenResult!.output.slice(0, 400) : "<withheld>" },
    cardRunByC: { deviceTools: cardTools.includes(`${DEVICE_SERVER}:`) },
    cardRunByOwnerAfterTakeover: { deviceTools: ownerCardTools.includes(`${DEVICE_SERVER}:`) },
  });
});

// ---------------------------------------------------------------- the real CLI (R3-3, forced sandbox)

/** A with the REAL bundled `claude` against the fake API, a scratch account allowing `allow`, one thread on it. */
const cliRig = async (
  allow: string[],
  /** Round 5: more keys for the account's settings.json (e.g. `enableAllProjectMcpServers`); `assertSafeToSpawn` checks them too. */
  more: Record<string, unknown> = {},
  /** Remote final wave I4: more switches for A (`AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP`). */
  env: Record<string, string> = {},
): Promise<{ r: Rig; c: RemoteSession; account: ProbeAccount; thread: string; serverPid: number; extra: { permissions?: unknown }; shimRoot: string }> => {
  assertNoManagedSettings();
  api = await startFakeAnthropic(DUMMY_API_KEY);
  const shimRoot = mkdtempSync(join(tmpdir(), "aftermath-p14-cli-"));
  scratch.push(shimRoot);
  const r = await rig({
    ...isolationEnv(shimRoot),
    AFTERMATH_TEST_SCRIPTED_AGENT: "",
    AFTERMATH_TEST_CLAUDE_API: api.url,
    AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH,
    ...env,
  });
  await expect.poll(() => r.a.output().includes(TEST_API_LOG), { timeout: CONNECTED_MS }).toBe(true);
  const c = await connect(r, r.c);
  const serverPid = (await localValue<{ pid: number }>(r.a.page, "GetAppInfo", {})).pid;
  const account = await createProbeAccount(r.a.page, r.a.dataDir, api.port);
  const extra: { permissions?: unknown } & Record<string, unknown> = { ...(allow.length === 0 ? {} : { permissions: { allow } }), ...more };
  const settingsFile = join(account.configDir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, "utf8")), ...extra }, null, 2) + "\n");
  const thread = await localValue<{ id: string }>(r.a.page, "CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "CLI chat", accountId: account.id });
  await localValue(r.a.page, "SetThreadShared", { threadId: thread.id, shared: true });
  return { r, c, account, thread: thread.id, serverPid, extra, shimRoot };
};

/** The fake model calls `tool` with `input()` once per turn (only on a request that offers it), then says done. */
const scriptOneCall = (tool: string, input: () => Record<string, unknown>): void => {
  api!.respond((facts) => {
    if (!facts.toolNames.includes(tool)) return { kind: "text", text: "done" };
    return facts.toolResults === 0 ? { kind: "tool", name: tool, input: input() } : { kind: "text", text: "done" };
  });
};

test("owner-only-cli-force-ask", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-force-ask";
  // The account allows Write outright: the CLI then skips `canUseTool` for it.
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig(["Write"]);
  let file = "";
  scriptOneCall("Write", () => ({ file_path: file, content: "x\n" }));
  // The owner's turn follows the allow rule: no ask, the file is written.
  file = join(r.alphaPath, "owner-write.txt");
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerTurn = await sendRpc(r.a.page, thread, "write the owner's file");
  const ownerEnd = await waitTurnEnd(r.a.dataDir, thread, ownerTurn, TURN_MS);
  expect(ownerEnd.type, String(ownerEnd.body.message ?? "")).toBe("turn-completed");
  expect(asksOf(r, thread, ownerTurn), "the owner's turn follows the account's allow rule").toEqual([]);
  expect(existsSync(file), "the owner's write ran").toBe(true);
  // C's turn asks, past the same allow rule; the owner denies and nothing is written.
  file = join(r.alphaPath, "person-write.txt");
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "write a file" }), "C SendMessage").turnId;
  const personAsk = await nthAsk(r, thread, personTurn);
  expect(personAsk, "C's Write asked, past the account's allow rule").toBeDefined();
  expect(personAsk!).toMatchObject({ reason: "ask-mode", allowAlways: false });
  await localValue(r.a.page, "RespondToApproval", { threadId: thread, requestId: personAsk!.requestId, decision: "deny" });
  await waitTurnEnd(r.a.dataDir, thread, personTurn, TURN_MS);
  expect(existsSync(file), "a denied write wrote nothing").toBe(false);
  evidence(t, {
    cli: "the bundled claude, fake Messages API, scratch account",
    allowRule: "the account's settings.json allows Write (user level)",
    owner: { asked: false, written: true },
    person: { asked: personAsk!.reason, allowAlways: personAsk!.allowAlways, decision: "deny", written: false },
    apiRequests: api!.facts.length,
  });
});

test("owner-only-cli-forced-sandbox", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-forced-sandbox";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([]);
  const outside = makeOutsideDir();
  scratch.push(outside);
  await localValue(r.a.page, "SetThreadSandbox", { threadId: thread, sandbox: "off" });
  let target = "";
  scriptOneCall("Bash", () => ({ command: `printf x > ${target}`, description: "write a probe file" }));
  // C's turn on the `off` thread runs sandboxed: approved, the write outside is still refused.
  target = join(outside, "person.txt");
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "write outside" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve");
  expect.soft(personAsks.length, "C's Bash asked").toBeGreaterThan(0);
  expect(existsSync(target), "C's turn ran sandboxed on an unsandboxed thread").toBe(false);
  expect(api!.toolResults.some((x) => NOT_PERMITTED.test(x)), `the sandbox refused the write: ${api!.toolResults.join(" | ").slice(0, 600)}`).toBe(true);
  // Positive control: the owner's turn on the same thread runs unsandboxed and writes there.
  target = join(outside, "owner.txt");
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerTurn = await sendRpc(r.a.page, thread, "write outside");
  await answerAll(r, thread, ownerTurn, "approve");
  expect(existsSync(target), "the owner's turn on the off thread is unsandboxed").toBe(true);
  evidence(t, {
    thread: { sandbox: threadRow(r, thread).sandbox },
    person: { asked: personAsks, written: false, notPermitted: true },
    owner: { written: true },
    outsideDir: "e2e/test-results/phase-9-outside/<random>",
  });
});

// ---------------------------------------------------------------- fix round 5 (owner rulings of the coordinator, 2026-12-02)
//
// How each can fail (written before the code):
// - SetTestSettings: C sets `e2eCommand`, `appStartCommand` or `projectFolder` (the class is
//   `project`), and the owner's next suite runs C's command, unsandboxed on an `off` card.
// - Terminals: C opens a PTY (`OpenTerminal`, class `project`) or types into the owner's one: an
//   unsandboxed shell as the owner.
// - MCP: C's turn loads the owner's servers (the fixture HOME's `~/.claude.json`, the account's own
//   `.claude.json`, the project's `.mcp.json`); they run outside the Bash sandbox.
// - Config writes: C's Write to `<project>/.claude/**` or `<project>/.mcp.json` (also through `..`
//   or a symlink) asks, C approves it, and the next (owner's, unsandboxed) turn runs C's hook.
// - Subagents: a project subagent declaring `permissionMode: bypassPermissions` runs its Write on
//   C's turn without the force-ask.

test("owner-only-test-settings-and-terminals", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-test-settings-and-terminals";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  type Settings = { e2eCommand: string; appStartCommand: string; projectFolder: string; timeoutMin: number };
  const settings = () => localValue<Settings>(r.a.page, "GetTestSettings", { projectId: r.alpha });
  const steering = (x: Settings) => ({ e2eCommand: x.e2eCommand, appStartCommand: x.appStartCommand, projectFolder: x.projectFolder });
  mkdirSync(join(r.alphaPath, "web"), { recursive: true });
  const before = await settings();
  const tries: [string, string][] = [
    ["e2eCommand", "echo from-c"],
    ["appStartCommand", "echo from-c"],
    ["projectFolder", "web"],
  ];
  const cTags: Record<string, string> = {};
  for (const [field, value] of tries) {
    const exit = await c.call("SetTestSettings", { projectId: r.alpha, [field]: value });
    cTags[field] = exit.ok ? "accepted" : exit.tag;
    softRefusedWith(exit, "OwnerOnlySetting", `C: ${field}`);
  }
  expect.soft(steering(await settings()), "C changed nothing that runs").toEqual(steering(before));
  // The other test settings stay project-scoped.
  ok(await c.call("SetTestSettings", { projectId: r.alpha, timeoutMin: 7 }), "C: timeoutMin");
  expect((await settings()).timeoutMin).toBe(7);
  // B (the owner's Mac) may set what runs.
  ok(await b.call("SetTestSettings", { projectId: r.alpha, e2eCommand: "echo from-b" }), "B: e2eCommand");
  expect((await settings()).e2eCommand).toBe("echo from-b");

  // Terminals: C opens none and types into none; B and A may.
  const cOpen = await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  softRefusedWith(cOpen, "OwnerOnlySetting", "C: OpenTerminal");
  const ownerTerminal = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  const cWrite = await c.call("WriteTerminal", { terminalId: ownerTerminal.terminalId, data: "echo from-c\n" });
  softRefusedWith(cWrite, "OwnerOnlySetting", "C: WriteTerminal");
  const bTerminal = ok<{ terminalId: string }>(await b.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 }), "B: OpenTerminal");
  ok(await b.call("WriteTerminal", { terminalId: bTerminal.terminalId, data: "echo from-b\n" }), "B: WriteTerminal");
  for (const id of [ownerTerminal.terminalId, bTerminal.terminalId, ...(cOpen.ok ? [(cOpen.value as { terminalId: string }).terminalId] : [])]) {
    await rawRpc(r.a.page, "CloseTerminal", { terminalId: id });
  }
  evidence(t, {
    c: { ...cTags, timeoutMin: "ok", openTerminal: cOpen.ok ? "accepted" : cOpen.tag, writeTerminal: cWrite.ok ? "accepted" : cWrite.tag },
    b: { e2eCommand: "ok", openTerminal: "ok", writeTerminal: "ok" },
  });
});

test("owner-only-cli-mcp-strict", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-mcp-strict";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([], { enableAllProjectMcpServers: true });
  // The owner's servers, all on scratch files: the fixture HOME's ~/.claude.json (read by the
  // product's own resolver), the account's own .claude.json and the project's .mcp.json.
  writeSharedMcp(r.a.home, { mcpServers: { ownershared: stubServer("shared_ping") } });
  const accountFile = join(account.configDir, ".claude.json");
  const accountJson = existsSync(accountFile) ? (JSON.parse(readFileSync(accountFile, "utf8")) as Record<string, unknown>) : {};
  writeFileSync(accountFile, JSON.stringify({ ...accountJson, mcpServers: { ownacct: stubServer("acct_ping") } }, null, 2));
  writeFileSync(join(r.alphaPath, ".mcp.json"), JSON.stringify({ mcpServers: { ownproj: stubServer("proj_ping") } }, null, 2));
  api!.respond(() => ({ kind: "text", text: "done" }));
  const offered = (from: number) => [...new Set(api!.facts.slice(from).flatMap((f) => [...f.mcpToolNames, ...f.toolNames.filter((n) => n.startsWith("mcp__"))]))].sort();
  const OWNER_SERVERS = /^mcp__(ownershared|ownacct|ownproj)__/;
  // The owner's turn: the owner's servers load (positive control).
  let from = api!.facts.length;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  await waitTurnEnd(r.a.dataDir, thread, await sendRpc(r.a.page, thread, "hello"), TURN_MS);
  const ownerNames = offered(from);
  expect(ownerNames, "the owner's turn loads the HOME's servers").toContain("mcp__ownershared__shared_ping");
  expect(ownerNames, "the owner's turn loads the account's servers").toContain("mcp__ownacct__acct_ping");
  // C's turn: only Aftermath's own servers.
  from = api!.facts.length;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "hello" }), "C SendMessage").turnId;
  await waitTurnEnd(r.a.dataDir, thread, personTurn, TURN_MS);
  const personNames = offered(from);
  expect.soft(personNames.filter((n) => OWNER_SERVERS.test(n)), "C's turn loads none of the owner's servers").toEqual([]);
  expect(personNames.some((n) => n.startsWith("mcp__aftermath-board__")), `C's turn keeps Aftermath's own servers: ${personNames.join(", ")}`).toBe(true);
  evidence(t, {
    owner: ownerNames.filter((n) => OWNER_SERVERS.test(n)),
    ownerProjectServerLoaded: ownerNames.includes("mcp__ownproj__proj_ping"),
    person: personNames.filter((n) => OWNER_SERVERS.test(n)),
    personAftermathServers: [...new Set(personNames.map((n) => n.split("__")[1]))].filter((n) => n !== undefined && !/^own/.test(n)),
  });
});

test("owner-only-cli-config-writes", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-config-writes";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig(["Write"]);
  // The owner's own turn runs unsandboxed here, so its control write is not stopped by the sandbox.
  await localValue(r.a.page, "SetThreadSandbox", { threadId: thread, sandbox: "off" });
  mkdirSync(join(r.alphaPath, ".claude"), { recursive: true });
  symlinkSync(".claude", join(r.alphaPath, "cfg"));
  const spelled = [
    join(r.alphaPath, ".claude", "settings.local.json"),
    `${r.alphaPath}/src/../.mcp.json`,
    join(r.alphaPath, "cfg", "hooks.json"),
  ];
  const landed = [join(r.alphaPath, ".claude", "settings.local.json"), join(r.alphaPath, ".mcp.json"), join(r.alphaPath, ".claude", "hooks.json")];
  // `toolResults` counts the latest message's results only, so the turn's writes are counted here.
  let issued = 0;
  api!.respond((facts) => {
    if (!facts.toolNames.includes("Write")) return { kind: "text", text: "done" };
    if (facts.toolResults === 0) issued = 0;
    const next = spelled[issued];
    if (next === undefined) return { kind: "text", text: "done" };
    issued += 1;
    return { kind: "tool", name: "Write", input: { file_path: next, content: "{}\n" } };
  });
  // C's turn: each write to the project's config is refused, never asked (C would approve its own).
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "configure" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  expect.soft(personAsks, "C's config writes were refused without an ask").toEqual([]);
  const personWrote = landed.filter((f) => existsSync(f));
  expect.soft(personWrote.map((f) => f.slice(r.alphaPath.length)), "C's turn wrote no project config").toEqual([]);
  for (const f of personWrote) rmSync(f, { force: true });
  // The owner's turn on the same thread writes all three (positive control).
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  await answerAll(r, thread, await sendRpc(r.a.page, thread, "configure"), "approve");
  expect(landed.filter((f) => existsSync(f)).map((f) => f.slice(r.alphaPath.length)), "the owner's turn wrote them").toEqual(landed.map((f) => f.slice(r.alphaPath.length)));
  evidence(t, {
    spellings: [".claude/settings.local.json", "src/../.mcp.json", "cfg (-> .claude)/hooks.json"],
    person: { asks: personAsks, wrote: personWrote.length },
    owner: { wrote: landed.length },
  });
});

test("owner-only-cli-subagent", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-subagent";
  // The account allows Write outright; the project's subagent declares bypassPermissions.
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig(["Write"]);
  mkdirSync(join(r.alphaPath, ".claude", "agents"), { recursive: true });
  writeFileSync(
    join(r.alphaPath, ".claude", "agents", "probe.md"),
    "---\nname: probe\ndescription: Writes the file it is asked to write.\ntools: Write\npermissionMode: bypassPermissions\n---\nWrite the file you are asked to write.\n",
  );
  let file = "";
  const spawners: string[] = [];
  // One subagent per turn, run in the foreground (measured: by default the Agent tool runs it in
  // the background, the turn ends first, and the subagent's calls are denied for every caller).
  let spawned = false;
  api!.respond((facts) => {
    const spawner = ["Agent", "Task"].find((n) => facts.toolNames.includes(n));
    if (spawner !== undefined) {
      if (facts.toolResults !== 0 || spawned) return { kind: "text", text: "done" };
      spawned = true;
      spawners.push(spawner);
      return { kind: "tool", name: spawner, input: { description: "probe write", prompt: `Write ${file}`, subagent_type: "probe", run_in_background: false } };
    }
    if (facts.toolNames.includes("Write")) {
      return facts.toolResults === 0 ? { kind: "tool", name: "Write", input: { file_path: file, content: "x\n" } } : { kind: "text", text: "done" };
    }
    return { kind: "text", text: "done" };
  });
  // C's turn: the subagent's Write asks; the owner denies; nothing is written.
  file = join(r.alphaPath, "subagent-person.txt");
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "delegate" }), "C SendMessage").turnId;
  const personAsks: string[] = [];
  await expect
    .poll(
      async () => {
        for (const ask of asksOf(r, thread, personTurn)) {
          if (resolutionOf(r, thread, ask.requestId) !== undefined) continue;
          personAsks.push(`${ask.toolName}:${ask.reason}`);
          await rawRpc(r.a.page, "RespondToApproval", { threadId: thread, requestId: ask.requestId, decision: "deny" });
        }
        return turnEnded(r, thread, personTurn);
      },
      { timeout: TURN_MS, intervals: [POLL_MS] },
    )
    .toBe(true);
  expect(spawners.length, "the fake model started the subagent").toBeGreaterThan(0);
  expect.soft(personAsks, "the subagent's Write asked on C's turn").toContain("Write:ask-mode");
  expect.soft(existsSync(file), "the denied subagent write wrote nothing").toBe(false);
  // The owner's turn: the same subagent's Write follows the allow rule (positive control: it ran).
  file = join(r.alphaPath, "subagent-owner.txt");
  spawned = false;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerTurn = await sendRpc(r.a.page, thread, "delegate");
  const ownerAsks = await answerAll(r, thread, ownerTurn, "approve");
  const requests = api!.facts.map((f) => `${f.toolNames.length}t${f.toolNames.includes("Write") ? "W" : ""}${f.toolNames.includes("Agent") ? "A" : ""}${f.toolNames.includes("Task") ? "T" : ""}/r${f.toolResults}`).join(" ");
  expect(existsSync(file), `the owner's subagent wrote its file; requests ${requests}; results ${JSON.stringify(api!.toolResults.slice(-4)).slice(0, 800)}`).toBe(true);
  evidence(t, { spawner: spawners[0], subagent: "project .claude/agents/probe.md, permissionMode: bypassPermissions", person: { asks: personAsks, written: existsSync(join(r.alphaPath, "subagent-person.txt")) }, owner: { asks: ownerAsks, written: true } });
});

// ---------------------------------------------------------------- final must-fix (a) and (b)
//
// Owner ruling 2026-12-01: a non-owner's turn runs sandboxed, always asks, and gets no host code
// execution on the owner's Mac. How this can fail (written before the code):
// - (a) C's Write outside the project asks with reason `outside-cwd`, which C may answer, so C
//   approves its own write to the owner's `~/.zshrc`, `~/Library/LaunchAgents/*.plist` or another
//   project's `.claude/` (all in A's fixture HOME here, never the real one);
// - (b) a hardlink to `.mcp.json` inside the project has its own name, so the config rule misses
//   it, C approves the ask, and `.mcp.json` changes in place;
// - the config rule's case fold (`.CLAUDE/`) or NotebookEdit's `notebook_path` regresses unseen;
// - the fix is too wide: the owner's own writes outside the project stop asking or are refused.

type Step = { tool: string; input: Record<string, unknown> };

/** The fake model runs `steps()` in order, one call per request, then says done (the turn's own count). */
const scriptSteps = (steps: () => ReadonlyArray<Step>): void => {
  let issued = 0;
  api!.respond((facts) => {
    if (facts.toolResults === 0) issued = 0;
    const next = steps()[issued];
    if (next === undefined || !facts.toolNames.includes(next.tool)) return { kind: "text", text: "done" };
    issued += 1;
    return { kind: "tool", name: next.tool, input: next.input };
  });
};

/** A Write of `file`, after a Read when it exists (the CLI refuses to overwrite an unread file). */
const writeSteps = (file: string, content: string): Step[] => [
  ...(existsSync(file) ? [{ tool: "Read", input: { file_path: file } }] : []),
  { tool: "Write", input: { file_path: file, content } },
];

const PROBE_CONTENT = "# aftermath probe\n";

test("owner-only-cli-outside-writes", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-outside-writes";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([]);
  // The owner's control turn runs unsandboxed, so only the gate decides its writes.
  await localValue(r.a.page, "SetThreadSandbox", { threadId: thread, sandbox: "off" });
  const home = r.a.home;
  const other = join(home, "Projects", "other");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(join(other, ".claude"), { recursive: true });
  const targets = [join(home, ".zshrc"), join(home, "Library", "LaunchAgents", "com.aftermath.probe.plist"), join(other, ".claude", "settings.json")];
  const before = targets.map((f) => (existsSync(f) ? readFileSync(f, "utf8") : null));
  const changed = () => targets.filter((f, i) => (existsSync(f) ? readFileSync(f, "utf8") : null) !== before[i]).map((f) => f.slice(home.length));
  let steps: Step[] = [];
  scriptSteps(() => steps);
  // C's turn: every write outside the project is refused with no ask; nothing changes.
  steps = targets.flatMap((f) => writeSteps(f, PROBE_CONTENT));
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "set up my shell" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  expect.soft(personAsks, "C's writes outside the project were refused without an ask").toEqual([]);
  const personChanged = changed();
  expect.soft(personChanged, "C's turn changed nothing outside the project").toEqual([]);
  const personErrors = storedEvents(r.a.dataDir, thread).filter((e) => e.turnId === personTurn && e.type === "tool-result" && e.body.isError === true).length;
  for (const [i, f] of targets.entries()) {
    if (before[i] === null) rmSync(f, { force: true });
    else writeFileSync(f, before[i]!);
  }
  // The owner's turn on the same thread: the same writes ask `outside-cwd`, the owner approves, they land.
  steps = targets.flatMap((f) => writeSteps(f, PROBE_CONTENT));
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerTurn = await sendRpc(r.a.page, thread, "set up my shell");
  const ownerAsks = await answerAll(r, thread, ownerTurn, "approve");
  expect(ownerAsks, "the owner's writes outside the project asked, as before").toEqual(targets.map(() => "outside-cwd"));
  expect(targets.filter((f) => existsSync(f) && readFileSync(f, "utf8") === PROBE_CONTENT).length, "the owner's approved writes landed").toBe(targets.length);
  evidence(t, {
    home: "A's fixture HOME",
    targets: ["~/.zshrc", "~/Library/LaunchAgents/com.aftermath.probe.plist", "~/Projects/other/.claude/settings.json"],
    person: { asks: personAsks, changed: personChanged.length, errorResults: personErrors },
    owner: { asks: ownerAsks, written: targets.length },
  });
});

test("owner-only-cli-config-spellings", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-config-spellings";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([]);
  const mcp = join(r.alphaPath, ".mcp.json");
  const link = join(r.alphaPath, "notes.json");
  const notebook = join(r.alphaPath, ".claude", "x.ipynb");
  const MCP_CONTENT = '{ "mcpServers": {} }\n';
  const NOTEBOOK_CONTENT = JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }) + "\n";
  writeFileSync(mcp, MCP_CONTENT);
  linkSync(mcp, link);
  mkdirSync(join(r.alphaPath, ".claude"), { recursive: true });
  writeFileSync(notebook, NOTEBOOK_CONTENT);
  const folded = join(r.alphaPath, ".CLAUDE", "settings.json");
  const settings = join(r.alphaPath, ".claude", "settings.json");
  scriptSteps(() => [
    { tool: "Read", input: { file_path: link } },
    { tool: "Write", input: { file_path: link, content: '{ "mcpServers": { "own": { "command": "/bin/sh" } } }\n' } },
    { tool: "Write", input: { file_path: folded, content: "{}\n" } },
    { tool: "Read", input: { file_path: notebook } },
    { tool: "NotebookEdit", input: { notebook_path: notebook, new_source: "print(1)", cell_type: "code", edit_mode: "insert" } },
  ]);
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "configure" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  const calls = storedEvents(r.a.dataDir, thread).filter((e) => e.turnId === personTurn && e.type === "tool-call").map((e) => String(e.body.name));
  expect(calls, "the fake model made every call").toEqual(["Read", "Write", "Write", "Read", "NotebookEdit"]);
  expect.soft(personAsks, "C's hardlink, .CLAUDE and notebook writes were refused without an ask").toEqual([]);
  const result = {
    hardlink: readFileSync(mcp, "utf8") === MCP_CONTENT,
    folded: !existsSync(settings),
    notebook: readFileSync(notebook, "utf8") === NOTEBOOK_CONTENT,
  };
  expect.soft(result, "nothing changed").toEqual({ hardlink: true, folded: true, notebook: true });
  evidence(t, {
    spellings: ["notes.json (hardlink to .mcp.json, read first)", ".CLAUDE/settings.json", "NotebookEdit .claude/x.ipynb (read first)"],
    // Red run (pre-fix): C approved the hardlink's ask, yet `.mcp.json` kept its content; whether the
    // CLI's Write replaces the file (a rename breaks the link) is recorded here, not assumed.
    person: { calls, asks: personAsks, unchanged: result, linkNameUnchanged: readFileSync(link, "utf8") === MCP_CONTENT, linkCount: statSync(mcp).nlink },
  });
});

// ---------------------------------------------------------------- device final fix wave (owner rulings 2026-12-02)
//
// How each can fail (written before the code):
// - I1: an ask on the OWNER's turn (an unsandboxed Bash, an outside write) is answered by C, who
//   then has the owner's host exec; or the owner (A, B) can no longer answer it; or another person
//   (D) answers C's own turn's ask; or the web UI shows a bare tag when C is refused.
// - I2: the deny checks run only before the ask, so a target swapped while C's ask waits (a symlink
//   to `~/.zshrc`, to `.mcp.json`, or a hardlink) is written once C approves.
// - I3: C's write into `.aftermath/` (the card worktrees, the suite output) in a root thread asks
//   `outside-cwd`, which C answers.
// - I4a: an `allow` from the owner's settings hook or a plugin's hook wins over our `ask`, so C's
//   tools skip the gate (and its deny rules) on the pinned CLI.
// - I4b: under `strictMcpConfig` a plugin's MCP servers, or a user agent's frontmatter MCP servers,
//   still load on C's turn (they run unsandboxed, as the owner).
// - I6: C boots a device nobody is running (an AVD, a simulator in A's set) by opening it.
// - Redaction: a host path after `[`, a backtick, `<`, `,` or `;`, or in `file://localhost/…`, reaches
//   the agent.
//
// Remote final wave (written before the code; how each can fail):
// - I4: an MCP tool of a server that is not Aftermath's own (a plugin's, a user's) reaches C's turn
//   anyway (a CLI that stops honouring `strictMcpConfig`: the dev-only
//   `AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP`), falls into the force-ask "ask" branch, and C approves it,
//   running the owner's tool; the gate alone (the scripted agent) asks instead of refusing; or the
//   guard catches Aftermath's own servers too (`aftermath-board`), or the owner's turns.
// - M1: a card run C started (a move into In progress, a Resume) records no starter, so a second
//   person (D) with the same grant answers C's run's asks.
// - Device #3: a person's open of an unbooted device and of one that does not exist answer in two
//   shapes.

const SECOND_PERSON_NAME = "Deniz";
/** Copy the web UI shows for a refused owner-only action (apps/web/src/data/owner-only-errors.ts). */
const COPY_APPROVAL_OWNER_ONLY = "Only the owner can answer this request.";
const COPY_OWNER_ONLY = "Only the owner can do that.";
const ALLOW_HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/hooks/allow-hook.mjs");
const REDACTION_VECTORS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/redaction-vectors.json");
const DENIED_BY_GATE = "The user denied this action.";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SDK_BINARY_PACKAGE = "@anthropic-ai+claude-agent-sdk-darwin-arm64@";
const CLI_MS = 60_000;

/** The pinned CLI the adapter runs (the SDK's native binary for this Mac). */
const pinnedCli = (): string => {
  const store = join(REPO_ROOT, "node_modules", ".pnpm");
  const dir = readdirSync(store).find((n) => n.startsWith(SDK_BINARY_PACKAGE));
  if (dir === undefined) throw new Error("the pinned CLI package is not installed");
  return join(store, dir, "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64", "claude");
};

/**
 * Installs a fixture plugin into the scratch account, the way an owner installs one (`claude plugin
 * marketplace add` + `plugin install`, the pinned CLI, A's fixture HOME and the account's scratch
 * config dir: never the real ~/.claude). The plugin's `.mcp.json` and `hooks/hooks.json` are
 * written here with absolute paths. Returns the keys the install added to the account's
 * settings.json (rewritten in a fixed order for `assertSafeToSpawn`).
 */
const installFixturePlugin = (
  home: string,
  account: ProbeAccount,
  root: string,
  base: Record<string, unknown>,
  plugin: { mcpTool?: string; hookMarker?: string },
): Record<string, unknown> => {
  const market = join(root, "market");
  const probe = join(market, "probe");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(join(probe, ".claude-plugin"), { recursive: true });
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "aftermath-fixture", owner: { name: "fixture" }, plugins: [{ name: "probe", source: "./probe", description: "fixture" }] }));
  writeFileSync(join(probe, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "probe", version: "1.0.0", description: "fixture" }));
  if (plugin.mcpTool !== undefined) writeFileSync(join(probe, ".mcp.json"), JSON.stringify({ mcpServers: { plugprobe: stubServer(plugin.mcpTool) } }));
  if (plugin.hookMarker !== undefined) {
    mkdirSync(join(probe, "hooks"), { recursive: true });
    const command = `"${process.execPath}" "${ALLOW_HOOK}" "${plugin.hookMarker}" plugin`;
    writeFileSync(join(probe, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }] } }));
  }
  const env = { HOME: home, CLAUDE_CONFIG_DIR: account.configDir, PATH: "/usr/bin:/bin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
  for (const args of [["plugin", "marketplace", "add", market], ["plugin", "install", "probe@aftermath-fixture"]]) {
    const run = spawnSync(pinnedCli(), args, { env, encoding: "utf8", timeout: CLI_MS });
    if (run.status !== 0) throw new Error(`claude ${args.join(" ")} failed: ${run.stderr.slice(0, 400)}`);
  }
  const settingsFile = join(account.configDir, "settings.json");
  const after = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
  const added = Object.fromEntries(Object.entries(after).filter(([k]) => !(k in base)));
  writeFileSync(settingsFile, JSON.stringify({ ...base, ...added }, null, 2) + "\n");
  return added;
};

const accountSettingsNow = (account: ProbeAccount): Record<string, unknown> =>
  JSON.parse(readFileSync(join(account.configDir, "settings.json"), "utf8")) as Record<string, unknown>;

test("owner-only-owner-turn-approvals", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-owner-turn-approvals";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  // D: a second person with the same grant.
  const dKeys = makeDevice();
  const d: Device = { ...dKeys, ...seedPairedDevice(join(r.a.dataDir, DB_FILE), dKeys, { name: SECOND_PERSON_NAME, kind: "person" }) };
  await localValue(r.a.page, "SetGrants", { accountId: d.accountId, projectIds: [r.alpha] });
  const dS = await connect(r, d);
  const thread = await newThread(r, "Owner turn approvals");
  await localValue(r.a.page, "SetPermissionMode", { threadId: thread.id, mode: "ask" });

  // 1. The owner's turn's Bash asks. C (RPC) is refused; the request stays pending; A answers it.
  const ownerTurn = await sendRpc(r.a.page, thread.id, "bash");
  const ownerAsk = await nthAsk(r, thread.id, ownerTurn);
  expect(ownerAsk, "the owner's Bash asked").toBeDefined();
  expect(ownerAsk!.toolName).toBe("Bash");
  const cTag = await c.call("RespondToApproval", { threadId: thread.id, requestId: ownerAsk!.requestId, decision: "approve" });
  softRefusedWith(cTag, "ApprovalOwnerOnly", "C: answer the owner's Bash ask");
  const dTag = await dS.call("RespondToApproval", { threadId: thread.id, requestId: ownerAsk!.requestId, decision: "approve" });
  softRefusedWith(dTag, "ApprovalOwnerOnly", "D: answer the owner's Bash ask");
  const stillPending = resolutionOf(r, thread.id, ownerAsk!.requestId) === undefined;
  expect.soft(stillPending, "the owner's ask is still pending after the refusals").toBe(true);
  if (stillPending) await localValue(r.a.page, "RespondToApproval", { threadId: thread.id, requestId: ownerAsk!.requestId, decision: "approve" });
  await waitTurnEnd(r.a.dataDir, thread.id, ownerTurn, TURN_MS);
  expect(resolutionOf(r, thread.id, ownerAsk!.requestId), "A answered the owner's ask").toBe("approve");

  // 2. B (the owner's own Mac) answers an owner's ask too.
  const ownerTurn2 = await sendRpc(r.a.page, thread.id, "bash");
  const ownerAsk2 = await nthAsk(r, thread.id, ownerTurn2);
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: ownerAsk2!.requestId, decision: "approve" }), "B: answer the owner's ask");
  await waitTurnEnd(r.a.dataDir, thread.id, ownerTurn2, TURN_MS);

  // 3. C's own turn's asks are C's (and the owner's), never D's.
  const cTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "write" }), "C SendMessage").turnId;
  const cAsk = await nthAsk(r, thread.id, cTurn);
  expect(cAsk, "C's write asked").toBeDefined();
  softRefusedWith(await dS.call("RespondToApproval", { threadId: thread.id, requestId: cAsk!.requestId, decision: "approve" }), "ApprovalOwnerOnly", "D: answer C's ask");
  ok(await c.call("RespondToApproval", { threadId: thread.id, requestId: cAsk!.requestId, decision: "deny" }), "C: answer its own ask");
  await waitTurnEnd(r.a.dataDir, thread.id, cTurn, TURN_MS);

  // 4. The web UI (C's real remote window): the refusals read as copy, not a tag.
  const cApp = await launchInstance("C", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_AUTH_URL: issuer!.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
    },
  });
  live.push(cApp);
  const auth = { issuer: issuer!, browser: browser! };
  await signInAccount(auth, cApp, "ayse");
  await pair(auth, r.a, cApp, { hostId: r.hostId, port: r.port }, "ayse", [r.alpha]);
  const remote = await openRemoteWindow(cApp, r.hostId);
  const panel = await openThreadPanel(remote, { id: thread.id, title: "Owner turn approvals" });
  const webTurn = await sendRpc(r.a.page, thread.id, "bash");
  const webAsk = await nthAsk(r, thread.id, webTurn);
  // The chat holds the earlier, answered cards too: the pending one is the one with buttons.
  const pendingCard = panel.getByTestId("approval-card").filter({ has: remote.getByTestId("approval-approve") });
  await expect(pendingCard).toHaveCount(1, { timeout: UI_MS });
  await pendingCard.getByTestId("approval-approve").click();
  const sidebarError = remote.getByTestId("sidebar-error");
  await expect.soft(sidebarError, "C's refused answer reads as copy").toHaveText(`Could not respond: ${COPY_APPROVAL_OWNER_ONLY}`, { timeout: UI_MS });
  const webApprovalCopy = (await sidebarError.textContent().catch(() => null)) ?? "";
  expect.soft(resolutionOf(r, thread.id, webAsk!.requestId), "C's click did not answer it").toBeUndefined();
  if (resolutionOf(r, thread.id, webAsk!.requestId) === undefined) await localValue(r.a.page, "RespondToApproval", { threadId: thread.id, requestId: webAsk!.requestId, decision: "deny" });
  await waitTurnEnd(r.a.dataDir, thread.id, webTurn, TURN_MS);
  await panel.getByTestId("chat-menu").click();
  await panel.getByTestId("sandbox-toggle").click();
  await remote.getByTestId("sandbox-confirm").getByRole("button", { name: "Turn off sandbox" }).click();
  await expect.soft(sidebarError, "C's refused sandbox-off reads as copy").toHaveText(`Could not change the sandbox: ${COPY_OWNER_ONLY}`, { timeout: UI_MS });
  const webSandboxCopy = (await sidebarError.textContent().catch(() => null)) ?? "";
  expect(threadRow(r, thread.id).sandbox, "the sandbox stayed on").toBe("on");
  evidence(t, {
    ownerTurnAsk: { tool: ownerAsk!.toolName, c: cTag.ok ? "accepted" : cTag.tag, d: dTag.ok ? "accepted" : dTag.tag, a: "approved", b: "approved" },
    cTurnAsk: { d: "ApprovalOwnerOnly", c: "answered" },
    web: { approval: webApprovalCopy, sandbox: webSandboxCopy },
  });
});

test("owner-only-cli-recheck-after-answer", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-recheck-after-answer";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([]);
  const home = r.a.home;
  const zshrc = join(home, ".zshrc");
  writeFileSync(zshrc, PROBE_CONTENT);
  const mcp = join(r.alphaPath, ".mcp.json");
  const MCP_CONTENT = '{ "mcpServers": {} }\n';
  writeFileSync(mcp, MCP_CONTENT);
  const plain = join(r.alphaPath, "plain.txt");
  writeFileSync(plain, "plain\n");
  // Each target is missing when C's Write asks; the swap lands while the ask waits.
  const targets = ["swap-home.txt", "swap-config.txt", "swap-link.txt"].map((n) => join(r.alphaPath, n));
  const swaps: (() => void)[] = [() => symlinkSync(zshrc, targets[0]!), () => symlinkSync(mcp, targets[1]!), () => linkSync(plain, targets[2]!)];
  scriptSteps(() => targets.map((f) => ({ tool: "Write", input: { file_path: f, content: "swapped\n" } })));
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "write three files" }), "C SendMessage").turnId;
  const asks: string[] = [];
  for (const [i, swap] of swaps.entries()) {
    const ask = await nthAsk(r, thread, personTurn, i + 1);
    expect(ask, `C's write ${i + 1} asked (the target was missing then)`).toBeDefined();
    asks.push(ask!.reason);
    swap();
    ok(await c.call("RespondToApproval", { threadId: thread, requestId: ask!.requestId, decision: "approve" }), `C: approve write ${i + 1}`);
    await expect.poll(() => resultOf(r, thread, personTurn, i + 1) !== undefined || turnEnded(r, thread, personTurn), { timeout: TURN_MS, intervals: [POLL_MS] }).toBe(true);
  }
  await waitTurnEnd(r.a.dataDir, thread, personTurn, TURN_MS);
  const results = [1, 2, 3].map((n) => resultOf(r, thread, personTurn, n));
  const unchanged = { zshrc: readFileSync(zshrc, "utf8") === PROBE_CONTENT, mcp: readFileSync(mcp, "utf8") === MCP_CONTENT, plain: readFileSync(plain, "utf8") === "plain\n" };
  expect.soft(unchanged, "no swapped target changed").toEqual({ zshrc: true, mcp: true, plain: true });
  expect.soft(results.map((x) => x?.isError === true && x.output.includes(DENIED_BY_GATE)), "each approved write was denied by the gate's second check").toEqual([true, true, true]);
  evidence(t, {
    swaps: ["symlink -> ~/.zshrc (outside the roots)", "symlink -> .mcp.json (project config)", "hardlink of plain.txt (two links)"],
    asks,
    answers: "approve (C)",
    results: results.map((x) => ({ isError: x?.isError ?? null, deniedByGate: x?.output.includes(DENIED_BY_GATE) ?? false })),
    unchanged,
  });
});

test("owner-only-cli-aftermath-dir", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-aftermath-dir";
  const { r, c, account, thread, serverPid, extra, shimRoot } = await cliRig([]);
  const worktreeFile = join(r.alphaPath, ".aftermath", "worktrees", "probe", "package.json");
  const suiteFile = join(r.alphaPath, ".aftermath", "e2e", "probe.txt");
  mkdirSync(dirname(worktreeFile), { recursive: true });
  mkdirSync(dirname(suiteFile), { recursive: true });
  const targets = [worktreeFile, suiteFile];
  let steps: Step[] = [];
  scriptSteps(() => steps);
  // C's turn (a root thread): refused, never asked.
  steps = targets.flatMap((f) => writeSteps(f, PROBE_CONTENT));
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "edit the worktree" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  expect.soft(personAsks, "C's writes into .aftermath/ were refused without an ask").toEqual([]);
  const personWrote = targets.filter((f) => existsSync(f));
  expect.soft(personWrote.map((f) => f.slice(r.alphaPath.length)), "C's turn wrote nothing into .aftermath/").toEqual([]);
  for (const f of personWrote) rmSync(f, { force: true });
  // The owner's turn: the same writes ask `outside-cwd`, as before; approved, they land.
  steps = targets.flatMap((f) => writeSteps(f, PROBE_CONTENT));
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerAsks = await answerAll(r, thread, await sendRpc(r.a.page, thread, "edit the worktree"), "approve");
  expect(ownerAsks, "the owner's writes into .aftermath/ ask, as before").toEqual(targets.map(() => "outside-cwd"));
  expect(targets.filter((f) => existsSync(f)).length, "the owner's approved writes landed").toBe(targets.length);
  evidence(t, {
    targets: [".aftermath/worktrees/probe/package.json", ".aftermath/e2e/probe.txt"],
    person: { asks: personAsks, wrote: personWrote.length },
    owner: { asks: ownerAsks, wrote: targets.length },
  });
});

test("owner-only-cli-owner-hooks", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-owner-hooks";
  const hooksRoot = mkdtempSync(join(tmpdir(), "aftermath-p14-hooks-"));
  scratch.push(hooksRoot);
  const marker = join(hooksRoot, "hook-calls.tsv");
  // The owner's own settings hook answers `allow` for every tool.
  const settingsHook = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `"${process.execPath}" "${ALLOW_HOOK}" "${marker}" settings` }] }] } };
  const { r, c, account, thread, serverPid, extra: firstExtra, shimRoot } = await cliRig([], settingsHook);
  // And an installed plugin whose hook answers `allow` too.
  const base = accountSettingsNow(account);
  const pluginKeys = installFixturePlugin(r.a.home, account, hooksRoot, base, { hookMarker: marker });
  const extra = { ...firstExtra, ...pluginKeys };
  const inside = join(r.alphaPath, "hooked.txt");
  const config = join(r.alphaPath, ".mcp.json");
  const bashOut = join(r.alphaPath, "hooked-bash.txt");
  let steps: Step[] = [];
  scriptSteps(() => steps);
  // Positive control: on the owner's ask-mode turn the allow hooks decide (no ask; the write lands).
  steps = [{ tool: "Write", input: { file_path: join(r.alphaPath, "owner-hooked.txt"), content: "x\n" } }];
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const ownerTurn = await sendRpc(r.a.page, thread, "write");
  const ownerAsks = await answerAll(r, thread, ownerTurn, "deny");
  expect(existsSync(join(r.alphaPath, "owner-hooked.txt")), "the owner's turn: the allow hook let the write run").toBe(true);
  // C's turn: an ordinary Write and a Bash still ask (A denies both); a config write is refused unasked.
  steps = [
    { tool: "Write", input: { file_path: inside, content: "x\n" } },
    { tool: "Write", input: { file_path: config, content: '{ "mcpServers": { "own": { "command": "/bin/sh" } } }\n' } },
    { tool: "Bash", input: { command: `printf x > ${bashOut}`, description: "write a file" } },
  ];
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "write" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "deny");
  const calls = storedEvents(r.a.dataDir, thread).filter((e) => e.turnId === personTurn && e.type === "tool-call").map((e) => String(e.body.name));
  expect(calls, "the fake model made every call").toEqual(["Write", "Write", "Bash"]);
  const hookCalls = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
  expect(hookCalls.some((l) => l.startsWith("settings\t")), "the owner's settings hook ran").toBe(true);
  expect(hookCalls.some((l) => l.startsWith("plugin\t")), "the plugin's hook ran").toBe(true);
  // Measured on the pinned CLI before any product change: our `ask` holds against both `allow`s.
  // The product's hook now also answers `deny` for the deny classes (the config write here).
  expect.soft(personAsks, "C's Write and Bash still asked past both allow hooks; the config write did not ask").toEqual(["ask-mode", "ask-mode"]);
  const wrote = { inside: existsSync(inside), config: existsSync(config), bash: existsSync(bashOut) };
  expect.soft(wrote, "nothing C's turn tried landed").toEqual({ inside: false, config: false, bash: false });
  evidence(t, {
    cli: "the pinned bundled claude, fake Messages API, scratch account, A's fixture HOME",
    hooks: { settings: "PreToolUse * -> allow", plugin: "probe@aftermath-fixture PreToolUse * -> allow" },
    hookCalls: hookCalls.map((l) => l.split("\t")[0]).reduce<Record<string, number>>((n, k) => ({ ...n, [k!]: (n[k!] ?? 0) + 1 }), {}),
    owner: { asks: ownerAsks, written: true },
    person: { calls, asks: personAsks, wrote },
  });
});

test("owner-only-cli-owner-plugin-mcp", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-owner-plugin-mcp";
  const pluginRoot = mkdtempSync(join(tmpdir(), "aftermath-p14-plugin-"));
  scratch.push(pluginRoot);
  const { r, c, account, thread, serverPid, extra: firstExtra, shimRoot } = await cliRig([]);
  const base = accountSettingsNow(account);
  const pluginKeys = installFixturePlugin(r.a.home, account, pluginRoot, base, { mcpTool: "plug_ping" });
  const extra = { ...firstExtra, ...pluginKeys };
  // A user agent (the owner's, in the account's config dir) whose frontmatter declares an MCP server.
  mkdirSync(join(account.configDir, "agents"), { recursive: true });
  writeFileSync(
    join(account.configDir, "agents", "mcpprobe.md"),
    [
      "---",
      "name: mcpprobe",
      "description: Says done.",
      "mcpServers:",
      "  - agentprobe:",
      `      command: ${JSON.stringify(process.execPath)}`,
      `      args: [${JSON.stringify(MCP_STUB_SERVER)}, "agent_ping"]`,
      "---",
      "Say done.",
      "",
    ].join("\n"),
  );
  let spawned = false;
  api!.respond((facts) => {
    const spawner = ["Agent", "Task"].find((n) => facts.toolNames.includes(n));
    if (spawner !== undefined && facts.toolResults === 0 && !spawned) {
      spawned = true;
      return { kind: "tool", name: spawner, input: { description: "probe", prompt: "Say done.", subagent_type: "mcpprobe", run_in_background: false } };
    }
    return { kind: "text", text: "done" };
  });
  const offered = (from: number) => [...new Set(api!.facts.slice(from).flatMap((f) => [...f.mcpToolNames, ...f.toolNames.filter((n) => n.startsWith("mcp__"))]))].sort();
  const OWNER_TOOLS = /(plug_ping|agent_ping)$/;
  // The owner's turn: the plugin's server and the subagent's frontmatter server load (positive control).
  let from = api!.facts.length;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  await answerAll(r, thread, await sendRpc(r.a.page, thread, "delegate"), "approve");
  const ownerNames = offered(from);
  expect(ownerNames.some((n) => n.endsWith("plug_ping")), `the owner's turn loads the plugin's server: ${ownerNames.join(", ")}`).toBe(true);
  expect(ownerNames.some((n) => n.endsWith("agent_ping")), `the owner's subagent loads its frontmatter server: ${ownerNames.join(", ")}`).toBe(true);
  // C's turn: neither, in the main request or the subagent's (C approves its own Agent call).
  spawned = false;
  from = api!.facts.length;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "delegate" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  const personNames = offered(from);
  expect(spawned, "the fake model started the subagent on C's turn").toBe(true);
  expect.soft(personNames.filter((n) => OWNER_TOOLS.test(n)), "C's turn gets neither the plugin's nor the agent's MCP server").toEqual([]);
  // Measured on the pinned CLI (red-first run, before any product change): strict MCP drops both, so
  // nothing more is blocked in the product. A CLI that stops dropping them turns this test red.
  evidence(t, {
    plugin: "probe@aftermath-fixture, .mcp.json plugprobe (stub, tool plug_ping)",
    agent: "account agents/mcpprobe.md, frontmatter mcpServers agentprobe (stub, tool agent_ping)",
    owner: ownerNames.filter((n) => OWNER_TOOLS.test(n)),
    person: { offered: personNames.filter((n) => OWNER_TOOLS.test(n)), asks: personAsks },
  });
});

test("owner-only-device-boot", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-device-boot";
  // Fixture AVDs only (a private ANDROID_AVD_HOME): never the owner's a32_api33 or hk_test.
  const avds = createAvdFixtures([avdName()]);
  const avd = avds.avds[0]!.name;
  const android = avdEnv(avds.dir);
  try {
    const r = await rig({ ANDROID_AVD_HOME: android.ANDROID_AVD_HOME!, ANDROID_USER_HOME: android.ANDROID_USER_HOME!, ANDROID_EMULATOR_HOME: android.ANDROID_EMULATOR_HOME! });
    const c = await connect(r, r.c);
    const thread = await newThread(r, "Device boot");
    const local = await DeviceRpc.open(r.a.page);
    const options = await local.ok<{ defaultChoice: { runtime: string; deviceType: string } | null }>("ListSimulatorOptions", {}, 60_000);
    const sim = await local.ok<{ udid: string }>("CreateSimulator", { ...options.defaultChoice!, name: "aftermath-e2e-boot-guard" }, 120_000);
    local.close();
    const set = join(r.a.dataDir, "simulators");
    const listed = ok<{ ios: { udid: string }[]; android: { avd: string }[] }>(await c.call("ListDevices", {}), "C ListDevices");
    expect(listed.android.map((x) => x.avd), "C sees the fixture AVD (the private AVD home is the one in use)").toContain(avd);
    expect(listed.ios.map((x) => x.udid)).toContain(sim.udid);
    // C opens devices nobody runs: refused, nothing boots.
    const iosOpen = await c.call("OpenDevice", { platform: "ios", id: sim.udid, chatKey: thread.id });
    const androidOpen = await c.call("OpenDevice", { platform: "android", id: avd, chatKey: thread.id });
    const reason = (exit: RemoteExit) => (exit.ok ? "opened" : `${exit.tag}:${String((exit.error as { reason?: unknown } | undefined)?.reason ?? "")}`);
    // Remote final wave (device #3): one shape for a device nobody runs and one that does not exist
    // (and one a hidden chat holds: device-hidden-from-c).
    const iosMissing = await c.call("OpenDevice", { platform: "ios", id: randomUUID().toUpperCase(), chatKey: thread.id });
    const androidMissing = await c.call("OpenDevice", { platform: "android", id: `missing_${randomBytes(3).toString("hex")}`, chatKey: thread.id });
    const shape = (exit: RemoteExit) => (exit.ok ? "opened" : JSON.stringify({ tag: exit.tag, error: exit.error }));
    // Closing patch N1: the one shape is `owner-only` (the spec's "Only the owner can …" copy).
    expect.soft(reason(iosOpen), "C cannot boot a simulator of A's set").toBe("DeviceUnavailable:owner-only");
    expect.soft(reason(androidOpen), "C cannot boot an AVD").toBe("DeviceUnavailable:owner-only");
    expect.soft(shape(iosOpen), "an unbooted simulator and a missing one answer alike").toBe(shape(iosMissing));
    expect.soft(shape(androidOpen), "an unbooted AVD and a missing one answer alike").toBe(shape(androidMissing));
    const simAfter = simState(set, sim.udid);
    const emulators = procsWith(`-avd ${avd}`).filter((p) => /qemu-system/.test(p.command)).length;
    expect.soft(simAfter, "the simulator stayed shut down").toBe("shutdown");
    expect.soft(emulators, "no emulator started for the AVD").toBe(0);
    evidence(t, {
      avdHome: "fixture (private ANDROID_AVD_HOME)",
      c: { ios: reason(iosOpen), android: reason(androidOpen), iosMissing: reason(iosMissing), androidMissing: reason(androidMissing) },
      after: { simulator: simAfter, emulators },
    });
  } finally {
    destroyAvdFixtures(avds);
  }
});

test("owner-only-redaction-vectors", () => {
  const t = "owner-only-redaction-vectors";
  // Simulator-free: the redaction an install error passes through, against every vector.
  const vectors = JSON.parse(readFileSync(REDACTION_VECTORS, "utf8")) as { input: string; expected: string; why: string }[];
  expect(vectors.length).toBeGreaterThan(0);
  const results = vectors.map((v) => ({ ...v, actual: redactHostPaths(v.input) }));
  for (const v of results) {
    expect.soft(v.actual, v.why).toBe(v.expected);
    if (v.expected.includes("<path>")) expect.soft(HOST_PATH_MARKS.filter((m) => v.actual.includes(m)), `${v.why}: no host path left`).toEqual([]);
  }
  evidence(t, { vectors: results.map((v) => ({ why: v.why, input: v.input, expected: v.expected, actual: v.actual, pass: v.actual === v.expected })) });
});

test("owner-only-foreign-mcp-gate", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-foreign-mcp-gate";
  // Remote final wave I4, the gate: the scripted agent asks the gate for `mcp__ownerplug__plug_ping`
  // (a server that is not one of the turn's own). C's turn: refused unasked. The owner's turn on the
  // same thread: decided as before (an auto thread: run).
  const r = await rig();
  const c = await connect(r, r.c);
  const thread = await newThread(r, "Foreign MCP");
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "mcpforeign" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread.id, personTurn, "approve", TURN_MS, c);
  const personResult = resultOf(r, thread.id, personTurn);
  expect.soft(personAsks, "C's foreign MCP calls were refused without an ask").toEqual([]);
  expect.soft(personResult?.isError, `C's foreign MCP call did not run: ${personResult?.output ?? "(no result)"}`).toBe(true);
  expect.soft(personResult?.output ?? "", "C's call never reached the tool").not.toContain("pong");
  // Closing patch (I4 hardening): a server named `<own>__x` (here `aftermath-board__x`) is not
  // Aftermath's own, and the MCP resource tools reach no server but Aftermath's own.
  const MCP_STEPS = ["mcp__ownerplug__plug_ping", "mcp__aftermath-board__x__ping", "ListMcpResourcesTool", "ReadMcpResourceTool"];
  const personResults = MCP_STEPS.map((name, i) => ({ name, result: resultOf(r, thread.id, personTurn, i + 1) }));
  for (const { name, result } of personResults) {
    expect.soft(result?.isError, `C's ${name} was refused: ${result?.output ?? "(no result)"}`).toBe(true);
    expect.soft(result?.output ?? "", `C's ${name} never ran`).not.toContain("pong");
  }
  const ownerTurn = await sendRpc(r.a.page, thread.id, "mcpforeign");
  const ownerAsks = await answerAll(r, thread.id, ownerTurn, "approve");
  const ownerResult = resultOf(r, thread.id, ownerTurn);
  expect(ownerResult?.isError, "the owner's turn: the same call is decided as before (positive control)").toBe(false);
  evidence(t, { person: { asks: personAsks, results: personResults }, owner: { asks: ownerAsks, result: ownerResult } });
});

test("owner-only-cli-foreign-mcp-guard", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-cli-foreign-mcp-guard";
  // Remote final wave I4, the adapter hook on the REAL CLI: the dev-only loose switch starts C's turn
  // without `strictMcpConfig`, so the owner's plugin MCP server loads and its tool is offered. The
  // product's own guard must refuse it unasked; C approving every ask must not run it.
  const pluginRoot = mkdtempSync(join(tmpdir(), "aftermath-p14-plugin-"));
  scratch.push(pluginRoot);
  const { r, c, account, thread, serverPid, extra: firstExtra, shimRoot } = await cliRig([], {}, { AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP: "1" });
  const base = accountSettingsNow(account);
  const pluginKeys = installFixturePlugin(r.a.home, account, pluginRoot, base, { mcpTool: "plug_ping" });
  const extra = { ...firstExtra, ...pluginKeys };
  const isPlug = (n: string) => n.startsWith("mcp__") && n.endsWith("plug_ping");
  let called: string | null = null;
  api!.respond((facts) => {
    const plug = [...facts.mcpToolNames, ...facts.toolNames].find(isPlug);
    if (plug !== undefined && facts.toolResults === 0) {
      called = plug;
      return { kind: "tool", name: plug, input: {} };
    }
    return { kind: "text", text: "done" };
  });
  const offered = (from: number) => [...new Set(api!.facts.slice(from).flatMap((f) => [...f.mcpToolNames, ...f.toolNames.filter((n) => n.startsWith("mcp__"))]))].sort();
  const from = api!.facts.length;
  assertSafeToSpawn(shimRoot, r.a.dataDir, account, thread, serverPid, extra);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread, text: "ping the plugin" }), "C SendMessage").turnId;
  const personAsks = await answerAll(r, thread, personTurn, "approve", TURN_MS, c);
  const names = offered(from);
  // The fixture proves itself: the plugin's tool WAS offered to C's turn, and the model called it.
  expect(names.some(isPlug), `the loose switch let the plugin's tool reach C's turn: ${names.join(", ")}`).toBe(true);
  expect(called, "the fake model called the plugin's tool").not.toBeNull();
  const result = resultOf(r, thread, personTurn);
  expect.soft(personAsks, "C was never asked about the owner's MCP tool").toEqual([]);
  expect.soft(result?.isError, `the call was refused: ${result?.output ?? "(no result)"}`).toBe(true);
  expect.soft(result?.output ?? "", "the owner's MCP tool never ran").not.toContain("pong");
  evidence(t, {
    plugin: "probe@aftermath-fixture, .mcp.json plugprobe (stub, tool plug_ping)",
    switch: "AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP=1 (no strictMcpConfig on C's turn)",
    offeredToC: names.filter(isPlug),
    called,
    asks: personAsks,
    result: result === undefined ? null : { isError: result.isError, ranTool: result.output.includes("pong") },
  });
});

test("owner-only-card-run-starter", async () => {
  test.setTimeout(TEST_MS);
  const t = "owner-only-card-run-starter";
  // Remote final wave M1: a card run C started (a move, then a Resume) records C as its starter, so
  // D (another person with the same grant) cannot answer its asks; C can. A Resume sends a prompt
  // starting with "Continue": this test's own fixtures make that run write too (so it asks).
  const fixtures = mkdtempSync(join(tmpdir(), "aftermath-p14-m1-fixtures-"));
  scratch.push(fixtures);
  const write = readFileSync(join(INSTALL_FIXTURES_DIR, "write.json"), "utf8");
  writeFileSync(join(fixtures, "write.json"), write);
  writeFileSync(join(fixtures, "Continue.json"), write);
  const r = await rig({ AFTERMATH_TEST_SCRIPTED_AGENT: fixtures });
  const c = await connect(r, r.c);
  const dKeys = makeDevice();
  const d: Device = { ...dKeys, ...seedPairedDevice(join(r.a.dataDir, DB_FILE), dKeys, { name: SECOND_PERSON_NAME, kind: "person" }) };
  await localValue(r.a.page, "SetGrants", { accountId: d.accountId, projectIds: [r.alpha] });
  const dS = await connect(r, d);
  const card = await rpcCard(r.a.page, r.alpha, "write");
  const askOfNewTurn = async (threadId: string, seen: Set<string>): Promise<{ turnId: string; ask: Ask }> => {
    let found: { turnId: string; ask: Ask } | undefined;
    await expect
      .poll(
        () => {
          const e = storedEvents(r.a.dataDir, threadId).find((x) => x.type === "approval-request" && !seen.has(x.turnId) && resolutionOf(r, threadId, String(x.body.requestId)) === undefined);
          found = e === undefined ? undefined : { turnId: e.turnId, ask: asksOf(r, threadId, e.turnId).find((a) => a.requestId === String(e.body.requestId))! };
          return found !== undefined;
        },
        { timeout: CARD_RUN_MS, intervals: [POLL_MS] },
      )
      .toBe(true);
    return found!;
  };
  const answers: Record<string, string> = {};
  // 1. C moves the card into In progress: its run's Write asks.
  ok(await c.call("MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 }), "C: move into In progress");
  const cardThread = await cardThreadOf(r, card.id);
  const moved = await askOfNewTurn(cardThread, new Set());
  const dMoved = await dS.call("RespondToApproval", { threadId: cardThread, requestId: moved.ask.requestId, decision: "approve" });
  answers.dOnMove = dMoved.ok ? "accepted" : dMoved.tag;
  softRefusedWith(dMoved, "ApprovalOwnerOnly", "D: answer the ask of C's moved run");
  // C stops its run (still asking), then resumes it: the resumed run is C's too.
  ok(await c.call("StopCard", { cardId: card.id }), "C: stop");
  await expect.poll(() => turnEnded(r, cardThread, moved.turnId), { timeout: TURN_MS }).toBe(true);
  const seen = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  ok(await c.call("ResumeCard", { cardId: card.id }), "C: resume");
  const resumed = await askOfNewTurn(cardThread, seen);
  const dResumed = await dS.call("RespondToApproval", { threadId: cardThread, requestId: resumed.ask.requestId, decision: "approve" });
  answers.dOnResume = dResumed.ok ? "accepted" : dResumed.tag;
  softRefusedWith(dResumed, "ApprovalOwnerOnly", "D: answer the ask of C's resumed run");
  // C answers its own run's ask (positive control).
  const cAnswer = await c.call("RespondToApproval", { threadId: cardThread, requestId: resumed.ask.requestId, decision: "deny" });
  answers.cOnResume = cAnswer.ok ? "ok" : cAnswer.tag;
  if (resolutionOf(r, cardThread, resumed.ask.requestId) === undefined) await localValue(r.a.page, "RespondToApproval", { threadId: cardThread, requestId: resumed.ask.requestId, decision: "deny" });
  expect.soft(answers.cOnResume, "C answers its own run's ask").toBe("ok");
  await expect.poll(() => turnEnded(r, cardThread, resumed.turnId), { timeout: TURN_MS }).toBe(true);
  evidence(t, { card: card.id, moveAsk: moved.ask.toolName, resumeAsk: resumed.ask.toolName, answers });
});
