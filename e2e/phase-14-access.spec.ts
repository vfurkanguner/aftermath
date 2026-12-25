// Phase 14 (remote access), Task 9: the access table, the caller context and project grants on
// every RPC and stream a paired device makes over the LAN.
//
// How this can fail (written before the code):
// - a tag has no access class and is served to anyone (or the table and the served group drift and
//   the server still boots): the boot must refuse with `access-table: …`;
// - a non-owner sees an ungranted project anywhere a list is built: the workspace, search (a term
//   only in that project), bookmarks, usage per project and top threads, the board, the dock head;
// - a resolver trusts a client-supplied project id: a thread, card, terminal or worktree id of an
//   ungranted project passes because the payload names a granted project (or none);
// - a denial differs from a missing id (tag, fields or wording), so a non-owner can probe which ids
//   exist;
// - a `host-only` tag (access management, the host's sign-in, Claude accounts, diagnostics, shell
//   actions, layouts) answers a remote caller, even the owner's own Mac;
// - an `owner-remote` tag (app-wide settings, adding projects, the host directory picker) answers a
//   person, or refuses the owner's own Mac;
// - a person uses another account's upload (by id) in a message, a card or a grant;
// - a person in a granted project cannot actually work there (chat, approval, terminal, board move,
//   attachment upload), or one action starts two runs on the host;
// - an ungrant leaves a running stream (a chat, a terminal) open past 1 s, ends it with something a
//   client cannot tell apart from a network error, or a grant needs a reconnect to show.
//
// Remote final wave (written before the code; how each can fail):
// - I3: a person attaches to, holds, resizes or closes the owner's terminal (only Open and Write are
//   refused today), or `ListTerminals` lists the owner's shells to them; or the refusal comes after
//   the attach already replayed the scrollback; or the owner's own Mac (B) is refused too;
// - I2: a filtered stream (`WatchUsage`) set up for a grow AFTER a later shrink's setup (the
//   dev-only hold `AFTERMATH_TEST_SCOPED_GROW_HOLD_MS` makes that order certain) pushes itself, ends
//   the newer subscription and keeps serving the removed project.
//
// The rig: host A signed in as the owner (fake auth Worker), remote access on (loopback bind, a per-test
// service type), projects alpha (A's fixture repo) and beta; devices are paired by writing the rows
// pairing writes (Task 5 is not built yet): B is the owner's own Mac, C belongs to "Ayşe", granted
// alpha only. B and C speak to A's LAN `/rpc` from this process with their device keys.
import { showSidebarTab } from "./helpers/sidebar-tab";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import WebSocket from "ws";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, rpcCard, rpcMove, streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { launchApp, makeTempHome, type Launched } from "./helpers/launch";
import { media } from "./helpers/media";
import { rawRpc, rpcSession } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS, BOOT_FAILED_TITLE } from "./helpers/phase14";
import { openColumn } from "./helpers/phase11";
import { openThreadPanel } from "./helpers/phase10";
import { addProjectRpc, createSharedThread, createThread, openSettings, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { lanRequest, lanUpgrade, makeDevice, type RawAnswer, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { inputsOf, seedTestReport, simctlVerbs, STAND_IN_RUNTIME, standInDevices as makeStandIns } from "./helpers/phase14-devices";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

// Parallel: every test launches its own instances, issuer, browser and scratch dirs and the
// afterEach disposes them, so no test reads what another left. (Serial stopped at the first
// failure and hid the tests after it.)
test.describe.configure({ mode: "parallel" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values

/** Ungrant and revoke reach live sockets within this (spec). */
const REVOKE_REACH_MS = 1_000;
const DB_FILE = "aftermath.db";
const PERSON_NAME = "Ayşe";
const DROPPED_TAG = "SendMessage";
/** `AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS` for the race test, and when inside it the ungrant lands. */
const CHECK_DELAY_MS = 2_000;
const UNGRANT_INSIDE_WINDOW_MS = 300;
/** `SEARCH_GROUP_LIMIT` (`packages/contracts/src/search.ts`). */
const SEARCH_GROUP_LIMIT = 8;
const ACCESS_TABLE_PREFIX = "access-table:";
const UPLOAD_CHUNK_BYTES = 256 * 1024;
/** I2: `AFTERMATH_TEST_SCOPED_GROW_HOLD_MS`, and the line the server prints when the hold starts (`filters.ts`). */
const GROW_HOLD_MS = 3_000;
const GROW_HELD_LOG = "[remote] scoped-stream grow setup held";
/** Past the hold, the held setup has run (or been dropped) by then. */
const GROW_SETTLE_MS = GROW_HOLD_MS + 2_000;

/**
 * The spec's classes, restated per tag from the spec's table (E2E cannot import the app): what a
 * remote caller may call. Every `host-only` tag fails from B and C; every `owner-remote` tag fails
 * from C and works from B. Payloads are valid and harmless: a broken guard would run them, so they
 * name ids that do not exist wherever an id is asked.
 */
const NO_ID = "no-such-id";
const HOST_ONLY: Record<string, unknown> = {
  WatchAccounts: {},
  CreateAccount: { kind: "claude", name: "x", shareSetup: false },
  RenameAccount: { accountId: NO_ID, name: "x" },
  SetDefaultAccount: { kind: "claude", accountId: NO_ID },
  RemoveAccount: { accountId: NO_ID },
  RelinkAccountSetup: { accountId: NO_ID, entry: "CLAUDE.md" },
  CheckAccountLogin: { accountId: NO_ID },
  OpenAccountTerminal: { accountId: NO_ID, action: "login", cols: 80, rows: 24 },
  DetectAgents: {},
  GetServerStats: {},
  AuthStart: { method: "passkey" },
  AuthCancel: {},
  AuthState: {},
  AuthAttempt: {},
  GetSignInOptions: {},
  SignOut: {},
  ListPasskeys: {},
  DeletePasskey: { id: NO_ID },
  GetDiagnostics: { gc: false },
  GetLayout: {},
  SaveLayout: { layout: { version: 0, dockview: {} } },
  SetRemoteAccess: { on: false },
  WatchRemoteHost: {},
  WatchShellEvents: {},
  SendTestNotification: {},
  InstallReleaseUpdate: {},
  SetGrants: { accountId: NO_ID, projectIds: [] },
};
const OWNER_REMOTE: Record<string, unknown> = {
  ListHostDirectory: {},
  GetBoardSettings: {},
  SetBoardSettings: {},
  // C1 dispatcher: turning auto-pull on starts runs by itself: the owner's alone.
  SetBoardAutoPull: { projectId: NO_ID, autoPull: false },
  WatchSettings: {},
  UpdateSettings: {},
  // Task 12: the device panel is `project`-classed now (the `device-*` tests below). Making and
  // deleting Aftermath's own simulators, and listing the runtimes, stay the owner's.
  // Task 5b: Aftermath's own simulators (B gets the handler's own answer: invalid, not-found).
  ListSimulatorOptions: {},
  CreateSimulator: { runtime: NO_ID, deviceType: NO_ID, name: "x" },
  DeleteSimulator: { udid: NO_ID },
};
/** `AddProject` is owner-remote too; it is judged in `access-add-project-host-picker` (it adds). */

// ---------------------------------------------------------------- the rig

type Device = ReturnType<typeof makeDevice> & { accountId: string };
type Rig = {
  a: Instance;
  port: number;
  hostId: string;
  alpha: string;
  /** Task 12: alpha's folder on A (a build to install, an image to grant). */
  alphaPath: string;
  beta: string;
  betaRepo: string;
  b: Device;
  c: Device;
};

let live: Instance[] = [];
let launchedRaw: Launched[] = [];
let sessions: RemoteSession[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let scratch: string[] = [];

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of sessions) s.close();
  sessions = [];
  await disposeInstances(live);
  live = [];
  for (const l of launchedRaw) await l.cleanup().catch(() => undefined);
  launchedRaw = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});
test.afterAll(() => writeReport());

const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Settings → Sign-in, then a full Aftermath account sign-in as the owner. */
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
  const owner = FAKE_ACCOUNTS.owner;
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${owner.name} · ${owner.email}`, { timeout: UI_MS });
  await inst.page.keyboard.press("Escape");
};

type RemoteHost = { on: boolean; hostId: string | null; port: number | null };

const remoteHostOn = async (page: Page): Promise<RemoteHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => (x as RemoteHost).on), ms: UI_MS })) as RemoteHost[];
  const hit = [...values].reverse().find((h) => h.on);
  if (hit === undefined) throw new Error(`remote access never came on: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

type WorkspaceView = { projects: { project: { id: string; name: string; path: string }; threads: { id: string; title: string }[] }[] };

const localValue = async <T>(page: Page, tag: string, payload: unknown): Promise<T> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${tag} failed on A: ${exit.tag}`);
  return exit.value as T;
};

const setGrants = (page: Page, accountId: string, projectIds: string[]) => localValue(page, "SetGrants", { accountId, projectIds });

const rig = async (extraEnv: Record<string, string> = {}): Promise<Rig> => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-access-"));
  scratch.push(dir);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_AUTH_URL: issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      ...extraEnv,
    },
  });
  live.push(a);
  await signInOwner(a);
  await localValue(a.page, "SetRemoteAccess", { on: true });
  const host = await remoteHostOn(a.page);
  const workspace = (await streamValues(a.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView;
  const alpha = workspace.projects[0]!.project.id;
  const betaRepo = makeBoardRepo();
  scratch.push(dirname(betaRepo));
  const beta = await addProjectRpc(a.page, betaRepo);
  const dbFile = join(a.dataDir, DB_FILE);
  const bKeys = makeDevice();
  const cKeys = makeDevice();
  const b: Device = { ...bKeys, ...seedPairedDevice(dbFile, bKeys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" }) };
  const c: Device = { ...cKeys, ...seedPairedDevice(dbFile, cKeys, { name: PERSON_NAME, kind: "person" }) };
  await setGrants(a.page, c.accountId, [alpha]);
  return { a, port: host.port!, hostId: host.hostId!, alpha, alphaPath: workspace.projects[0]!.project.path, beta, betaRepo, b, c };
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

/** A denial: `NotFound`, and nothing that tells it from a missing id. */
/**
 * Device final wave I6 (owner ruling 2026-12-02): a person never boots a device. The owner (A) opens
 * it in C's chat, then C takes it over there (attributed): the session is then C's to watch and drive.
 */
const ownerOpensForC = async (r: Rig, c: RemoteSession, udid: string, chatKey: string): Promise<{ deviceSessionId: string; stream: string }> => {
  const held = await localValue<{ deviceSessionId: string }>(r.a.page, "OpenDevice", { platform: "ios", id: udid, chatKey });
  return ok<{ deviceSessionId: string; stream: string }>(await c.call("TakeOverDevice", { deviceSessionId: held.deviceSessionId, chatKey }), "C TakeOverDevice");
};

const expectNotFound = (exit: RemoteExit, label: string): Record<string, unknown> => {
  expect(exit.ok, `${label}: must be refused`).toBe(false);
  if (exit.ok) throw new Error("unreachable");
  expect(exit.tag, `${label}: tag`).toBe("NotFound");
  return exit.error ?? {};
};

const sqlite = <T>(r: Rig, query: string, ...params: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(query).all(...params) as T[];
  } finally {
    db.close();
  }
};

/** An echo turn in `threadId` on A, ended. */
const echoTurn = async (r: Rig, threadId: string, text: string): Promise<string> => {
  const turnId = await sendRpc(r.a.page, threadId, text);
  await waitTurnEnd(r.a.dataDir, threadId, turnId);
  return turnId;
};

/** Any RPC socket (a device's, or this Mac's own through `rpcSession`). */
type Caller = { call: (tag: string, payload: unknown) => Promise<RemoteExit> };

const uploadBytes = async (s: Caller, file: string, mime: string): Promise<string> => {
  const bytes = readFileSync(file);
  const { attachmentId } = ok<{ attachmentId: string }>(await s.call("BeginAttachment", { name: basename(file), mime, size: bytes.byteLength }), "BeginAttachment");
  for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
    ok(await s.call("AppendAttachmentChunk", { attachmentId, offset, bytes: chunk.toString("base64") }), "AppendAttachmentChunk");
  }
  ok(await s.call("CommitAttachment", { attachmentId }), "CommitAttachment");
  return attachmentId;
};

/** How a stream ended within `ms` (its tag, or `ended ok`), or `still open` (a refusal that never came). */
const endWithin = async (ended: Promise<RemoteExit>, ms: number): Promise<string> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = new Promise<string>((res) => {
    timer = setTimeout(() => res("still open"), ms);
  });
  try {
    return await Promise.race([ended.then((e) => (e.ok ? "ended ok" : e.tag)), open]);
  } finally {
    clearTimeout(timer);
  }
};

const projectIdsOf = (w: WorkspaceView): string[] => w.projects.map((p) => p.project.id).sort();

// ---------------------------------------------------------------- tests

test("access-isolation-c", async () => {
  const t = "access-isolation-c";
  const r = await rig();
  // Data in both projects, made on A: a thread each with a bookmarked turn (usage too), a card each,
  // and a term that only beta has.
  const term = `zebra${randomBytes(3).toString("hex")}`;
  const alphaThread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  const betaThread = await createSharedThread(r.a.page, r.beta, `${term} beta chat`);
  const alphaTurn = await echoTurn(r, alphaThread.id, "hello alpha");
  const betaTurn = await echoTurn(r, betaThread.id, `hello ${term}`);
  await localValue(r.a.page, "SetBookmark", { threadId: alphaThread.id, turnId: alphaTurn, on: true });
  await localValue(r.a.page, "SetBookmark", { threadId: betaThread.id, turnId: betaTurn, on: true });
  await localValue(r.a.page, "CreateCard", { projectId: r.alpha, column: "backlog", title: "alpha card" });
  await localValue(r.a.page, "CreateCard", { projectId: r.beta, column: "backlog", title: `${term} card` });

  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const search = { query: term, kinds: ["thread", "turn", "card", "file"], projectId: null };
  // The owner's own Mac finds the term (so C's empty answer is the grant, not an index lag).
  let bHits: { projectId: string }[] = [];
  await expect
    .poll(async () => {
      bHits = ok<{ hits: { projectId: string }[] }>(await b.call("Search", search), "B Search").hits;
      return bHits.filter((h) => h.projectId === r.beta).length;
    }, { timeout: UI_MS })
    .toBeGreaterThan(0);
  const cSearch = ok<{ hits: { projectId: string; id: string }[] }>(await c.call("Search", search), "C Search");
  expect(cSearch.hits).toEqual([]);
  const cSearchBeta = await c.call("Search", { ...search, projectId: r.beta });

  const cWorkspace = ok<WorkspaceView>(await c.call("WatchWorkspace", {}), "C WatchWorkspace");
  const bWorkspace = ok<WorkspaceView>(await b.call("WatchWorkspace", {}), "B WatchWorkspace");
  expect(projectIdsOf(cWorkspace)).toEqual([r.alpha]);
  expect(projectIdsOf(bWorkspace)).toEqual([r.alpha, r.beta].sort());

  const cBookmarks = ok<{ projectId: string; threadId: string }[]>(await c.call("ListBookmarks", { threadId: null }), "C ListBookmarks");
  expect(cBookmarks.map((x) => x.threadId)).toEqual([alphaThread.id]);
  const cBetaBookmarks = await c.call("ListBookmarks", { threadId: betaThread.id });

  const today = new Date().toISOString().slice(0, 10);
  const usagePayload = { timeZone: "UTC", endDay: today, range: "30d" };
  const cUsage = ok<{ byProject: { projectId: string }[]; topThreads: { projectId: string }[] }>(await c.call("GetUsageSummary", usagePayload), "C usage");
  const bUsage = ok<{ byProject: { projectId: string }[] }>(await b.call("GetUsageSummary", usagePayload), "B usage");
  expect(cUsage.byProject.every((p) => p.projectId === r.alpha)).toBe(true);
  expect(cUsage.topThreads.every((p) => p.projectId === r.alpha)).toBe(true);
  expect(bUsage.byProject.some((p) => p.projectId === r.beta)).toBe(true);

  const cBoardAlpha = ok<{ projectId: string; cards: { title: string }[] }>(await c.call("WatchBoard", { projectId: r.alpha }), "C board alpha");
  expect(cBoardAlpha.cards.map((x) => x.title)).toEqual(["alpha card"]);
  const cBoardBeta = await c.call("WatchBoard", { projectId: r.beta });
  const cHeadAlpha = await c.call("GetProjectHead", { projectId: r.alpha });
  const cHeadBeta = await c.call("GetProjectHead", { projectId: r.beta });
  expect(cHeadAlpha.ok).toBe(true);
  const cTerminals = ok<{ projectId: string | null }[]>(await c.call("ListTerminals", {}), "C ListTerminals");
  expect(cTerminals.every((x) => x.projectId === r.alpha)).toBe(true);

  expectNotFound(cSearchBeta, "C Search in beta");
  expectNotFound(cBetaBookmarks, "C bookmarks of a beta thread");
  expectNotFound(cBoardBeta, "C board of beta");
  expectNotFound(cHeadBeta, "C dock head of beta");
  await screenshot(r.a.page, t, "host");
  evidence(t, {
    alpha: r.alpha,
    beta: r.beta,
    term,
    ownerSearchBetaHits: bHits.filter((h) => h.projectId === r.beta).length,
    personSearch: cSearch.hits,
    personSearchBeta: cSearchBeta,
    personWorkspace: projectIdsOf(cWorkspace),
    ownerWorkspace: projectIdsOf(bWorkspace),
    personBookmarks: cBookmarks,
    personBookmarksOfBeta: cBetaBookmarks,
    personUsageByProject: cUsage.byProject.map((p) => p.projectId),
    personUsageTopThreads: cUsage.topThreads.map((p) => p.projectId),
    ownerUsageByProject: bUsage.byProject.map((p) => p.projectId),
    personBoardAlpha: cBoardAlpha.cards.map((x) => x.title),
    personBoardBeta: cBoardBeta,
    personDockHeadAlpha: cHeadAlpha,
    personDockHeadBeta: cHeadBeta,
    personTerminals: cTerminals,
  });
});

test("access-same-notfound", async () => {
  const t = "access-same-notfound";
  const r = await rig();
  const betaThread = await createSharedThread(r.a.page, r.beta, "beta chat");
  const betaCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.beta, column: "backlog", title: "beta card" });
  const betaTerminal = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.beta, cols: 80, rows: 24 });
  // A worktree chat in beta (its worktree row), and an image the owner sent in another beta chat.
  await localValue(r.a.page, "CreateThread", { projectId: r.beta, agent: "claude", model: "haiku", permissionMode: "auto", title: "beta worktree chat", worktree: true });
  const betaWorktree = sqlite<{ id: string }>(r, "SELECT id FROM worktrees WHERE project_id = ?", r.beta)[0]!.id;
  const mediaThread = await createSharedThread(r.a.page, r.beta, "beta media chat");
  const local = await rpcSession(r.a.page);
  const betaImage = await uploadBytes(local, media("red.png"), "image/png");
  local.close();
  const imageTurn = await localValue<{ turnId: string }>(r.a.page, "SendMessage", { threadId: mediaThread.id, text: "echo image", attachmentIds: [betaImage] });
  await waitTurnEnd(r.a.dataDir, mediaThread.id, imageTurn.turnId);
  const alphaThread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  const c = await connect(r, r.c);
  const random = () => `${randomBytes(12).toString("hex")}`;
  const missing = { project: random(), thread: random(), card: random(), terminal: random(), worktree: random(), attachment: random() };
  const noUpload = random();
  // Per id kind: one RPC naming beta's id, and the same RPC naming an id that does not exist.
  const probes: { kind: string; tag: string; payload: (id: string) => unknown; betaId: string; missingId: string }[] = [
    { kind: "project", tag: "CreateThread", payload: (id) => ({ projectId: id, agent: "claude", model: "haiku", permissionMode: "auto", title: "x" }), betaId: r.beta, missingId: missing.project },
    { kind: "project", tag: "GetProjectHead", payload: (id) => ({ projectId: id }), betaId: r.beta, missingId: missing.project },
    { kind: "project", tag: "WatchBoard", payload: (id) => ({ projectId: id }), betaId: r.beta, missingId: missing.project },
    { kind: "project", tag: "OpenTerminal", payload: (id) => ({ projectId: id, cols: 80, rows: 24 }), betaId: r.beta, missingId: missing.project },
    { kind: "thread", tag: "RenameThread", payload: (id) => ({ threadId: id, title: "x" }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "thread", tag: "SendMessage", payload: (id) => ({ threadId: id, text: "x" }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "thread", tag: "SubscribeThread", payload: (id) => ({ threadId: id, afterSeq: 0 }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "thread", tag: "GetDiffSummary", payload: (id) => ({ threadId: id }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "card", tag: "GetCard", payload: (id) => ({ cardId: id }), betaId: betaCard.id, missingId: missing.card },
    { kind: "card", tag: "MoveCard", payload: (id) => ({ cardId: id, toColumn: "todo", toIndex: 0 }), betaId: betaCard.id, missingId: missing.card },
    { kind: "terminal", tag: "WriteTerminal", payload: (id) => ({ terminalId: id, data: "x" }), betaId: betaTerminal.terminalId, missingId: missing.terminal },
    { kind: "terminal", tag: "AttachTerminal", payload: (id) => ({ terminalId: id }), betaId: betaTerminal.terminalId, missingId: missing.terminal },
    { kind: "worktree", tag: "RemoveOrphanWorktree", payload: (id) => ({ worktreeId: id, force: false, deleteBranch: false }), betaId: betaWorktree, missingId: missing.worktree },
    { kind: "approval", tag: "RespondToApproval", payload: (id) => ({ threadId: id, requestId: noUpload, decision: "approve" }), betaId: betaThread.id, missingId: missing.thread },
    // Compound payloads: the project's grant is judged before anything else the payload names.
    { kind: "project + a granted thread", tag: "GetProjectHead", payload: (id) => ({ projectId: id, threadId: alphaThread.id }), betaId: r.beta, missingId: missing.project },
    { kind: "project + a granted thread", tag: "OpenTerminal", payload: (id) => ({ projectId: id, threadId: alphaThread.id, cols: 80, rows: 24 }), betaId: r.beta, missingId: missing.project },
    { kind: "thread + an upload", tag: "SendMessage", payload: (id) => ({ threadId: id, text: "x", attachmentIds: [noUpload] }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "card + an upload", tag: "AddCardImage", payload: (id) => ({ cardId: id, attachmentId: noUpload }), betaId: betaCard.id, missingId: missing.card },
    // Media sources: an image sent in a beta chat, a beta chat's path, a beta card's report.
    { kind: "media: attachment", tag: "GrantMedia", payload: (id) => ({ source: { kind: "attachment", attachmentId: id } }), betaId: betaImage, missingId: missing.attachment },
    { kind: "media: path", tag: "GrantMedia", payload: (id) => ({ source: { kind: "path", threadId: id, path: "src/app.ts" } }), betaId: betaThread.id, missingId: missing.thread },
    { kind: "media: test report", tag: "GrantMedia", payload: (id) => ({ source: { kind: "test-screenshot", cardId: id, path: "shot.png" } }), betaId: betaCard.id, missingId: missing.card },
  ];
  const rows: unknown[] = [];
  for (const p of probes) {
    const ofBeta = expectNotFound(await c.call(p.tag, p.payload(p.betaId)), `${p.tag} with beta's ${p.kind}`);
    const ofMissing = expectNotFound(await c.call(p.tag, p.payload(p.missingId)), `${p.tag} with a missing ${p.kind}`);
    // Identical but for the id the caller sent itself: same fields, same `what`, nothing more.
    expect(Object.keys(ofBeta).sort(), `${p.tag}: fields`).toEqual(Object.keys(ofMissing).sort());
    expect({ ...ofBeta, id: "<id>" }, `${p.tag}: payload`).toEqual({ ...ofMissing, id: "<id>" });
    expect(ofBeta.id, `${p.tag}: beta's id is echoed back, nothing else`).toBe(p.betaId);
    rows.push({ kind: p.kind, tag: p.tag, ofBeta, ofMissing });
  }
  // Nothing happened in beta.
  const betaEvents = sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?", betaThread.id)[0]!.n;
  expect(betaEvents).toBe(0);
  evidence(t, { probes: rows, betaEventsAfter: betaEvents });
});

test("access-c-does-everything-in-alpha", async () => {
  const t = "access-c-does-everything-in-alpha";
  const r = await rig();
  const c = await connect(r, r.c);

  // Chat with a tool approval: an ask thread, a Bash step, approved by C.
  const thread = ok<{ id: string; projectId: string }>(
    await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's chat" }),
    "CreateThread",
  );
  expect(thread.projectId).toBe(r.alpha);
  const events = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const { turnId } = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "tools please" }), "SendMessage");
  // Stored events carry their type and fields in `body`.
  const isAsk = (e: unknown) => (e as { body?: { type?: string } }).body?.type === "approval-request";
  const asked = await events.waitFor((v) => v.some(isAsk));
  const request = (asked.find(isAsk) as { body: { requestId: string } }).body;
  ok(await c.call("RespondToApproval", { threadId: thread.id, requestId: request.requestId, decision: "approve" }), "RespondToApproval");
  const end = await waitTurnEnd(r.a.dataDir, thread.id, turnId);
  expect(end.type).toBe("turn-completed");

  // An attachment uploaded by C (bytes over the wire), sent in C's message.
  const attachmentId = await uploadBytes(c, media("red.png"), "image/png");
  const withImage = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "echo with an image", attachmentIds: [attachmentId] }), "SendMessage + image");
  await waitTurnEnd(r.a.dataDir, thread.id, withImage.turnId);
  const bound = sqlite<{ threadId: string | null }>(r, "SELECT thread_id AS threadId FROM attachments WHERE id = ?", attachmentId);
  expect(bound).toEqual([{ threadId: thread.id }]);
  // An upload by someone else (the owner's B) is not C's to use.
  const b = await connect(r, r.b);
  const ownersUpload = await uploadBytes(b, media("red.png"), "image/png");
  const foreign = await c.call("SendMessage", { threadId: thread.id, text: "echo foreign", attachmentIds: [ownersUpload] });
  const foreignDenied = expectNotFound(foreign, "C sends B's upload");

  // A terminal in alpha (Task 5b round 5 + remote final wave I3, owner rulings): C opens none and
  // types into none, and the owner's shell there is not C's to watch either (access-terminals-owner-only).
  const openRefused = await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(openRefused.ok ? "opened" : openRefused.tag, "C opens no terminal").toBe("OwnerOnlySetting");
  const term = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  const writeRefused = await c.call("WriteTerminal", { terminalId: term.terminalId, data: "echo hi-from-c\n" });
  expect(writeRefused.ok ? "written" : writeRefused.tag, "C types into no terminal").toBe("OwnerOnlySetting");
  const attachRefused = await endWithin(c.stream("AttachTerminal", { terminalId: term.terminalId }).ended, REVOKE_REACH_MS * 3);
  expect.soft(attachRefused, "C watches no terminal").toBe("OwnerOnlySetting");

  // A board move: exactly one run on A.
  const card = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: "echo card from C" }), "CreateCard");
  ok(await c.call("MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard");
  await expect.poll(() => sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", card.id)[0]!.n, { timeout: UI_MS }).toBe(1);
  await new Promise((res) => setTimeout(res, REVOKE_REACH_MS));
  const runs = sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", card.id)[0]!.n;
  expect(runs).toBe(1);

  await screenshot(r.a.page, t, "host");
  evidence(t, {
    thread: thread.id,
    approvalRequest: request.requestId,
    turnEnd: end.type,
    attachmentBoundTo: bound,
    foreignUploadDenied: foreignDenied,
    terminal: term.terminalId,
    terminalRefusals: {
      open: openRefused.ok ? "opened" : openRefused.tag,
      write: writeRefused.ok ? "written" : writeRefused.tag,
      attach: attachRefused,
    },
    card: card.id,
    cardRuns: runs,
  });
});

/**
 * Cloud 4 (teams): a grant carries permissions. A Viewer's grant (project.read) reads the project
 * and nothing more: every write answers the very NotFound a missing id gets. A Member's grant also
 * writes, but board management (deleting a card) stays refused until the grant holds board.manage.
 * Changing what a grant allows never ungrants the project.
 */
test("access-grant-permissions-viewer-member-board", async () => {
  const t = "access-grant-permissions-viewer-member-board";
  const r = await rig();
  const ownerCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha, column: "backlog", title: "owner's card" });
  const ownerThread = await createSharedThread(r.a.page, r.alpha, "owner's chat");
  const missingThread = randomBytes(12).toString("hex");
  const missingCard = randomBytes(12).toString("hex");

  // Viewer.
  await localValue(r.a.page, "SetGrants", { accountId: r.c.accountId, projectIds: [r.alpha], permissions: ["project.read"] });
  const c = await connect(r, r.c);
  const viewerWorkspace = ok<WorkspaceView>(await c.call("WatchWorkspace", {}), "viewer WatchWorkspace");
  expect(projectIdsOf(viewerWorkspace)).toEqual([r.alpha]);
  const viewerBoard = ok<{ cards: { title: string }[] }>(await c.call("WatchBoard", { projectId: r.alpha }), "viewer WatchBoard");
  expect(viewerBoard.cards.map((x) => x.title)).toContain("owner's card");
  ok(await c.call("GetCard", { cardId: ownerCard.id }), "viewer GetCard");
  ok(await c.call("GetProjectHead", { projectId: r.alpha }), "viewer GetProjectHead");

  const viewerWrites: { tag: string; payload: unknown; missing: unknown }[] = [
    { tag: "SendMessage", payload: { threadId: ownerThread.id, text: "x" }, missing: { threadId: missingThread, text: "x" } },
    { tag: "RenameThread", payload: { threadId: ownerThread.id, title: "x" }, missing: { threadId: missingThread, title: "x" } },
    { tag: "MoveCard", payload: { cardId: ownerCard.id, toColumn: "todo", toIndex: 0 }, missing: { cardId: missingCard, toColumn: "todo", toIndex: 0 } },
    { tag: "DeleteCard", payload: { cardId: ownerCard.id }, missing: { cardId: missingCard } },
  ];
  const refusals: unknown[] = [];
  for (const w of viewerWrites) {
    const refused = expectNotFound(await c.call(w.tag, w.payload), `viewer ${w.tag}`);
    const ofMissing = expectNotFound(await c.call(w.tag, w.missing), `viewer ${w.tag} (missing id)`);
    // A refusal for want of permission looks exactly like an id that does not exist.
    expect({ ...refused, id: "<id>" }, `${w.tag}: same NotFound as a missing id`).toEqual({ ...ofMissing, id: "<id>" });
    refusals.push({ tag: w.tag, refused });
  }
  const viewerCreate = await c.call("CreateCard", { projectId: r.alpha, column: "backlog", title: "viewer's card" });
  expectNotFound(viewerCreate, "viewer CreateCard");
  // Nothing was written by the viewer.
  expect(sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?", ownerThread.id)[0]!.n).toBe(0);
  expect(sqlite<{ title: string }>(r, "SELECT title FROM cards WHERE project_id = ? ORDER BY title", r.alpha).map((x) => x.title)).toEqual(["owner's card"]);
  expect(sqlite<{ title: string }>(r, "SELECT title FROM threads WHERE id = ?", ownerThread.id)[0]!.title).toBe("owner's chat");

  // Member: the same grant, now writing; the board's management stays refused.
  const toMember = await localValue<{ granted: string[]; removed: string[] }>(r.a.page, "SetGrants", {
    accountId: r.c.accountId,
    projectIds: [r.alpha],
    permissions: ["project.read", "project.write"],
  });
  expect(toMember).toEqual({ granted: [], removed: [] });
  const memberCard = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "backlog", title: "member's card" }), "member CreateCard");
  ok(await c.call("RenameThread", { threadId: ownerThread.id, title: "renamed by member" }), "member RenameThread");
  expect(sqlite<{ title: string }>(r, "SELECT title FROM threads WHERE id = ?", ownerThread.id)[0]!.title).toBe("renamed by member");
  expectNotFound(await c.call("DeleteCard", { cardId: memberCard.id }), "member DeleteCard");
  expect(sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM cards WHERE id = ?", memberCard.id)[0]!.n).toBe(1);

  // Board management: now the card can be deleted.
  await localValue(r.a.page, "SetGrants", { accountId: r.c.accountId, projectIds: [r.alpha], permissions: ["board.manage"] });
  ok(await c.call("DeleteCard", { cardId: memberCard.id }), "board manager DeleteCard");
  await expect.poll(() => sqlite<{ n: number }>(r, "SELECT COUNT(*) AS n FROM cards WHERE id = ?", memberCard.id)[0]!.n, { timeout: UI_MS }).toBe(0);
  // Every grant change kept the project: C still sees exactly alpha.
  expect(projectIdsOf(ok<WorkspaceView>(await c.call("WatchWorkspace", {}), "WatchWorkspace after"))).toEqual([r.alpha]);
  const stored = sqlite<{ permissions: string }>(r, "SELECT permissions FROM remote_grants WHERE account_id = ? AND project_id = ?", r.c.accountId, r.alpha);
  expect(stored).toEqual([{ permissions: "project.read project.write board.manage" }]);

  await screenshot(r.a.page, t, "host");
  evidence(t, { viewerRefusals: refusals, viewerCreate, memberCard: memberCard.id, stored });
});

test("access-host-only-from-b-and-c", async () => {
  const t = "access-host-only-from-b-and-c";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const rows: unknown[] = [];
  for (const [tag, payload] of Object.entries(HOST_ONLY)) {
    const fromB = await b.call(tag, payload);
    const fromC = await c.call(tag, payload);
    expectNotFound(fromB, `${tag} from B (owner's Mac)`);
    expectNotFound(fromC, `${tag} from C`);
    expect(fromB, `${tag}: B and C refused alike`).toEqual(fromC);
    rows.push({ tag, fromB, fromC });
  }
  // The host is unchanged: still signed in, remote access still on, nobody granted anything new.
  const host = await remoteHostOn(r.a.page);
  expect(host.on).toBe(true);
  const grants = sqlite<{ accountId: string; projectId: string }>(r, "SELECT account_id AS accountId, project_id AS projectId FROM remote_grants");
  expect(grants).toEqual([{ accountId: r.c.accountId, projectId: r.alpha }]);
  evidence(t, { refused: rows, hostStillOn: host.on, grants });
});

test("access-owner-remote", async () => {
  const t = "access-owner-remote";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const rows: unknown[] = [];
  for (const [tag, payload] of Object.entries(OWNER_REMOTE)) {
    const fromC = await c.call(tag, payload);
    const fromB = await b.call(tag, payload);
    const denied = expectNotFound(fromC, `${tag} from C`);
    // B reaches the handler: it either works or fails on its own terms (a device that does not
    // exist), never with the guard's refusal.
    expect(fromB, `${tag} from B must not get C's refusal`).not.toEqual(fromC);
    rows.push({ tag, fromB, fromC: denied });
  }
  evidence(t, { calls: rows });
});

// C1 dispatcher (owner ruling "only me"): a Todo card whose prompt a person wrote is started by the
// dispatcher as that person (sandboxed, asking), never as this Mac. Fails if the run starts as
// "local": the owner's card runs in `auto`, so its Write would go through without asking.
test("access-dispatcher-runs-non-owner-card-as-them", async () => {
  const t = "access-dispatcher-runs-non-owner-card-as-them";
  const r = await rig();
  const c = await connect(r, r.c);
  // The owner's card (mode `auto`), in Backlog: nothing starts it yet.
  const card = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha, column: "backlog", title: "card-write task" });
  expect(sqlite<{ a: string | null }>(r, "SELECT non_owner_author AS a FROM cards WHERE id = ?", card.id)).toEqual([{ a: null }]);
  // C rewrites its description, then the owner moves it to Todo with auto-pull on.
  ok(await c.call("UpdateCard", { cardId: card.id, description: "written by C" }), "C UpdateCard");
  expect(sqlite<{ a: string | null }>(r, "SELECT non_owner_author AS a FROM cards WHERE id = ?", card.id)).toEqual([
    { a: r.c.accountId },
  ]);
  // A card C makes is recorded as C's too.
  const own = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "backlog", title: "echo from C" }), "C CreateCard");
  expect(sqlite<{ a: string | null }>(r, "SELECT non_owner_author AS a FROM cards WHERE id = ?", own.id)).toEqual([
    { a: r.c.accountId },
  ]);
  await localValue(r.a.page, "SetBoardAutoPull", { projectId: r.alpha, autoPull: true });
  await rpcMove(r.a.page, card.id, "todo", 0);
  // Dispatched as C: forced to ask, so the Write waits for an approval instead of going through.
  await expect
    .poll(
      async () => {
        const d = await localValue<{ card: { column: string; badge: string | null } }>(r.a.page, "GetCard", { cardId: card.id });
        return `${d.card.column}:${d.card.badge}`;
      },
      { timeout: UI_MS * 6, intervals: [250] },
    )
    .toBe("in_progress:needs-approval");
  const detail = await localValue<{ activity: { text: string }[] }>(r.a.page, "GetCard", { cardId: card.id });
  expect(detail.activity.map((a) => a.text)).toContain("Started by the dispatcher");
  evidence(t, { cardId: card.id, nonOwnerAuthor: "c", badge: "needs-approval" });
});

test("access-add-project-host-picker", async () => {
  const t = "access-add-project-host-picker";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const newRepo = makeBoardRepo();
  scratch.push(dirname(newRepo));
  // B browses A's directories: A's home first, then the folder that holds the new repo.
  const home = ok<{ path: string; entries: { name: string; path: string; git: boolean }[] }>(await b.call("ListHostDirectory", {}), "B home listing");
  expect(home.path).toBe(realpathSync(r.a.home));
  const parent = ok<{ path: string; entries: { name: string; path: string; git: boolean }[] }>(
    await b.call("ListHostDirectory", { path: dirname(newRepo) }),
    "B parent listing",
  );
  const entry = parent.entries.find((e) => e.name === basename(newRepo));
  expect(entry?.git).toBe(true);
  const added = ok<{ id: string; path: string }>(await b.call("AddProject", { path: entry!.path }), "B AddProject");
  expect(added.path).toBe(realpathSync(newRepo));
  const bWorkspace = ok<WorkspaceView>(await b.call("WatchWorkspace", {}), "B workspace");
  expect(projectIdsOf(bWorkspace)).toContain(added.id);
  // A shows it too.
  await showSidebarTab(r.a.page, "projects");
  await expect(r.a.page.getByTestId("sidebar-project")).toHaveCount(3, { timeout: UI_MS });
  // C may not browse or add.
  const cList = expectNotFound(await c.call("ListHostDirectory", {}), "C ListHostDirectory");
  const cAdd = expectNotFound(await c.call("AddProject", { path: realpathSync(newRepo) }), "C AddProject");
  // A relative path from a remote Mac is never resolved against the server's cwd.
  const relative = await b.call("AddProject", { path: basename(newRepo) });
  expect(relative.ok).toBe(false);
  await screenshot(r.a.page, t, "host-after-add");
  evidence(t, { home: home.path, parent: parent.path, entry, added, personList: cList, personAdd: cAdd, relative });
});

test("access-boot-check", async () => {
  const t = "access-boot-check";
  const { home, dataDir } = makeTempHome();
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, AFTERMATH_TEST_DROP_ACCESS_TAG: DROPPED_TAG },
    { home, dataDir: target() === "packaged" ? undefined : join(dirname(home), "data") },
  );
  launchedRaw.push(launched);
  await expect(launched.page.locator("h1")).toHaveText(BOOT_FAILED_TITLE, { timeout: UI_MS });
  const message = (await launched.page.locator("pre").textContent()) ?? "";
  expect(message.startsWith(ACCESS_TABLE_PREFIX), message).toBe(true);
  expect(message).toContain(DROPPED_TAG);
  await screenshot(launched.page, t, "refused");
  evidence(t, { dropped: DROPPED_TAG, message });
});

test("access-live-ungrant", async () => {
  const t = "access-live-ungrant";
  const r = await rig();
  const c = await connect(r, r.c);
  const thread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  await echoTurn(r, thread.id, "hello");
  // Remote final wave I3: a person holds no terminal stream any more; alpha's board is the second
  // project stream (a different handler than the chat's) that the ungrant must end.
  const chat = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const board = c.stream("WatchBoard", { projectId: r.alpha });
  const self = c.stream("WatchRemoteSelf", {});
  await chat.waitFor((v) => v.length > 0);
  await board.waitFor((v) => v.length > 0);
  await self.waitFor((v) => v.length > 0);
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const [chatEnd, termEnd] = await Promise.all([chat.ended, board.ended]);
  const chatMs = chatEnd.at - ungrantAt;
  const termMs = termEnd.at - ungrantAt;
  for (const [label, end] of [["chat", chatEnd], ["board", termEnd]] as const) {
    expect(end.ok, `${label} must end with a failure`).toBe(false);
    if (end.ok) continue;
    expect(end.tag, label).toBe("AccessRemoved");
    expect(end.error?.projectId, label).toBe(r.alpha);
  }
  expect(chatMs).toBeLessThanOrEqual(REVOKE_REACH_MS);
  expect(termMs).toBeLessThanOrEqual(REVOKE_REACH_MS);
  // The account's own stream stays and says what changed.
  const changed = await self.waitFor((v) => v.some((e) => (e as { type?: string }).type === "access-changed"));
  const event = changed.find((e) => (e as { type?: string }).type === "access-changed");
  expect(event).toEqual({ type: "access-changed", granted: [], removed: [r.alpha] });
  // Later calls in alpha are refused like a missing id.
  const after = expectNotFound(await c.call("SubscribeThread", { threadId: thread.id, afterSeq: 0 }), "C after ungrant");
  evidence(t, { ungrantAt, chatEnd, boardEnd: termEnd, chatMs, boardMs: termMs, budgetMs: REVOKE_REACH_MS, selfEvent: event, afterUngrant: after });
  // Deferred to Task 7 (no remote window yet): C's window shows `Access to alpha was removed`.
});

test("access-thread-private-until-shared", async () => {
  const t = "access-thread-private-until-shared";
  const r = await rig();
  const c = await connect(r, r.c);
  const term = `quokka${randomBytes(3).toString("hex")}`;
  const thread = await createThread(r.a.page, r.alpha, `${term} plan`);
  const turnId = await echoTurn(r, thread.id, `hello ${term}`);
  await localValue(r.a.page, "SetBookmark", { threadId: thread.id, turnId, on: true });
  const b = await connect(r, r.b);
  const search = { query: term, kinds: ["thread", "turn"], projectId: r.alpha };
  await expect.poll(async () => ok<{ hits: unknown[] }>(await b.call("Search", search), "B Search").hits.length, { timeout: UI_MS }).toBe(2);
  const today = new Date().toISOString().slice(0, 10);
  const threadsOf = (w: unknown) => (w as { projects: { threads: { id: string }[] }[] }).projects.flatMap((p) => p.threads.map((x) => x.id));
  /** Everywhere the person could meet the thread: how many times it shows up in each. */
  const seen = async () => ({
    threads: threadsOf(ok(await c.call("WatchWorkspace", {}), "C workspace")).filter((id) => id === thread.id).length,
    search: ok<{ hits: unknown[] }>(await c.call("Search", search), "C Search").hits.length,
    searchAll: ok<{ hits: unknown[] }>(await c.call("Search", { ...search, projectId: null }), "C Search all").hits.length,
    bookmarks: ok<unknown[]>(await c.call("ListBookmarks", { threadId: null }), "C bookmarks").length,
    usage: ok<{ topThreads: unknown[] }>(await c.call("GetUsageSummary", { timeZone: "UTC", endDay: today, range: "30d" }), "C usage").topThreads.length,
  });
  const NONE = { threads: 0, search: 0, searchAll: 0, bookmarks: 0, usage: 0 };
  const refusals = async () => {
    for (const [tag, payload] of [
      ["SubscribeThread", { threadId: thread.id, afterSeq: 0 }],
      ["SendMessage", { threadId: thread.id, text: "x" }],
      ["GetDiffSummary", { threadId: thread.id }],
      ["SetThreadShared", { threadId: thread.id, shared: true }],
      ["GrantMedia", { source: { kind: "path", threadId: thread.id, path: "src/app.ts" } }],
      ["GetProjectHead", { projectId: r.alpha, threadId: thread.id }],
    ] as const) {
      expect(expectNotFound(await c.call(tag, payload), `C ${tag}`).id, tag).toBe(thread.id);
    }
  };
  // How it starts: the person has the project, and no trace of the thread.
  expect(await seen()).toEqual(NONE);
  await refusals();

  // The owner shares it from the header: it shows up without a reconnect.
  const workspace = c.stream("WatchWorkspace", {});
  await workspace.waitFor((v) => v.length > 0);
  const panel = await openThreadPanel(r.a.page, { ...thread, projectId: r.alpha });
  await panel.getByTestId("thread-share-button").click();
  const share = r.a.page.getByTestId("share-menu");
  await expect(share.getByTestId("share-private")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await screenshot(r.a.page, t, "private");
  await share.getByTestId("share-project").click();
  await expect(share.getByTestId("share-project")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await screenshot(r.a.page, t, "shared");
  await workspace.waitFor((v) => threadsOf(v.at(-1)).includes(thread.id), UI_MS);
  expect(await seen()).toEqual({ threads: 1, search: 2, searchAll: 2, bookmarks: 1, usage: 1 });
  // Reading it does not let them take it back: only the owner, or whoever started it.
  const refused = await c.call("SetThreadShared", { threadId: thread.id, shared: false });
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.tag).toBe("OwnerOnlySetting");

  // Taken back while they read it: the stream ends as for a missing thread, the project stays.
  const chat = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const board = c.stream("WatchBoard", { projectId: r.alpha });
  await chat.waitFor((v) => v.length > 0);
  await board.waitFor((v) => v.length > 0);
  const at = Date.now();
  await share.getByTestId("share-private").click();
  const end = await chat.ended;
  expect(end.ok).toBe(false);
  if (!end.ok) expect(end.tag).toBe("NotFound");
  expect(end.at - at).toBeLessThanOrEqual(REVOKE_REACH_MS);
  await workspace.waitFor((v) => !threadsOf(v.at(-1)).includes(thread.id), UI_MS);
  expect(await seen()).toEqual(NONE);
  await refusals();
  ok(await c.call("GetProjectHead", { projectId: r.alpha }), "C still has the project");

  // What the person starts is theirs and the owner's; they share it themselves.
  const theirs = ok<{ id: string; private?: true; startedBy?: { name: string } }>(
    await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's chat" }),
    "C CreateThread",
  );
  expect(theirs).toMatchObject({ private: true, startedBy: { name: PERSON_NAME } });
  expect(threadsOf(ok(await c.call("WatchWorkspace", {}), "C workspace"))).toEqual([theirs.id]);
  expect(threadsOf(ok(await b.call("WatchWorkspace", {}), "B workspace"))).toContain(theirs.id);
  expect(ok<{ private?: true }>(await c.call("SetThreadShared", { threadId: theirs.id, shared: true }), "C shares").private).toBeUndefined();
  evidence(t, { endedMs: end.at - at, end });
});

test("access-live-grant", async () => {
  const t = "access-live-grant";
  const r = await rig();
  const c = await connect(r, r.c);
  const workspace = c.stream("WatchWorkspace", {});
  const self = c.stream("WatchRemoteSelf", {});
  await workspace.waitFor((v) => v.length > 0);
  const first = await self.waitFor((v) => v.length > 0);
  expect(first[0]).toEqual({ type: "self", accountId: r.c.accountId, name: PERSON_NAME, isOwner: false, grants: [r.alpha] });
  expect(projectIdsOf(workspace.values[0] as WorkspaceView)).toEqual([r.alpha]);
  const grantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, [r.alpha, r.beta]);
  await workspace.waitFor((v) => projectIdsOf(v.at(-1) as WorkspaceView).includes(r.beta), UI_MS);
  const shownMs = Date.now() - grantAt;
  const changed = await self.waitFor((v) => v.some((e) => (e as { type?: string }).type === "access-changed"));
  const event = changed.find((e) => (e as { type?: string }).type === "access-changed");
  expect(event).toEqual({ type: "access-changed", granted: [r.beta], removed: [] });
  // Same socket throughout: no reconnect.
  const board = ok<{ projectId: string }>(await c.call("WatchBoard", { projectId: r.beta }), "C board of beta after the grant");
  expect(board.projectId).toBe(r.beta);
  evidence(t, { grantAt, shownMs, workspace: (workspace.values as WorkspaceView[]).map(projectIdsOf), selfEvents: self.values });
});

test("access-ungrant-during-check", async () => {
  // Review I1: an ungrant landing after a stream passed its grant check must still end it, and
  // nothing of the project may reach the person. The dev-only delay holds every remote call
  // between its check and its handler. The thread has content, so any build that serves the
  // stream before the ungrant (the pre-fix code has no hold: check, register, replay at once)
  // fails on `values` not being empty.
  const t = "access-ungrant-during-check";
  const r = await rig({ AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS: String(CHECK_DELAY_MS) });
  const thread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  await echoTurn(r, thread.id, "hello alpha");
  const c = await connect(r, r.c);
  const opened = Date.now();
  const chat = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  await new Promise((res) => setTimeout(res, UNGRANT_INSIDE_WINDOW_MS));
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const end = await chat.ended;
  const endedMs = end.at - ungrantAt;
  // Still inside the window when the ungrant landed: no value had been served yet.
  expect(ungrantAt - opened).toBeLessThan(CHECK_DELAY_MS);
  expect(chat.values).toEqual([]);
  expect(end.ok).toBe(false);
  if (!end.ok) expect(end.tag).toBe("AccessRemoved");
  expect(endedMs).toBeLessThanOrEqual(REVOKE_REACH_MS);
  evidence(t, { checkDelayMs: CHECK_DELAY_MS, ungrantAfterOpenMs: ungrantAt - opened, end, endedMs, budgetMs: REVOKE_REACH_MS });
});

test("access-search-scoped-before-limit", async () => {
  // Review I3: a person's search is scoped before the per-kind limit, so beta's better or newer
  // hits never crowd alpha's out (nor reveal, by alpha's absence, that beta holds the term).
  const t = "access-search-scoped-before-limit";
  const r = await rig();
  const term = `quokka${randomBytes(3).toString("hex")}`;
  // A longer title ranks lower (bm25 weighs by length): beta's shorter ones win the owner's slots.
  const alphaThread = await createSharedThread(r.a.page, r.alpha, `${term} alpha chat with a much longer title`);
  for (let i = 0; i < SEARCH_GROUP_LIMIT + 1; i += 1) await createSharedThread(r.a.page, r.beta, `${term} beta ${i}`);
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const search = { query: term, kinds: ["thread"], projectId: null };
  let ownerHits: { projectId: string }[] = [];
  await expect
    .poll(async () => {
      ownerHits = ok<{ hits: { projectId: string }[] }>(await b.call("Search", search), "B Search").hits;
      return ownerHits.length;
    }, { timeout: UI_MS })
    .toBe(SEARCH_GROUP_LIMIT);
  // The owner's eight are all beta's (newest first): alpha's would be cut by the limit.
  expect(ownerHits.every((h) => h.projectId === r.beta)).toBe(true);
  const person = ok<{ hits: { projectId: string; id: string }[]; indexPending: number }>(await c.call("Search", search), "C Search");
  expect(person.hits.map((h) => h.id)).toEqual([alphaThread.id]);
  expect(person.indexPending).toBe(0);
  evidence(t, { term, ownerHits: ownerHits.length, personHits: person.hits, personIndexPending: person.indexPending });
});

test("access-ungrant-holds-unary", async () => {
  // Re-review M7: a unary call already past its check when the owner ungrants returns
  // `AccessRemoved`, never its result; `GrantMedia` mints no cap for the person.
  const t = "access-ungrant-holds-unary";
  const r = await rig({ AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS: String(CHECK_DELAY_MS) });
  const thread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  const card = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha, column: "backlog", title: "alpha card" });
  const c = await connect(r, r.c);
  const opened = Date.now();
  const getCard = c.call("GetCard", { cardId: card.id }).then((exit) => ({ exit, at: Date.now() }));
  const grant = c.call("GrantMedia", { source: { kind: "path", threadId: thread.id, path: "src/app.ts" } }).then((exit) => ({ exit, at: Date.now() }));
  await new Promise((res) => setTimeout(res, UNGRANT_INSIDE_WINDOW_MS));
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const [cardEnd, grantEnd] = await Promise.all([getCard, grant]);
  expect(ungrantAt - opened).toBeLessThan(CHECK_DELAY_MS);
  for (const [label, end] of [["GetCard", cardEnd], ["GrantMedia", grantEnd]] as const) {
    expect(end.exit.ok, `${label} must not return its result`).toBe(false);
    if (!end.exit.ok) {
      expect(end.exit.tag, label).toBe("AccessRemoved");
      expect(end.exit.error?.projectId, label).toBe(r.alpha);
    }
    expect(end.at - ungrantAt, `${label} ended within the reach budget`).toBeLessThanOrEqual(REVOKE_REACH_MS);
  }
  evidence(t, {
    checkDelayMs: CHECK_DELAY_MS,
    ungrantAfterOpenMs: ungrantAt - opened,
    getCard: { exit: cardEnd.exit, afterUngrantMs: cardEnd.at - ungrantAt },
    grantMedia: { exit: grantEnd.exit, afterUngrantMs: grantEnd.at - ungrantAt },
    budgetMs: REVOKE_REACH_MS,
  });
});

test("access-refusal-shapes", async () => {
  // Re-review M6: a person cannot tell an owner-remote tag from a host-only one (the same refusal,
  // naming only the tag it sent), and a tag the host does not serve is refused too. An unknown tag
  // never reaches the guard: the RPC server answers it with a defect (the tag list is public).
  const t = "access-refusal-shapes";
  const r = await rig();
  const c = await connect(r, r.c);
  const ownerRemote = expectNotFound(await c.call("GetBoardSettings", {}), "owner-remote from C");
  const hostOnly = expectNotFound(await c.call("GetDiagnostics", { gc: false }), "host-only from C");
  expect(Object.keys(ownerRemote).sort()).toEqual(Object.keys(hostOnly).sort());
  expect({ ...ownerRemote, id: "<tag>" }).toEqual({ ...hostOnly, id: "<tag>" });
  expect(ownerRemote.id).toBe("GetBoardSettings");
  const unknown = await c.call("NoSuchTag", {});
  expect(unknown.ok, "an unknown tag is refused").toBe(false);
  evidence(t, { ownerRemote, hostOnly, unknownTag: unknown });
});

// ---------------------------------------------------------------- Task 12: capability routes and the device panel under grants
//
// How this can fail (written before the code):
// - a cap minted for a `beta` file (by the owner's B) is served when C replays it over its own
//   link, or its refusal differs from an unknown cap's (status, body or headers), so C learns it
//   exists; the same for a card's test report and a device stream (`/files`, `/test-report`,
//   `/device`); or the owner-only interim stays and C cannot fetch an `alpha` cap at all;
// - a device held by a `beta` chat shows in C's list, or its session id answers anything but the
//   `NotFound` an unknown session id gets (close, input, take-over), or opening that device from an
//   `alpha` chat names the beta chat (`DeviceInUse` with its title) instead of answering like a
//   device that does not exist;
// - C cannot open, stream and drive a free device from an `alpha` chat; or can from a `beta` chat
//   or a draft (no project); or can make, delete or list simulators;
// - an ungrant leaves C's device stream open past 1 s, or C's caps (a file, the device) still
//   served after it;
// - a take-over by C is unattributed: the owner's tab says only "In use by …", with no
//   `by Ayşe (remote)`, and no activity line is kept;
// - C's chat turn, or a card run C starts, is offered `aftermath-device` (the owner's is, as the
//   positive control); C answers a `device-install` approval.
//
// A's devices are stand-ins, nothing real: a fake `xcrun` lists two booted simulators in a scratch
// set (every call it gets is logged) and a stand-in helper streams tiny "frames" and logs the input
// it is sent. No simulator or emulator is booted, listed or touched.

const DEVICE_STREAM_PATH = "/device";
const FILES_PATH = "/files";
const TEST_REPORT_PATH = "/test-report";
const JUNK_CAP = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const NO_SESSION = "no-such-session";
/** `DEVICE_MSG_JSON` (contracts). */
const DEVICE_MSG_JSON = 1;
const DEVICE_SERVER = "aftermath-device";
const INSTALL_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/phase-12-install");
const TURN_MS = 120_000;
const CARD_RUN_MS = 120_000;
const POLL_MS = 200;
const TERMINALS = ["turn-completed", "turn-failed", "turn-interrupted"];
const COPY_BY_PERSON = `by ${PERSON_NAME} (remote)`;
/** Headers a refusal may differ in without telling anything (the date, the connection). */
const VOLATILE_HEADERS = new Set(["date", "connection", "keep-alive"]);

/** Stand-in devices for one test (their scratch dir goes with the test). */
const standInDevices = (count?: number) => {
  const s = makeStandIns(count);
  scratch.push(s.dir);
  return s;
};

const signedFor = (r: Rig, d: Device, path: string): Record<string, string> =>
  signedHeaders({ deviceKey: d.deviceKey, deviceId: d.deviceId, hostId: r.hostId, method: "GET", path });

/** A signed `GET` of a cap URL on A's LAN port, as `d`'s Mac would send it. */
const lanGet = (r: Rig, d: Device, path: string): Promise<RawAnswer> => lanRequest(r.port, path, { headers: signedFor(r, d, path) });

/** A signed WebSocket upgrade of a cap URL: 101 when served, else the refusal. */
const lanUpgradeAs = (r: Rig, d: Device, path: string): Promise<RawAnswer> => lanUpgrade(r.port, path, signedFor(r, d, path));

/** What a refusal shows: status, body and every header that is not per-response noise. */
const refusalShape = (a: RawAnswer) => ({
  status: a.status,
  body: a.body.toString("base64"),
  headers: Object.fromEntries(Object.entries(a.headers).filter(([k]) => !VOLATILE_HEADERS.has(k)).sort(([x], [y]) => x.localeCompare(y))),
});

type DeviceStreamTap = {
  readonly controls: Record<string, unknown>[];
  binaries: () => number;
  readonly closed: Promise<{ code: number; at: number }>;
  close: () => void;
};

/** `d`'s device stream over its own signed LAN socket; resolves once the host upgraded it. */
const lanDeviceStream = (r: Rig, d: Device, stream: string): Promise<DeviceStreamTap> =>
  new Promise((resolveTap, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${r.port}${stream}`, { headers: signedFor(r, d, stream), perMessageDeflate: false });
    const controls: Record<string, unknown>[] = [];
    let binaries = 0;
    const closed = new Promise<{ code: number; at: number }>((done) => ws.once("close", (code) => done({ code, at: Date.now() })));
    ws.on("message", (data: Buffer) => {
      if (data[0] === DEVICE_MSG_JSON) controls.push(JSON.parse(data.subarray(1).toString("utf8")) as Record<string, unknown>);
      else binaries += 1;
    });
    ws.once("unexpected-response", (_req, res) => reject(new Error(`device stream refused: ${res.statusCode}`)));
    ws.once("error", reject);
    ws.once("open", () => resolveTap({ controls, binaries: () => binaries, closed, close: () => ws.close() }));
  });

/** A thread on A, made by A's own window. */
/** The owner's, shared with everyone on the project: a thread starts private. */
const ownerThread = async (r: Rig, projectId: string, title: string, permissionMode = "auto"): Promise<{ id: string }> => {
  const thread = await localValue<{ id: string }>(r.a.page, "CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode, title });
  await localValue(r.a.page, "SetThreadShared", { threadId: thread.id, shared: true });
  return thread;
};

test("cap-cross-project-refused", async () => {
  const t = "cap-cross-project-refused";
  const r = await rig();
  const b = await connect(r, r.b);
  // An image in each project, granted by the owner's own Mac (B) from a chat there.
  writeFileSync(join(r.alphaPath, "alpha.png"), readFileSync(media("red.png")));
  writeFileSync(join(r.betaRepo, "beta.png"), readFileSync(media("red.png")));
  const alphaThread = await ownerThread(r, r.alpha, "alpha media");
  const betaThread = await ownerThread(r, r.beta, "beta media");
  const alphaFile = ok<{ url: string }>(await b.call("GrantMedia", { source: { kind: "path", threadId: alphaThread.id, path: "alpha.png" } }), "B grants alpha").url;
  const betaFile = ok<{ url: string }>(await b.call("GrantMedia", { source: { kind: "path", threadId: betaThread.id, path: "beta.png" } }), "B grants beta").url;
  // A kept test report on a card in each project.
  const alphaCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha, column: "backlog", title: "alpha report" });
  const betaCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.beta, column: "backlog", title: "beta report" });
  seedTestReport(r.a.dataDir, alphaCard.id, "ALPHA-REPORT");
  seedTestReport(r.a.dataDir, betaCard.id, "BETA-REPORT");
  const alphaReport = ok<{ url: string }>(await b.call("OpenTestReport", { cardId: alphaCard.id }), "B opens alpha's report").url;
  const betaReport = ok<{ url: string }>(await b.call("OpenTestReport", { cardId: betaCard.id }), "B opens beta's report").url;

  const answers = {
    bFilesBeta: await lanGet(r, r.b, betaFile),
    bReportBeta: await lanGet(r, r.b, betaReport),
    cFilesAlpha: await lanGet(r, r.c, alphaFile),
    cReportAlpha: await lanGet(r, r.c, alphaReport),
    cFilesBeta: await lanGet(r, r.c, betaFile),
    cFilesJunk: await lanGet(r, r.c, `${FILES_PATH}?cap=${JUNK_CAP}`),
    cReportBeta: await lanGet(r, r.c, betaReport),
    cReportJunk: await lanGet(r, r.c, `${TEST_REPORT_PATH}?cap=${JUNK_CAP}`),
  };
  // The owner's Mac is served both projects; C is served alpha (minted by B: the grant decides, not the minter).
  expect(answers.bFilesBeta.status).toBe(200);
  expect(answers.bReportBeta.body.toString("utf8")).toContain("BETA-REPORT");
  expect(answers.cFilesAlpha.status, "C fetches an alpha image").toBe(200);
  expect(answers.cReportAlpha.body.toString("utf8"), "C reads an alpha report").toContain("ALPHA-REPORT");
  // Beta's caps are refused to C exactly as caps that never existed.
  expect(answers.cFilesBeta.status).toBe(404);
  expect(refusalShape(answers.cFilesBeta), "a beta image cap reads like a bad cap").toEqual(refusalShape(answers.cFilesJunk));
  expect(answers.cReportBeta.status).toBe(404);
  expect(refusalShape(answers.cReportBeta), "a beta report cap reads like a bad cap").toEqual(refusalShape(answers.cReportJunk));
  evidence(t, {
    statuses: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v.status])),
    betaImageRefusal: refusalShape(answers.cFilesBeta),
    junkImageRefusal: refusalShape(answers.cFilesJunk),
    betaReportRefusal: refusalShape(answers.cReportBeta),
    junkReportRefusal: refusalShape(answers.cReportJunk),
    caps: { alphaFile: alphaFile.split("?")[0], betaFile: betaFile.split("?")[0], alphaReport: alphaReport.split("?")[0], betaReport: betaReport.split("?")[0] },
  });
});

test("device-from-alpha-chat", async () => {
  const t = "device-from-alpha-chat";
  const devices = standInDevices();
  const r = await rig(devices.env);
  const c = await connect(r, r.c);
  const udid = devices.udids[0]!;
  // C lists the free stand-ins, opens one from its own alpha chat, watches and drives it.
  const listed = ok<{ ios: { udid: string; state: string }[] }>(await c.call("ListDevices", {}), "C ListDevices");
  expect(listed.ios.map((d) => d.udid).sort()).toEqual([...devices.udids].sort());
  const thread = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's device chat" }), "C CreateThread");
  // Final wave I6: C's own open of a device nobody runs is refused; the owner's open, then C's take-over, is the way.
  // Closing patch N1: refused `owner-only` ("Only the owner can …"), the one shape every device a
  // person cannot open gets (missing, unbooted, held by a chat they cannot see).
  const cBoot = await c.call("OpenDevice", { platform: "ios", id: udid, chatKey: thread.id });
  expect(cBoot.ok ? "opened" : `${cBoot.tag}:${String((cBoot.error as { reason?: unknown } | undefined)?.reason ?? "")}`, "C never boots a device").toBe("DeviceUnavailable:owner-only");
  const opened = await ownerOpensForC(r, c, udid, thread.id);
  const stream = await lanDeviceStream(r, r.c, opened.stream);
  await expect.poll(() => stream.binaries(), { timeout: UI_MS }).toBeGreaterThan(2);
  const screen = stream.controls.find((m) => m.type === "screen");
  expect(screen, "the stream says the screen").toBeDefined();
  for (const phase of ["down", "up"]) {
    ok(await c.call("DeviceInput", { deviceSessionId: opened.deviceSessionId, event: { type: "touch", phase, x: 100, y: 200 } }), `C touch ${phase}`);
  }
  await expect.poll(() => inputsOf(devices, udid).filter((m) => m.type === "touch").length, { timeout: UI_MS }).toBe(2);

  // Never from a beta chat or a draft (neither is C's project), and never Aftermath's simulators.
  const betaThread = await ownerThread(r, r.beta, "beta chat");
  const fromBeta = expectNotFound(await c.call("OpenDevice", { platform: "ios", id: devices.udids[1], chatKey: betaThread.id }), "C opens from a beta chat");
  const fromDraft = expectNotFound(await c.call("OpenDevice", { platform: "ios", id: devices.udids[1], chatKey: "draft:panel-1" }), "C opens from a draft");
  const fromMissing = expectNotFound(await c.call("OpenDevice", { platform: "ios", id: devices.udids[1], chatKey: NO_ID }), "C opens from no chat");
  expect(fromBeta).toEqual({ ...fromMissing, id: betaThread.id });
  const simulators = {
    ListSimulatorOptions: expectNotFound(await c.call("ListSimulatorOptions", {}), "C lists runtimes"),
    CreateSimulator: expectNotFound(await c.call("CreateSimulator", { runtime: STAND_IN_RUNTIME, deviceType: NO_ID, name: "x" }), "C creates a simulator"),
    DeleteSimulator: expectNotFound(await c.call("DeleteSimulator", { udid }), "C deletes a simulator"),
  };
  ok(await c.call("CloseDevice", { deviceSessionId: opened.deviceSessionId }), "C CloseDevice");
  const end = await stream.closed;
  const verbs = simctlVerbs(devices);
  expect(verbs.filter((v) => v !== "list"), "nothing but listing ever reached simctl").toEqual([]);
  evidence(t, {
    listed: listed.ios.map((d) => ({ udid: d.udid === udid ? "one" : "two", state: d.state })),
    frames: stream.binaries(),
    controls: stream.controls.map((m) => m.type),
    inputs: inputsOf(devices, udid).map((m) => `${String(m.type)}:${String(m.phase)}`),
    refused: { fromBeta, fromDraft, fromMissing, ...simulators },
    closedWith: end.code,
    simctlVerbs: [...new Set(verbs)],
  });
});

test("device-hidden-from-c", async () => {
  const t = "device-hidden-from-c";
  const devices = standInDevices();
  const r = await rig(devices.env);
  const [one, two] = devices.udids as [string, string];
  // The owner's beta chat holds stand-in two.
  const betaThread = await ownerThread(r, r.beta, "beta device chat");
  const held = await localValue<{ deviceSessionId: string; stream: string }>(r.a.page, "OpenDevice", { platform: "ios", id: two, chatKey: betaThread.id });
  const c = await connect(r, r.c);
  const b = await connect(r, r.b);
  const cList = ok<{ ios: { udid: string }[] }>(await c.call("ListDevices", {}), "C ListDevices");
  const bList = ok<{ ios: { udid: string }[] }>(await b.call("ListDevices", {}), "B ListDevices");
  expect(cList.ios.map((d) => d.udid), "C sees only the free device").toEqual([one]);
  expect(bList.ios.map((d) => d.udid).sort(), "the owner's Mac sees both").toEqual([...devices.udids].sort());

  const alphaThread = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's chat" }), "C CreateThread");
  const touch = { type: "touch", phase: "down", x: 1, y: 1 };
  const pairs = {
    CloseDevice: [await c.call("CloseDevice", { deviceSessionId: held.deviceSessionId }), await c.call("CloseDevice", { deviceSessionId: NO_SESSION })],
    DeviceInput: [await c.call("DeviceInput", { deviceSessionId: held.deviceSessionId, event: touch }), await c.call("DeviceInput", { deviceSessionId: NO_SESSION, event: touch })],
    TakeOverDevice: [
      await c.call("TakeOverDevice", { deviceSessionId: held.deviceSessionId, chatKey: alphaThread.id }),
      await c.call("TakeOverDevice", { deviceSessionId: NO_SESSION, chatKey: alphaThread.id }),
    ],
  } as const;
  const shapes: Record<string, unknown> = {};
  for (const [tag, [hidden, missing]] of Object.entries(pairs)) {
    const h = expectNotFound(hidden, `C ${tag} on the beta chat's session`);
    const m = expectNotFound(missing, `C ${tag} on no session`);
    expect({ ...h, id: "<id>" }, `${tag}: a hidden session reads like a missing one`).toEqual({ ...m, id: "<id>" });
    shapes[tag] = { hidden: h, missing: m };
  }
  // Opening the held device from C's alpha chat answers as a device that does not exist (no beta title).
  const openHeld = await c.call("OpenDevice", { platform: "ios", id: two, chatKey: alphaThread.id });
  const openMissing = await c.call("OpenDevice", { platform: "ios", id: "NO-SUCH-UDID", chatKey: alphaThread.id });
  expect(openHeld.ok).toBe(false);
  expect(openHeld, "the held device reads like a missing one").toEqual(openMissing);
  // Closing patch N1: both read "Only the owner can …", which says nothing of existence or holder.
  expect.soft(openHeld.ok ? "opened" : `${openHeld.tag}:${String((openHeld.error as { reason?: unknown } | undefined)?.reason ?? "")}`).toBe("DeviceUnavailable:owner-only");
  expect(JSON.stringify(openHeld)).not.toContain("beta device chat");
  // The beta chat's stream capability: the owner's Mac may use it; C is refused like a bad cap.
  const cUpgrade = await lanUpgradeAs(r, r.c, held.stream);
  const junkUpgrade = await lanUpgradeAs(r, r.c, `${DEVICE_STREAM_PATH}?cap=${JUNK_CAP}`);
  expect(cUpgrade.status).toBe(404);
  expect(refusalShape(cUpgrade), "a beta device cap reads like a bad cap").toEqual(refusalShape(junkUpgrade));
  const bUpgrade = await lanUpgradeAs(r, r.b, held.stream);
  expect(bUpgrade.status, "the owner's Mac streams the beta device").toBe(101);
  // Nothing C did moved or ended the beta chat's session.
  const still = await localValue<{ deviceSessionId: string }>(r.a.page, "OpenDevice", { platform: "ios", id: two, chatKey: betaThread.id });
  expect(still.deviceSessionId).toBe(held.deviceSessionId);
  evidence(t, { cList: cList.ios.length, bList: bList.ios.length, shapes, openHeld, openMissing, cUpgrade: refusalShape(cUpgrade), junkUpgrade: refusalShape(junkUpgrade), bUpgrade: bUpgrade.status });
});

test("access-live-ungrant-device", async () => {
  const t = "access-live-ungrant-device";
  const devices = standInDevices();
  const r = await rig(devices.env);
  const c = await connect(r, r.c);
  writeFileSync(join(r.alphaPath, "alpha.png"), readFileSync(media("red.png")));
  const thread = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's device chat" }), "C CreateThread");
  const file = ok<{ url: string }>(await c.call("GrantMedia", { source: { kind: "path", threadId: thread.id, path: "alpha.png" } }), "C GrantMedia").url;
  expect((await lanGet(r, r.c, file)).status).toBe(200);
  const opened = await ownerOpensForC(r, c, devices.udids[0]!, thread.id);
  const stream = await lanDeviceStream(r, r.c, opened.stream);
  await expect.poll(() => stream.binaries(), { timeout: UI_MS }).toBeGreaterThan(2);
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const end = await stream.closed;
  expect(end.at - ungrantAt, "the device stream ends within the reach budget").toBeLessThanOrEqual(REVOKE_REACH_MS);
  const after = {
    file: (await lanGet(r, r.c, file)).status,
    deviceCap: (await lanUpgradeAs(r, r.c, opened.stream)).status,
    input: await c.call("DeviceInput", { deviceSessionId: opened.deviceSessionId, event: { type: "touch", phase: "down", x: 1, y: 1 } }),
  };
  expect(after.file, "C's alpha file cap is dead").toBe(404);
  expect(after.deviceCap, "C's device cap is dead").toBe(404);
  expectNotFound(after.input, "C's input after the ungrant");
  evidence(t, { endedAfterMs: end.at - ungrantAt, closeCode: end.code, budgetMs: REVOKE_REACH_MS, after });
});

/** A's window: the chat's column with a Device tab (a new one when there is none). */
const deviceTabIn = async (page: Page, threadId: string, title: string): Promise<void> => {
  await page.getByTestId("thread-row").filter({ hasText: title }).first().click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openColumn(page);
  if ((await page.getByTestId("device-tab").count()) > 0) return;
  const card = page.locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await card.count()) === 0) await page.getByTestId("side-new-tab").click();
  await card.click();
  await expect(page.getByTestId("device-tab")).toBeVisible({ timeout: UI_MS });
};

test("attribution-device-take-over", async () => {
  const t = "attribution-device-take-over";
  const devices = standInDevices();
  const r = await rig(devices.env);
  const udid = devices.udids[0]!;
  // The owner's alpha chat shows stand-in one live in its Device tab.
  const ownerChat = await ownerThread(r, r.alpha, "Owner device chat");
  await deviceTabIn(r.a.page, ownerChat.id, "Owner device chat");
  await expect(r.a.page.getByTestId("device-tab")).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await r.a.page.locator(`[data-testid="device-row"][data-id="${udid}"]`).click();
  await expect(r.a.page.getByTestId("device-tab")).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  await screenshot(r.a.page, t, "owner-live");
  // C takes it over into its own alpha chat.
  const c = await connect(r, r.c);
  const cChat = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "Ayşe's chat" }), "C CreateThread");
  const inUse = await c.call("OpenDevice", { platform: "ios", id: udid, chatKey: cChat.id });
  expect(inUse.ok ? "opened" : inUse.tag, "C sees the owner's alpha chat hold it").toBe("DeviceInUse");
  const sessionId = String((inUse as { error?: Record<string, unknown> }).error?.deviceSessionId ?? "");
  ok(await c.call("TakeOverDevice", { deviceSessionId: sessionId, chatKey: cChat.id }), "C TakeOverDevice");
  // The owner's tab says who has it now, and that a remote person took it.
  const inUseView = r.a.page.getByTestId("device-in-use");
  await expect(inUseView).toContainText("In use by Ayşe's chat", { timeout: UI_MS });
  await expect(inUseView).toContainText(COPY_BY_PERSON, { timeout: UI_MS });
  await screenshot(r.a.page, t, "owner-sees-take-over");
  const lines = sqlite<{ text: string; threadId: string | null; actor: string }>(
    r,
    "SELECT text, thread_id AS threadId, actor FROM remote_activity WHERE thread_id = ? ORDER BY at",
    cChat.id,
  );
  expect(lines.map((l) => l.text).some((x) => x.endsWith(COPY_BY_PERSON)), "an activity line names the person").toBe(true);
  // The owner takes it back from A's own window: no attribution on that one.
  await r.a.page.getByTestId("device-take-over").click();
  await expect(r.a.page.getByTestId("device-tab")).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  evidence(t, { inUse: inUse.ok ? "opened" : inUse.tag, activity: lines.map((l) => ({ text: l.text, actor: JSON.parse(l.actor) as unknown })) });
});

/** The `turn_tools` probe's output of a turn (the scripted agent lists the turn's tool servers). */
const toolsOf = (r: Rig, threadId: string, turnId: string): string => {
  const events = storedEvents(r.a.dataDir, threadId).filter((e) => e.turnId === turnId);
  const call = events.find((e) => e.type === "tool-call" && e.body.name === "turn_tools");
  const result = events.find((e) => e.type === "tool-result" && call !== undefined && e.body.toolCallId === call.body.toolCallId);
  return String(result?.body.output ?? "");
};

const asksOf = (r: Rig, threadId: string, turnId: string): { requestId: string; reason: string }[] =>
  storedEvents(r.a.dataDir, threadId)
    .filter((e) => e.turnId === turnId && e.type === "approval-request")
    .map((e) => ({ requestId: String(e.body.requestId), reason: String(e.body.reason) }));

const turnEnded = (r: Rig, threadId: string, turnId: string): boolean =>
  storedEvents(r.a.dataDir, threadId).some((e) => e.turnId === turnId && TERMINALS.includes(e.type));

test("device-nonowner-turns", async () => {
  test.setTimeout(TURN_MS * 6);
  const t = "device-nonowner-turns";
  const devices = standInDevices();
  const r = await rig({ ...devices.env, AFTERMATH_TEST_SCRIPTED_AGENT: INSTALL_FIXTURES_DIR });
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const udid = devices.udids[0]!;
  const thread = await ownerThread(r, r.alpha, "Device chat");
  const opened = await localValue<{ deviceSessionId: string }>(r.a.page, "OpenDevice", { platform: "ios", id: udid, chatKey: thread.id });

  // 1. A chat turn: the owner's has the device tools (positive control); C's has none.
  const ownerTurn = await sendRpc(r.a.page, thread.id, "tools");
  await waitTurnEnd(r.a.dataDir, thread.id, ownerTurn, TURN_MS);
  expect(toolsOf(r, thread.id, ownerTurn), "the owner's turn has aftermath-device").toContain(`${DEVICE_SERVER}:`);
  const personTurn = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "tools" }), "C SendMessage").turnId;
  await waitTurnEnd(r.a.dataDir, thread.id, personTurn, TURN_MS);
  const personTools = toolsOf(r, thread.id, personTurn);
  expect(personTools, "C's turn has a tool list").not.toBe("");
  expect(personTools, "C's turn is not offered aftermath-device").not.toContain(`${DEVICE_SERVER}:`);

  // 2. An owner's install asks; C cannot answer it, the owner's Mac (B) can.
  const build = join(r.alphaPath, "build", "StandIn.app");
  mkdirSync(build, { recursive: true });
  writeFileSync(
    join(build, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.aftermath.standin</string><key>CFBundleExecutable</key><string>StandIn</string></dict></plist>`,
  );
  writeFileSync(join(build, "StandIn"), "#!/bin/sh\n", { mode: 0o755 });
  const installTurn = await sendRpc(r.a.page, thread.id, `install ${build}`);
  await expect.poll(() => asksOf(r, thread.id, installTurn).length > 0 || turnEnded(r, thread.id, installTurn), { timeout: TURN_MS, intervals: [POLL_MS] }).toBe(true);
  const ask = asksOf(r, thread.id, installTurn)[0];
  expect(ask?.reason, "the install asked").toBe("device-install");
  const cAnswer = await c.call("RespondToApproval", { threadId: thread.id, requestId: ask!.requestId, decision: "approve" });
  expect(cAnswer.ok ? "answered" : cAnswer.tag, "C cannot answer an install").toBe("ApprovalOwnerOnly");
  ok(await b.call("RespondToApproval", { threadId: thread.id, requestId: ask!.requestId, decision: "deny" }), "B answers the install");
  await waitTurnEnd(r.a.dataDir, thread.id, installTurn, TURN_MS);

  // 3. A card run C starts gets no device tools, with the device on the card's thread; the
  // owner's own run there does (so C's case is not vacuous).
  const card = await rpcCard(r.a.page, r.alpha, "tools");
  await rpcMove(r.a.page, card.id, "in_progress");
  let cardThread = "";
  await expect
    .poll(async () => {
      cardThread = (await localValue<{ card: { threadId: string | null } }>(r.a.page, "GetCard", { cardId: card.id })).card.threadId ?? "";
      return cardThread !== "";
    }, { timeout: CARD_RUN_MS })
    .toBe(true);
  const columnOf = async () => (await localValue<{ card: { column: string } }>(r.a.page, "GetCard", { cardId: card.id })).card.column;
  await expect.poll(() => storedEvents(r.a.dataDir, cardThread).some((e) => e.type === "turn-completed"), { timeout: CARD_RUN_MS }).toBe(true);
  await expect.poll(columnOf, { timeout: CARD_RUN_MS }).not.toBe("in_progress");
  await localValue(r.a.page, "TakeOverDevice", { deviceSessionId: opened.deviceSessionId, chatKey: cardThread });
  const nextCompleted = async (seen: Set<string>): Promise<string> => {
    let turn = "";
    await expect
      .poll(() => {
        turn = storedEvents(r.a.dataDir, cardThread).find((e) => !seen.has(e.turnId) && e.type === "turn-completed")?.turnId ?? "";
        return turn !== "";
      }, { timeout: CARD_RUN_MS })
      .toBe(true);
    return turn;
  };
  const beforeC = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  ok(await c.call("MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 }), "C moves the card into In progress");
  const cCardTurn = await nextCompleted(beforeC);
  const cCardTools = toolsOf(r, cardThread, cCardTurn);
  expect(cCardTools, "C's card run has a tool list").not.toBe("");
  expect(cCardTools, "C's card run is not offered aftermath-device").not.toContain(`${DEVICE_SERVER}:`);
  await expect.poll(columnOf, { timeout: CARD_RUN_MS }).not.toBe("in_progress");
  const beforeOwner = new Set(storedEvents(r.a.dataDir, cardThread).map((e) => e.turnId));
  await rpcMove(r.a.page, card.id, "in_progress");
  const ownerCardTurn = await nextCompleted(beforeOwner);
  expect(toolsOf(r, cardThread, ownerCardTurn), "the owner's card run has aftermath-device (positive control)").toContain(`${DEVICE_SERVER}:`);
  evidence(t, {
    chatTurn: { owner: toolsOf(r, thread.id, ownerTurn).includes(`${DEVICE_SERVER}:`), person: personTools.includes(`${DEVICE_SERVER}:`) },
    install: { reason: ask?.reason, c: cAnswer.ok ? "answered" : cAnswer.tag, b: "deny" },
    cardRun: { person: cCardTools.includes(`${DEVICE_SERVER}:`), owner: toolsOf(r, cardThread, ownerCardTurn).includes(`${DEVICE_SERVER}:`) },
  });
});

// ---------------------------------------------------------------- Task 12 fix round 1
//
// How this can fail (written before the code):
// - I1: a cap route checks the grant, then registers its stream; an ungrant landing between the
//   two interrupts nothing, and the device stream runs on after it (no 1 s reach);
// - I2: a person sends input to, or closes, a session another chat holds (the owner's) by its id
//   (which `DeviceInUse` names), without taking it over: the owner's stream ends or its device moves;
// - the take-over's target chat is not checked: C takes an alpha session into a beta chat.

/** Where a device socket ended up: refused before the upgrade, or closed after it; and when. */
const deviceSocketOutcome = (r: Rig, d: Device, stream: string): Promise<{ outcome: string; at: number; frames: number }> =>
  new Promise((resolveOutcome) => {
    const ws = new WebSocket(`ws://127.0.0.1:${r.port}${stream}`, { headers: signedFor(r, d, stream), perMessageDeflate: false });
    let frames = 0;
    ws.on("message", () => {
      frames += 1;
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolveOutcome({ outcome: `refused ${res.statusCode ?? 0}`, at: Date.now(), frames });
    });
    ws.once("close", (code) => resolveOutcome({ outcome: `closed ${code}`, at: Date.now(), frames }));
    ws.once("error", () => resolveOutcome({ outcome: "error", at: Date.now(), frames }));
  });

test("access-ungrant-races-device-open", async () => {
  // The cap route holds after its grant check (`AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`); the owner
  // ungrants inside that window. The socket must still end within the reach budget.
  const t = "access-ungrant-races-device-open";
  const devices = standInDevices();
  const r = await rig({ ...devices.env, AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS: String(CHECK_DELAY_MS) });
  const c = await connect(r, r.c);
  const thread = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "C's racing chat" }), "C CreateThread");
  const opened = await ownerOpensForC(r, c, devices.udids[0]!, thread.id);
  const startedAt = Date.now();
  const socket = deviceSocketOutcome(r, r.c, opened.stream);
  await new Promise((res) => setTimeout(res, UNGRANT_INSIDE_WINDOW_MS));
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const end = await Promise.race([socket, new Promise<{ outcome: string; at: number; frames: number }>((res) => setTimeout(() => res({ outcome: "still open", at: Date.now(), frames: -1 }), CHECK_DELAY_MS * 3))]);
  expect(ungrantAt - startedAt, "the ungrant landed inside the check window").toBeLessThan(CHECK_DELAY_MS);
  expect(end.outcome, "the socket ended").not.toBe("still open");
  expect(end.at - ungrantAt, "within the reach budget").toBeLessThanOrEqual(REVOKE_REACH_MS);
  evidence(t, { outcome: end.outcome, endedAfterUngrantMs: end.at - ungrantAt, framesBeforeEnd: end.frames, checkDelayMs: CHECK_DELAY_MS, budgetMs: REVOKE_REACH_MS });
});

test("device-session-not-another-chats", async () => {
  const t = "device-session-not-another-chats";
  const devices = standInDevices();
  const r = await rig(devices.env);
  const udid = devices.udids[0]!;
  // The owner's alpha chat holds the device; the owner's Mac (B) watches its stream.
  const ownerChat = await ownerThread(r, r.alpha, "Owner device chat");
  const held = await localValue<{ deviceSessionId: string; stream: string }>(r.a.page, "OpenDevice", { platform: "ios", id: udid, chatKey: ownerChat.id });
  const ownerStream = await lanDeviceStream(r, r.b, held.stream);
  await expect.poll(() => ownerStream.binaries(), { timeout: UI_MS }).toBeGreaterThan(2);
  const c = await connect(r, r.c);
  const cChat = ok<{ id: string }>(await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "Ayşe's chat" }), "C CreateThread");
  const inUse = await c.call("OpenDevice", { platform: "ios", id: udid, chatKey: cChat.id });
  expect(inUse.ok ? "opened" : inUse.tag).toBe("DeviceInUse");
  const sessionId = String((inUse as { error?: Record<string, unknown> }).error?.deviceSessionId ?? "");
  expect(sessionId).toBe(held.deviceSessionId);
  // C names the session it learned: input and close are refused like a missing session.
  const touch = { type: "touch", phase: "down", x: 5, y: 5 };
  const refusals: Record<string, unknown> = {};
  for (const [tag, payload, missing] of [
    ["DeviceInput", { deviceSessionId: sessionId, event: touch }, { deviceSessionId: NO_SESSION, event: touch }],
    ["CloseDevice", { deviceSessionId: sessionId }, { deviceSessionId: NO_SESSION }],
  ] as const) {
    const h = expectNotFound(await c.call(tag, payload), `C ${tag} on the owner's session`);
    const m = expectNotFound(await c.call(tag, missing), `C ${tag} on no session`);
    expect({ ...h, id: "<id>" }, `${tag} reads like a missing session`).toEqual({ ...m, id: "<id>" });
    refusals[tag] = h;
  }
  // Fix round 2 (N1): opening the device from the holder's own chat (its key is in `DeviceInUse`)
  // re-grants nothing: C gets `DeviceInUse` again, and its input stays refused.
  const viaHolder = await c.call("OpenDevice", { platform: "ios", id: udid, chatKey: ownerChat.id });
  expect(viaHolder.ok ? "opened" : viaHolder.tag, "C opening from the holder's chat").toBe("DeviceInUse");
  expectNotFound(await c.call("DeviceInput", { deviceSessionId: sessionId, event: touch }), "C input after opening from the holder's chat");
  refusals.openFromHolderChat = viaHolder.ok ? "opened" : viaHolder.tag;
  // The take-over's target chat is checked too: never into a beta chat.
  const betaThread = await ownerThread(r, r.beta, "beta chat");
  const intoBeta = expectNotFound(await c.call("TakeOverDevice", { deviceSessionId: sessionId, chatKey: betaThread.id }), "C takes it into beta");
  // Nothing reached the device, and the owner's stream runs on.
  expect(inputsOf(devices, udid).filter((m) => m.type === "touch"), "no touch reached the device").toEqual([]);
  const before = ownerStream.binaries();
  await expect.poll(() => ownerStream.binaries(), { timeout: UI_MS }).toBeGreaterThan(before + 2);
  const still = await localValue<{ deviceSessionId: string }>(r.a.page, "OpenDevice", { platform: "ios", id: udid, chatKey: ownerChat.id });
  expect(still.deviceSessionId, "the owner's chat still holds it").toBe(held.deviceSessionId);
  // After a take-over (attributed) C drives it.
  ok(await c.call("TakeOverDevice", { deviceSessionId: sessionId, chatKey: cChat.id }), "C TakeOverDevice");
  ok(await c.call("DeviceInput", { deviceSessionId: sessionId, event: touch }), "C input after its take-over");
  await expect.poll(() => inputsOf(devices, udid).filter((m) => m.type === "touch").length, { timeout: UI_MS }).toBe(1);
  ownerStream.close();
  evidence(t, { refusals, intoBeta, ownerFramesBefore: before, ownerFramesAfter: ownerStream.binaries(), afterTakeOverInputs: 1 });
});

test("access-terminals-owner-only", async () => {
  // Remote final wave I3 (owner ruling): every terminal is the owner's unsandboxed shell (its
  // scrollback can hold secrets). A person reaches none: open, write, attach, hold, resize and close
  // are all refused, and the list is empty. The owner's own Mac (B) keeps all of it.
  const t = "access-terminals-owner-only";
  const r = await rig();
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const term = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  const secret = `scrollback-${randomBytes(4).toString("hex")}`;
  await localValue(r.a.page, "WriteTerminal", { terminalId: term.terminalId, data: `echo ${secret}\n` });
  const tagOf = (exit: RemoteExit) => (exit.ok ? "accepted" : exit.tag);
  // C: every terminal RPC is refused; nothing of the scrollback reaches it.
  const attach = c.stream("AttachTerminal", { terminalId: term.terminalId });
  const hold = c.stream("HoldTerminal", { terminalId: term.terminalId });
  const [attachEnd, holdEnd] = await Promise.all([endWithin(attach.ended, REVOKE_REACH_MS * 3), endWithin(hold.ended, REVOKE_REACH_MS * 3)]);
  const cTags = {
    list: ok<unknown[]>(await c.call("ListTerminals", {}), "C ListTerminals"),
    open: tagOf(await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 })),
    write: tagOf(await c.call("WriteTerminal", { terminalId: term.terminalId, data: "echo from-c\n" })),
    attach: attachEnd,
    hold: holdEnd,
    resize: tagOf(await c.call("ResizeTerminal", { terminalId: term.terminalId, cols: 100, rows: 30 })),
    close: tagOf(await c.call("CloseTerminal", { terminalId: term.terminalId })),
  };
  expect.soft(cTags.list, "C lists no terminal").toEqual([]);
  for (const tag of ["open", "write", "attach", "hold", "resize", "close"] as const) {
    expect.soft(cTags[tag], `C: ${tag} is the owner's`).toBe("OwnerOnlySetting");
  }
  const leaked = [...attach.values, ...hold.values].some((v) => JSON.stringify(v).includes(secret));
  expect.soft(leaked, "nothing of the owner's scrollback reached C").toBe(false);
  // The shell lives on (C's close did nothing) and the owner's Mac reaches it.
  const onHost = await localValue<{ terminalId: string }[]>(r.a.page, "ListTerminals", {});
  expect(onHost.map((x) => x.terminalId), "C's close did not end the owner's shell").toContain(term.terminalId);
  const bList = ok<{ terminalId: string }[]>(await b.call("ListTerminals", {}), "B ListTerminals");
  expect(bList.map((x) => x.terminalId), "the owner's Mac lists it").toContain(term.terminalId);
  const bAttach = b.stream("AttachTerminal", { terminalId: term.terminalId });
  await bAttach.waitFor((v) => v.some((e) => JSON.stringify(e).includes(secret)), UI_MS);
  ok(await b.call("ResizeTerminal", { terminalId: term.terminalId, cols: 100, rows: 30 }), "B ResizeTerminal");
  ok(await b.call("CloseTerminal", { terminalId: term.terminalId }), "B CloseTerminal");
  evidence(t, { c: cTags, scrollbackReachedC: leaked, b: { list: "ok", attach: "replayed", resize: "ok", close: "ok" } });
});

test("access-scoped-stream-order", async () => {
  // Remote final wave I2: grant changes are numbered; a setup older than one already set up serves
  // nothing. The dev-only hold makes the grow's setup run AFTER the later shrink's (the order a
  // concurrent scheduler may pick), so the check is deterministic, not a race.
  const t = "access-scoped-stream-order";
  const r = await rig({ AFTERMATH_TEST_SCOPED_GROW_HOLD_MS: String(GROW_HOLD_MS) });
  const alphaThread = await createSharedThread(r.a.page, r.alpha, "alpha chat");
  const betaThread = await createSharedThread(r.a.page, r.beta, "beta chat");
  await echoTurn(r, alphaThread.id, "hello alpha");
  await echoTurn(r, betaThread.id, "hello beta");
  const b = await connect(r, r.b);
  const c = await connect(r, r.c);
  const today = new Date().toISOString().slice(0, 10);
  const usagePayload = { timeZone: "UTC", endDay: today, range: "30d" };
  type Usage = { byProject: { projectId: string }[] };
  // The owner's view has beta's usage (so C's never seeing beta is the filter, not an empty row).
  await expect
    .poll(async () => ok<Usage>(await b.call("GetUsageSummary", usagePayload), "B usage").byProject.some((p) => p.projectId === r.beta), { timeout: UI_MS })
    .toBe(true);
  const usage = c.stream("WatchUsage", usagePayload);
  await usage.waitFor((v) => v.length > 0);
  const projectsOf = (v: unknown) => (v as Usage).byProject.map((p) => p.projectId);
  expect(projectsOf(usage.values.at(-1)), "C starts with alpha only").not.toContain(r.beta);
  // The grow (alpha + beta): its setup is held. Then, inside the hold, the shrink (alpha only).
  const heldBefore = r.a.output().split(GROW_HELD_LOG).length - 1;
  await setGrants(r.a.page, r.c.accountId, [r.alpha, r.beta]);
  await expect.poll(() => r.a.output().split(GROW_HELD_LOG).length - 1, { timeout: UI_MS }).toBeGreaterThan(heldBefore);
  const shrinkAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, [r.alpha]);
  // Past the hold, and a new turn in each project (usage changes in both).
  await new Promise((res) => setTimeout(res, GROW_SETTLE_MS));
  const countBefore = usage.values.length;
  await echoTurn(r, alphaThread.id, "again alpha");
  await echoTurn(r, betaThread.id, "again beta");
  await usage.waitFor((v) => v.length > countBefore, UI_MS);
  await new Promise((res) => setTimeout(res, REVOKE_REACH_MS));
  const afterShrink = usage.values.slice(countBefore).map(projectsOf);
  const withBeta = usage.values.map(projectsOf).filter((ids) => ids.includes(r.beta)).length;
  expect.soft(afterShrink.filter((ids) => ids.includes(r.beta)), "after the shrink, no summary C gets holds beta").toEqual([]);
  expect.soft(projectsOf(usage.values.at(-1)), "C's latest summary is alpha's only").not.toContain(r.beta);
  // Beta was granted for one held moment only: no summary C ever got may hold it.
  expect.soft(withBeta, "summaries holding beta").toBe(0);
  evidence(t, { holdMs: GROW_HOLD_MS, shrinkAt, summaries: usage.values.length, afterShrink, summariesWithBeta: withBeta });
});
