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
// The rig: host A signed in as the owner (fake issuer), remote access on (loopback bind, a per-test
// service type), projects alpha (A's fixture repo) and beta; devices are paired by writing the rows
// pairing writes (Task 5 is not built yet): B is the owner's own Mac, C belongs to "Ayşe", granted
// alpha only. B and C speak to A's LAN `/rpc` from this process with their device keys.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, streamValues } from "./helpers/board";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { launchApp, makeTempHome, type Launched } from "./helpers/launch";
import { media } from "./helpers/media";
import { rawRpc, rpcSession } from "./helpers/observe";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS, BOOT_FAILED_TITLE } from "./helpers/phase14";
import { addProjectRpc, createThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { FIXTURES_DIR } from "./helpers/project";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { makeDevice, seedPairedDevice } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

test.describe.configure({ mode: "serial" });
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
  SetGrants: { accountId: NO_ID, projectIds: [] },
};
const OWNER_REMOTE: Record<string, unknown> = {
  ListHostDirectory: {},
  GetBoardSettings: {},
  SetBoardSettings: {},
  WatchSettings: {},
  UpdateSettings: {},
  ListDevices: {},
  OpenDevice: { platform: "ios", id: NO_ID, chatKey: NO_ID },
  CancelDeviceOpen: { platform: "ios", id: NO_ID, chatKey: NO_ID },
  TakeOverDevice: { deviceSessionId: NO_ID, chatKey: NO_ID },
  CloseDevice: { deviceSessionId: NO_ID },
  DeviceInput: { deviceSessionId: NO_ID, event: { type: "touch", phase: "up", x: 0, y: 0 } },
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
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Settings → Sign-in, the fake client saved, then a full Google sign-in as the owner. */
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
      AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl,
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
  return { a, port: host.port!, hostId: host.hostId!, alpha, beta, betaRepo, b, c };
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

const projectIdsOf = (w: WorkspaceView): string[] => w.projects.map((p) => p.project.id).sort();

// ---------------------------------------------------------------- tests

test("access-isolation-c", async () => {
  const t = "access-isolation-c";
  const r = await rig();
  // Data in both projects, made on A: a thread each with a bookmarked turn (usage too), a card each,
  // and a term that only beta has.
  const term = `zebra${randomBytes(3).toString("hex")}`;
  const alphaThread = await createThread(r.a.page, r.alpha, "alpha chat");
  const betaThread = await createThread(r.a.page, r.beta, `${term} beta chat`);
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
  const betaThread = await createThread(r.a.page, r.beta, "beta chat");
  const betaCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.beta, column: "backlog", title: "beta card" });
  const betaTerminal = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.beta, cols: 80, rows: 24 });
  // A worktree chat in beta (its worktree row), and an image the owner sent in another beta chat.
  await localValue(r.a.page, "CreateThread", { projectId: r.beta, agent: "claude", model: "haiku", permissionMode: "auto", title: "beta worktree chat", worktree: true });
  const betaWorktree = sqlite<{ id: string }>(r, "SELECT id FROM worktrees WHERE project_id = ?", r.beta)[0]!.id;
  const mediaThread = await createThread(r.a.page, r.beta, "beta media chat");
  const local = await rpcSession(r.a.page);
  const betaImage = await uploadBytes(local, media("red.png"), "image/png");
  local.close();
  const imageTurn = await localValue<{ turnId: string }>(r.a.page, "SendMessage", { threadId: mediaThread.id, text: "echo image", attachmentIds: [betaImage] });
  await waitTurnEnd(r.a.dataDir, mediaThread.id, imageTurn.turnId);
  const alphaThread = await createThread(r.a.page, r.alpha, "alpha chat");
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

  // A terminal in alpha: C types, the shell answers.
  const term = ok<{ terminalId: string }>(await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 }), "OpenTerminal");
  const output = c.stream("AttachTerminal", { terminalId: term.terminalId });
  ok(await c.call("WriteTerminal", { terminalId: term.terminalId, data: "echo hi-from-c\n" }), "WriteTerminal");
  await output.waitFor((v) => v.some((e) => /hi-from-c\r?\n/.test(String((e as { data?: string }).data ?? ""))), UI_MS);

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
    terminalEcho: output.values.length,
    card: card.id,
    cardRuns: runs,
  });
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
  await expect(r.a.page.getByTestId("project-row")).toHaveCount(3, { timeout: UI_MS });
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
  const thread = await createThread(r.a.page, r.alpha, "alpha chat");
  await echoTurn(r, thread.id, "hello");
  const term = await localValue<{ terminalId: string }>(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  const chat = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const terminal = c.stream("AttachTerminal", { terminalId: term.terminalId });
  const self = c.stream("WatchRemoteSelf", {});
  await chat.waitFor((v) => v.length > 0);
  await terminal.waitFor((v) => v.length > 0);
  await self.waitFor((v) => v.length > 0);
  const ungrantAt = Date.now();
  await setGrants(r.a.page, r.c.accountId, []);
  const [chatEnd, termEnd] = await Promise.all([chat.ended, terminal.ended]);
  const chatMs = chatEnd.at - ungrantAt;
  const termMs = termEnd.at - ungrantAt;
  for (const [label, end] of [["chat", chatEnd], ["terminal", termEnd]] as const) {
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
  // The terminal itself lives on for the owner.
  const onHost = await localValue<{ terminalId: string }[]>(r.a.page, "ListTerminals", {});
  expect(onHost.map((x) => x.terminalId)).toContain(term.terminalId);
  evidence(t, { ungrantAt, chatEnd, termEnd, chatMs, termMs, budgetMs: REVOKE_REACH_MS, selfEvent: event, afterUngrant: after });
  // Deferred to Task 7 (no remote window yet): C's window shows `Access to alpha was removed`.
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
  const thread = await createThread(r.a.page, r.alpha, "alpha chat");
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
  const alphaThread = await createThread(r.a.page, r.alpha, `${term} alpha chat with a much longer title`);
  for (let i = 0; i < SEARCH_GROUP_LIMIT + 1; i += 1) await createThread(r.a.page, r.beta, `${term} beta ${i}`);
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
  const thread = await createThread(r.a.page, r.alpha, "alpha chat");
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
