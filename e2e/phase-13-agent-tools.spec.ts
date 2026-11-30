// Phase 13, Task 4: agent card tools. Every card run's turn and every chat turn in a project gets
// the in-process `aftermath-board` server (board_list_cards, board_create_card, board_move_card,
// board_update_card) unless the owner turned "Let agents manage cards" off. The scripted agent
// issues the tool calls (never a model). Owner 2026-11-30: agents manage their own card and the
// cards they created, through the owner's own engine path (undo window, toast, max running, one
// test per project), any column.
//
// How this can fail (written before the code):
// - the tools name the caller from an argument, so an agent can act as another card;
// - an agent reaches the owner's other cards (move, rename), or the refusal is silent;
// - an agent move into Test (e2e) bypasses the undo window, starts two test runs, or the owner
//   sees no toast and cannot Undo it;
// - an agent moving its own card out of In progress kills its own turn mid-call;
// - two agents racing for one card both win (two moves, two runs), or the loser gets no error;
// - an In progress ↔ Test ping-pong runs forever (no depth), or the refusal lacks the copy;
// - the setting off only hides the tools from the UI while the server still reaches the agent;
// - an agent's action leaves no trace naming the agent, or a created card says nothing about it.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, columns, states, depths, counts and fixed copy only.
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { card, cardDetail, makeBoardRepo, rpcCard, rpcMove, startToast, workspace } from "./helpers/board";
import { addProject } from "./helpers/project";
import { DROP_CLOSE_CODE, installSocketHook } from "./helpers/phase11";
import { rawRpc } from "./helpers/observe";
import { createThread, echoedOptions, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import {
  disposeP13,
  e2eLaunchEnv,
  makeE2eRepo,
  newP13Tracker,
  p13,
  setupP13,
  setWindowSize,
  START_UNDO_MS,
  TEST_RUN_MS,
  testingToast,
  type P13Env,
  UI_MS,
  waitColumn,
  WINDOW_WIDE,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const here = dirname(fileURLToPath(import.meta.url));
/** Task 4's own fixtures: `Continue` here moves its own card to Test (e2e), so it lives apart. */
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-13-tools");
const BOARD_SERVER = "aftermath-board";
const BOARD_TOOLS = ["board_list_cards", "board_create_card", "board_move_card", "board_update_card"];
const toolName = (tool: string) => `mcp__${BOARD_SERVER}__${tool}`;
/** Spec copy (plan Global Constraints). */
const COPY_ASK_OWNER = "Ask the owner to continue";
const COPY_CREATED_BY = "Created by Claude";
const COPY_LET_AGENTS = "Let agents manage cards";
/** Fix round 1 copy (review I3, M1, M3, M4, M5, M6). */
const COPY_LIST_FIRST = "List the board first (board_list_cards): this turn has not seen that card yet.";
const COPY_RUN_ENDED = "This card's run has ended; finish your reply now.";
const COPY_TOOLS_OFF = "The owner turned off Let agents manage cards: the board tools do nothing now.";
const COPY_OWNER_START = "The owner started this card's run; only the owner can cancel or undo it.";
const COPY_NO_CARD = "No card with that id on this project's board.";
const COPY_UNDONE = "Undone by the owner";
const COPY_DENIED = "Denied by the user.";
/** Final review C1. */
const COPY_DONE_REFUSED = "Only a passing test run or the owner can put a card in Done.";
const COPY_TEST_STAYS = "Aftermath runs the suite after this turn; finish your reply.";
/** Final review I1. */
const COPY_START_MORE = "Ask the owner to start more cards";
/** Re-review item 2: how long the owner's UndoStart reply is held back. */
const UNDO_REPLY_HOLD_MS = 1_500;
/** The window's title strip (the side toggles' row): a toast starts below it. */
const TITLE_STRIP_PX = 28;
/** Ruling K-R12. */
const E2E_UNSANDBOXED = "e2e-unsandboxed";
const COPY_E2E_ASK = "Claude wants to run e2e tests outside its sandbox";
const COPY_E2E_DENIED = "The owner did not allow e2e tests to run outside the sandbox. Nothing was changed.";
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
const TURN_MS = 30_000;
const CHAIN_MS = 120_000;
const POLL = { intervals: [250] };
const DB_FILE = "aftermath.db";

const launchEnv = (extra: Record<string, string> = {}) =>
  e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR, ...extra });
const setupTools = (opts: { e2e?: boolean } = {}): Promise<P13Env> =>
  opts.e2e === true ? setupP13(tr, launchEnv(), makeE2eRepo) : setupP13(tr, launchEnv());

type Detail = Awaited<ReturnType<typeof cardDetail>> & {
  card: { column: string; threadId: string | null; createdBy: string | null; title: string };
  activity: { at: string; text: string }[];
};
const detailOf = async (e: P13Env, id: string): Promise<Detail> => (await cardDetail(e.page, id)) as Detail;

/** Read-only: the board's rows the RPCs do not show (provenance, run depth). */
const readDb = <T>(e: P13Env, sql: string, ...args: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(e.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
};
const runRows = (e: P13Env, cardId: string) =>
  readDb<{ id: string; kind: string; state: string; depth: number }>(
    e,
    "SELECT id, kind, state, depth FROM card_runs WHERE card_id = ? ORDER BY seq",
    cardId,
  );
const cardByTitle = (e: P13Env, title: string) =>
  readDb<{ id: string; column: string; createdByRunId: string | null; createdByThreadId: string | null }>(
    e,
    `SELECT id, column_id AS "column", created_by_run_id AS createdByRunId, created_by_thread_id AS createdByThreadId
       FROM cards WHERE project_id = ? AND title = ?`,
    e.projectId,
    title,
  )[0];

type ToolOutcome = { name: string; input: Record<string, unknown>; output: string; isError: boolean };
/** The board tool calls of a thread, oldest first, each with its result. */
const boardCalls = (e: P13Env, threadId: string): ToolOutcome[] => {
  const events = storedEvents(e.dataDir, threadId);
  const results = new Map(
    events.filter((ev) => ev.type === "tool-result").map((ev) => [String(ev.body.toolCallId), ev.body] as const),
  );
  return events
    .filter((ev) => ev.type === "tool-call" && String(ev.body.name).startsWith(`mcp__${BOARD_SERVER}__`))
    .map((ev) => {
      const r = results.get(String(ev.body.toolCallId));
      return {
        name: String(ev.body.name),
        input: (ev.body.input ?? {}) as Record<string, unknown>,
        output: String(r?.output ?? ""),
        isError: r?.isError === true,
      };
    });
};

const threadOf = async (e: P13Env, cardId: string): Promise<string> => {
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, cardId)).card.threadId;
        return threadId !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  return threadId!;
};

/** Waits until the thread's newest turn ended (completed or failed). */
const lastTurnEnded = async (e: P13Env, threadId: string, ms = TURN_MS) => waitTurnEnd(e.dataDir, threadId, undefined, ms);

/** A thread's approval requests, oldest first: their id and reason. */
const approvalAsks = (e: P13Env, threadId: string) =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "approval-request")
    .map((ev) => ({ requestId: String(ev.body.requestId), reason: String(ev.body.reason) }));

/**
 * Ruling K-R12: an agent on a sandboxed thread asks the owner before a move or create into Test
 * (e2e), even in auto mode. Waits for the `n`th such ask on the thread and answers it.
 */
async function answerE2eAsk(e: P13Env, threadId: string, n: number, decision: "approve" | "deny"): Promise<void> {
  const asks = () => approvalAsks(e, threadId).filter((a) => a.reason === E2E_UNSANDBOXED);
  await expect.poll(() => asks().length, { timeout: TURN_MS, ...POLL }).toBeGreaterThanOrEqual(n);
  const exit = await rawRpc(e.page, "RespondToApproval", { threadId, requestId: asks()[n - 1]!.requestId, decision });
  expect(exit.ok).toBe(true);
}

/** Opens a thread from the sidebar; its chat panel. */
async function openThreadById(page: P13Env["page"], threadId: string) {
  const row = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

/** Tests not about K-R12 run their chat agents unsandboxed (auto mode): no ask in the way. */
async function unsandboxedChat(e: P13Env, projectId: string, title: string) {
  const chat = await createThread(e.page, projectId, title);
  expect((await rawRpc(e.page, "SetThreadSandbox", { threadId: chat.id, sandbox: "off" })).ok).toBe(true);
  return chat;
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("agent-create-card", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const parent = await rpcCard(e.page, e.projectId, "agent-create parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  const parentThread = await threadOf(e, parent.id);
  await lastTurnEnded(e, parentThread);
  const calls = boardCalls(e, parentThread);
  expect(calls.map((c) => [c.name, c.isError])).toEqual([
    [toolName("board_create_card"), false],
    [toolName("board_create_card"), false],
    [toolName("board_create_card"), false],
  ]);
  // Any column: each card lands where the agent asked; In progress goes through the engine's
  // start path (the undo window, then a run of depth 1).
  await waitColumn(e.page, "child in review", "review");
  await waitColumn(e.page, "child in backlog", "backlog");
  await waitColumn(e.page, "child in progress", "in_progress");
  const parentRun = runRows(e, parent.id)[0]!;
  for (const title of ["child in review", "child in backlog", "child in progress"]) {
    const row = cardByTitle(e, title)!;
    expect(row.createdByRunId, title).toBe(parentRun.id);
    expect(row.createdByThreadId, title).toBe(parentThread);
    await expect(card(e.page, title).getByTestId("card-created-by")).toHaveText(COPY_CREATED_BY, { timeout: UI_MS });
  }
  expect((await detailOf(e, cardByTitle(e, "child in review")!.id)).description).toBe("Made by the parent card's agent.");
  const ip = cardByTitle(e, "child in progress")!;
  await expect.poll(() => runRows(e, ip.id).map((r) => r.depth), { timeout: TURN_MS, ...POLL }).toEqual([1]);
  // The owner's own cards say nothing of the kind.
  await expect(card(e.page, "agent-create parent").getByTestId("card-created-by")).toHaveCount(0);
  await screenshot(e.page, "agent-create-card", "children");
  evidence("agent-create-card", {
    created: ["review", "backlog", "in_progress"],
    provenanceRun: "parent's run",
    childRunDepth: 1,
    label: COPY_CREATED_BY,
  });
});

test("agent-move-own-card", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "agent-own card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  // Its thread is sandboxed (the default): the owner approves running its tests outside (K-R12).
  await answerE2eAsk(e, threadId, 1, "approve");
  // The agent's move: the owner sees the Test toast with Undo, like their own move.
  await expect(startToast(e.page, "agent-own card")).toContainText(testingToast("agent-own card"), { timeout: TURN_MS });
  await expect(startToast(e.page, "agent-own card").getByTestId("start-toast-undo")).toBeVisible();
  await waitColumn(e.page, "agent-own card", "test");
  // Its own turn was not cut: the call returned and the turn completed.
  const end = await lastTurnEnded(e, threadId);
  expect(end.type).toBe("turn-completed");
  const ownMove = boardCalls(e, threadId).find((x) => x.name === toolName("board_move_card"))!;
  expect(ownMove.isError).toBe(false);
  // Review M1: the agent is told its run is over.
  expect(JSON.parse(ownMove.output).runEnded).toBe(COPY_RUN_ENDED);
  // After the window, exactly one test run (depth 1): its test-writing turn, then the suite.
  await waitColumn(e.page, "agent-own card", "done", TEST_RUN_MS);
  const runs = runRows(e, c.id);
  expect(runs.map((r) => `${r.kind}:${r.depth}`)).toEqual(["first:0", "test:1"]);
  expect(runs.find((r) => r.kind === "test")!.state).toBe("completed");

  // The owner can Undo an agent's move from its toast: the card goes back, no test runs.
  const u = await rpcCard(e.page, e.projectId, "agent-own undo");
  await rpcMove(e.page, u.id, "in_progress", 0);
  await answerE2eAsk(e, await threadOf(e, u.id), 1, "approve");
  await expect(startToast(e.page, "agent-own undo")).toContainText(testingToast("agent-own undo"), { timeout: TURN_MS });
  await startToast(e.page, "agent-own undo").getByTestId("start-toast-undo").click();
  await waitColumn(e.page, "agent-own undo", "in_progress");
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  expect(runRows(e, u.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["first:completed", "test:cancelled"]);
  const undone = await detailOf(e, u.id);
  expect(undone.card.column).toBe("in_progress");
  // Review M6: the activity says the owner undid the agent's move.
  expect(undone.activity.map((a) => a.text)).toEqual(["Moved to Test (e2e) by Claude", COPY_UNDONE]);
  await screenshot(e.page, "agent-move-own-card", "after-undo");
  evidence("agent-move-own-card", {
    moved: "in_progress → test",
    toast: testingToast("agent-own card"),
    runs: runs.map((r) => `${r.kind}:${r.depth}`),
    undoRuns: ["first:completed", "test:cancelled"],
  });
});

test("agent-move-other-card-refused", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const owners = await rpcCard(e.page, e.projectId, "owner's own card");
  // The agent's card names the owner's card id (the scripted agent reads it from its prompt).
  const agent = await rpcCard(e.page, e.projectId, "agent-other card", { description: owners.id });
  await rpcMove(e.page, agent.id, "in_progress", 0);
  const threadId = await threadOf(e, agent.id);
  await lastTurnEnded(e, threadId);
  const calls = boardCalls(e, threadId);
  expect(calls.map((c) => [c.name, c.isError])).toEqual([
    [toolName("board_list_cards"), false],
    [toolName("board_move_card"), true],
    [toolName("board_update_card"), true],
    [toolName("board_move_card"), true],
    [toolName("board_move_card"), true],
  ]);
  for (const refused of calls.slice(1, 4)) {
    expect(refused.output).toContain("not this card and was not created by it");
  }
  // Review M5: an empty id names no card (never "my own card").
  expect(calls[4]!.output).toBe(COPY_NO_CARD);
  expect((await detailOf(e, agent.id)).activity).toEqual([]);
  // The list is read-only and shows the whole board, the owner's card included.
  expect(calls[0]!.output).toContain(owners.id);
  const d = await detailOf(e, owners.id);
  expect(d.card.column).toBe("todo");
  expect(d.card.title).toBe("owner's own card");
  expect(runRows(e, owners.id)).toEqual([]);
  expect(d.activity).toEqual([]);
  evidence("agent-move-other-card-refused", {
    refused: calls.slice(1).map((c) => c.name),
    ownersCard: { column: "todo", runs: 0, activity: 0 },
  });
});

test("agent-move-race", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // The creator's agent makes "race-target card" (In progress, so it runs once and gets a
  // thread) and then waits at the barrier. The owner puts the target in To do (no run there) and
  // writes on its thread, so the target's own agent reaches the same barrier. Both saw the card
  // in To do and pass that as `fromColumn`; the creator moves it to Backlog (agents never reach
  // Done: final review C1), the target's agent to Review. Applied one after the other both would
  // succeed: only the engine's compare-and-set (the card must still be in To do) lets exactly one
  // through.
  const creator = await rpcCard(e.page, e.projectId, "race-creator card");
  await rpcMove(e.page, creator.id, "in_progress", 0);
  const creatorThread = await threadOf(e, creator.id);
  await expect.poll(() => cardByTitle(e, "race-target card")?.id ?? null, { timeout: TURN_MS, ...POLL }).not.toBeNull();
  const target = cardByTitle(e, "race-target card")!;
  const targetThread = await threadOf(e, target.id);
  await lastTurnEnded(e, targetThread);
  await waitColumn(e.page, "race-target card", "review");
  await rpcMove(e.page, target.id, "todo", 0);
  await waitColumn(e.page, "race-target card", "todo");
  const selfTurn = await sendRpc(e.page, targetThread, "race-self go");
  await waitTurnEnd(e.dataDir, targetThread, selfTurn, TURN_MS * 3);
  await lastTurnEnded(e, creatorThread, TURN_MS * 3);
  const creatorMove = boardCalls(e, creatorThread).filter((c) => c.name === toolName("board_move_card"));
  const selfMove = boardCalls(e, targetThread).filter((c) => c.name === toolName("board_move_card"));
  expect(creatorMove).toHaveLength(1);
  expect(selfMove).toHaveLength(1);
  // Exactly one wins; the other gets a tool error saying where the card is now.
  const outcomes = [creatorMove[0]!.isError, selfMove[0]!.isError].sort();
  expect(outcomes).toEqual([false, true]);
  const creatorWon = !creatorMove[0]!.isError;
  const loser = creatorWon ? selfMove[0]! : creatorMove[0]!;
  const won = creatorWon ? { column: "backlog", label: "Backlog" } : { column: "review", label: "Review" };
  expect(loser.output).toBe(`The card moved meanwhile: it is now in ${won.label}. Nothing was changed.`);
  const d = await detailOf(e, target.id);
  expect(d.card.column).toBe(won.column);
  expect(d.activity.filter((a) => a.text.startsWith("Moved to "))).toHaveLength(1);
  // No run started from either move (neither column runs anything).
  expect(runRows(e, target.id).map((r) => r.kind)).toEqual(["first"]);
  await screenshot(e.page, "agent-move-race", "one-winner");

  // Review I3, the variant without `fromColumn`: both agents list the board (both see To do),
  // then move at once. The default is the column each turn last saw, so the CAS still decides.
  const creator2 = await rpcCard(e.page, e.projectId, "race2-creator card");
  await rpcMove(e.page, creator2.id, "in_progress", 0);
  const creator2Thread = await threadOf(e, creator2.id);
  await expect.poll(() => cardByTitle(e, "race2-target card")?.id ?? null, { timeout: TURN_MS, ...POLL }).not.toBeNull();
  const target2 = cardByTitle(e, "race2-target card")!;
  const target2Thread = await threadOf(e, target2.id);
  await lastTurnEnded(e, target2Thread);
  await waitColumn(e.page, "race2-target card", "review");
  await rpcMove(e.page, target2.id, "todo", 0);
  await waitColumn(e.page, "race2-target card", "todo");
  const self2 = await sendRpc(e.page, target2Thread, "race2-self go");
  await waitTurnEnd(e.dataDir, target2Thread, self2, TURN_MS * 3);
  await lastTurnEnded(e, creator2Thread, TURN_MS * 3);
  const c2 = boardCalls(e, creator2Thread).filter((c) => c.name === toolName("board_move_card"));
  const s2 = boardCalls(e, target2Thread).filter((c) => c.name === toolName("board_move_card"));
  expect(c2).toHaveLength(1);
  expect(s2).toHaveLength(1);
  expect(c2[0]!.input.fromColumn).toBeUndefined();
  expect(s2[0]!.input.fromColumn).toBeUndefined();
  expect([c2[0]!.isError, s2[0]!.isError].sort()).toEqual([false, true]);
  const creator2Won = !c2[0]!.isError;
  const won2 = creator2Won ? { column: "backlog", label: "Backlog" } : { column: "review", label: "Review" };
  const loser2 = creator2Won ? s2[0]! : c2[0]!;
  expect(loser2.output).toBe(`The card moved meanwhile: it is now in ${won2.label}. Nothing was changed.`);
  const d2 = await detailOf(e, target2.id);
  expect(d2.card.column).toBe(won2.column);
  expect(d2.activity.filter((a) => a.text.startsWith("Moved to "))).toHaveLength(1);
  evidence("agent-move-race", {
    withFromColumn: { winner: creatorWon ? "creator's agent (→ Backlog)" : "target's own agent (→ Review)", loserError: loser.output },
    withoutFromColumn: {
      winner: creator2Won ? "creator's agent (→ Backlog)" : "target's own agent (→ Review)",
      loserError: loser2.output,
    },
    moveLinesEach: 1,
  });
});

test("agent-tools-ask-mode", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // Review I2: an ask-mode thread asks the owner for create, move and update; listing never asks.
  const chat = await createThread(e.page, e.projectId, "ask chat", { permissionMode: "ask" });
  const turn = await sendRpc(e.page, chat.id, "ask-tools now");
  const asks = () => storedEvents(e.dataDir, chat.id).filter((ev) => ev.type === "approval-request");
  const answer = async (n: number, decision: "approve" | "deny"): Promise<string> => {
    await expect.poll(() => asks().length, { timeout: TURN_MS, ...POLL }).toBe(n);
    const ask = asks()[n - 1]!.body;
    const exit = await rawRpc(e.page, "RespondToApproval", { threadId: chat.id, requestId: String(ask.requestId), decision });
    expect(exit.ok).toBe(true);
    return String(ask.toolName);
  };
  const asked = [await answer(1, "deny"), await answer(2, "approve"), await answer(3, "approve")];
  await waitTurnEnd(e.dataDir, chat.id, turn);
  expect(asked).toEqual([toolName("board_create_card"), toolName("board_create_card"), toolName("board_move_card")]);
  const calls = boardCalls(e, chat.id);
  expect(calls.map((c) => [c.name, c.isError])).toEqual([
    [toolName("board_list_cards"), false],
    [toolName("board_create_card"), true],
    [toolName("board_create_card"), false],
    [toolName("board_move_card"), false],
  ]);
  expect(calls[1]!.output).toBe(COPY_DENIED);
  // Denied: nothing made. Allowed: made and moved.
  expect(cardByTitle(e, "ask denied card")).toBeUndefined();
  await waitColumn(e.page, "ask allowed card", "review");
  evidence("agent-tools-ask-mode", {
    asked: ["board_create_card (denied)", "board_create_card (approved)", "board_move_card (approved)"],
    listAsked: false,
    deniedCardExists: false,
  });
});

test("agent-start-toast-board-hidden", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // Review I1: the board panel is closed; a chat agent creates a card in Test (e2e).
  await e.page.keyboard.press("Meta+KeyW");
  await expect(e.page.getByTestId("board-panel")).toHaveCount(0, { timeout: UI_MS });
  const chat = await unsandboxedChat(e, e.projectId, "toast chat");
  const turn = await sendRpc(e.page, chat.id, "chat-test please");
  await waitTurnEnd(e.dataDir, chat.id, turn);
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  await expect(e.page.getByTestId("board-panel")).toHaveCount(0);
  await screenshot(e.page, "agent-start-toast-board-hidden", "toast");
  await toast.getByTestId("start-toast-undo").click();
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  const c = cardByTitle(e, "chat test card")!;
  expect(c.column).toBe("todo");
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}:${r.depth}`)).toEqual(["test:cancelled:1"]);
  expect((await detailOf(e, c.id)).activity.map((a) => a.text)).toEqual([
    "Created in Test (e2e) by Claude (chat “toast chat”)",
    COPY_UNDONE,
  ]);
  evidence("agent-start-toast-board-hidden", { boardPanels: 0, toast: testingToast("chat test card"), undone: true });
});

test("agent-start-toast-closes-on-owner-move", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Final review B-M2: the owner moves a card whose agent-opened window is still open (here by
  // RPC, as a drop held over a snapshot lands). The owner's move wins and the window is gone, so
  // its toast goes too: no Undo is left that could only say "Could not undo".
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  await chatAgentStart(e, e.projectId, "closing chat");
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  const c = cardByTitle(e, "chat test card")!;
  await rpcMove(e.page, c.id, "backlog", 0);
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  await expect(e.page.getByTestId("board-notice")).toHaveCount(0);
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  expect(cardByTitle(e, "chat test card")!.column).toBe("backlog");
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:cancelled"]);
  await expect(e.page.getByTestId("board-notice")).toHaveCount(0);
  evidence("agent-start-toast-closes-on-owner-move", { ownerMove: "test → backlog", toastAfter: 0, notices: 0 });
});

test("agent-start-toast-own-undo-kept", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Re-review item 2: the owner's own Undo closes the window too, so the server announces it closed
  // while that Undo's reply is still on its way. The toast stays ("undoing") until the reply,
  // which then ends it; no "Could not undo" or "Already started" follows. The reply is held here
  // until the closed announcement has been seen.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  await installSocketHook(e.page);
  await expect(e.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: UI_MS });
  await e.page.evaluate((holdMs) => {
    const w = window as unknown as {
      __e2eOnSend: ((s: WebSocket, d: string) => void) | null;
      __e2eOnMessage: ((s: WebSocket, d: string) => boolean) | null;
      __undo: { closedSeen: number; held: number; released: number; phaseAtClosed: string | null };
    };
    w.__undo = { closedSeen: 0, held: 0, released: 0, phaseAtClosed: null };
    const items = (data: string): Record<string, unknown>[] => {
      try {
        const parsed: unknown = JSON.parse(data);
        return (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
      } catch {
        return [];
      }
    };
    let undoId: string | null = null;
    w.__e2eOnSend = (_s, data) => {
      const request = items(data).find((m) => m.tag === "UndoStart");
      if (request !== undefined) undoId = String(request.id);
    };
    let passing = false;
    w.__e2eOnMessage = (socket, data) => {
      if (data.includes('"closed":true')) {
        w.__undo.closedSeen += 1;
        w.__undo.phaseAtClosed = document.querySelector('[data-testid="start-toast"]')?.getAttribute("data-phase") ?? "gone";
      }
      if (passing || undoId === null) return false;
      if (!items(data).some((m) => m._tag === "Exit" && String(m.requestId) === undoId)) return false;
      w.__undo.held += 1;
      setTimeout(() => {
        passing = true;
        w.__undo.released += 1;
        socket.dispatchEvent(new MessageEvent("message", { data }));
        passing = false;
      }, holdMs);
      return true;
    };
  }, UNDO_REPLY_HOLD_MS);
  await chatAgentStart(e, e.projectId, "own undo chat");
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  await toast.getByTestId("start-toast-undo").click();
  const undo = () => e.page.evaluate(() => (window as unknown as { __undo: { closedSeen: number; held: number; released: number } }).__undo);
  await expect.poll(async () => (await undo()).closedSeen, { timeout: UI_MS, intervals: [50] }).toBeGreaterThan(0);
  // The closed announcement came while the reply was held: the toast is still there, undoing.
  expect((await undo()).released).toBe(0);
  await expect(toast).toHaveAttribute("data-phase", "undoing");
  await expect.poll(async () => (await undo()).released, { timeout: UI_MS, intervals: [50] }).toBe(1);
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  await expect(e.page.getByTestId("board-notice")).toHaveCount(0);
  await expect(e.page.getByTestId("start-toast")).toHaveCount(0);
  const c = cardByTitle(e, "chat test card")!;
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:cancelled"]);
  evidence("agent-start-toast-own-undo-kept", { closedBeforeReply: true, phaseWhileHeld: "undoing", notices: 0 });
});

test("agent-start-toast-sidebar-closed", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Final review B-M3: with the sidebar closed its column is not on screen; an agent's toast then
  // sits at the main pane's top right, under the title strip, and covers neither the composer nor
  // the pane's left edge.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const chat = await unsandboxedChat(e, e.projectId, "placement chat");
  const panel = await openThreadById(e.page, chat.id);
  await e.page.getByRole("button", { name: "Sidebar" }).click();
  await expect(e.page.getByTestId("sidebar")).toHaveAttribute("data-open", "false");
  const turn = await sendRpc(e.page, chat.id, "chat-test please");
  await waitTurnEnd(e.dataDir, chat.id, turn);
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  const box = (await toast.boundingBox())!;
  const composer = (await panel.getByTestId("composer").boundingBox())!;
  const viewport = await e.page.evaluate(() => ({ width: window.innerWidth }));
  const overlaps = (a: typeof box, b: typeof box) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  expect(overlaps(box, composer)).toBe(false);
  expect(box.x).toBeGreaterThan(viewport.width / 2);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y).toBeGreaterThanOrEqual(TITLE_STRIP_PX);
  await screenshot(e.page, "agent-start-toast-sidebar-closed", "toast");
  await toast.getByTestId("start-toast-undo").click();
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  evidence("agent-start-toast-sidebar-closed", { place: "main pane, top right", overlapsComposer: false });
});

test("agent-fan-out-undo", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Final review I1. One turn starts at most 3 runs: a chat agent creating 5 cards in In progress
  // starts 3 and makes the other 2 in To do, unstarted, with the copy. A second chat starts 2 more:
  // 5 undo windows are open at once with the board hidden, and every one shows its toast with
  // Undo (none folds into "+n"); the owner undoes all 5 from the toasts.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  await e.page.keyboard.press("Meta+KeyW");
  await expect(e.page.getByTestId("board-panel")).toHaveCount(0, { timeout: UI_MS });
  const a = await createThread(e.page, e.projectId, "fan chat a");
  const b = await createThread(e.page, e.projectId, "fan chat b");
  const turnA = await sendRpc(e.page, a.id, "fan-out now");
  const turnB = await sendRpc(e.page, b.id, "fan-more now");
  await waitTurnEnd(e.dataDir, a.id, turnA);
  await waitTurnEnd(e.dataDir, b.id, turnB);
  const started = ["fan card 1", "fan card 2", "fan card 3", "fan card 6", "fan card 7"];
  for (const title of started) {
    await expect(startToast(e.page, title).getByTestId("start-toast-undo")).toBeVisible({ timeout: UI_MS });
  }
  await expect(e.page.getByTestId("start-toast")).toHaveCount(5);
  await expect(e.page.getByTestId("toast-more")).toHaveCount(0);
  await expect(e.page.getByTestId("toast-host")).toHaveAttribute("data-scrolls", "true");
  await screenshot(e.page, "agent-fan-out-undo", "five-windows");
  const createsA = boardCalls(e, a.id);
  expect(createsA.map((c) => c.isError)).toEqual([false, false, false, false, false]);
  const notStarted = createsA.map((c) => (JSON.parse(c.output) as { notStarted?: string }).notStarted ?? null);
  expect(notStarted).toEqual([null, null, null, COPY_START_MORE, COPY_START_MORE]);
  for (const title of started) await startToast(e.page, title).getByTestId("start-toast-undo").click();
  await expect(e.page.getByTestId("start-toast")).toHaveCount(0, { timeout: UI_MS });
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  for (const title of started) {
    const c = cardByTitle(e, title)!;
    expect([title, c.column]).toEqual([title, "todo"]);
    expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["first:cancelled"]);
  }
  for (const title of ["fan card 4", "fan card 5"]) {
    const c = cardByTitle(e, title)!;
    expect([title, c.column]).toEqual([title, "todo"]);
    expect(runRows(e, c.id)).toEqual([]);
  }
  evidence("agent-fan-out-undo", {
    perTurnCap: 3,
    refusal: COPY_START_MORE,
    windowsOpenAtOnce: 5,
    toastsWithUndo: 5,
    foldedIntoMore: 0,
    undone: 5,
  });
});

test("agent-test-move-sandboxed-asks", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Ruling K-R12 (until the owner decides K-R6, the suite runs outside the sandbox): an agent on a
  // sandboxed thread asks the owner before a create or move into Test (e2e), even in auto mode.
  // Denied: nothing is made and no run starts. Approved: the start goes on (with its undo window).
  // An unsandboxed thread in auto mode is never asked.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // 1. Sandboxed (the default), auto mode: the approval card names the risk; the owner denies.
  const sandboxed = await createThread(e.page, e.projectId, "sandboxed chat");
  expect(sandboxed.sandbox).toBe("on");
  expect(sandboxed.permissionMode).toBe("auto");
  const denyTurn = await sendRpc(e.page, sandboxed.id, "sandbox-test sbx-denied");
  await expect.poll(() => approvalAsks(e, sandboxed.id).map((a) => a.reason), { timeout: TURN_MS, ...POLL }).toEqual([E2E_UNSANDBOXED]);
  const panel = await openThreadById(e.page, sandboxed.id);
  const ask = panel.getByTestId("approval-card");
  await expect(ask.getByTestId("approval-title")).toHaveText(COPY_E2E_ASK, { timeout: UI_MS });
  await expect(ask.getByTestId("approval-approve-always")).toHaveCount(0);
  await screenshot(e.page, "agent-test-move-sandboxed-asks", "asked");
  await ask.getByTestId("approval-deny").click();
  await waitTurnEnd(e.dataDir, sandboxed.id, denyTurn);
  const denied = boardCalls(e, sandboxed.id);
  expect(denied.map((c) => [c.isError, c.output])).toEqual([[true, COPY_E2E_DENIED]]);
  expect(cardByTitle(e, "sbx-denied")).toBeUndefined();
  await expect(startToast(e.page, "sbx-denied")).toHaveCount(0);

  // 2. Same thread, approved: the card is made in Test (e2e) and its start waits out the window.
  const approveTurn = await sendRpc(e.page, sandboxed.id, "sandbox-test sbx-approved");
  await answerE2eAsk(e, sandboxed.id, 2, "approve");
  await waitTurnEnd(e.dataDir, sandboxed.id, approveTurn);
  await expect(startToast(e.page, "sbx-approved")).toContainText(testingToast("sbx-approved"), { timeout: UI_MS });
  await startToast(e.page, "sbx-approved").getByTestId("start-toast-undo").click();
  const approved = cardByTitle(e, "sbx-approved")!;
  await expect.poll(() => runRows(e, approved.id).map((r) => `${r.kind}:${r.state}`), { timeout: UI_MS, ...POLL }).toEqual([
    "test:cancelled",
  ]);

  // 3. Unsandboxed, auto mode: no ask; the start's own undo window is the owner's only say.
  const open = await unsandboxedChat(e, e.projectId, "unsandboxed chat");
  const openTurn = await sendRpc(e.page, open.id, "sandbox-test sbx-unsandboxed");
  await waitTurnEnd(e.dataDir, open.id, openTurn);
  expect(approvalAsks(e, open.id)).toEqual([]);
  await expect(startToast(e.page, "sbx-unsandboxed")).toContainText(testingToast("sbx-unsandboxed"), { timeout: UI_MS });
  await startToast(e.page, "sbx-unsandboxed").getByTestId("start-toast-undo").click();
  const unsandboxed = cardByTitle(e, "sbx-unsandboxed")!;
  await expect.poll(() => runRows(e, unsandboxed.id).map((r) => `${r.kind}:${r.state}`), { timeout: UI_MS, ...POLL }).toEqual([
    "test:cancelled",
  ]);
  evidence("agent-test-move-sandboxed-asks", {
    sandboxedAuto: { asked: COPY_E2E_ASK, approveAlwaysOffered: false, denied: COPY_E2E_DENIED, cardMade: false },
    sandboxedApproved: { cardMade: true, toast: testingToast("sbx-approved") },
    unsandboxedAuto: { asked: false, toast: testingToast("sbx-unsandboxed") },
  });
});

test("agent-e2e-ask-once-in-ask-mode", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Re-review item 1: in ask mode a sandboxed chat's create into Test (e2e) prompts once (the K-R12
  // ask, no "always"), not the tool's ask-mode prompt and then the K-R12 one.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const chat = await createThread(e.page, e.projectId, "ask-mode sandboxed chat", { permissionMode: "ask" });
  expect(chat.sandbox).toBe("on");
  const turn = await sendRpc(e.page, chat.id, "sandbox-test sbx-ask");
  await answerE2eAsk(e, chat.id, 1, "approve");
  await waitTurnEnd(e.dataDir, chat.id, turn);
  const asks = approvalAsks(e, chat.id);
  expect(asks.map((a) => a.reason)).toEqual([E2E_UNSANDBOXED]);
  const allowAlways = storedEvents(e.dataDir, chat.id)
    .filter((ev) => ev.type === "approval-request")
    .map((ev) => ev.body.allowAlways);
  expect(allowAlways).toEqual([false]);
  await expect(startToast(e.page, "sbx-ask")).toContainText(testingToast("sbx-ask"), { timeout: UI_MS });
  await startToast(e.page, "sbx-ask").getByTestId("start-toast-undo").click();
  const made = cardByTitle(e, "sbx-ask")!;
  await expect.poll(() => runRows(e, made.id).map((r) => `${r.kind}:${r.state}`), { timeout: UI_MS, ...POLL }).toEqual([
    "test:cancelled",
  ]);
  evidence("agent-e2e-ask-once-in-ask-mode", { prompts: 1, reason: E2E_UNSANDBOXED, allowAlways: false });
});

test("agent-e2e-ask-holds-a-start-slot", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Re-review item 3: the K-R12 ask is made only with one of the turn's 3 start slots already
  // reserved, and a denial gives it back. A sandboxed auto-mode chat: its create into Test is
  // denied; its 3 creates in In progress then all start; its 5th call, into Test at the cap, is
  // refused without asking and makes nothing.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const chat = await createThread(e.page, e.projectId, "cap chat");
  const turn = await sendRpc(e.page, chat.id, "cap-ask now");
  await answerE2eAsk(e, chat.id, 1, "deny");
  await waitTurnEnd(e.dataDir, chat.id, turn);
  expect(approvalAsks(e, chat.id).map((a) => a.reason)).toEqual([E2E_UNSANDBOXED]);
  const calls = boardCalls(e, chat.id);
  expect(calls.map((c) => c.isError)).toEqual([true, false, false, false, true]);
  expect(calls[0]!.output).toBe(COPY_E2E_DENIED);
  for (const c of calls.slice(1, 4)) expect((JSON.parse(c.output) as { notStarted?: string }).notStarted).toBeUndefined();
  expect(calls[4]!.output).toBe(COPY_START_MORE);
  expect(cardByTitle(e, "cap denied")).toBeUndefined();
  expect(cardByTitle(e, "cap four")).toBeUndefined();
  for (const title of ["cap one", "cap two", "cap three"]) {
    await expect.poll(() => runRows(e, cardByTitle(e, title)!.id).length, { timeout: UI_MS, ...POLL }).toBe(1);
  }
  evidence("agent-e2e-ask-holds-a-start-slot", {
    asks: 1,
    deniedSlotGivenBack: "3 later starts all started",
    atCapIntoTest: { asked: false, refusal: COPY_START_MORE, made: false },
  });
});

test("agent-self-move-then-fails", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // Review M1: the agent moves its own card (its run ends), then the rest of its turn fails.
  const c = await rpcCard(e.page, e.projectId, "agent-tailfail card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  const end = await lastTurnEnded(e, threadId);
  expect(end.type).toBe("turn-failed");
  const move = boardCalls(e, threadId).find((x) => x.name === toolName("board_move_card"))!;
  expect(JSON.parse(move.output).runEnded).toBe(COPY_RUN_ENDED);
  await waitColumn(e.page, "agent-tailfail card", "review");
  await expect.poll(() => runRows(e, c.id).map((r) => `${r.kind}:${r.state}`), { timeout: UI_MS, ...POLL }).toEqual([
    "first:failed",
  ]);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBe("failed");
  expect(d.lastError).toBe("The tail of the turn failed.");
  evidence("agent-self-move-then-fails", { runEnded: COPY_RUN_ENDED, run: "first:failed", badge: "failed" });
});

test("agent-cannot-cancel-owner-start", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  // Review M4 (ruling K-R7): the agent made the card, the owner started it; the agent's move out
  // of In progress during the owner's undo window is refused, and the owner's start goes on.
  const parent = await rpcCard(e.page, e.projectId, "agent-ownerstart parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  const parentThread = await threadOf(e, parent.id);
  await expect.poll(() => cardByTitle(e, "owner-started child")?.id ?? null, { timeout: TURN_MS, ...POLL }).not.toBeNull();
  const child = cardByTitle(e, "owner-started child")!;
  await rpcMove(e.page, child.id, "in_progress", 0);
  // The parent's agent waits at a barrier; the owner's start is in place, so the test fills it
  // (a chat turn reaching the same barrier) and the agent tries its move inside the window.
  const filler = await createThread(e.page, e.projectId, "barrier filler");
  await sendRpc(e.page, filler.id, "owner-start-fill now");
  await lastTurnEnded(e, parentThread);
  const move = boardCalls(e, parentThread).find((x) => x.name === toolName("board_move_card"))!;
  expect([move.isError, move.output]).toEqual([true, COPY_OWNER_START]);
  await expect.poll(() => runRows(e, child.id).map((r) => `${r.kind}:${r.depth}`), { timeout: TURN_MS, ...POLL }).toEqual([
    "first:0",
  ]);
  await expect.poll(async () => (await detailOf(e, child.id)).card.threadId !== null, { timeout: TURN_MS, ...POLL }).toBe(true);
  expect(runRows(e, child.id)[0]!.state).not.toBe("cancelled");
  evidence("agent-cannot-cancel-owner-start", { refusal: COPY_OWNER_START, ownerRun: "first:0, not cancelled" });
});

test("agent-depth-limit", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  // 1. A ping-pong between Test (e2e) and In progress is cut at its first step (final review C1):
  // the test-writing turn cannot move its own card out of Test, so the suite decides (it passes).
  const c = await rpcCard(e.page, e.projectId, "pingpong card");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "pingpong card", "done", CHAIN_MS);
  const threadId = await threadOf(e, c.id);
  const moves = boardCalls(e, threadId).filter((x) => x.name === toolName("board_move_card"));
  expect(moves.map((x) => [x.isError, x.output])).toEqual([[true, COPY_TEST_STAYS]]);
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.depth}:${r.state}`)).toEqual(["test:0:completed"]);

  // 2. The depth limit holds on the chains agents can still build: each "chain card" run creates
  // the next "chain card" in In progress. Owner 0 → 1 → 2 → 3; the depth-3 run's create is made
  // but not started (default limit 3), with the exact copy.
  const chain = await rpcCard(e.page, e.projectId, "chain card");
  await rpcMove(e.page, chain.id, "in_progress", 0);
  const chainCards = () =>
    readDb<{ id: string; column: string }>(
      e,
      `SELECT id, column_id AS "column" FROM cards WHERE project_id = ? AND title = 'chain card' ORDER BY rowid`,
      e.projectId,
    );
  await expect.poll(() => chainCards().length, { timeout: CHAIN_MS, ...POLL }).toBe(5);
  const last = chainCards()[4]!;
  await expect.poll(() => chainCards().filter((x) => x.column === "review").length, { timeout: CHAIN_MS, ...POLL }).toBe(4);
  const depths = chainCards()
    .slice(0, 4)
    .map((x) => runRows(e, x.id).map((r) => r.depth));
  expect(depths).toEqual([[0], [1], [2], [3]]);
  expect(last.column).toBe("todo");
  expect(runRows(e, last.id)).toEqual([]);
  const deepest = await threadOf(e, chainCards()[3]!.id);
  const [refusedCreate] = boardCalls(e, deepest);
  expect(JSON.parse(refusedCreate!.output).notStarted).toBe(COPY_ASK_OWNER);
  await screenshot(e.page, "agent-depth-limit", "refused");
  evidence("agent-depth-limit", {
    pingPong: { refusal: COPY_TEST_STAYS, runs: ["test:0:completed"], column: "done" },
    chain: { depths: [0, 1, 2, 3], fifthCard: "todo, not started", refusal: COPY_ASK_OWNER },
  });
});

test("agent-cannot-move-to-done", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  // Final review C1: a card reaches Done only through a passing suite or the owner. Refused: an
  // agent moving its own card from In progress, moving a card it created, creating a card in
  // Done, and the test-writing turn moving its own card (to Done, or anywhere out of Test).
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  const own = await rpcCard(e.page, e.projectId, "done-own card");
  await rpcMove(e.page, own.id, "in_progress", 0);
  const ownThread = await threadOf(e, own.id);
  await lastTurnEnded(e, ownThread);
  const calls = boardCalls(e, ownThread);
  expect(calls.map((x) => [x.name, x.isError])).toEqual([
    [toolName("board_list_cards"), false],
    [toolName("board_create_card"), false],
    [toolName("board_move_card"), true],
    [toolName("board_move_card"), true],
    [toolName("board_create_card"), true],
  ]);
  for (const refused of calls.slice(2)) expect(refused.output).toBe(COPY_DONE_REFUSED);
  await waitColumn(e.page, "done-own card", "review");
  await waitColumn(e.page, "done-child card", "review");
  expect(cardByTitle(e, "done-direct card")).toBeUndefined();
  expect(readDb<{ n: number }>(e, "SELECT count(*) AS n FROM cards WHERE column_id = 'done'")[0]!.n).toBe(0);

  // The test-writing turn: both of its moves are refused, its run stays live, the suite runs and
  // its pass (only that) puts the card in Done.
  const t = await rpcCard(e.page, e.projectId, "done-test card");
  await rpcMove(e.page, t.id, "test", 0);
  await waitColumn(e.page, "done-test card", "done", TEST_RUN_MS);
  const testThread = await threadOf(e, t.id);
  const testMoves = boardCalls(e, testThread).filter((x) => x.name === toolName("board_move_card"));
  expect(testMoves.map((x) => [x.input.column, x.isError, x.output])).toEqual([
    ["done", true, COPY_DONE_REFUSED],
    ["in_progress", true, COPY_TEST_STAYS],
  ]);
  expect(runRows(e, t.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  expect((await detailOf(e, t.id)).activity).toEqual([]);
  await screenshot(e.page, "agent-cannot-move-to-done", "suite-decided");
  evidence("agent-cannot-move-to-done", {
    refusedFromInProgress: ["own card → done", "created card → done", "create in done"],
    refusedInTestTurn: ["own card → done", "own card → in_progress"],
    refusals: [COPY_DONE_REFUSED, COPY_TEST_STAYS],
    doneOnlyBy: "the passing suite",
  });
});

test("agent-tools-off", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  type Echo = { sdkMcp: Record<string, string[]> | null; mcp: { names: string[] } | null };
  const echoOf = async (title: string): Promise<Echo> => {
    const c = await rpcCard(e.page, e.projectId, title);
    await rpcMove(e.page, c.id, "in_progress", 0);
    const threadId = await threadOf(e, c.id);
    await lastTurnEnded(e, threadId);
    return echoedOptions(e.dataDir, threadId) as unknown as Echo;
  };
  // Default on: the options the real Claude adapter hands `query()` carry the in-process server.
  const on = await echoOf("echo-options tools on");
  expect(on.sdkMcp).toEqual({ [BOARD_SERVER]: BOARD_TOOLS });
  // A chat turn in the project gets it too.
  const chat = await createThread(e.page, e.projectId, "board chat");
  const listed = await sendRpc(e.page, chat.id, "tools-list please");
  await waitTurnEnd(e.dataDir, chat.id, listed);
  expect(storedEvents(e.dataDir, chat.id).some((ev) => ev.type === "tool-result" && String(ev.body.output).startsWith(`${BOARD_SERVER}: ${BOARD_TOOLS.join(",")}`))).toBe(true);

  // Review M3: a turn already running when the owner turns it off (it waits 6 s, then lists).
  const lateChat = await createThread(e.page, e.projectId, "late chat");
  const lateTurn = await sendRpc(e.page, lateChat.id, "tools-late now");

  // The owner turns it off in the board's Agents settings.
  await e.page.getByTestId("board-agent-settings-open").click();
  const toggle = e.page.getByRole("checkbox", { name: COPY_LET_AGENTS });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await screenshot(e.page, "agent-tools-off", "setting-off");
  await e.page.keyboard.press("Escape");
  const read = await rawRpc(e.page, "GetBoardSettings", {});
  expect(read.ok && (read.value as { agentsManageCards: boolean }).agentsManageCards).toBe(false);
  await waitTurnEnd(e.dataDir, lateChat.id, lateTurn);
  const late = boardCalls(e, lateChat.id);
  expect(late.map((c) => [c.name, c.isError, c.output])).toEqual([[toolName("board_list_cards"), true, COPY_TOOLS_OFF]]);

  const off = await echoOf("echo-options tools off");
  expect(off.sdkMcp).toBeNull();
  const offTurn = await sendRpc(e.page, chat.id, "tools-list again");
  await waitTurnEnd(e.dataDir, chat.id, offTurn);
  const offEvents = storedEvents(e.dataDir, chat.id).filter((ev) => ev.turnId === offTurn && ev.type === "tool-result");
  expect(offEvents.map((ev) => String(ev.body.output))).toEqual(["none", `no ${BOARD_SERVER} server on this turn`]);
  evidence("agent-tools-off", {
    on: on.sdkMcp,
    chatOn: true,
    off: off.sdkMcp,
    chatOff: offEvents.map((ev) => String(ev.body.output)),
  });
});

test("agent-tools-activity", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const parent = await rpcCard(e.page, e.projectId, "agent-activity parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  const threadId = await threadOf(e, parent.id);
  await lastTurnEnded(e, threadId);
  const calls = boardCalls(e, threadId);
  expect(calls.map((c) => c.isError)).toEqual([false, false, false, true, false, false]);
  // Review I3: its own card was never seen by this turn: a move without fromColumn waits for a list.
  expect(calls[3]!.output).toBe(COPY_LIST_FIRST);
  await waitColumn(e.page, "activity child renamed", "review");
  await waitColumn(e.page, "agent-activity parent", "review");
  const by = "by Claude (card “agent-activity parent”)";
  const child = cardByTitle(e, "activity child renamed")!;
  const childLines = (await detailOf(e, child.id)).activity.map((a) => a.text);
  expect(childLines).toEqual([`Created in To do ${by}`, `Edited ${by}`, `Moved to Review ${by}`]);
  const parentLines = (await detailOf(e, parent.id)).activity.map((a) => a.text);
  expect(parentLines).toEqual(["Moved to Review by Claude"]);
  // The drawer lists them.
  await card(e.page, "activity child renamed").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText(childLines, { timeout: UI_MS });
  await screenshot(e.page, "agent-tools-activity", "drawer");
  evidence("agent-tools-activity", { child: childLines, parent: parentLines });
});

test("agent-create-activity-column", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Task 4 re-review leftover: a created card's "Created in …" line names the column the card is
  // in once the start was tried, read back after the move, never the staging column by default.
  // Depth limit 1: the owner starts A (depth 0); A's agent creates B in In progress (started,
  // depth 1); B's agent creates C in In progress, whose start is refused (depth 2), so C is made
  // but stays in To do and the result says why (`notStarted`).
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { agentRunDepth: 1 })).ok).toBe(true);
  const a = await rpcCard(e.page, e.projectId, "nest-a parent");
  await rpcMove(e.page, a.id, "in_progress", 0);
  const aThread = await threadOf(e, a.id);
  await lastTurnEnded(e, aThread);
  const [made] = boardCalls(e, aThread);
  expect(made!.isError).toBe(false);
  expect(JSON.parse(made!.output).notStarted).toBeUndefined();
  await expect.poll(() => cardByTitle(e, "nest-b child")?.id ?? null, { timeout: TURN_MS, ...POLL }).not.toBeNull();
  const b = cardByTitle(e, "nest-b child")!;
  const bThread = await threadOf(e, b.id);
  await lastTurnEnded(e, bThread);
  const [refusedCreate] = boardCalls(e, bThread);
  expect(refusedCreate!.isError).toBe(false);
  const result = JSON.parse(refusedCreate!.output) as { card: { column: string }; start: unknown; notStarted?: string };
  expect([result.notStarted, result.card.column, result.start]).toEqual([COPY_ASK_OWNER, "todo", null]);
  const c = cardByTitle(e, "nest-c grandchild")!;
  expect(c.column).toBe("todo");
  expect(runRows(e, c.id)).toEqual([]);
  const bLines = (await detailOf(e, b.id)).activity.map((x) => x.text);
  const cLines = (await detailOf(e, c.id)).activity.map((x) => x.text);
  expect(bLines[0]).toBe("Created in In progress by Claude (card “nest-a parent”)");
  expect(cLines).toEqual(["Created in To do by Claude (card “nest-b child”)"]);
  evidence("agent-create-activity-column", { started: bLines[0], notStarted: cLines[0], refusal: COPY_ASK_OWNER });
});

// ---------------------------------------------------------------- WatchAgentStarts (Task 4 re-review 1–3)

type SeenStart = { at: number; projectId: string; runId: string; title: string; undoRemainingMs: number };

/**
 * An in-page `WatchAgentStarts` session on its own socket (the token never leaves the page): each
 * value it receives is kept on `window.__agentWatches[name]`.
 */
async function startAgentWatch(e: P13Env, name: string, projectIds: string[]): Promise<void> {
  await e.page.evaluate(
    async ({ key, ids }) => {
      const w = window as unknown as {
        aftermath: { serverUrl: string; token: string };
        __agentWatches?: Record<string, { seen: unknown[]; close: () => void }>;
      };
      w.__agentWatches ??= {};
      const url = new URL("/rpc", w.aftermath.serverUrl);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("token", w.aftermath.token);
      const ws = new WebSocket(url.toString());
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error("the page's WatchAgentStarts socket failed"));
      });
      const seen: unknown[] = [];
      ws.onmessage = (ev) => {
        const parsed = JSON.parse(String(ev.data)) as unknown;
        for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
          const m = msg as { _tag?: string; requestId?: string; values?: Record<string, unknown>[] };
          if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
          if (m._tag !== "Chunk") continue;
          for (const v of m.values ?? []) seen.push({ at: performance.now(), ...v });
          ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
        }
      };
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "WatchAgentStarts", payload: { projectIds: ids }, headers: [] }));
      w.__agentWatches[key] = { seen, close: () => ws.close() };
    },
    { key: name, ids: projectIds },
  );
}

const agentWatchSeen = (e: P13Env, name: string): Promise<SeenStart[]> =>
  e.page.evaluate((key) => {
    const w = window as unknown as { __agentWatches?: Record<string, { seen: unknown[] }> };
    return [...(w.__agentWatches?.[key]?.seen ?? [])] as SeenStart[];
  }, name);

const closeAgentWatches = (e: P13Env): Promise<void> =>
  e.page.evaluate(() => {
    const w = window as unknown as { __agentWatches?: Record<string, { close: () => void }> };
    for (const v of Object.values(w.__agentWatches ?? {})) v.close();
    delete w.__agentWatches;
  });

/** A chat agent in `projectId` creates "chat test card" in Test (e2e): an agent-opened undo window. */
async function chatAgentStart(e: P13Env, projectId: string, chatTitle: string): Promise<void> {
  const chat = await unsandboxedChat(e, projectId, chatTitle);
  const turn = await sendRpc(e.page, chat.id, "chat-test please");
  await waitTurnEnd(e.dataDir, chat.id, turn);
}

test("agent-starts-project-scoped", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Re-review 2: WatchAgentStarts delivers only the windows of the projects it was asked for,
  // both live and in the snapshot of open windows a new watch starts with.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const repoB = makeBoardRepo();
  tr.dirs.push(dirname(repoB));
  await addProject(e.launched, repoB);
  const projectB = (await workspace(e.page)).projects.map((p) => p.project.id).find((id) => id !== e.projectId)!;
  expect(projectB).toBeDefined();
  await startAgentWatch(e, "a", [e.projectId]);
  await startAgentWatch(e, "b", [projectB]);
  await startAgentWatch(e, "none", []);
  try {
    // A window in A: A's watch has it, B's and the empty one do not.
    await chatAgentStart(e, e.projectId, "chat in A");
    await expect.poll(async () => (await agentWatchSeen(e, "a")).length, { timeout: UI_MS, ...POLL }).toBe(1);
    const inA = (await agentWatchSeen(e, "a"))[0]!;
    expect(inA.projectId).toBe(e.projectId);
    // While A's window is open, a new watch of B alone starts with an empty snapshot; one of A
    // and B starts with A's open window.
    await startAgentWatch(e, "b-late", [projectB]);
    await startAgentWatch(e, "ab-late", [e.projectId, projectB]);
    await expect.poll(async () => (await agentWatchSeen(e, "ab-late")).map((s) => s.runId), { timeout: UI_MS, ...POLL }).toEqual([inA.runId]);
    expect((await agentWatchSeen(e, "ab-late"))[0]!.undoRemainingMs).toBeLessThan(START_UNDO_MS);
    // A window in B: B's watches have it, A's does not.
    await chatAgentStart(e, projectB, "chat in B");
    await expect.poll(async () => (await agentWatchSeen(e, "b")).length, { timeout: UI_MS, ...POLL }).toBe(1);
    const inB = (await agentWatchSeen(e, "b"))[0]!;
    expect(inB.projectId).toBe(projectB);
    await expect.poll(async () => (await agentWatchSeen(e, "ab-late")).map((s) => s.runId), { timeout: UI_MS, ...POLL }).toEqual([inA.runId, inB.runId]);
    await expect.poll(async () => (await agentWatchSeen(e, "b-late")).map((s) => s.runId), { timeout: UI_MS, ...POLL }).toEqual([inB.runId]);
    // Settle past both windows, then the final tallies: nothing crossed over.
    await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
    expect((await agentWatchSeen(e, "a")).map((s) => s.runId)).toEqual([inA.runId]);
    expect((await agentWatchSeen(e, "b")).map((s) => s.runId)).toEqual([inB.runId]);
    expect(await agentWatchSeen(e, "none")).toEqual([]);
    evidence("agent-starts-project-scoped", {
      watchA: [e.projectId === inA.projectId ? "A" : "?"],
      watchB: [projectB === inB.projectId ? "B" : "?"],
      watchEmpty: 0,
      lateBOnlySnapshot: "B's window only",
      lateBothSnapshot: "A's open window first, then B's",
    });
  } finally {
    await closeAgentWatches(e);
  }
});

test("agent-start-toast-no-replay-after-reconnect", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Re-review 3: a socket drop makes the renderer's watch start again, and the server replays the
  // open windows. The toast of a window still open is not doubled;
  // a toast the owner undid does not come back.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  await installSocketHook(e.page);
  await expect(e.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: UI_MS });
  const dropAndReconnect = async (): Promise<void> => {
    const before = await e.page.evaluate((code) => {
      const w = window as unknown as { __e2eSockets: WebSocket[] };
      for (const s of w.__e2eSockets) if (s.readyState === WebSocket.OPEN) s.close(code);
      return w.__e2eSockets.length;
    }, DROP_CLOSE_CODE);
    await expect
      .poll(
        () =>
          e.page.evaluate((n) => {
            const w = window as unknown as { __e2eSockets: WebSocket[] };
            return w.__e2eSockets.slice(n).some((s) => s.readyState === WebSocket.OPEN);
          }, before),
        { timeout: UI_MS, intervals: [50] },
      )
      .toBe(true);
  };
  // Every frame the renderer receives that names a run id is counted (never swallowed).
  await e.page.evaluate(() => {
    const w = window as unknown as { __e2eOnMessage: ((s: WebSocket, d: string) => boolean) | null; __frames: string[] };
    w.__frames = [];
    w.__e2eOnMessage = (_s, data) => {
      if (data.includes('"runId"')) w.__frames.push(data);
      return false;
    };
  });
  const framesNaming = (runId: string) =>
    e.page.evaluate((id) => (window as unknown as { __frames: string[] }).__frames.filter((f) => f.includes(id)).length, runId);

  // 1. An open window: the drop and the replay (seen arriving) leave one toast.
  await chatAgentStart(e, e.projectId, "replay chat");
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  const runId = (await toast.getAttribute("data-run-id"))!;
  const framesBefore = await framesNaming(runId);
  await dropAndReconnect();
  await expect.poll(() => framesNaming(runId), { timeout: UI_MS, intervals: [50] }).toBeGreaterThan(framesBefore);
  await expect(e.page.locator(`[data-testid="start-toast"][data-run-id="${runId}"]`)).toHaveCount(1);
  await screenshot(e.page, "agent-start-toast-no-replay-after-reconnect", "after-replay");

  // 2. The owner undoes it; another drop: it never comes back.
  await toast.getByTestId("start-toast-undo").click();
  await expect(e.page.locator(`[data-testid="start-toast"][data-run-id="${runId}"]`)).toHaveCount(0, { timeout: UI_MS });
  await dropAndReconnect();
  const settleUntil = Date.now() + PAST_WINDOW_MS;
  while (Date.now() < settleUntil) {
    expect(await e.page.locator(`[data-testid="start-toast"][data-run-id="${runId}"]`).count()).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
  }
  const c = cardByTitle(e, "chat test card")!;
  expect(c.column).toBe("todo");
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:cancelled"]);
  evidence("agent-start-toast-no-replay-after-reconnect", { replayFramesSeen: true, toastsAfterReplay: 1, toastAfterUndoAndDrop: 0 });
});
