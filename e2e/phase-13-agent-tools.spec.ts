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
import { card, cardDetail, rpcCard, rpcMove, startToast } from "./helpers/board";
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
/** Task 4's own fixtures: `Continue` here is the ping-pong's In progress turn, so it lives apart. */
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-13-tools");
const BOARD_SERVER = "aftermath-board";
const BOARD_TOOLS = ["board_list_cards", "board_create_card", "board_move_card", "board_update_card"];
const toolName = (tool: string) => `mcp__${BOARD_SERVER}__${tool}`;
/** Spec copy (plan Global Constraints). */
const COPY_ASK_OWNER = "Ask the owner to continue";
const COPY_CREATED_BY = "Created by Claude";
const COPY_LET_AGENTS = "Let agents manage cards";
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
  // The agent's move: the owner sees the Test toast with Undo, like their own move.
  await expect(startToast(e.page, "agent-own card")).toContainText(testingToast("agent-own card"), { timeout: TURN_MS });
  await expect(startToast(e.page, "agent-own card").getByTestId("start-toast-undo")).toBeVisible();
  await waitColumn(e.page, "agent-own card", "test");
  // Its own turn was not cut: the call returned and the turn completed.
  const end = await lastTurnEnded(e, threadId);
  expect(end.type).toBe("turn-completed");
  expect(boardCalls(e, threadId)[0]).toMatchObject({ name: toolName("board_move_card"), isError: false });
  // After the window, exactly one test run (depth 1): its test-writing turn, then the suite.
  await waitColumn(e.page, "agent-own card", "done", TEST_RUN_MS);
  const runs = runRows(e, c.id);
  expect(runs.map((r) => `${r.kind}:${r.depth}`)).toEqual(["first:0", "test:1"]);
  expect(runs.find((r) => r.kind === "test")!.state).toBe("completed");

  // The owner can Undo an agent's move from its toast: the card goes back, no test runs.
  const u = await rpcCard(e.page, e.projectId, "agent-own undo");
  await rpcMove(e.page, u.id, "in_progress", 0);
  await expect(startToast(e.page, "agent-own undo")).toContainText(testingToast("agent-own undo"), { timeout: TURN_MS });
  await startToast(e.page, "agent-own undo").getByTestId("start-toast-undo").click();
  await waitColumn(e.page, "agent-own undo", "in_progress");
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  expect(runRows(e, u.id).map((r) => `${r.kind}:${r.state}`)).toEqual(["first:completed", "test:cancelled"]);
  expect((await detailOf(e, u.id)).card.column).toBe("in_progress");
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
  ]);
  for (const refused of calls.slice(1)) {
    expect(refused.output).toContain("not this card and was not created by it");
  }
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
  // in To do and pass that as `fromColumn`; the creator moves it to Done, the target's agent to
  // Review. Applied one after the other both would succeed: only the engine's compare-and-set
  // (the card must still be in To do) lets exactly one through.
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
  const won = creatorWon ? { column: "done", label: "Done" } : { column: "review", label: "Review" };
  expect(loser.output).toBe(`The card moved meanwhile: it is now in ${won.label}. Nothing was changed.`);
  const d = await detailOf(e, target.id);
  expect(d.card.column).toBe(won.column);
  expect(d.activity.filter((a) => a.text.startsWith("Moved to "))).toHaveLength(1);
  // No run started from either move (neither column runs anything).
  expect(runRows(e, target.id).map((r) => r.kind)).toEqual(["first"]);
  await screenshot(e.page, "agent-move-race", "one-winner");
  evidence("agent-move-race", {
    winner: creatorWon ? "creator's agent (→ Done)" : "target's own agent (→ Review)",
    loserError: loser.output,
    column: won.column,
    moveLines: 1,
  });
});

test("agent-depth-limit", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupTools({ e2e: true });
  await setWindowSize(e, WINDOW_WIDE);
  // The owner starts it (depth 0); the agents then ping-pong the card between Test (e2e) and
  // In progress: test 0 → in_progress 1 → test 2 → in_progress 3 → test 4 refused.
  const c = await rpcCard(e.page, e.projectId, "pingpong card");
  await rpcMove(e.page, c.id, "test", 0);
  await expect
    .poll(() => runRows(e, c.id).map((r) => `${r.kind}:${r.depth}`), { timeout: CHAIN_MS, ...POLL })
    .toEqual(["test:0", "continue:1", "test:2", "continue:3"]);
  const threadId = await threadOf(e, c.id);
  await expect
    .poll(() => boardCalls(e, threadId).filter((x) => x.isError).length, { timeout: CHAIN_MS, ...POLL })
    .toBe(1);
  const calls = boardCalls(e, threadId);
  expect(calls).toHaveLength(4);
  expect(calls.slice(0, 3).every((x) => !x.isError)).toBe(true);
  expect(calls[3]!.output).toBe(COPY_ASK_OWNER);
  // Refused: nothing more starts; the depth-3 run simply ends (completed → Review).
  await waitColumn(e.page, "pingpong card", "review", CHAIN_MS);
  await new Promise((r) => setTimeout(r, PAST_WINDOW_MS));
  expect(runRows(e, c.id).map((r) => `${r.kind}:${r.state}`)).toEqual([
    "test:cancelled",
    "continue:completed",
    "test:cancelled",
    "continue:completed",
  ]);
  await screenshot(e.page, "agent-depth-limit", "refused");
  evidence("agent-depth-limit", {
    runs: ["test:0", "continue:1", "test:2", "continue:3"],
    refusal: COPY_ASK_OWNER,
    column: "review",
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
  expect(boardCalls(e, threadId).map((c) => c.isError)).toEqual([false, false, false, false]);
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
