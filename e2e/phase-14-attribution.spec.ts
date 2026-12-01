// Phase 14 (remote access), Task 11: attribution. Every remote action records its actor
// `{ accountId, name, remote: true }`, and A shows it as `by {name} (remote)` (card activity:
// `{line} by {name} (remote)`). The name is the one A stored at approval (`remote_accounts.name`).
//
// How this can fail (written before the code):
// - the actor is taken from the request (a client could name anyone), or from the account row at
//   the time of reading instead of the row the host wrote at approval: a rename on C's Mac would
//   then reach A's chat;
// - B's message, or C's approval, is stored without its actor (no `actor` on the row), or with the
//   wrong one (the owner's Mac shown as Ayşe, or the approval credited to whoever sent the message);
// - a local action (this Mac's own window) is attributed (a `(remote)` line under the owner's own
//   message), or the agent's own attribution ("by Claude") changes;
// - the actor is stored but A's chat does not show it (live, or after the thread is reopened);
// - a remote board move writes no activity line, the wrong column, or a line without the actor;
//   a local move starts writing lines it never wrote;
// - a terminal C opens carries no actor (A cannot tell who has a shell in its project).
//
// The rig, once for the spec: host A signed in as the owner, remote access on; B (the owner's own
// Mac) and C (Ayşe's, granted A's fixture project only) really paired through Task 5/6's flow
// (typed address, Google round, both sides confirm, Approve). The paired devices then speak to A's
// LAN `/rpc` from this process with the device keys their own servers sealed (no remote window yet).
import { createDecipheriv, createPrivateKey, type KeyObject, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { card, openBoardViaKey, streamValues } from "./helpers/board";
import { stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeAccountName, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { rawRpc } from "./helpers/observe";
import {
  DATA_KEY_FILE,
  disposeInstances,
  type Instance,
  type InstanceName,
  KEYCHAIN_DIR,
  launchInstance,
  openStandIn,
  p14,
  relaunchInstance,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import { createThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { type RemoteExit, type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values

/** Copy (spec, exact): the chat's line, and a card activity line. */
const byRemote = (name: string): string => `by ${name} (remote)`;
const activityLine = (line: string, name: string): string => `${line} by ${name} (remote)`;
/** `BOARD_COLUMN_LABELS.in_progress` (contracts). */
const IN_PROGRESS_LABEL = "In progress";
const COPY_EDITED = "Edited";
const COPY_APPROVED = "Approved";

const DB_FILE = "aftermath.db";
const AYSE_DEVICE = "Ayşe's MacBook Air";
/** What C's Mac renames its own account to (attribution-name-fixed). */
const RENAMED = "Ayşe Yılmaz";
/** The rig's pairing can take a while: three apps, two Google rounds, two approvals. */
const RIG_MS = 240_000;
const TEST_MS = 120_000;

/** Copy the pairing flow shows (spec, exact), restated from Task 5/6. */
const COPY_PAIR_A_DEVICE = "Pair a device";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const PAGE_PAIR_VERIFIED = "Google confirmed your account";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";

// ---------------------------------------------------------------- the rig

type RemoteHost = { on: boolean; hostId: string | null; hostPub: string | null; port: number | null; hostName: string; pairing: unknown };
type Device = { deviceId: string; deviceKey: KeyObject; accountId: string };
type Rig = { a: Instance; b: Instance; c: Instance; host: { hostId: string; port: number }; alpha: string; bDevice: Device; cDevice: Device };
type Row = Record<string, unknown>;
type Actor = { accountId: string; name: string; remote: true };

let shared: Rig | undefined;
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let sessions: RemoteSession[] = [];

test.afterEach(() => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of sessions) s.close();
  sessions = [];
});
test.afterAll(async () => {
  if (shared !== undefined) await disposeInstances([shared.a, shared.b, shared.c]);
  shared = undefined;
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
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

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Settings → Sign-in, the fake client saved, then a full Google sign-in as `who`. */
const signInGoogle = async (inst: Instance, who: FakeAccountName): Promise<void> => {
  const panel = await openSettings(inst.page);
  const section = panel.getByTestId("settings-sign-in");
  await section.getByTestId("google-client-id").fill(FAKE_CLIENT.clientId);
  await section.getByTestId("google-client-secret").fill(FAKE_CLIENT.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-google").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  issuer!.setNextLogin(who);
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  const account = FAKE_ACCOUNTS[who];
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${account.name} · ${account.email}`, { timeout: UI_MS });
  await inst.page.keyboard.press("Escape");
};

const remoteHost = async (page: Page, until: (h: RemoteHost) => boolean): Promise<RemoteHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as RemoteHost)), ms: UI_MS })) as RemoteHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page);
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

/** A: Settings → Remote access → On. */
const turnOn = async (a: Instance): Promise<{ hostId: string; port: number }> => {
  const section = await remoteSection(a.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  const host = await remoteHost(a.page, (h) => h.on);
  return { hostId: host.hostId!, port: host.port! };
};

/**
 * One real pairing (Task 5/6's flow): A opens the window, the client types A's address, does its
 * Google round as `who`, both sides confirm, A ticks `grants` and approves.
 */
const pair = async (a: Instance, client: Instance, host: { hostId: string; port: number }, who: FakeAccountName, grants: string[]): Promise<void> => {
  const section = await remoteSection(a.page);
  const open = section.getByTestId("remote-pair-open");
  await expect(open).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  await open.click();
  await expect(section.getByTestId("remote-pairing-window")).toBeVisible({ timeout: UI_MS });
  await remoteHost(a.page, (h) => h.pairing !== null);

  const panel = await openSettings(client.page);
  const hosts = panel.getByTestId("settings-paired-hosts");
  await expect(hosts).toBeVisible({ timeout: UI_MS });
  await hosts.getByTestId("remote-add-mac").click();
  const dialog = client.page.getByTestId("connect-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  const urlsBefore = (await capturedUrls(client)).length;
  await dialog.getByTestId("connect-address").fill(`127.0.0.1:${host.port}`);
  await dialog.getByTestId("connect-address-go").click();
  const screen = client.page.getByTestId("pairing-screen");
  await expect.poll(() => capturedUrls(client).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
  issuer!.setNextLogin(who);
  const round = await browser!.follow((await capturedUrls(client)).at(-1)!);
  await expect(round.getByTestId("auth-result")).toHaveText(PAGE_PAIR_VERIFIED, { timeout: UI_MS });
  await round.close();
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });

  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  for (const projectId of grants) await prompt.locator(`[data-testid="pairing-prompt-project"][data-project-id="${projectId}"]`).check();
  await screen.getByTestId("pairing-match").click();
  await expect(screen).toHaveAttribute("data-phase", "confirmed", { timeout: UI_MS });
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  await expect(screen).toHaveAttribute("data-phase", "paired", { timeout: UI_MS });
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await client.page.getByTestId("connect-close").click();
  await a.page.keyboard.press("Escape");
};

/**
 * The client's device key for its pairing with `hostId`, opened the way its server opens it (the
 * Keychain stand-in holds the data key; `paired_hosts.device_key_sealed` is `v1.<iv>.<ct>.<tag>`).
 */
const deviceOf = (a: Instance, client: Instance, hostId: string): Device => {
  const [row] = query(client, `SELECT device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts WHERE host_id = ?`, hostId);
  if (row === undefined) throw new Error(`${client.name} has no paired_hosts row`);
  const dataKey = Buffer.from(openStandIn(join(client.keychainDir, STAND_IN_KEY_FILE), join(client.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const [version, iv, ct, tag] = String(row.sealed).split(".");
  expect(version).toBe("v1");
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  const der = Buffer.concat([decipher.update(Buffer.from(ct!, "base64url")), decipher.final()]);
  const [device] = query(a, `SELECT account_id AS accountId FROM paired_devices WHERE id = ?`, String(row.deviceId));
  if (device === undefined) throw new Error(`A has no paired_devices row for ${client.name}`);
  return { deviceId: String(row.deviceId), deviceKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), accountId: String(device.accountId) };
};

const launch = (name: InstanceName, type: string, extra: Record<string, string> = {}): Promise<Instance> =>
  launchInstance(name, {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: type,
      AFTERMATH_TEST_OIDC_DISCOVERY: issuer!.discoveryUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      ...extra,
    },
  });

/** The rig, built by the first test that needs it and kept for the spec. */
const rig = async (): Promise<Rig> => {
  if (shared !== undefined) return shared;
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const a = await launch("A", type);
  const b = await launch("B", type);
  const c = await launch("C", type, { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  const partial = [a, b, c];
  try {
    await signInGoogle(a, "owner");
    await signInGoogle(b, "owner");
    await signInGoogle(c, "ayse");
    const host = await turnOn(a);
    // alpha: A's fixture repo, its first project.
    const alpha = String(query(a, `SELECT id FROM projects ORDER BY rowid LIMIT 1`)[0]!.id);
    await pair(a, b, host, "owner", []);
    await pair(a, c, host, "ayse", [alpha]);
    shared = { a, b, c, host, alpha, bDevice: deviceOf(a, b, host.hostId), cDevice: deviceOf(a, c, host.hostId) };
    return shared;
  } catch (e) {
    await disposeInstances(partial);
    throw e;
  }
};

const connect = async (r: Rig, d: Device): Promise<RemoteSession> => {
  const s = await remoteSession({ port: r.host.port, hostId: r.host.hostId, device: d });
  sessions.push(s);
  return s;
};

const ok = <T>(exit: RemoteExit, label: string): T => {
  if (!exit.ok) throw new Error(`${label}: ${exit.tag} ${JSON.stringify(exit.error)}`);
  return exit.value as T;
};

/** A's stored name for an account (what the owner approved). */
const accountName = (r: Rig, accountId: string): string => String(query(r.a, `SELECT name FROM remote_accounts WHERE id = ?`, accountId)[0]?.name);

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

/** The user turn of `turnId` in A's open chat panel. */
const turnOf = (panel: Locator, turnId: string): Locator => panel.locator(`[data-turn-key="${turnId}"]`);

// ---------------------------------------------------------------- tests

test("attribution-chat-and-approvals", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-chat-and-approvals";
  const r = await rig();
  const ownerName = accountName(r, r.bDevice.accountId);
  const ayseName = accountName(r, r.cDevice.accountId);
  expect(ownerName).toBe(FAKE_ACCOUNTS.owner.name);
  expect(ayseName).toBe(FAKE_ACCOUNTS.ayse.name);

  // An ask thread in alpha, made on A. The owner types once on A itself (a local message: no line).
  const thread = await createThread(r.a.page, r.alpha, "attribution chat", { permissionMode: "ask" });
  const localTurn = await sendRpc(r.a.page, thread.id, "echo from A itself");
  await waitTurnEnd(r.a.dataDir, thread.id, localTurn);

  // B (the owner's own Mac) sends a message that asks for a tool; C (Ayşe) approves it.
  const b = await connect(r, r.bDevice);
  const c = await connect(r, r.cDevice);
  const events = c.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  const { turnId: bTurn } = ok<{ turnId: string }>(await b.call("SendMessage", { threadId: thread.id, text: "tools please" }), "B SendMessage");
  const isAsk = (e: unknown) => (e as { body?: { type?: string } }).body?.type === "approval-request";
  const asked = await events.waitFor((v) => v.some(isAsk));
  const request = (asked.find(isAsk) as { body: { requestId: string } }).body;
  ok(await c.call("RespondToApproval", { threadId: thread.id, requestId: request.requestId, decision: "approve" }), "C RespondToApproval");
  const end = await waitTurnEnd(r.a.dataDir, thread.id, bTurn);
  expect(end.type).toBe("turn-completed");
  // The live stream carried the actor too (a client renders it from what it receives).
  const resolvedLive = (await events.waitFor((v) => v.some((e) => (e as { body?: { type?: string } }).body?.type === "approval-resolved"))).find(
    (e) => (e as { body?: { type?: string } }).body?.type === "approval-resolved",
  ) as { actor?: Actor };
  // B asks again; this time C stops the turn while it waits (a stop is attributed too).
  const { turnId: stoppedTurn } = ok<{ turnId: string }>(await b.call("SendMessage", { threadId: thread.id, text: "tools please" }), "B SendMessage again");
  await events.waitFor((v) => v.filter(isAsk).length >= 2);
  ok(await c.call("InterruptTurn", { threadId: thread.id }), "C InterruptTurn");
  const stoppedEnd = await waitTurnEnd(r.a.dataDir, thread.id, stoppedTurn);
  expect(stoppedEnd.type).toBe("turn-interrupted");
  events.interrupt();

  // The rows: B's messages carry the owner's account, C's approval and stop Ayşe's; A's own none.
  const rows = messageRows(r, thread.id);
  const bMessage = rows.find((m) => m.turnId === bTurn && m.type === "user-message")!;
  const resolved = rows.find((m) => m.type === "approval-resolved" && m.body.requestId === request.requestId)!;
  const localMessage = rows.find((m) => m.turnId === localTurn && m.type === "user-message")!;
  expect(bMessage.actor).toEqual({ accountId: r.bDevice.accountId, name: ownerName, remote: true });
  expect(resolved.actor).toEqual({ accountId: r.cDevice.accountId, name: ayseName, remote: true });
  expect(localMessage.actor).toBeNull();
  const stopped = rows.find((m) => m.turnId === stoppedTurn && m.type === "turn-interrupted")!;
  expect(stopped.actor).toEqual({ accountId: r.cDevice.accountId, name: ayseName, remote: true });
  // The stop's cancelled approval is the server's own resolution: no actor.
  expect(rows.find((m) => m.turnId === stoppedTurn && m.type === "approval-resolved")?.actor).toBeNull();
  expect(rows.filter((m) => m.actor !== null).map((m) => m.type).sort()).toEqual(["approval-resolved", "turn-interrupted", "user-message", "user-message"]);
  expect(resolvedLive.actor).toEqual(resolved.actor);

  // A's chat shows both lines on the right items, and none under its own message.
  const panel = await openThreadById(r.a.page, thread.id);
  await expect(turnOf(panel, bTurn).getByTestId("message-actor")).toHaveText(byRemote(ownerName), { timeout: UI_MS });
  const card = turnOf(panel, bTurn).getByTestId("approval-card");
  await expect(card.getByTestId("approval-decision")).toContainText(COPY_APPROVED);
  await expect(card.getByTestId("approval-actor")).toHaveText(byRemote(ayseName));
  await expect(turnOf(panel, localTurn).getByTestId("message-actor")).toHaveCount(0);
  await expect(turnOf(panel, stoppedTurn).getByTestId("interrupt-actor")).toHaveText(byRemote(ayseName));
  await expect(turnOf(panel, stoppedTurn).getByTestId("message-actor")).toHaveText(byRemote(ownerName));
  await screenshot(r.a.page, t, "a-chat");

  evidence(t, {
    thread: thread.id,
    owner: { accountId: r.bDevice.accountId, name: ownerName },
    ayse: { accountId: r.cDevice.accountId, name: ayseName },
    attributedRows: rows.filter((m) => m.actor !== null).map((m) => ({ seq: m.seq, type: m.type, actor: m.actor })),
    localMessageActor: localMessage.actor,
    liveResolvedActor: resolvedLive.actor ?? null,
    shown: { message: byRemote(ownerName), approval: byRemote(ayseName), stop: byRemote(ayseName) },
  });
});

test("attribution-board", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-board";
  const r = await rig();
  const ayseName = accountName(r, r.cDevice.accountId);
  const c = await connect(r, r.cDevice);
  const made = ok<{ id: string }>(await c.call("CreateCard", { projectId: r.alpha, column: "todo", title: "attribution card" }), "CreateCard");
  ok(await c.call("UpdateCard", { cardId: made.id, title: "attribution card (edited)" }), "UpdateCard");
  ok(await c.call("MoveCard", { cardId: made.id, toColumn: "in_progress", toIndex: 0 }), "MoveCard");
  // A local move of another card writes no line (unchanged behaviour).
  const local = await rawRpc(r.a.page, "CreateCard", { projectId: r.alpha, column: "todo", title: "attribution local card" });
  expect(local.ok).toBe(true);
  const localId = (local.value as { id: string }).id;
  expect((await rawRpc(r.a.page, "MoveCard", { cardId: localId, toColumn: "backlog", toIndex: 0 })).ok).toBe(true);

  const expected = [activityLine(COPY_EDITED, ayseName), activityLine(`Moved to ${IN_PROGRESS_LABEL}`, ayseName)];
  expect(expected[1]).toBe("Moved to In progress by Ayşe (remote)");
  const lines = query(r.a, `SELECT text, actor FROM card_activity WHERE card_id = ? ORDER BY at, rowid`, made.id).map((l) => ({ text: String(l.text), actor: parseActor(l.actor) }));
  expect(lines.map((l) => l.text)).toEqual(expected);
  for (const l of lines) expect(l.actor).toEqual({ accountId: r.cDevice.accountId, name: ayseName, remote: true });
  expect(query(r.a, `SELECT text FROM card_activity WHERE card_id = ?`, localId)).toEqual([]);

  // A's drawer lists them.
  await openBoardViaKey(r.a.page, r.alpha);
  await card(r.a.page, "attribution card (edited)").getByTestId("board-card-handle").click();
  const drawer = r.a.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText(expected, { timeout: UI_MS });
  await expect(drawer.locator(`[data-testid="drawer-activity-line"][data-actor-account="${r.cDevice.accountId}"]`)).toHaveCount(expected.length);
  await screenshot(r.a.page, t, "a-drawer");
  await r.a.page.keyboard.press("Escape");
  evidence(t, { card: made.id, lines, localCardLines: 0 });
});

test("attribution-terminal", async () => {
  test.setTimeout(RIG_MS + TEST_MS);
  const t = "attribution-terminal";
  const r = await rig();
  const ayseName = accountName(r, r.cDevice.accountId);
  const c = await connect(r, r.cDevice);
  const term = ok<{ terminalId: string }>(await c.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 }), "OpenTerminal");
  const local = await rawRpc(r.a.page, "OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(local.ok).toBe(true);
  const localId = (local.value as { terminalId: string }).terminalId;

  const listed = await rawRpc(r.a.page, "ListTerminals", {});
  expect(listed.ok).toBe(true);
  const infos = listed.value as { terminalId: string; actor?: Actor }[];
  const ayseActor = { accountId: r.cDevice.accountId, name: ayseName, remote: true };
  expect(infos.find((i) => i.terminalId === term.terminalId)?.actor).toEqual(ayseActor);
  expect(infos.find((i) => i.terminalId === localId)?.actor).toBeUndefined();
  const rows = query(r.a, `SELECT terminal_id AS terminalId, project_id AS projectId, actor FROM terminal_opens ORDER BY opened_at, rowid`).map((x) => ({
    terminalId: String(x.terminalId),
    projectId: String(x.projectId),
    actor: parseActor(x.actor),
  }));
  expect(rows.find((x) => x.terminalId === term.terminalId)).toEqual({ terminalId: term.terminalId, projectId: r.alpha, actor: ayseActor });
  expect(rows.find((x) => x.terminalId === localId)?.actor ?? null).toBeNull();
  ok(await c.call("CloseTerminal", { terminalId: term.terminalId }), "CloseTerminal");
  expect((await rawRpc(r.a.page, "CloseTerminal", { terminalId: localId })).ok).toBe(true);
  await screenshot(r.a.page, t, "a-host");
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

  // C acts on A again: A stores and shows the name it approved, not C's new one.
  const thread = await createThread(r.a.page, r.alpha, "attribution rename", { permissionMode: "auto" });
  const c = await connect(r, r.cDevice);
  const { turnId } = ok<{ turnId: string }>(await c.call("SendMessage", { threadId: thread.id, text: "echo after the rename" }), "C SendMessage");
  await waitTurnEnd(r.a.dataDir, thread.id, turnId);
  const message = messageRows(r, thread.id).find((m) => m.turnId === turnId && m.type === "user-message")!;
  expect(message.actor).toEqual({ accountId: r.cDevice.accountId, name: before, remote: true });
  expect(accountName(r, r.cDevice.accountId)).toBe(before);
  const panel = await openThreadById(r.a.page, thread.id);
  await expect(turnOf(panel, turnId).getByTestId("message-actor")).toHaveText(byRemote(before), { timeout: UI_MS });
  await expect(panel.getByText(RENAMED)).toHaveCount(0);
  await screenshot(r.a.page, t, "a-chat");
  evidence(t, { renamedOnC: RENAMED, storedOnA: accountName(r, r.cDevice.accountId), messageActor: message.actor });
});
