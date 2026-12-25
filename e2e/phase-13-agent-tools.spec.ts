// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
// Phase 13, Task 4: agent card tools. Every card run's turn and every chat turn in a project gets
// the in-process `aftermath-board` server (board_list_cards, board_create_card, board_move_card,
// board_update_card) unless the owner turned "Let agents manage cards" off. The scripted agent
// issues the tool calls (never a model). Owner 2026-11-30: agents manage their own card and the
// cards they created (since 2026-12-04: every card of the project, Done included), through the owner's own engine path (undo window, toast, max running, one
// test per project), any column.
//
// How this can fail (written before the code):
// - the tools name the caller from an argument, so an agent can act as another card;
// - an agent's move of another card skips the engine's guards (cuts a live run, skips the activity line);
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
import { openBoardSettings } from "./helpers/board-settings";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { boardSnapshot, card, cardDetail, column, makeBoardRepo, rpcCard, rpcMove, startToast, workspace } from "./helpers/board";
import { addProject } from "./helpers/project";
import { DROP_CLOSE_CODE, installSocketHook } from "./helpers/phase11";
import { rawRpc } from "./helpers/observe";
import { createThread, echoedOptions, openSettings, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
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
/** 2026-12-07 "Needs you": `board_card_status`, read-only, listed right after the listing; Goals 1: `board_goal_status` after it. */
const BOARD_TOOLS = ["board_list_cards", "board_card_status", "board_slots", "board_goal_status", "board_create_card", "board_move_card", "board_update_card"];
/** C1 §7: every card turn's progress note tool, on the same server. */
const PROGRESS_TOOL_NAME = "board_set_progress";
/** 2026-12-11: every card turn's pre-review e2e run, listed after the progress note (it refuses where it cannot run). */
const PRECHECK_TOOL_NAME = "board_run_e2e";
/** 2026-12-12: every card turn records finding outcomes (after the progress note) and reports problems (last). */
const FINDING_OUTCOME_TOOL_NAME = "board_finding_outcome";
const PROBLEM_TOOL_NAME = "board_report_problem";
/** 2026-12-13: every card turn comments on its card (after the problem report). */
const COMMENT_TOOL_NAME = "board_comment";
/** Card fields (2026-12-12): every card turn sets its card's type and records a bug's regression test (after the problem report). */
const TYPE_TOOL_NAMES = ["board_set_type", "board_record_bug_test", "board_record_acceptance_tests"];
/** Metrics 1: the owner's own chats only, listed right after the read tools. */
const METRICS_TOOL_NAME = "board_metrics";
/**
 * 2026-12-07: the owner's own chat's tools, listed after the card tools (refused elsewhere). Goals 3
 * adds `board_plan_goal` (a goal's planning run) before them.
 */
const OWNER_CHAT_TOOLS = ["board_plan_goal", "board_stop_card", "board_resume_card"];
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
const COPY_TEST_STAYS = "Aftermath runs the suite after this turn; finish your reply.";
/** C0 §3: an agent's move into Test (e2e) or Done with no approved review of the card's changes. */
const COPY_NEEDS_APPROVAL =
  "The card's current changes have no approved review: move it to Code Review, and the pipeline takes it on from there.";
/** Final review I1. */
const COPY_START_MORE = "Ask the owner to start more cards";
/** Re-review item 2: how long the owner's UndoStart reply is held back. */
const UNDO_REPLY_HOLD_MS = 1_500;
/** The window's title strip (the side toggles' row): a toast starts below it. */
const TITLE_STRIP_PX = 28;
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
const TURN_MS = 30_000;
const CHAIN_MS = 120_000;
const POLL = { intervals: [250] };
const DB_FILE = "aftermath.db";

const launchEnv = (extra: Record<string, string> = {}) =>
  e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR, ...extra });
/**
 * Risk policy (651d4a76): a repo whose `.aftermath-risk.json` (committed before any card starts,
 * so it is the cards' base policy) makes every path normal. The fixtures change only `card.txt`,
 * which the built-in default reads as docs only (light: an approve goes to Merge, not Test).
 */
const makeNormalRiskRepo = (): string => {
  const repo = makeBoardRepo();
  writeFileSync(join(repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", ".aftermath-risk.json"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "risk policy"], { cwd: repo });
  return repo;
};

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

/** Opens a thread from the sidebar; its chat panel. */
async function openThreadById(page: P13Env["page"], threadId: string) {
  const row = page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

/** A chat whose Bash sandbox is off (the toast and watch tests' agents). */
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
  test.setTimeout(TEST_RUN_MS);
  // C0 §3: an agent cannot skip review. Its move of its own card In progress → Test (e2e), with no
  // approved review of the card's changes, is refused; its run ends as usual and the card goes to
  // Code Review (the pipeline is off here, so it waits there), and no test run is made.
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "agent-own card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  const end = await lastTurnEnded(e, threadId);
  expect(end.type).toBe("turn-completed");
  const ownMove = boardCalls(e, threadId).find((x) => x.name === toolName("board_move_card"))!;
  expect([ownMove.isError, ownMove.output]).toEqual([true, COPY_NEEDS_APPROVAL]);
  await waitColumn(e.page, "agent-own card", "review");
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.depth}:${r.state}`)).toEqual(["first:0:completed"]);
  await screenshot(e.page, "agent-move-own-card", "refused");
  evidence("agent-move-own-card", { refused: "in_progress → test", refusal: COPY_NEEDS_APPROVAL, runs: ["first:0:completed"] });
});

test("agent-move-other-card", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Owner ruling 2026-12-04: an agent manages every card of its project, in any column.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const owners = await rpcCard(e.page, e.projectId, "owner's own card");
  // The agent's card names the owner's card id (the scripted agent reads it from its prompt).
  const agent = await rpcCard(e.page, e.projectId, "agent-other card", { description: owners.id });
  await rpcMove(e.page, agent.id, "in_progress", 0);
  const threadId = await threadOf(e, agent.id);
  await lastTurnEnded(e, threadId);
  const calls = boardCalls(e, threadId);
  // List, move the owner's card to Done, rename it, move it to Backlog: all allowed.
  expect(calls.map((c) => [c.name, c.isError])).toEqual([
    [toolName("board_list_cards"), false],
    [toolName("board_move_card"), false],
    [toolName("board_update_card"), false],
    [toolName("board_move_card"), false],
    [toolName("board_move_card"), true],
  ]);
  // Review M5: an empty id names no card (never "my own card").
  expect(calls[4]!.output).toBe(COPY_NO_CARD);
  expect(calls[0]!.output).toContain(owners.id);
  const d = await detailOf(e, owners.id);
  expect(d.card.column).toBe("backlog");
  expect(d.card.title).toBe("taken over");
  // Moving to Backlog or Done starts nothing.
  expect(runRows(e, owners.id)).toEqual([]);
  // Every action is on the card's activity, naming the agent and the card it acted from.
  const texts = d.activity.map((a) => a.text);
  expect(texts.length).toBeGreaterThanOrEqual(3);
  for (const text of texts) expect(text).toContain("by Claude (card “agent-other card”)");
  evidence("agent-move-other-card", { allowed: calls.slice(1, 4).map((c) => c.name), ownersCard: { column: "backlog", title: "taken over", activity: texts } });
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
  const won = creatorWon ? { column: "backlog", label: "Backlog" } : { column: "review", label: "Code Review" };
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
  const won2 = creator2Won ? { column: "backlog", label: "Backlog" } : { column: "review", label: "Code Review" };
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
    "Created in Test (e2e) by Claude (thread “toast chat”)",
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
  // Undo in flight: the button is disabled and the draining bar stands still (paused).
  await expect(toast.getByTestId("start-toast-undo")).toBeDisabled();
  await expect(toast.getByTestId("start-toast-bar")).toHaveCSS("animation-play-state", "paused");
  await screenshot(e.page, "agent-start-toast-own-undo-kept", "undoing");
  await expect.poll(async () => (await undo()).released, { timeout: UI_MS, intervals: [50] }).toBe(1);
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  await expect(e.page.getByTestId("board-notice")).toHaveCount(0);
  await expect(e.page.getByTestId("start-toast")).toHaveCount(0);
  const c = cardByTitle(e, "chat test card")!;
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:cancelled"]);
  evidence("agent-start-toast-own-undo-kept", { closedBeforeReply: true, phaseWhileHeld: "undoing", notices: 0 });
});

test("agent-start-toast-window-closes", async () => {
  test.setTimeout(TEST_RUN_MS);
  // The toast reads as two lines (the verb over the card's title, no quotes) with Undo and its
  // seconds, and a bar draining over the undo window; the whole sentence stays for screen readers.
  // An agent's window is closed by the server when it passes, so its toast goes with Undo and the
  // bar (the owner's own start lingers: board-test-column-agent-paths shows that state).
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  await chatAgentStart(e, e.projectId, "window chat");
  const toast = startToast(e.page, "chat test card");
  await expect(toast).toContainText(testingToast("chat test card"), { timeout: UI_MS });
  await expect(toast.getByTestId("start-toast-text")).toHaveText(testingToast("chat test card"));
  await expect(toast.getByText("chat test card", { exact: true })).toBeVisible();
  await expect(toast.getByText("Testing", { exact: true })).toBeVisible();
  await expect(toast.getByTestId("start-toast-undo")).toHaveText(/^Undo\s*[1-5]$/);
  const bar = toast.getByTestId("start-toast-bar");
  await expect(bar).toHaveCount(1);
  await expect(bar).toHaveCSS("animation-name", "am-undo-drain");
  await screenshot(e.page, "agent-start-toast-window-closes", "pending");
  await expect(toast.getByTestId("start-toast-undo")).toHaveCount(0, { timeout: START_UNDO_MS + UI_MS });
  await expect(bar).toHaveCount(0);
  await expect(toast).toHaveCount(0, { timeout: UI_MS });
  evidence("agent-start-toast-window-closes", { lines: ["Testing", "chat test card"], barWhileOpen: true, barAfter: 0, undoAfter: 0 });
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

test("board-threads-start-unsandboxed", async () => {
  test.setTimeout(TEST_RUN_MS);
  // The shipped default, not the specs' "on" (`launch.ts`).
  const e = await setupP13(tr, launchEnv({ AFTERMATH_TEST_NEW_CHAT_SANDBOX: "" }));
  await setWindowSize(e, WINDOW_WIDE);
  const sandboxOf = (threadId: string) => readDb<{ sandbox: string }>(e, "SELECT sandbox FROM threads WHERE id = ?", threadId)[0]?.sandbox;
  const childOf = (threadId: string) =>
    readDb<{ threadId: string | null }>(
      e,
      "SELECT thread_id AS threadId FROM cards WHERE created_by_thread_id = ? AND title = 'child in progress'",
      threadId,
    )[0]?.threadId ?? null;
  const childSandbox = async (maker: string) => {
    await expect.poll(() => childOf(maker), { timeout: TURN_MS, ...POLL }).not.toBeNull();
    return sandboxOf(childOf(maker)!);
  };

  // The owner's card, and the card its agent makes.
  const parent = await rpcCard(e.page, e.projectId, "agent-create parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  const parentThread = await threadOf(e, parent.id);
  expect(sandboxOf(parentThread)).toBe("off");
  await lastTurnEnded(e, parentThread);
  expect(await childSandbox(parentThread)).toBe("off");

  // A sandboxed chat cannot make a card to get out of its sandbox.
  const chat = await createThread(e.page, e.projectId, "sandboxed maker");
  expect((await rawRpc(e.page, "SetThreadSandbox", { threadId: chat.id, sandbox: "on" })).ok).toBe(true);
  await waitTurnEnd(e.dataDir, chat.id, await sendRpc(e.page, chat.id, "agent-create now"));
  expect(await childSandbox(chat.id)).toBe("on");

  // Settings › Sandbox turns it on for the next ones.
  const settings = await openSettings(e.page, "sandbox");
  const toggle = settings.getByTestId("sandbox-agent-threads");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await screenshot(e.page, "board-threads-start-unsandboxed", "setting-off");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(settings.getByTestId("sandbox-new-chats")).toHaveAttribute("aria-checked", "false");
  const later = await rpcCard(e.page, e.projectId, "echo later");
  await rpcMove(e.page, later.id, "in_progress", 0);
  expect(sandboxOf(await threadOf(e, later.id))).toBe("on");
  evidence("board-threads-start-unsandboxed", { card: "off", itsChild: "off", sandboxedChatsChild: "on", afterSetting: "on" });
});

test("agent-test-move-no-ask", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Ruling K-R13 (K-R12's prompt removed): every sandboxed card's suite now runs in its sandbox,
  // so an agent on a sandboxed thread puts a card in Test (e2e) like any start: no extra ask in
  // auto mode, and in ask mode only the tool's own ask-mode prompt (once, "always" offered).
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const auto = await createThread(e.page, e.projectId, "sandboxed auto chat");
  expect([auto.sandbox, auto.permissionMode]).toEqual(["on", "auto"]);
  const autoTurn = await sendRpc(e.page, auto.id, "sandbox-test sbx-auto");
  await waitTurnEnd(e.dataDir, auto.id, autoTurn);
  expect(approvalAsks(e, auto.id)).toEqual([]);
  await expect(startToast(e.page, "sbx-auto")).toContainText(testingToast("sbx-auto"), { timeout: UI_MS });
  await startToast(e.page, "sbx-auto").getByTestId("start-toast-undo").click();

  const ask = await createThread(e.page, e.projectId, "sandboxed ask chat", { permissionMode: "ask" });
  expect(ask.sandbox).toBe("on");
  const askTurn = await sendRpc(e.page, ask.id, "sandbox-test sbx-ask");
  await expect.poll(() => approvalAsks(e, ask.id).length, { timeout: TURN_MS, ...POLL }).toBe(1);
  const request = storedEvents(e.dataDir, ask.id).find((ev) => ev.type === "approval-request")!.body;
  expect([request.reason, request.toolName, request.allowAlways]).toEqual(["ask-mode", toolName("board_create_card"), true]);
  expect((await rawRpc(e.page, "RespondToApproval", { threadId: ask.id, requestId: String(request.requestId), decision: "approve" })).ok).toBe(true);
  await waitTurnEnd(e.dataDir, ask.id, askTurn);
  expect(approvalAsks(e, ask.id)).toHaveLength(1);
  await expect(startToast(e.page, "sbx-ask")).toContainText(testingToast("sbx-ask"), { timeout: UI_MS });
  await startToast(e.page, "sbx-ask").getByTestId("start-toast-undo").click();
  for (const title of ["sbx-auto", "sbx-ask"]) {
    const made = cardByTitle(e, title)!;
    await expect.poll(() => runRows(e, made.id).map((r) => `${r.kind}:${r.state}`), { timeout: UI_MS, ...POLL }).toEqual([
      "test:cancelled",
    ]);
  }
  evidence("agent-test-move-no-ask", { sandboxedAuto: { prompts: 0 }, sandboxedAsk: { prompts: 1, reason: "ask-mode", allowAlways: true } });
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

// Final whole-branch review 1: a pipeline step (the review after a completed run, the test run an
// approve requests) keeps the depth of the run whose end started it. Before, it started at 0, so
// an agent chain at the limit restarted through Review and never ended.
test("agent-depth-pipeline-carries", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupP13(tr, launchEnv({ AFTERMATH_TEST_PIPELINE_DEFAULT: "on" }), makeNormalRiskRepo);
  await setWindowSize(e, WINDOW_WIDE);
  // The owner's card (depth 0) creates "depthchild one" in In progress: its run is depth 1.
  const parent = await rpcCard(e.page, e.projectId, "depthparent card");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  await expect.poll(() => cardByTitle(e, "depthchild one") !== undefined, { timeout: TURN_MS, ...POLL }).toBe(true);
  const child = cardByTitle(e, "depthchild one")!;
  // The child completes, is reviewed (approve), and moves on to Test (e2e), whose run cannot
  // start in this repo (no e2e setup). Every run of the chain keeps depth 1.
  await expect
    .poll(() => runRows(e, child.id).map((r) => `${r.kind}:${r.state}:${r.depth}`), { timeout: CHAIN_MS, ...POLL })
    .toEqual(["first:completed:1", "review:completed:1", "test:failed:1"]);
  // The owner's card: its own review stays at depth 0 (its reviewer has no board tools, so it
  // cannot make cards: no verdict either), and so does the board steward's one automatic retry of
  // that verdict-less review.
  await expect
    .poll(() => runRows(e, parent.id).map((r) => `${r.kind}:${r.depth}`), { timeout: CHAIN_MS, ...POLL })
    .toEqual(["first:0", "review:0", "review:0"]);
  expect(readDb<{ n: number }>(e, `SELECT COUNT(*) AS n FROM cards WHERE project_id = ? AND title = 'depthchild one'`, e.projectId)[0]!.n).toBe(1);
  evidence("agent-depth-pipeline-carries", {
    child: ["first:completed:1", "review:completed:1", "test:failed:1"],
    parent: ["first:0", "review:0", "review:0"],
  });
});

test("agent-move-to-done", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  // Owner ruling 2026-12-04: an agent may put a card in Done (one it created, a card created in
  // Done, and last its own card: moving its own card ends its run, so nothing runs after it). A test-writing turn still never moves its own card out of Test: the suite decides.
  // C0 §3: its own card, which ran and has no approved review, is refused (no route around review);
  // the cards that never ran (no worktree, no change) go to Done.
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  const own = await rpcCard(e.page, e.projectId, "done-own card");
  await rpcMove(e.page, own.id, "in_progress", 0);
  const ownThread = await threadOf(e, own.id);
  const ownEnd = await lastTurnEnded(e, ownThread);
  // Moving its own card to Done ends its run, not its turn: the agent finishes its reply (the
  // Done cleanup of that chat waits for the turn to end instead of interrupting it).
  expect(ownEnd.type).toBe("turn-completed");
  // The reply streams in chunks and the server stores deltas in short windows: under load one
  // reply spans several rows, so the stored text is joined before it is read.
  const ownText = storedEvents(e.dataDir, ownThread)
    .filter((ev) => ev.type === "text-delta")
    .map((ev) => String(ev.body.text ?? ""))
    .join("");
  expect(ownText).toContain("Tried to finish the cards.");
  const calls = boardCalls(e, ownThread);
  expect(calls.map((x) => [x.name, x.isError])).toEqual([
    [toolName("board_list_cards"), false],
    [toolName("board_create_card"), false],
    [toolName("board_move_card"), false],
    [toolName("board_create_card"), false],
    [toolName("board_move_card"), true],
  ]);
  expect(calls[4]!.output).toBe(COPY_NEEDS_APPROVAL);
  // Its run ended with the turn: the card goes to Code Review, not Done.
  await waitColumn(e.page, "done-own card", "review");
  await waitColumn(e.page, "done-child card", "done");
  await waitColumn(e.page, "done-direct card", "done");

  // The test-writing turn: its moves of its own card are refused, its run stays live, and the
  // suite's pass puts the card in Done.
  const t = await rpcCard(e.page, e.projectId, "done-test card");
  await rpcMove(e.page, t.id, "test", 0);
  await waitColumn(e.page, "done-test card", "done", TEST_RUN_MS);
  const testThread = await threadOf(e, t.id);
  const testMoves = boardCalls(e, testThread).filter((x) => x.name === toolName("board_move_card"));
  expect(testMoves.map((x) => [x.input.column, x.isError, x.output])).toEqual([
    ["done", true, COPY_TEST_STAYS],
    ["in_progress", true, COPY_TEST_STAYS],
  ]);
  expect(runRows(e, t.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  // 2026-12-07 (Merge column): the queue's worker is off here (the default e2e launch), so Merge
  // is passed through: the agent's move and the suite's pass land straight in Done, unqueued. With
  // the queue in use the same routes land in Merge (`landingColumn`, `placeHeadedDone`: unit tests;
  // phase-13-merge-queue `merge-column-board-drag-to-done-waits-in-merge-then-lands-in-done`).
  const merges = await mergeOf(e.page, e.projectId);
  for (const title of ["done-child card", "done-test card", "done-direct card", "done-own card"]) {
    expect(merges.get(title), title).toBeNull();
  }
  await expect(column(e.page, "merge").getByTestId("board-card")).toHaveCount(0);
  await screenshot(e.page, "agent-move-to-done", "done");
  evidence("agent-move-to-done", {
    allowedFromInProgress: ["created card → done", "create in done"],
    refusedWithoutApproval: ["own card → done"],
    refusedInTestTurn: ["own card → done", "own card → in_progress"],
    refusal: COPY_TEST_STAYS,
    mergeColumn: "passed through (queue off)",
  });
});

type MergeView = { state: string; reason: string | null; queuedBy: string | null; mergedSha: string | null; position: number | null };

/** C3: each card's `BoardCard.merge` by title, from a `WatchBoard` snapshot. */
async function mergeOf(page: Parameters<typeof boardSnapshot>[0], projectId: string): Promise<Map<string, MergeView | null>> {
  const board = await boardSnapshot(page, projectId);
  return new Map(board.cards.map((c) => [c.title, (c as unknown as { merge: MergeView | null }).merge]));
}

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
  // C1 §7: a card's turn also gets its progress note tool.
  // 2026-12-07: the owner-chat tools (`board_plan_goal`, `board_stop_card`, `board_resume_card`)
  // are listed too; they refuse in a card's turn.
  expect(on.sdkMcp).toEqual({ [BOARD_SERVER]: [...BOARD_TOOLS, ...OWNER_CHAT_TOOLS, PROGRESS_TOOL_NAME, FINDING_OUTCOME_TOOL_NAME, PRECHECK_TOOL_NAME, PROBLEM_TOOL_NAME, COMMENT_TOOL_NAME, ...TYPE_TOOL_NAMES] });
  // A chat turn in the project gets it too. Metrics 1: an owner chat also gets `board_metrics`
  // (after the read tools; a card's turn never sees it).
  const chat = await createThread(e.page, e.projectId, "board chat");
  const listed = await sendRpc(e.page, chat.id, "tools-list please");
  await waitTurnEnd(e.dataDir, chat.id, listed);
  // The read tools (list, status, slots, goal status), then `board_metrics`, then the write tools.
  const chatTools = [...BOARD_TOOLS.slice(0, 4), METRICS_TOOL_NAME, ...BOARD_TOOLS.slice(4)];
  const chatListings = storedEvents(e.dataDir, chat.id)
    .filter((ev) => ev.turnId === listed && ev.type === "tool-result")
    .map((ev) => String(ev.body.output));
  expect(chatListings.some((out) => out.startsWith(`${BOARD_SERVER}: ${chatTools.join(",")}`)), chatListings.join("\n")).toBe(true);

  // Review M3: a turn already running when the owner turns it off (it waits 6 s, then lists).
  const lateChat = await createThread(e.page, e.projectId, "late chat");
  const lateTurn = await sendRpc(e.page, lateChat.id, "tools-late now");

  // The owner turns it off in the board's Agents settings.
  // Board settings › Advanced › Agents (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "advanced");
  const toggle = e.page.getByRole("checkbox", { name: COPY_LET_AGENTS });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await screenshot(e.page, "agent-tools-off", "setting-off");
  await e.page.keyboard.press("Escape");
  // P7a: the setting is this board's own.
  const read = await rawRpc(e.page, "GetBoardSettings", { projectId: e.projectId });
  expect(read.ok && (read.value as { agentsManageCards: boolean }).agentsManageCards).toBe(false);
  await waitTurnEnd(e.dataDir, lateChat.id, lateTurn);
  const late = boardCalls(e, lateChat.id);
  expect(late.map((c) => [c.name, c.isError, c.output])).toEqual([[toolName("board_list_cards"), true, COPY_TOOLS_OFF]]);

  const off = await echoOf("echo-options tools off");
  // C1 §7: the card tools are gone; the progress note tool does not hang on the setting.
  expect(off.sdkMcp).toEqual({ [BOARD_SERVER]: [PROGRESS_TOOL_NAME, FINDING_OUTCOME_TOOL_NAME, PRECHECK_TOOL_NAME, PROBLEM_TOOL_NAME, COMMENT_TOOL_NAME, ...TYPE_TOOL_NAMES] });
  const offTurn = await sendRpc(e.page, chat.id, "tools-list again");
  await waitTurnEnd(e.dataDir, chat.id, offTurn);
  const offEvents = storedEvents(e.dataDir, chat.id).filter((ev) => ev.turnId === offTurn && ev.type === "tool-result");
  // An owner chat keeps its other in-process servers (the browser's, spec 2026-12-07): only the board's is gone.
  const offOutputs = offEvents.map((ev) => String(ev.body.output));
  expect(offOutputs).toHaveLength(2);
  expect(offOutputs[0], "no board server on the turn").not.toContain(BOARD_SERVER);
  expect(offOutputs[1]).toBe(`no ${BOARD_SERVER} server on this turn`);
  evidence("agent-tools-off", {
    on: on.sdkMcp,
    chatOn: true,
    off: off.sdkMcp,
    chatOff: offEvents.map((ev) => String(ev.body.output)),
  });
});

// AFT-524 (owner 2026-12-16): `board_slots` answers the e2e test slots now, read-only, so a waiting
// test run or board_run_e2e can say what holds them. A quiet board: every slot free, nobody waits.
test("agent-board-slots", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const chat = await createThread(e.page, e.projectId, "slots chat");
  const turn = await sendRpc(e.page, chat.id, "slots-check please");
  await waitTurnEnd(e.dataDir, chat.id, turn);
  const calls = boardCalls(e, chat.id);
  expect(calls.map((c) => [c.name, c.isError])).toEqual([[toolName("board_slots"), false]]);
  const slots = JSON.parse(calls[0]!.output) as {
    limit: number;
    holders: unknown[];
    waiting: unknown[];
    testRunsQueued: number;
    wholeSuite: { holder: string | null; queued: number };
    dispatchHeld: boolean;
    machineDefault: number;
    machineLoad: string | null;
    heldByMachine: string | null;
  };
  expect(slots.limit).toBeGreaterThanOrEqual(1);
  expect(slots).toMatchObject({ holders: [], waiting: [], testRunsQueued: 0, wholeSuite: { holder: null, queued: 0 }, dispatchHeld: false });
  // AFT-632: it also says the machine's own default and whether the machine holds the next suite.
  // An e2e server reads no machine: the default stays 3, and nothing holds a suite.
  expect(slots).toMatchObject({ machineDefault: 3, machineLoad: null, heldByMachine: null });
  // The chat shows the turn's answer after the tool's.
  await openThreadById(e.page, chat.id);
  await expect(e.page.locator(`[data-testid="chat-panel"][data-thread-id="${chat.id}"]`)).toContainText("Slots read.", { timeout: UI_MS });
  await screenshot(e.page, "agent-board-slots", "chat");
  evidence("agent-board-slots", slots);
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
  expect(childLines).toEqual([`Created in To do ${by}`, `Edited ${by}`, `Moved to Code Review ${by}`]);
  const parentLines = (await detailOf(e, parent.id)).activity.map((a) => a.text);
  expect(parentLines).toEqual(["Moved to Code Review by Claude"]);
  // The drawer lists them.
  await card(e.page, "activity child renamed").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  // The drawer reads newest first (UI v2 Activity).
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText([...childLines].reverse(), { timeout: UI_MS });
  await screenshot(e.page, "agent-tools-activity", "drawer");
  evidence("agent-tools-activity", { child: childLines, parent: parentLines });
});

test("agent-deps", async () => {
  test.setTimeout(TEST_RUN_MS);
  // C1 dispatcher Task 1: `dependsOn` on board_create_card / board_update_card. A creates A, then
  // B depending on A; A depending on B is a loop (refused, titles named); an unknown id is
  // refused; C depends on A and B; B's list is cleared. Deleting A drops it from C's list.
  // C0-2/D1/D2 follow-up: the same list again (C's reordered, B's cleared twice) succeeds but
  // writes nothing and logs no "Dependencies changed"/"cleared" line.
  const e = await setupTools();
  const parent = await rpcCard(e.page, e.projectId, "agent-deps parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  const threadId = await threadOf(e, parent.id);
  await lastTurnEnded(e, threadId);
  const calls = boardCalls(e, threadId);
  expect(calls.map((c) => c.isError)).toEqual([false, false, true, true, false, false, false, false]);
  expect(calls[2]!.output).toBe("That would make a dependency loop: deps-a → deps-b → deps-a");
  expect(calls[3]!.output).toContain("no-such-card");
  const a = cardByTitle(e, "deps-a")!;
  const b = cardByTitle(e, "deps-b")!;
  const c = cardByTitle(e, "deps-c")!;
  expect(JSON.parse(calls[1]!.output).card.dependsOn).toEqual([a.id]);
  const depsOf = async (id: string) => ((await cardDetail(e.page, id)) as { card: { dependsOn: string[] } }).card.dependsOn;
  expect(await depsOf(a.id)).toEqual([]);
  expect(await depsOf(b.id)).toEqual([]);
  // C's reordered list was not written: its order is still as created.
  expect(await depsOf(c.id)).toEqual([a.id, b.id]);
  expect(JSON.parse(calls[6]!.output).card.dependsOn).toEqual([a.id, b.id]);
  const childLines = (await detailOf(e, b.id)).activity.map((l) => l.text);
  // One "cleared" line, not two.
  expect(childLines).toEqual([
    "Created in To do by Claude (card “agent-deps parent”)",
    "Dependencies cleared by Claude (card “agent-deps parent”)",
  ]);
  const cLines = (await detailOf(e, c.id)).activity.map((l) => l.text);
  expect(cLines).toEqual(["Created in To do by Claude (card “agent-deps parent”)"]);
  // The drawer shows the same: no "Dependencies changed" line on C.
  await card(e.page, "deps-c").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText(cLines, { timeout: UI_MS });
  expect((await rawRpc(e.page, "DeleteCard", { cardId: a.id })).ok, "DeleteCard").toBe(true);
  expect(await depsOf(c.id)).toEqual([b.id]);
  evidence("agent-deps", { results: calls.map((x) => x.isError), loop: calls[2]!.output });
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

// ---------------------------------------------------------------- C0 §5: Review obeys the start and depth caps

/**
 * A card that ran once and now sits idle in To do with its thread: a move into Review then starts
 * a review run (pipeline on). Made with the pipeline off, so its completed run starts no review.
 */
async function ranOnceInTodo(e: P13Env, title: string) {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(() => runRows(e, c.id).map((r) => `${r.kind}:${r.state}`), { timeout: CHAIN_MS, ...POLL }).toEqual([
    "first:completed",
  ]);
  await waitColumn(e.page, title, "review", TURN_MS);
  await rpcMove(e.page, c.id, "todo", 0);
  await waitColumn(e.page, title, "todo");
  return c;
}

test("agent-review-move-start-cap", async () => {
  test.setTimeout(CHAIN_MS * 2);
  // C0 §5: a move into Review starts a review run, so it takes one of the turn's 3 start slots.
  // A chat agent moving 4 ran-once cards into Review starts 3 reviews; the 4th move is refused
  // with the cap copy and that card stays in To do with no review run.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { autoPipeline: false })).ok).toBe(true);
  const titles = ["capcard 1", "capcard 2", "capcard 3", "capcard 4"];
  const cards: Awaited<ReturnType<typeof ranOnceInTodo>>[] = [];
  for (const title of titles) cards.push(await ranOnceInTodo(e, title));
  expect((await rawRpc(e.page, "SetBoardSettings", { autoPipeline: true })).ok).toBe(true);

  const chat = await createThread(e.page, e.projectId, "cap chat");
  const turn = await sendRpc(e.page, chat.id, `capmove ${cards.map((c) => c.id).join(" ")}`);
  await waitTurnEnd(e.dataDir, chat.id, turn);
  const moves = boardCalls(e, chat.id).filter((x) => x.name === toolName("board_move_card"));
  expect(moves.map((x) => x.isError)).toEqual([false, false, false, true]);
  expect(moves[3]!.output).toBe(COPY_START_MORE);
  for (const m of moves.slice(0, 3)) expect(JSON.parse(m.output).start).not.toBeNull();

  for (const title of titles.slice(0, 3)) await waitColumn(e.page, title, "review");
  await waitColumn(e.page, "capcard 4", "todo");
  for (const c of cards.slice(0, 3)) expect(runRows(e, c.id).map((r) => r.kind)).toEqual(["first", "review"]);
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  await expect(card(e.page, "capcard 4")).toHaveAttribute("data-column", "todo");
  expect(runRows(e, cards[3]!.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["first:completed"]);
  expect((await detailOf(e, cards[3]!.id)).card.column).toBe("todo");
  await screenshot(e.page, "agent-review-move-start-cap", "fourth-refused");
  evidence("agent-review-move-start-cap", {
    perTurnCap: 3,
    reviewsStarted: 3,
    fourthMove: COPY_START_MORE,
    fourthCard: "todo, no review run",
  });
});

test("agent-review-move-depth-limit", async () => {
  test.setTimeout(CHAIN_MS * 2);
  // C0 §5: depth limit 1. The owner starts A (depth 0); A's agent creates B in In progress (depth
  // 1). B's agent moving ANOTHER card into Review would start a review at depth 2: refused with
  // the depth copy, the card stays in To do and no review runs. B moving ITS OWN card into Review
  // (handing in its work) stays allowed past the limit.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { autoPipeline: false, agentRunDepth: 1 })).ok).toBe(true);
  const other = await ranOnceInTodo(e, "depthrev-other card");
  expect((await rawRpc(e.page, "SetBoardSettings", { autoPipeline: true })).ok).toBe(true);

  const a = await rpcCard(e.page, e.projectId, "depthrev-a parent", { description: other.id });
  await rpcMove(e.page, a.id, "in_progress", 0);
  await expect.poll(() => cardByTitle(e, "depthrev-b child")?.id ?? null, { timeout: CHAIN_MS, ...POLL }).not.toBeNull();
  const b = cardByTitle(e, "depthrev-b child")!;
  const bThread = await threadOf(e, b.id);
  await lastTurnEnded(e, bThread, CHAIN_MS);
  expect(runRows(e, b.id)[0]!.depth).toBe(1);

  const moves = boardCalls(e, bThread).filter((x) => x.name === toolName("board_move_card"));
  expect(moves).toHaveLength(2);
  // Another card: refused, nothing changed.
  expect([moves[0]!.isError, moves[0]!.output]).toEqual([true, COPY_ASK_OWNER]);
  // Its own card: allowed, its run ends.
  expect(moves[1]!.isError).toBe(false);
  expect(JSON.parse(moves[1]!.output).runEnded).toBe(COPY_RUN_ENDED);

  await waitColumn(e.page, "depthrev-b child", "review", TURN_MS);
  await waitColumn(e.page, "depthrev-other card", "todo");
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  await expect(card(e.page, "depthrev-other card")).toHaveAttribute("data-column", "todo");
  expect(runRows(e, other.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["first:completed"]);
  // The own-card move still requested B's review. Its reviewer submits no verdict, so the board
  // steward (2026-12-11) retries that review once on its own: two review runs, then it stops.
  await expect.poll(() => runRows(e, b.id).map((r) => r.kind), { timeout: TURN_MS, ...POLL }).toEqual(["first", "review", "review"]);
  await screenshot(e.page, "agent-review-move-depth-limit", "other-refused-own-allowed");
  evidence("agent-review-move-depth-limit", {
    agentRunDepth: 1,
    otherCard: { refusal: COPY_ASK_OWNER, column: "todo", runs: ["first:completed"] },
    ownCard: { runEnded: COPY_RUN_ENDED, column: "review", runs: ["first", "review", "review"] },
  });
});

test("agent-review-move-own-chat-past-depth", async () => {
  test.setTimeout(CHAIN_MS * 2);
  // C0-3 follow-ups, depth limit 1. The owner starts A (depth 0); A's agent creates B in In
  // progress (depth 1), so B's turn is past the limit. In that one turn B:
  //  1. moves a card that never ran into Review: it starts no review, so the depth limit does not
  //     apply (no "ask the owner" refusal) and it takes no start slot;
  //  2. parks its own card in Backlog: its run ends, the turn goes on;
  //  3. moves its own card into Review with no live run on it: the card is still its own (the turn
  //     runs in the card's chat), so the hand-in is allowed and requests the review.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { autoPipeline: true, agentRunDepth: 1 })).ok).toBe(true);
  const fresh = await rpcCard(e.page, e.projectId, "ownrev-fresh card");

  const a = await rpcCard(e.page, e.projectId, "ownrev-a parent", { description: fresh.id });
  await rpcMove(e.page, a.id, "in_progress", 0);
  await expect.poll(() => cardByTitle(e, "ownrev-b child")?.id ?? null, { timeout: CHAIN_MS, ...POLL }).not.toBeNull();
  const b = cardByTitle(e, "ownrev-b child")!;
  const bThread = await threadOf(e, b.id);
  await lastTurnEnded(e, bThread, CHAIN_MS);
  expect(runRows(e, b.id)[0]!.depth).toBe(1);

  const moves = boardCalls(e, bThread).filter((x) => x.name === toolName("board_move_card"));
  expect(moves.map((x) => x.isError)).toEqual([false, false, false]);
  // 1. The never-ran card: moved, nothing started.
  expect(JSON.parse(moves[0]!.output).start).toBeNull();
  // 2. Its own card parked: its run ended.
  expect(JSON.parse(moves[1]!.output).runEnded).toBe(COPY_RUN_ENDED);
  // 3. Its own card handed in with no live run: a review started.
  expect(JSON.parse(moves[2]!.output).start).not.toBeNull();

  await waitColumn(e.page, "ownrev-fresh card", "review");
  await waitColumn(e.page, "ownrev-b child", "review", TURN_MS);
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  expect(runRows(e, fresh.id)).toEqual([]);
  // No verdict from its reviewer: the board steward's one automatic retry is the second review.
  await expect.poll(() => runRows(e, b.id).map((r) => r.kind), { timeout: TURN_MS, ...POLL }).toEqual(["first", "review", "review"]);
  await screenshot(e.page, "agent-review-move-own-chat-past-depth", "fresh-and-own-in-review");
  evidence("agent-review-move-own-chat-past-depth", {
    agentRunDepth: 1,
    freshCard: { column: "review", start: null, runs: [] },
    ownCard: { parked: COPY_RUN_ENDED, column: "review", runs: ["first", "review", "review"] },
  });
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

test("agent-problem-done-harness-not-reopened", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Harness card 2026-12-12 ("MCP did not connect", opened six times): reports a Done "Harness:
  // agents report …" card already held never count again. One new report after it reached Done
  // opens nothing; a second one opens a fresh card with only the new reports.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const HARNESS_TITLE = "Harness: agents report an MCP server did not connect or failed";
  const harnessRows = () =>
    readDb<{ id: string; column: string; description: string }>(
      e,
      `SELECT id, column_id AS "column", description FROM cards WHERE project_id = ? AND title = ? ORDER BY created_at`,
      e.projectId,
      HARNESS_TITLE,
    );
  const reportFrom = async (word: string) => {
    const c = await rpcCard(e.page, e.projectId, `problem-mcp ${word}`);
    await rpcMove(e.page, c.id, "in_progress", 0);
    const threadId = await threadOf(e, c.id);
    expect((await lastTurnEnded(e, threadId)).type).toBe("turn-completed");
    const calls = boardCalls(e, threadId).filter((x) => x.name === toolName(PROBLEM_TOOL_NAME));
    expect(calls.map((x) => x.isError)).toEqual([false]);
    return c;
  };

  // Two cards report it: the harness card opens in Todo with both.
  const a = await reportFrom("a");
  await reportFrom("b");
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: TURN_MS, ...POLL }).toEqual(["todo"]);
  const first = harnessRows()[0]!;
  expect(first.description).toContain(`(${a.id})`);
  // The owner fixes it: the card reaches Done.
  await rpcMove(e.page, first.id, "done", 0);
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: UI_MS, ...POLL }).toEqual(["done"]);

  // One new report: the old two no longer count, so nothing opens.
  const c = await reportFrom("c");
  expect(harnessRows().map((r) => r.column)).toEqual(["done"]);

  // A second new report: the problem is back, and a fresh card holds only the new reports.
  const d = await reportFrom("d");
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: TURN_MS, ...POLL }).toEqual(["done", "todo"]);
  const reopened = harnessRows()[1]!;
  expect(reopened.description).toContain(`(${c.id})`);
  expect(reopened.description).toContain(`(${d.id})`);
  expect(reopened.description).not.toContain(`(${a.id})`);
  await expect(column(e.page, "todo").getByTestId("card-title").getByText(HARNESS_TITLE, { exact: true })).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "agent-problem-done-harness-not-reopened", "reopened");
  evidence("agent-problem-done-harness-not-reopened", {
    afterDoneOneReport: ["done"],
    afterDoneTwoReports: ["done", "todo"],
    reopenedHolds: ["c", "d"],
  });
});

test("agent-problem-stale-build-not-reopened", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Harness card -7 (2026-12-12): the installed app, built hours before six merged "MCP did not
  // connect" fixes, kept reporting the failure they fixed and reopened the card each round. An app
  // built before the last Done "Harness: agents report …" card of a kind cannot hold its fix: its
  // reports are still stored (card activity, Metrics) but open no new harness card.
  const STALE_BUILT_AT = new Date(Date.now() - 60 * 60_000).toISOString();
  const e = await setupP13(tr, launchEnv({ AFTERMATH_BUILT_AT: STALE_BUILT_AT }));
  await setWindowSize(e, WINDOW_WIDE);
  const HARNESS_TITLE = "Harness: agents report an MCP server did not connect or failed";
  const harnessRows = () =>
    readDb<{ id: string; column: string }>(
      e,
      `SELECT id, column_id AS "column" FROM cards WHERE project_id = ? AND title = ? ORDER BY created_at`,
      e.projectId,
      HARNESS_TITLE,
    );
  const reportCount = () =>
    readDb<{ n: number }>(e, "SELECT COUNT(*) AS n FROM problem_reports WHERE project_id = ? AND kind = 'mcp'", e.projectId)[0]!.n;
  const reportFrom = async (word: string) => {
    const c = await rpcCard(e.page, e.projectId, `problem-mcp ${word}`);
    await rpcMove(e.page, c.id, "in_progress", 0);
    const threadId = await threadOf(e, c.id);
    expect((await lastTurnEnded(e, threadId)).type).toBe("turn-completed");
    const calls = boardCalls(e, threadId).filter((x) => x.name === toolName(PROBLEM_TOOL_NAME));
    expect(calls.map((x) => x.isError)).toEqual([false]);
    return c;
  };

  // No harness card has reached Done yet: two reports open it as before.
  await reportFrom("a");
  await reportFrom("b");
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: TURN_MS, ...POLL }).toEqual(["todo"]);
  // Its fix merges: the card reaches Done, after this app was built.
  await rpcMove(e.page, harnessRows()[0]!.id, "done", 0);
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: UI_MS, ...POLL }).toEqual(["done"]);

  // The same stale build reports it twice more: both are on record, and no card reopens.
  const c = await reportFrom("c");
  await reportFrom("d");
  expect(reportCount()).toBe(4);
  expect(harnessRows().map((r) => r.column)).toEqual(["done"]);
  const activity = (await detailOf(e, c.id)).activity.map((a) => a.text);
  expect(activity.some((t) => t.startsWith("Agent reported a problem (mcp:"))).toBe(true);
  await expect(column(e.page, "todo").getByTestId("card-title").getByText(HARNESS_TITLE, { exact: true })).toHaveCount(0);
  await screenshot(e.page, "agent-problem-stale-build-not-reopened", "no-reopen");
  evidence("agent-problem-stale-build-not-reopened", {
    builtAt: STALE_BUILT_AT,
    afterDoneTwoStaleReports: ["done"],
    reportsStored: 4,
  });
});

test("agent-problem-one-card-twice-not-harness", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Review of the report-a-problem card (2026-12-14): one agent reporting one flaky MCP connection
  // twice opened "Harness: agents report …", which says card agents keep reporting it. Repeats now
  // count distinct cards: one card's two reports open nothing; a second card's report does.
  const e = await setupTools();
  await setWindowSize(e, WINDOW_WIDE);
  const HARNESS_TITLE = "Harness: agents report an MCP server did not connect or failed";
  const harnessRows = () =>
    readDb<{ id: string; column: string; description: string }>(
      e,
      `SELECT id, column_id AS "column", description FROM cards WHERE project_id = ? AND title = ? ORDER BY created_at`,
      e.projectId,
      HARNESS_TITLE,
    );
  const reportCount = () =>
    readDb<{ n: number }>(e, "SELECT COUNT(*) AS n FROM problem_reports WHERE project_id = ? AND kind = 'mcp'", e.projectId)[0]!.n;
  const reportFrom = async (fixture: string, word: string, reports: number) => {
    const c = await rpcCard(e.page, e.projectId, `${fixture} ${word}`);
    await rpcMove(e.page, c.id, "in_progress", 0);
    const threadId = await threadOf(e, c.id);
    expect((await lastTurnEnded(e, threadId)).type).toBe("turn-completed");
    const calls = boardCalls(e, threadId).filter((x) => x.name === toolName(PROBLEM_TOOL_NAME));
    expect(calls.map((x) => x.isError)).toEqual(Array.from({ length: reports }, () => false));
    return c;
  };

  // One card, one turn, two reports: both are on record, no harness card opens.
  const a = await reportFrom("problem-mcp-twice", "a", 2);
  expect(reportCount()).toBe(2);
  const activity = (await detailOf(e, a.id)).activity.map((x) => x.text);
  expect(activity.filter((t) => t.startsWith("Agent reported a problem (mcp:"))).toHaveLength(2);
  expect(harnessRows()).toEqual([]);
  await expect(column(e.page, "todo").getByTestId("card-title").getByText(HARNESS_TITLE, { exact: true })).toHaveCount(0);
  await screenshot(e.page, "agent-problem-one-card-twice-not-harness", "one-card");

  // A second card reports it: now it repeats across cards, and the harness card opens with both.
  const b = await reportFrom("problem-mcp", "b", 1);
  await expect.poll(() => harnessRows().map((r) => r.column), { timeout: TURN_MS, ...POLL }).toEqual(["todo"]);
  const opened = harnessRows()[0]!;
  expect(opened.description).toContain(`(${a.id})`);
  expect(opened.description).toContain(`(${b.id})`);
  expect(opened.description).toContain("Reported by 2 or more cards");
  const openedActivity = (await detailOf(e, opened.id)).activity.map((x) => x.text);
  expect(openedActivity).toContain("Opened by the harness: card agents reported “mcp” problems from 2 cards");
  await expect(column(e.page, "todo").getByTestId("card-title").getByText(HARNESS_TITLE, { exact: true })).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "agent-problem-one-card-twice-not-harness", "second-card");
  evidence("agent-problem-one-card-twice-not-harness", {
    oneCardTwoReports: [],
    afterSecondCard: ["todo"],
    reportsStored: 3,
  });
});
