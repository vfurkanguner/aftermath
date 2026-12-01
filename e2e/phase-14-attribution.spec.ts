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
  signInGoogle,
  turnOn,
} from "./helpers/phase14-pairing";
import { createThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values

/** Copy (spec, exact): the chat's line, and a card activity line. */
const byRemote = (name: string): string => `by ${name} (remote)`;
const activityLine = (line: string, name: string): string => `${line} by ${name} (remote)`;
/** `BOARD_COLUMN_LABELS` (contracts). */
const LABEL = { todo: "To do", in_progress: "In progress" } as const;
/** The activity vocabulary (server `card-activity.ts`; the board tools' "Created in …", "Edited …"). */
const LINE = {
  created: (column: string) => `Created in ${column}`,
  moved: (column: string) => `Moved to ${column}`,
  edited: "Edited",
  stopped: "Stopped",
  imageAdded: "Image added",
  imageRemoved: "Image removed",
} as const;
const COPY_APPROVED = "Approved";
const COPY_DENIED = "Denied";

const DB_FILE = "aftermath.db";
const AYSE_DEVICE = "Ayşe's MacBook Air";
/** What C's Mac renames its own account to (attribution-name-fixed). */
const RENAMED = "Ayşe Yılmaz";
/** A forged actor a payload names (attribution-chat-and-approvals): the host must ignore it. */
const FORGED_NAME = "Mallory";
/** The rig can take a while: three apps, three sign-ins, two Google rounds, two approvals. */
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
      AFTERMATH_TEST_OIDC_DISCOVERY: auth!.issuer.discoveryUrl,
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
    await signInGoogle(auth, a, "owner");
    await signInGoogle(auth, b, "owner");
    await signInGoogle(auth, c, "ayse");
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
  const thread = await createThread(r.a.page, r.alpha, "attribution chat", { permissionMode: "ask" });
  const localTurn = await sendRpc(r.a.page, thread.id, "echo from A itself");
  await waitTurnEnd(r.a.dataDir, thread.id, localTurn);

  const b = await connect(r, r.bDevice);
  const c = await connect(r, r.cDevice);
  const events = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const isType = (type: string) => (e: unknown) => (e as { body?: { type?: string } }).body?.type === type;
  const isAsk = isType("approval-request");
  /** B asks for a tool; C answers with `decision` once the request shows. */
  const askAndAnswer = async (decision: "approve" | "deny", nth: number): Promise<{ turnId: string; requestId: string }> => {
    const { turnId } = ok<{ turnId: string }>(await b.call("SendMessage", { threadId: thread.id, text: "tools please" }), "B SendMessage");
    const asked = (await events.waitFor((v) => v.filter(isAsk).length >= nth)).filter(isAsk);
    const requestId = (asked[nth - 1] as { body: { requestId: string } }).body.requestId;
    ok(await c.call("RespondToApproval", { threadId: thread.id, requestId, decision }), `C ${decision}`);
    await waitTurnEnd(r.a.dataDir, thread.id, turnId);
    return { turnId, requestId };
  };

  // B's message, approved by C; B's second, denied by C.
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
  expect(row(approved.turnId, "user-message")!.actor).toEqual(owner);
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
  await expect(turnOf(panel, approved.turnId).getByTestId("message-actor")).toHaveText(byRemote(owner.name), { timeout: UI_MS });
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
    shown: { message: byRemote(owner.name), approved: byRemote(ayse.name), denied: `${COPY_DENIED} ${byRemote(ayse.name)}`, stop: byRemote(ayse.name) },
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
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText(expectedMade, { timeout: UI_MS });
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

test("attribution-terminal", async () => {
  // Asserted through data only: no terminal UI shows the actor (the brief lists none).
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-terminal";
  const r = await rig();
  const ayse = actorOf(r, r.cDevice);
  const c = await connect(r, r.cDevice);
  const term = ok<{ terminalId: string }>(await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 }), "OpenTerminal");
  const local = await rawRpc(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(local.ok).toBe(true);
  const localId = (local.value as { terminalId: string }).terminalId;

  const listed = await rawRpc(r.a.page, "ListTerminals", {});
  expect(listed.ok).toBe(true);
  const infos = listed.value as { terminalId: string; actor?: Actor }[];
  expect(infos.find((i) => i.terminalId === term.terminalId)?.actor).toEqual(ayse);
  expect(infos.find((i) => i.terminalId === localId)?.actor).toBeUndefined();
  const rows = query(r.a, `SELECT terminal_id AS terminalId, project_id AS projectId, actor FROM terminal_opens ORDER BY opened_at, rowid`).map((x) => ({
    terminalId: String(x.terminalId),
    projectId: String(x.projectId),
    actor: parseActor(x.actor),
  }));
  expect(rows.find((x) => x.terminalId === term.terminalId)).toEqual({ terminalId: term.terminalId, projectId: r.alpha, actor: ayse });
  expect(rows.find((x) => x.terminalId === localId)).toBeUndefined();
  ok(await c.call("CloseTerminal", { terminalId: term.terminalId }), "CloseTerminal");
  expect((await rawRpc(r.a.page, "CloseTerminal", { terminalId: localId })).ok).toBe(true);
  evidence(t, { terminal: term.terminalId, listed: infos, rows });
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
  const section = (await openSettings(r.c.page)).getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${RENAMED} · ${FAKE_ACCOUNTS.ayse.email}`, { timeout: UI_MS });
  await screenshot(r.c.page, t, "c-renamed");
  await r.c.page.keyboard.press("Escape");

  // C acts on A again, through C's own server (its remote window's proxy): A stores and shows the
  // name it approved, not C's new one.
  const thread = await createThread(r.a.page, r.alpha, "attribution rename", { permissionMode: "auto" });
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
