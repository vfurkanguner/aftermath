// Card sub-chats, Task 4: the engine keeps card threads in the thread tree. A card a chat makes
// gets a thread under that chat; the thread leaves the sidebar (hidden) when its card reaches
// Done, and comes back when it leaves Done. Only Done and a card delete interrupt the thread's
// turn; a hide for a missing parent (an owner's card, a deleted parent chat) never stops a run.
// Review threads are hidden from their insert, under the card thread's parent.
//
// How this can fail (written before the code):
// - the card thread is made with no parent, or the parent is not bumped;
// - Done hides nothing, or leaving Done does not show the thread again;
// - rapid Done / Review / Done moves leave the thread shown (a stale sync wins);
// - an owner card's thread shows in the sidebar;
// - a deleted card's threads stay shown (its review links went with the card first);
// - deleting the parent chat stops the child's run;
// - a review thread is shown, even for a moment, or hangs under the wrong parent.
//
// State is checked at the database and RPC level only. Evidence holds ids, columns and states.
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cardDetail, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { createThread, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, type P13Env, setupP13, sleep, TEST_RUN_MS } from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const here = dirname(fileURLToPath(import.meta.url));
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-13-tools");
const CHILD_TITLE = "subchat-hang child";
const TURN_MS = 30_000;
const POLL = { intervals: [250] };
const DB_FILE = "aftermath.db";
const TERMINALS = ["turn-completed", "turn-failed", "turn-interrupted"];

/** Read-only: rows the RPCs do not show (tree links, hidden flags). */
const readDb = <T>(e: P13Env, sql: string, ...args: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(e.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
};

type TreeRow = { parent_thread_id: string | null; hidden_at: number | null };
const treeOf = (e: P13Env, threadId: string): TreeRow | undefined =>
  readDb<TreeRow>(e, "SELECT parent_thread_id, hidden_at FROM threads WHERE id = ?", threadId)[0];
const hiddenOf = (e: P13Env, threadId: string) => treeOf(e, threadId)?.hidden_at !== null;
const timesOf = (e: P13Env, threadId: string) =>
  readDb<{ created_at: string; updated_at: string }>(e, "SELECT created_at, updated_at FROM threads WHERE id = ?", threadId)[0]!;

const setup = async (): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR }));
  await setBoardSettings(e.page, { autoPipeline: false });
  return e;
};

const cardIdByTitle = async (e: P13Env, title: string): Promise<string> => {
  let id: string | undefined;
  await expect
    .poll(
      () => {
        id = readDb<{ id: string }>(e, "SELECT id FROM cards WHERE project_id = ? AND title = ?", e.projectId, title)[0]?.id;
        return id !== undefined;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  return id!;
};

const threadOf = async (e: P13Env, cardId: string): Promise<string> => {
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await cardDetail(e.page, cardId)).card.threadId;
        return threadId !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  return threadId!;
};

/** The thread's newest turn has started and not ended. */
const turnRunning = (e: P13Env, threadId: string) => {
  const events = storedEvents(e.dataDir, threadId);
  const turn = events.at(-1)?.turnId;
  return turn !== undefined && !events.some((ev) => ev.turnId === turn && TERMINALS.includes(ev.type));
};

/** A chat that makes the hang child card; waits for the child's thread and its running turn. */
const makeChild = async (e: P13Env) => {
  const chat = await createThread(e.page, e.projectId, "parent chat");
  const turn = await sendRpc(e.page, chat.id, "subchat-make please");
  await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS);
  const childId = await cardIdByTitle(e, CHILD_TITLE);
  const childThread = await threadOf(e, childId);
  await expect.poll(() => turnRunning(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  return { chat, childId, childThread };
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("subchat-parent-set", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  expect(treeOf(e, childThread)).toEqual({ parent_thread_id: chat.id, hidden_at: null });
  expect(timesOf(e, chat.id).updated_at >= timesOf(e, childThread).created_at).toBe(true);
  evidence("subchat-parent-set", { childId, parentIsChat: true, hidden: false });
});

test("subchat-hide-on-done-and-back", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rpcMove(e.page, childId, "done", 0, true);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  const end = await waitTurnEnd(e.dataDir, childThread, undefined, TURN_MS);
  expect(end.type).toBe("turn-interrupted");
  await rpcMove(e.page, childId, "review", 0);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(false);
  evidence("subchat-hide-on-done-and-back", { childId, doneHidden: true, turnEnd: end.type, reviewShown: true });
});

test("subchat-rapid-moves", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rpcMove(e.page, childId, "done", 0, true);
  await rpcMove(e.page, childId, "review", 0);
  await rpcMove(e.page, childId, "done", 0);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  for (let i = 0; i < 4; i++) {
    await sleep(250);
    expect(hiddenOf(e, childThread)).toBe(true);
  }
  expect((await cardDetail(e.page, childId)).card.column).toBe("done");
  evidence("subchat-rapid-moves", { childId, column: "done", hidden: true });
});

test("subchat-owner-card-hidden", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const c = await rpcCard(e.page, e.projectId, "echo owner card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  const row = treeOf(e, threadId)!;
  expect(row.parent_thread_id).toBeNull();
  expect(row.hidden_at).not.toBeNull();
  evidence("subchat-owner-card-hidden", { cardId: c.id, parent: null, hidden: true });
});

test("subchat-delete-hides", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  // Into Review (the pipeline is off: no review run), its run stopped; then shown again.
  await rpcMove(e.page, childId, "review", 0, true);
  await waitTurnEnd(e.dataDir, childThread, undefined, TURN_MS);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(false);
  // The stopped run may hold the card briefly: retry until the delete is accepted.
  await expect
    .poll(async () => (await rawRpc(e.page, "DeleteCard", { cardId: childId })).ok, { timeout: TURN_MS, ...POLL })
    .toBe(true);
  const row = treeOf(e, childThread);
  expect(row).toBeDefined();
  expect(row!.hidden_at).not.toBeNull();
  evidence("subchat-delete-hides", { childId, threadKept: true, hidden: true });
});

test("subchat-delete-parent", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  const deleted = await rawRpc(e.page, "DeleteThread", { threadId: chat.id });
  expect(deleted.ok, "DeleteThread").toBe(true);
  const row = treeOf(e, childThread)!;
  expect(row.parent_thread_id).toBeNull();
  expect(row.hidden_at).not.toBeNull();
  await sleep(2_000);
  expect(turnRunning(e, childThread)).toBe(true);
  expect(storedEvents(e.dataDir, childThread).some((ev) => ev.type === "turn-interrupted")).toBe(false);
  expect((await cardDetail(e.page, childId)).card.column).toBe("in_progress");
  evidence("subchat-delete-parent", { childId, parent: null, hidden: true, stillRunning: true });
});

test("subchat-review-thread-hidden", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  await setBoardSettings(e.page, { autoPipeline: true });
  const { chat, childId, childThread } = await makeChild(e);
  // Into Review: the run is stopped and, with the pipeline on, a review run starts after its window.
  await rpcMove(e.page, childId, "review", 0, true);
  let reviewThread: string | null = null;
  await expect
    .poll(
      () => {
        reviewThread =
          readDb<{ thread_id: string | null }>(
            e,
            "SELECT thread_id FROM card_runs WHERE card_id = ? AND kind = 'review' AND thread_id IS NOT NULL",
            childId,
          )[0]?.thread_id ?? null;
        return reviewThread !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  const row = treeOf(e, reviewThread!)!;
  expect(row.hidden_at).not.toBeNull();
  const cardParent = treeOf(e, childThread)!.parent_thread_id;
  expect(cardParent).toBe(chat.id);
  expect(row.parent_thread_id).toBe(cardParent);
  evidence("subchat-review-thread-hidden", { childId, hidden: true, parentIsCardParent: true });
});
