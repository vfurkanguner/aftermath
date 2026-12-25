// Phase 14 (remote access), Task 11: attribution. Every remote action records its actor
// `{ accountId, name, remote: true }`, and A shows it as `by {name} (remote)` (card activity:
// `{line} by {name} (remote)`). The name is the one A stored at approval (`remote_accounts.name`).
//
// How this can fail (written before the code):
// - the actor is taken from the request (a client could name anyone: a forged `actor` field in a
//   payload), or from the client at all: a rename on C's Mac would then reach A's chat through C's
//   own server;
// - B's message, or C's approval or denial, is stored without its actor (no `actor` on the row), or
//   with the wrong one (the owner's Mac shown as Ayşe, or the answer credited to whoever sent the
//   message);
// - a stop is attributed in one path only: a chat Stop, a board Stop, and a move that stops a
//   running card each must carry the actor onto the turn's `turn-interrupted`;
// - a local action (this Mac's own window) is attributed (a `(remote)` line under the owner's own
//   message), or the agent's own attribution ("by Claude") changes;
// - the actor is stored but A's chat does not show it (live, or after the thread is reopened);
// - a remote create, edit, image add or remove, move or stop writes no card activity line, the
//   wrong column, or a line without the actor; a local move starts writing lines it never wrote;
// - a terminal C opens carries no actor (A cannot tell who has a shell in its project).
//
// The rig, once per worker (built by whichever test runs first, so any order or a single `-g`
// works): host A signed in as the owner, remote access on; B (the owner's own Mac) and C (Ayşe's,
// granted A's fixture project only) really paired through Task 5/6's flow (`helpers/phase14-pairing`).
// B and C call A's LAN `/rpc` from this process with the device keys their own servers sealed;
// `attribution-name-fixed` goes through C's own server (its `/remote/<hostId>/rpc` proxy).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { captureBrowser } from "./helpers/auth-browser";
import { card, openBoardViaKey } from "./helpers/board";
import { stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, startFakeIssuer } from "./helpers/fake-oidc";
import { media } from "./helpers/media";
import { rawRpc } from "./helpers/observe";
import { disposeInstances, type Instance, type InstanceName, launchInstance, p14, relaunchInstance, UI_MS } from "./helpers/phase14";
import {
  deviceOf,
  type HostAddress,
  openRemoteWindow,
  type PairedDevice,
  type PairingAuth,
  pair,
  proxySession,
  signInAccount,
  turnOn,
} from "./helpers/phase14-pairing";
import { createSharedThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { createWorktreeChatRpc } from "./helpers/worktree-chat";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { target } from "./helpers/target";
import { openEndedSteps } from "./helpers/steps";

const { screenshot, evidence, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values

/** Copy (spec, exact): the chat's line, and a card activity line. */
const byRemote = (name: string): string => `by ${name} (remote)`;
const activityLine = (line: string, name: string): string => `${line} by ${name} (remote)`;
/** `BOARD_COLUMN_LABELS` (contracts). */
const LABEL = { todo: "To do", in_progress: "In progress", test: "Test (e2e)", done: "Done" } as const;
/** The activity vocabulary (server `card-activity.ts`; the board tools' "Created in …", "Edited …"). */
const LINE = {
  created: (column: string) => `Created in ${column}`,
  moved: (column: string) => `Moved to ${column}`,
  edited: "Edited",
  stopped: "Stopped",
  imageAdded: "Image added",
  imageRemoved: "Image removed",
  // Fix round 2 (owner rulings): on the card…
  undone: "Undone",
  resumed: "Resumed",
  setUpE2e: "E2e setup started",
  worktreeRemoved: "Worktree removed",
  worktreeRecreated: "Worktree recreated",
  // …and in `remote_activity` where there is no card line.
  deleted: "Deleted",
  orphanRemoved: "Orphan worktree removed",
  testSettings: "Test settings changed",
  renamed: (title: string) => `Renamed to “${title}”`,
  mode: (mode: string) => `Permission mode set to ${mode}`,
  sandbox: (sandbox: string) => `Sandbox set to ${sandbox}`,
  createdThread: (mode: string, worktree: boolean) => `Created (permission mode ${mode}${worktree ? ", worktree" : ""})`,
} as const;
/** `SET_UP_E2E_COPY` (contracts): a Test card's error in a project with no e2e setup. */
const COPY_SET_UP_E2E = "Set up e2e for this project";
/** A test run in a project without e2e setup ends quickly, but goes through a turn first. */
const TEST_RUN_MS = 120_000;
const COPY_APPROVED = "Approved";
const COPY_DENIED = "Denied";

const DB_FILE = "aftermath.db";
const AYSE_DEVICE = "Ayşe's MacBook Air";
/** What C's Mac renames its own account to (attribution-name-fixed). */
const RENAMED = "Ayşe Yılmaz";
/** A forged actor a payload names (attribution-chat-and-approvals): the host must ignore it. */
const FORGED_NAME = "Mallory";
/** The rig can take a while: three apps, three sign-ins, two account rounds, two approvals. */
const RIG_MS = 240_000;
const TEST_MS = 120_000;
/** A card titled `hang …` runs the scripted `hang` fixture: its turn stays running until stopped. */
const HANG = "hang";
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const POLL = { intervals: [100, 250, 500] };

// ---------------------------------------------------------------- the rig

type Rig = { a: Instance; b: Instance; c: Instance; host: HostAddress; alpha: string; bDevice: PairedDevice; cDevice: PairedDevice };
type Row = Record<string, unknown>;
type Actor = { accountId: string; name: string; remote: true };

let shared: Rig | undefined;
let auth: PairingAuth | undefined;
let sessions: { close: () => void }[] = [];

test.afterEach(() => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of sessions) s.close();
  sessions = [];
});
test.afterAll(async () => {
  if (shared !== undefined) await disposeInstances([shared.a, shared.b, shared.c]);
  shared = undefined;
  await auth?.browser.close().catch(() => undefined);
  await auth?.issuer.close().catch(() => undefined);
  auth = undefined;
  stopDnsSd();
  writeReport();
});

const query = (inst: Instance, sql: string, ...params: (string | number)[]): Row[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Row[];
  } finally {
    db.close();
  }
};

const launch = (name: InstanceName, type: string, extra: Record<string, string> = {}): Promise<Instance> =>
  launchInstance(name, {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: type,
      AFTERMATH_AUTH_URL: auth!.issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      ...extra,
    },
  });

/**
 * The rig, built by the first test that needs it and kept for the worker. No test depends on
 * another's leftovers: each makes its own threads, cards and terminals, and the one test that
 * changes C (its local account name, then a relaunch) changes nothing the others read (they read
 * A's rows and C's device key, which the relaunch keeps).
 */
const rig = async (): Promise<Rig> => {
  if (shared !== undefined) return shared;
  auth = { issuer: await startFakeIssuer(), browser: await captureBrowser() };
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const a = await launch("A", type);
  const b = await launch("B", type);
  const c = await launch("C", type, { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  try {
    await signInAccount(auth, a, "owner");
    await signInAccount(auth, b, "owner");
    await signInAccount(auth, c, "ayse");
    const host = await turnOn(a);
    // alpha: A's fixture repo, its first project.
    const alpha = String(query(a, `SELECT id FROM projects ORDER BY rowid LIMIT 1`)[0]!.id);
    await pair(auth, a, b, host, "owner", []);
    await pair(auth, a, c, host, "ayse", [alpha]);
    shared = { a, b, c, host, alpha, bDevice: deviceOf(a, b, host.hostId), cDevice: deviceOf(a, c, host.hostId) };
    return shared;
  } catch (e) {
    await disposeInstances([a, b, c]);
    throw e;
  }
};

const connect = async (r: Rig, d: PairedDevice): Promise<RemoteSession> => {
  const s = await remoteSession({ port: r.host.port, hostId: r.host.hostId, device: d });
  sessions.push(s);
  return s;
};

const ok = <T>(exit: RemoteExit | { ok: true; value: unknown } | { ok: false; tag: string }, label: string): T => {
  if (!exit.ok) throw new Error(`${label}: ${exit.tag} ${JSON.stringify((exit as { error?: unknown }).error ?? null)}`);
  return exit.value as T;
};

/** A's stored name for an account (what the owner approved). */
const accountName = (r: Rig, accountId: string): string => String(query(r.a, `SELECT name FROM remote_accounts WHERE id = ?`, accountId)[0]?.name);

const actorOf = (r: Rig, d: PairedDevice): Actor => ({ accountId: d.accountId, name: accountName(r, d.accountId), remote: true });

const parseActor = (raw: unknown): Actor | null => (raw === null || raw === undefined ? null : (JSON.parse(String(raw)) as Actor));

/** The `messages` rows of a thread on A, with their actor column. */
const messageRows = (r: Rig, threadId: string): { seq: number; turnId: string; type: string; body: Row; actor: Actor | null }[] =>
  query(r.a, `SELECT seq, turn_id AS turnId, type, body, actor FROM messages WHERE thread_id = ? ORDER BY seq`, threadId).map((m) => ({
    seq: Number(m.seq),
    turnId: String(m.turnId),
    type: String(m.type),
    body: JSON.parse(String(m.body)) as Row,
    actor: parseActor(m.actor),
  }));

/** A card's activity on A, oldest first, with its actor column. */
const activityOf = (r: Rig, cardId: string): { text: string; actor: Actor | null }[] =>
  query(r.a, `SELECT text, actor FROM card_activity WHERE card_id = ? ORDER BY at, rowid`, cardId).map((l) => ({ text: String(l.text), actor: parseActor(l.actor) }));

/** The user turn of `turnId` in A's open chat panel. */
const turnOf = (panel: Locator, turnId: string): Locator => panel.locator(`[data-turn-key="${turnId}"]`);

/** Bytes over the wire as an attachment of the caller's account. */
const uploadBytes = async (s: RemoteSession, file: string, mime: string): Promise<string> => {
  const bytes = readFileSync(file);
  const { attachmentId } = ok<{ attachmentId: string }>(await s.call("BeginAttachment", { name: basename(file), mime, size: bytes.byteLength }), "BeginAttachment");
  for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
    ok(await s.call("AppendAttachmentChunk", { attachmentId, offset, bytes: chunk.toString("base64") }), "AppendAttachmentChunk");
  }
  ok(await s.call("CommitAttachment", { attachmentId }), "CommitAttachment");
  return attachmentId;
};

/** A card's live run once its turn is running (its first text written); the turn id. */
const runningTurnOf = async (r: Rig, cardId: string): Promise<{ turnId: string; threadId: string }> => {
  let found: { turnId: string; threadId: string } | undefined;
  await expect
    .poll(
      () => {
        const [run] = query(r.a, `SELECT turn_id AS turnId FROM card_runs WHERE card_id = ? AND state = 'running' AND turn_id IS NOT NULL`, cardId);
        const [cardRow] = query(r.a, `SELECT thread_id AS threadId FROM cards WHERE id = ?`, cardId);
        if (run === undefined || cardRow?.threadId === null || cardRow === undefined) return false;
        const started = query(r.a, `SELECT 1 FROM messages WHERE thread_id = ? AND turn_id = ? AND type = 'text-delta'`, String(cardRow.threadId), String(run.turnId));
        if (started.length === 0) return false;
        found = { turnId: String(run.turnId), threadId: String(cardRow.threadId) };
        return true;
      },
      { timeout: UI_MS * 3, ...POLL },
    )
    .toBe(true);
  return found!;
};

// ---------------------------------------------------------------- tests

test("attribution-chat-and-approvals", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-chat-and-approvals";
  const r = await rig();
  const owner = actorOf(r, r.bDevice);
  const ayse = actorOf(r, r.cDevice);
  expect(owner.name).toBe(FAKE_ACCOUNTS.owner.name);
  expect(ayse.name).toBe(FAKE_ACCOUNTS.ayse.name);

  // An ask thread in alpha, made on A. The owner types once on A itself (a local message: no line).
  const thread = await createSharedThread(r.a.page, r.alpha, "attribution chat", { permissionMode: "ask" });
  const localTurn = await sendRpc(r.a.page, thread.id, "echo from A itself");
  await waitTurnEnd(r.a.dataDir, thread.id, localTurn);

  const b = await connect(r, r.bDevice);
  const c = await connect(r, r.cDevice);
  const events = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const isType = (type: string) => (e: unknown) => (e as { body?: { type?: string } }).body?.type === type;
  const isAsk = isType("approval-request");
  /**
   * C asks for a tool; C answers with `decision` once the request shows. Device final wave I1 (owner
   * ruling 2026-12-02): an owner's turn's asks are the owner's alone, so C answers its own turn's.
   */
  const askAndAnswer = async (decision: "approve" | "deny", nth: number): Promise<{ turnId: string; requestId: string }> => {
    const { turnId } = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "tools please" }), "C SendMessage");
    const asked = (await events.waitFor((v) => v.filter(isAsk).length >= nth)).filter(isAsk);
    const requestId = (asked[nth - 1] as { body: { requestId: string } }).body.requestId;
    ok(await c.call("RespondToApproval", { threadId: thread.id, requestId, decision }), `C ${decision}`);
    await waitTurnEnd(r.a.dataDir, thread.id, turnId);
    return { turnId, requestId };
  };

  // C's message, approved by C; C's second, denied by C.
  const approved = await askAndAnswer("approve", 1);
  const denied = await askAndAnswer("deny", 2);
  // The live stream carried the actor too (a client renders it from what it receives).
  const resolvedLive = (await events.waitFor((v) => v.some(isType("approval-resolved")))).find(isType("approval-resolved")) as { actor?: Actor };
  // B asks a third time; C stops the turn while it waits.
  const { turnId: stoppedTurn } = ok<{ turnId: string }>(await b.call("SendMessage", { threadId: thread.id, text: "tools please" }), "B SendMessage again");
  await events.waitFor((v) => v.filter(isAsk).length >= 3);
  ok(await c.call("InterruptTurn", { threadId: thread.id }), "C InterruptTurn");
  expect((await waitTurnEnd(r.a.dataDir, thread.id, stoppedTurn)).type).toBe("turn-interrupted");
  events.interrupt();
  // A forged actor in C's payload is ignored: the host names the caller from its own rows.
  const forged = await c.call("SendMessage", {
    threadId: thread.id,
    text: "echo forged",
    actor: { accountId: r.bDevice.accountId, name: FORGED_NAME, remote: true },
  });
  const forgedTurn = forged.ok ? (forged.value as { turnId: string }).turnId : null;
  if (forgedTurn !== null) await waitTurnEnd(r.a.dataDir, thread.id, forgedTurn);

  const rows = messageRows(r, thread.id);
  const row = (turnId: string, type: string) => rows.find((m) => m.turnId === turnId && m.type === type);
  expect(row(approved.turnId, "user-message")!.actor).toEqual(ayse);
  expect(row(stoppedTurn, "user-message")!.actor).toEqual(owner);
  expect(row(approved.turnId, "approval-resolved")!.actor).toEqual(ayse);
  expect(row(denied.turnId, "approval-resolved")!.body.decision).toBe("deny");
  expect(row(denied.turnId, "approval-resolved")!.actor).toEqual(ayse);
  expect(row(stoppedTurn, "turn-interrupted")!.actor).toEqual(ayse);
  // The stop's cancelled approval is the server's own resolution: no actor.
  expect(row(stoppedTurn, "approval-resolved")!.actor).toBeNull();
  expect(row(localTurn, "user-message")!.actor).toBeNull();
  if (forgedTurn !== null) expect(row(forgedTurn, "user-message")!.actor).toEqual(ayse);
  expect(rows.some((m) => m.actor?.name === FORGED_NAME)).toBe(false);
  expect(resolvedLive.actor).toEqual(ayse);

  // A's chat shows each line on the right item, and none under its own message.
  const panel = await openThreadById(r.a.page, thread.id);
  await expect(turnOf(panel, approved.turnId).getByTestId("message-actor")).toHaveText(byRemote(ayse.name), { timeout: UI_MS });
  await expect(turnOf(panel, stoppedTurn).getByTestId("message-actor")).toHaveText(byRemote(owner.name), { timeout: UI_MS });
  await openEndedSteps(panel);
  const approvedCard = turnOf(panel, approved.turnId).getByTestId("approval-card");
  await expect(approvedCard.getByTestId("approval-decision")).toContainText(COPY_APPROVED);
  await expect(approvedCard.getByTestId("approval-actor")).toHaveText(byRemote(ayse.name));
  const deniedCard = turnOf(panel, denied.turnId).getByTestId("approval-card");
  await expect(deniedCard.getByTestId("approval-decision")).toHaveText(`${COPY_DENIED} ${byRemote(ayse.name)}`);
  await expect(turnOf(panel, stoppedTurn).getByTestId("interrupt-actor")).toHaveText(byRemote(ayse.name));
  await expect(turnOf(panel, localTurn).getByTestId("message-actor")).toHaveCount(0);
  if (forgedTurn !== null) await expect(turnOf(panel, forgedTurn).getByTestId("message-actor")).toHaveText(byRemote(ayse.name));
  await expect(panel.getByText(FORGED_NAME, { exact: false })).toHaveCount(0);
  await screenshot(r.a.page, t, "a-chat");

  evidence(t, {
    thread: thread.id,
    owner,
    ayse,
    attributedRows: rows.filter((m) => m.actor !== null).map((m) => ({ seq: m.seq, type: m.type, decision: m.body.decision ?? null, actor: m.actor })),
    localMessageActor: row(localTurn, "user-message")!.actor,
    liveResolvedActor: resolvedLive.actor ?? null,
    forgedActor: { sent: { accountId: r.bDevice.accountId, name: FORGED_NAME }, answer: forged.ok ? "accepted, ignored" : forged.tag },
    shown: { message: byRemote(ayse.name), ownerMessage: byRemote(owner.name), approved: byRemote(ayse.name), denied: `${COPY_DENIED} ${byRemote(ayse.name)}`, stop: byRemote(ayse.name) },
  });
});

test("attribution-board", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-board";
  const r = await rig();
  const ayse = actorOf(r, r.cDevice);
  const c = await connect(r, r.cDevice);
  const line = (text: string) => activityLine(text, ayse.name);

  // One card through C's whole life of it: create, edit, image in and out, start, Stop.
  const made = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: `${HANG} attribution` }), "CreateCard");
  ok(await c.call("UpdateCard", { cardId: made.id, title: `${HANG} attribution (edited)` }), "UpdateCard");
  const image = await uploadBytes(c, media("red.png"), "image/png");
  ok(await c.call("AddCardImage", { cardId: made.id, attachmentId: image }), "AddCardImage");
  ok(await c.call("RemoveCardImage", { cardId: made.id, attachmentId: image }), "RemoveCardImage");
  ok(await c.call("MoveCard", { cardId: made.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard");
  const stoppedRun = await runningTurnOf(r, made.id);
  ok(await c.call("StopCard", { cardId: made.id }), "StopCard");
  expect((await waitTurnEnd(r.a.dataDir, stoppedRun.threadId, stoppedRun.turnId)).type).toBe("turn-interrupted");

  // A second card: started, then moved out by C while it runs (the move stops the turn).
  const moved = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: `${HANG} attribution moved` }), "CreateCard 2");
  ok(await c.call("MoveCard", { cardId: moved.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard 2");
  const movedRun = await runningTurnOf(r, moved.id);
  ok(await c.call("MoveCard", { cardId: moved.id, toColumn: "todo", toIndex: 0, confirmInterrupt: true }), "MoveCard out");
  expect((await waitTurnEnd(r.a.dataDir, movedRun.threadId, movedRun.turnId)).type).toBe("turn-interrupted");

  // A local create and move write no line (unchanged behaviour).
  const local = await rawRpc(r.a.page, "CreateCard", { projectId: r.alpha, column: "todo", title: "attribution local card" });
  expect(local.ok).toBe(true);
  const localId = (local.value as { id: string }).id;
  expect((await rawRpc(r.a.page, "MoveCard", { cardId: localId, toColumn: "backlog", toIndex: 0 })).ok).toBe(true);

  const expectedMade = [
    line(LINE.created(LABEL.todo)),
    line(LINE.edited),
    line(LINE.imageAdded),
    line(LINE.imageRemoved),
    line(LINE.moved(LABEL.in_progress)),
    line(LINE.stopped),
  ];
  expect(expectedMade[4]).toBe("Moved to In progress by Ayşe (remote)");
  const expectedMoved = [line(LINE.created(LABEL.todo)), line(LINE.moved(LABEL.in_progress)), line(LINE.stopped), line(LINE.moved(LABEL.todo))];
  await expect.poll(() => activityOf(r, made.id).map((l) => l.text), { timeout: UI_MS, ...POLL }).toEqual(expectedMade);
  await expect.poll(() => activityOf(r, moved.id).map((l) => l.text), { timeout: UI_MS, ...POLL }).toEqual(expectedMoved);
  const madeLines = activityOf(r, made.id);
  const movedLines = activityOf(r, moved.id);
  for (const l of [...madeLines, ...movedLines]) expect(l.actor).toEqual(ayse);
  expect(activityOf(r, localId)).toEqual([]);
  // Both stops are on their turns too.
  const stopRow = (run: { threadId: string; turnId: string }) => messageRows(r, run.threadId).find((m) => m.turnId === run.turnId && m.type === "turn-interrupted")!;
  expect(stopRow(stoppedRun).actor).toEqual(ayse);
  expect(stopRow(movedRun).actor).toEqual(ayse);

  // A's drawer lists the first card's lines, each tagged with C's account.
  await openBoardViaKey(r.a.page, r.alpha);
  await card(r.a.page, `${HANG} attribution (edited)`).getByTestId("board-card-handle").click();
  const drawer = r.a.page.getByTestId("card-drawer");
  // The drawer reads newest first (UI v2 Activity).
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText([...expectedMade].reverse(), { timeout: UI_MS });
  await expect(drawer.locator(`[data-testid="drawer-activity-line"][data-actor-account="${ayse.accountId}"]`)).toHaveCount(expectedMade.length);
  await screenshot(r.a.page, t, "a-drawer");
  await r.a.page.keyboard.press("Escape");
  evidence(t, {
    card: made.id,
    lines: madeLines,
    movedCard: moved.id,
    movedLines,
    stopTurnActors: { stop: stopRow(stoppedRun).actor, moveOut: stopRow(movedRun).actor },
    localCardLines: 0,
  });
});

// Cloud 4b: two accounts on one host. C (Ayşe, granted alpha only) makes a card and looks at it;
// A (the host owner's own window) sees "by Ayşe" and her presence on that card, and C's own
// `WatchViewers` sees the owner looking at alpha's board. How this can fail: the card stores no
// account (or the name from the request), presence is the owner's whoever reports it, a person's
// presence outlives her connection, or the viewers stream is not scoped to the project.
test("cloud4b-presence-and-by-label", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "cloud4b-presence-and-by-label";
  const r = await rig();
  const ayse = actorOf(r, r.cDevice);
  const c = await connect(r, r.cDevice);
  const title = "cloud4b presence card";
  const made = ok<{ id: string; createdByAccount?: Actor }>(
    await c.call("CreateCard", { projectId: r.alpha, column: "todo", title }),
    "CreateCard",
  );
  // The row records C's account and the name A stored for it (never one a request could name).
  expect(query(r.a, `SELECT created_by_account_id AS id, created_by_account_name AS name FROM cards WHERE id = ?`, made.id)).toEqual([
    { id: ayse.accountId, name: ayse.name },
  ]);
  expect(made.createdByAccount).toEqual(ayse);
  // A local card names no account.
  const local = ok<{ id: string; createdByAccount?: Actor }>(
    await rawRpc(r.a.page, "CreateCard", { projectId: r.alpha, column: "todo", title: "cloud4b local card" }),
    "CreateCard local",
  );
  expect(local.createdByAccount).toBeUndefined();

  // A shows the board: its window reports the board as viewed by the owner.
  await openBoardViaKey(r.a.page, r.alpha);
  const remoteCard = card(r.a.page, title);
  await expect(remoteCard.getByTestId("card-created-by-account")).toHaveAttribute("title", `by ${ayse.name}`, { timeout: UI_MS });
  await expect(card(r.a.page, "cloud4b local card").getByTestId("card-created-by-account")).toHaveCount(0);

  // C looks at the card (its drawer) and at alpha's board.
  ok(await c.call("ReportPresence", { visibleThreadIds: [], visibleCardIds: [made.id], visibleBoardProjectIds: [r.alpha] }), "ReportPresence");
  await expect(remoteCard.getByTestId("card-viewers")).toHaveAttribute("data-viewers", new RegExp(`account:${ayse.accountId}`), { timeout: UI_MS });
  await expect(remoteCard.getByTestId("card-viewers")).toHaveAttribute("aria-label", new RegExp(ayse.name), { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-board-ayse-viewing");

  // C's own stream: the owner on alpha's board, C on the card.
  type PV = { projectId: string; people: { accountId: string | null; isOwner: boolean }[]; cards: { cardId: string }[] };
  const watch = c.stream("WatchViewers", { projectId: r.alpha });
  const seen = (await watch.waitFor(
    (vs) => vs.some((v) => (v as PV).people.some((p) => p.isOwner) && (v as PV).cards.some((x) => x.cardId === made.id)),
    UI_MS,
  )) as PV[];
  const last = seen[seen.length - 1]!;
  expect(last.projectId).toBe(r.alpha);
  expect(last.people.map((p) => (p.isOwner ? "owner" : p.accountId))).toEqual(["owner", ayse.accountId]);
  watch.interrupt();

  // C's connection ends: her presence goes with it.
  c.close();
  await expect(remoteCard.getByTestId("card-viewers")).toHaveCount(0, { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-board-ayse-gone");
  evidence(t, { card: made.id, actor: ayse, viewers: last });
});

// Cloud 4b follow-up (review finding fbaecb1ab): an ungrant ends a person's presence in that project
// at once. C (Ayşe) looks at an alpha card and stays connected, sending no new report; the owner
// takes alpha away. How this can fail: presence is narrowed only when C reports again, so A keeps
// showing Ayşe on the card until her layout changes or she disconnects.
test("cloud4b-presence-ends-on-ungrant", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "cloud4b-presence-ends-on-ungrant";
  const r = await rig();
  const ayse = actorOf(r, r.cDevice);
  const c = await connect(r, r.cDevice);
  const title = "cloud4b ungrant presence card";
  const made = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title }), "CreateCard");

  await openBoardViaKey(r.a.page, r.alpha);
  const viewedCard = card(r.a.page, title);
  ok(await c.call("ReportPresence", { visibleThreadIds: [], visibleCardIds: [made.id], visibleBoardProjectIds: [r.alpha] }), "ReportPresence");
  await expect(viewedCard.getByTestId("card-viewers")).toHaveAttribute("data-viewers", new RegExp(`account:${ayse.accountId}`), { timeout: UI_MS });
  await expect(viewedCard.getByTestId("card-viewers")).toHaveAttribute("aria-label", new RegExp(ayse.name), { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-board-ayse-viewing");

  try {
    // The owner ungrants alpha; C's connection stays open and sends nothing.
    ok(await rawRpc(r.a.page, "SetGrants", { accountId: ayse.accountId, projectIds: [] }), "SetGrants ungrant");
    await expect(viewedCard.getByTestId("card-viewers")).toHaveCount(0, { timeout: UI_MS });
    // The card itself stays (only Ayşe's presence on it went).
    await expect(viewedCard).toBeVisible();
    await screenshot(r.a.page, t, "a-board-ayse-gone-after-ungrant");
    evidence(t, { card: made.id, actor: ayse, afterUngrant: { cardViewers: 0, connectionOpen: true } });
  } finally {
    // Restore the rig's grant for the other tests of this worker.
    ok(await rawRpc(r.a.page, "SetGrants", { accountId: ayse.accountId, projectIds: [r.alpha] }), "SetGrants restore");
  }
});

test("attribution-terminal", async () => {
  // Asserted through data only: no terminal UI shows the actor (the brief lists none).
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-terminal";
  const r = await rig();
  // Task 5b round 5 (owner ruling): a remote non-owner opens no terminal; the owner's own remote
  // Mac (B) does, and its terminal is the attributed one.
  const ayse = actorOf(r, r.cDevice);
  const owner = actorOf(r, r.bDevice);
  const c = await connect(r, r.cDevice);
  const refused = await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(refused.ok ? "opened" : refused.tag, "C opens no terminal").toBe("OwnerOnlySetting");
  const b = await connect(r, r.bDevice);
  const term = ok<{ terminalId: string }>(await b.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 }), "B OpenTerminal");
  const local = await rawRpc(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(local.ok).toBe(true);
  const localId = (local.value as { terminalId: string }).terminalId;

  const listed = await rawRpc(r.a.page, "ListTerminals", {});
  expect(listed.ok).toBe(true);
  const infos = listed.value as { terminalId: string; actor?: Actor }[];
  expect(infos.find((i) => i.terminalId === term.terminalId)?.actor).toEqual(owner);
  expect(infos.some((i) => i.actor?.accountId === ayse.accountId), "nothing of C's").toBe(false);
  expect(infos.find((i) => i.terminalId === localId)?.actor).toBeUndefined();
  const rows = query(r.a, `SELECT terminal_id AS terminalId, project_id AS projectId, actor FROM terminal_opens ORDER BY opened_at, rowid`).map((x) => ({
    terminalId: String(x.terminalId),
    projectId: String(x.projectId),
    actor: parseActor(x.actor),
  }));
  expect(rows.find((x) => x.terminalId === term.terminalId)).toEqual({ terminalId: term.terminalId, projectId: r.alpha, actor: owner });
  expect(rows.some((x) => x.actor?.accountId === ayse.accountId), "no terminal row for C").toBe(false);
  expect(rows.find((x) => x.terminalId === localId)).toBeUndefined();
  ok(await b.call("CloseTerminal", { terminalId: term.terminalId }), "CloseTerminal");
  expect((await rawRpc(r.a.page, "CloseTerminal", { terminalId: localId })).ok).toBe(true);
  evidence(t, { cOpenTerminal: refused.ok ? "opened" : refused.tag, terminal: term.terminalId, listed: infos, rows });
});

test("attribution-name-fixed", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-name-fixed";
  const r = await rig();
  const before = accountName(r, r.cDevice.accountId);
  expect(before).toBe(FAKE_ACCOUNTS.ayse.name);

  // C's Mac renames its own account (its Better Auth user), and comes back up showing the new name.
  const db = new DatabaseSync(join(r.c.dataDir, DB_FILE));
  try {
    db.prepare(`UPDATE auth_user SET name = ?`).run(RENAMED);
  } finally {
    db.close();
  }
  r.c = await relaunchInstance(r.c);
  const section = (await openSettings(r.c.page, "accounts")).getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${RENAMED} · ${FAKE_ACCOUNTS.ayse.email}`, { timeout: UI_MS });
  await screenshot(r.c.page, t, "c-renamed");
  await r.c.page.keyboard.press("Escape");

  // C acts on A again, through C's own server (its remote window's proxy): A stores and shows the
  // name it approved, not C's new one.
  const thread = await createSharedThread(r.a.page, r.alpha, "attribution rename", { permissionMode: "auto" });
  const remote = await openRemoteWindow(r.c, r.host.hostId);
  const proxied = await proxySession(remote, r.host.hostId);
  sessions.push(proxied);
  const { turnId } = ok<{ turnId: string }>(await proxied.call("SendMessage", { threadId: thread.id, text: "echo after the rename" }), "C SendMessage (proxied)");
  await waitTurnEnd(r.a.dataDir, thread.id, turnId);
  const message = messageRows(r, thread.id).find((m) => m.turnId === turnId && m.type === "user-message")!;
  expect(message.actor).toEqual({ accountId: r.cDevice.accountId, name: before, remote: true });
  expect(accountName(r, r.cDevice.accountId)).toBe(before);
  const panel = await openThreadById(r.a.page, thread.id);
  await expect(turnOf(panel, turnId).getByTestId("message-actor")).toHaveText(byRemote(before), { timeout: UI_MS });
  await expect(panel.getByText(RENAMED)).toHaveCount(0);
  await screenshot(r.a.page, t, "a-chat");
  await remote.close();
  evidence(t, { renamedOnC: RENAMED, via: "C's /remote/<hostId>/rpc proxy", storedOnA: accountName(r, r.cDevice.accountId), messageActor: message.actor });
});

test("attribution-other-actions", async () => {
  // Fix round 2 (owner rulings): every other remote action with a card or thread gets a line; one
  // test for all of them. Card lines in `card_activity`; the rest in `remote_activity`.
  test.setTimeout(RIG_MS + TEST_MS + TEST_RUN_MS);
  const t = "attribution-other-actions";
  const r = await rig();
  const ayse = actorOf(r, r.cDevice);
  const c = await connect(r, r.cDevice);
  const line = (text: string) => activityLine(text, ayse.name);
  // Rows this test wrote only (a shared rig, `--repeat-each`): the project's own rows are scoped by time.
  const since = new Date().toISOString();
  const remoteRows = (where: string, ...params: string[]) =>
    query(r.a, `SELECT card_id AS cardId, thread_id AS threadId, subject, text, actor FROM remote_activity WHERE ${where} ORDER BY at, rowid`, ...params).map((x) => ({
      cardId: x.cardId === null ? null : String(x.cardId),
      threadId: x.threadId === null ? null : String(x.threadId),
      subject: x.subject === null ? null : String(x.subject),
      text: String(x.text),
      actor: parseActor(x.actor),
    }));
  /** No live run on the card any more (pending, queued or running). */
  const runEnded = (cardId: string) =>
    expect
      .poll(() => query(r.a, `SELECT 1 FROM card_runs WHERE card_id = ? AND state IN ('pending', 'queued', 'running')`, cardId).length, { timeout: TEST_RUN_MS, ...POLL })
      .toBe(0);

  // Threads C creates: the mode each starts in, and the worktree one makes.
  const created = ok<{ id: string; title: string }>(
    await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "ask", title: "attribution created by C" }),
    "CreateThread",
  );
  const createdChat = ok<{ id: string; title: string }>(
    await c.call("CreateThread", { projectId: r.alpha, agent: "claude", model: "haiku", permissionMode: "auto", title: "attribution chat by C", worktree: true }),
    "CreateThread worktree",
  );
  expect(remoteRows("thread_id = ?", created.id)).toEqual([
    { cardId: null, threadId: created.id, subject: created.title, text: line(LINE.createdThread("ask", false)), actor: ayse },
  ]);
  // Task 5b round 4 (owner ruling): a non-owner's create asking for `auto` is made in `ask`.
  expect(remoteRows("thread_id = ?", createdChat.id).map((x) => x.text)).toEqual([line(LINE.createdThread("ask", true))]);

  // A thread's title, mode and sandbox, changed by C; then the same change by A writes nothing.
  const thread = await createSharedThread(r.a.page, r.alpha, "attribution settings", { permissionMode: "auto" });
  const renamedTitle = "attribution settings (C)";
  ok(await c.call("RenameThread", { threadId: thread.id, title: renamedTitle }), "RenameThread");
  ok(await c.call("SetPermissionMode", { threadId: thread.id, mode: "ask" }), "SetPermissionMode");
  // Task 5b round 3 (owner ruling): C never turns a sandbox off; the owner does, C turns it back on.
  const sandboxOff = await c.call("SetThreadSandbox", { threadId: thread.id, sandbox: "off" });
  expect(sandboxOff.ok ? "set" : sandboxOff.tag, "C turns no sandbox off").toBe("OwnerOnlySetting");
  expect((await rawRpc(r.a.page, "SetThreadSandbox", { threadId: thread.id, sandbox: "off" })).ok).toBe(true);
  ok(await c.call("SetThreadSandbox", { threadId: thread.id, sandbox: "on" }), "SetThreadSandbox");
  expect((await rawRpc(r.a.page, "RenameThread", { threadId: thread.id, title: "attribution settings (A)" })).ok).toBe(true);
  const threadLines = remoteRows("thread_id = ?", thread.id);
  expect(threadLines.map((x) => x.text)).toEqual([line(LINE.renamed(renamedTitle)), line(LINE.mode("ask")), line(LINE.sandbox("on"))]);

  // A worktree chat's worktree, removed and made again by C.
  const chat = await createWorktreeChatRpc(r.a.page, r.alpha, "attribution worktree chat");
  if (!chat.ok) throw new Error(`worktree chat: ${chat.tag}`);
  await rawRpc(r.a.page, "SetThreadShared", { threadId: chat.id, shared: true });
  const removedChat = ok<{ removed: boolean }>(await c.call("RemoveThreadWorktree", { threadId: chat.id, force: true, deleteBranch: false }), "RemoveThreadWorktree");
  expect(removedChat.removed).toBe(true);
  ok(await c.call("RecreateThreadWorktree", { threadId: chat.id }), "RecreateThreadWorktree");
  expect(remoteRows("thread_id = ?", chat.id).map((x) => x.text)).toEqual([line(LINE.worktreeRemoved), line(LINE.worktreeRecreated)]);

  // Undo: C starts a card and undoes it inside the window.
  const undone = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: "echo attribution undo" }), "CreateCard undo");
  const started = ok<{ start: { runId: string } | null }>(await c.call("MoveCard", { cardId: undone.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard undo");
  ok(await c.call("UndoStart", { cardId: undone.id, runId: started.start!.runId }), "UndoStart");
  expect(activityOf(r, undone.id).map((l) => l.text)).toEqual([line(LINE.created(LABEL.todo)), line(LINE.moved(LABEL.in_progress)), line(LINE.undone)]);

  // Resume, then the card's worktree removed and made again, then the card deleted (its worktree is
  // then an orphan, which C removes).
  const resumed = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: `${HANG} attribution resume` }), "CreateCard resume");
  ok(await c.call("MoveCard", { cardId: resumed.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard resume");
  const firstRun = await runningTurnOf(r, resumed.id);
  ok(await c.call("StopCard", { cardId: resumed.id }), "StopCard");
  await waitTurnEnd(r.a.dataDir, firstRun.threadId, firstRun.turnId);
  await runEnded(resumed.id);
  ok(await c.call("ResumeCard", { cardId: resumed.id }), "ResumeCard");
  // The resume's prompt picks the echo fixture: it ends by itself.
  await runEnded(resumed.id);
  // A card's worktree is removed from Done only.
  ok(await c.call("MoveCard", { cardId: resumed.id, toColumn: "done", toIndex: 0 }), "MoveCard done");
  const removedCard = ok<{ removed: boolean }>(await c.call("RemoveWorktree", { cardId: resumed.id, force: true, deleteBranch: false }), "RemoveWorktree");
  expect(removedCard.removed).toBe(true);
  ok(await c.call("RecreateWorktree", { cardId: resumed.id }), "RecreateWorktree");
  expect(activityOf(r, resumed.id).map((l) => l.text)).toEqual([
    line(LINE.created(LABEL.todo)),
    line(LINE.moved(LABEL.in_progress)),
    line(LINE.stopped),
    line(LINE.resumed),
    line(LINE.moved(LABEL.done)),
    line(LINE.worktreeRemoved),
    line(LINE.worktreeRecreated),
  ]);
  const resumedTitle = `${HANG} attribution resume`;
  const [resumedWorktree] = query(r.a, `SELECT id FROM worktrees WHERE card_id = ?`, resumed.id);
  ok(await c.call("DeleteCard", { cardId: resumed.id }), "DeleteCard");
  expect(remoteRows("card_id = ?", resumed.id)).toEqual([{ cardId: resumed.id, threadId: null, subject: resumedTitle, text: line(LINE.deleted), actor: ayse }]);
  // The deleted card's worktree is now an orphan (this run's, not an earlier repeat's).
  const orphans = ok<{ id: string }[]>(await c.call("ListOrphanWorktrees", { projectId: r.alpha }), "ListOrphanWorktrees");
  const orphanId = String(resumedWorktree?.id);
  expect(orphans.map((o) => o.id)).toContain(orphanId);
  const removedOrphan = ok<{ removed: boolean }>(await c.call("RemoveOrphanWorktree", { worktreeId: orphanId, force: true, deleteBranch: false }), "RemoveOrphanWorktree");
  expect(removedOrphan.removed).toBe(true);

  // Test settings, then "Set up e2e" on a Test card whose test found no e2e setup.
  // Task 5b round 5 (owner ruling): what a suite runs, and where, is the owner's; C may still save the rest.
  const commandRefused = await c.call("SetTestSettings", { projectId: r.alpha, e2eCommand: "echo hi" });
  expect(commandRefused.ok ? "saved" : commandRefused.tag, "C sets no test command").toBe("OwnerOnlySetting");
  ok(await c.call("SetTestSettings", { projectId: r.alpha }), "SetTestSettings");
  const setup = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: "echo attribution setup" }), "CreateCard setup");
  ok(await c.call("MoveCard", { cardId: setup.id, toColumn: "test", toIndex: 0 }), "MoveCard test");
  await expect
    .poll(() => String(query(r.a, `SELECT last_error AS e FROM cards WHERE id = ?`, setup.id)[0]?.e ?? ""), { timeout: TEST_RUN_MS, ...POLL })
    .toBe(COPY_SET_UP_E2E);
  await runEnded(setup.id);
  ok(await c.call("SetUpE2e", { cardId: setup.id }), "SetUpE2e");
  expect(activityOf(r, setup.id).map((l) => l.text)).toEqual([line(LINE.created(LABEL.todo)), line(LINE.moved(LABEL.test)), line(LINE.setUpE2e)]);

  // The project's lines outside cards and threads: the orphan and the test settings.
  const projectLines = remoteRows("project_id = ? AND card_id IS NULL AND thread_id IS NULL AND at >= ?", r.alpha, since);
  expect(projectLines.map((x) => x.text)).toEqual([line(LINE.orphanRemoved), line(LINE.testSettings)]);
  // Every line is Ayşe's, as A stored her.
  const all = remoteRows("project_id = ? AND at >= ?", r.alpha, since);
  for (const x of all) expect(x.actor).toEqual(ayse);
  for (const id of [undone.id, setup.id]) for (const l of activityOf(r, id)) expect(l.actor).toEqual(ayse);
  evidence(t, {
    createdThreads: { plain: remoteRows("thread_id = ?", created.id), worktree: remoteRows("thread_id = ?", createdChat.id) },
    thread: { id: thread.id, lines: threadLines },
    worktreeChat: { id: chat.id, lines: remoteRows("thread_id = ?", chat.id) },
    undoCard: activityOf(r, undone.id),
    deletedCard: { id: resumed.id, lines: remoteRows("card_id = ?", resumed.id) },
    setupCard: activityOf(r, setup.id),
    projectLines,
  });
});
