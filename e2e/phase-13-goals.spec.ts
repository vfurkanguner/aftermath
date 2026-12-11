// Goals 1 (owner decision 2026-12-11): goal cards and their cards, a two-level Goal → Cards
// structure. A goal holds no code: it is never moved (archive/restore only), never run and never
// dispatched; its column, progress and per-column counts are derived from its cards. Only the
// owner (the board, their own chat) makes goals and their cards; a card's own run never does.
// Goals 2 shows a goal in the goals strip (never in a column; `phase-13-goals-ui.spec.ts`); here
// everything else is driven through the RPCs and the board tools.
//
// How this can fail (written before the tests):
// - a goal lands in (or is moved into) a run column, so it gets a worktree, a run or a merge;
// - a goal's column is the stored one (Backlog) instead of its cards', or progress is wrong;
// - a card's own run makes goals or adds cards to one (no parent-owns-the-plan);
// - a goal nests under a goal, or a card nests under a goal's card (three levels);
// - a goal's card depends on another goal's card;
// - archiving a goal silently archives its open cards, or refuses forever.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, columns, counts and fixed copy only.
import { expect, test } from "@playwright/test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardSnapshot, card, cardDetail, column, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { createThread, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, TEST_RUN_MS, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const here = dirname(fileURLToPath(import.meta.url));
/** The agent card tools' fixtures (`goal-owner.json`, `goal-card.json` live there). */
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-13-tools");
const BOARD_SERVER = "aftermath-board";
const TURN_MS = 30_000;
const POLL = { intervals: [250] };

/** Fixed copy (server `kanban/goals.ts`). */
const COPY_GOAL_MOVE =
  "A goal's column follows its cards: it cannot be moved (only archived or restored). Move its cards instead. Nothing was changed.";
const COPY_GOAL_HAS_PARENT = "A goal cannot belong to another goal: goals are one level only.";
const COPY_PARENT_NOT_GOAL = "parentId must name a goal of this board: a card belongs to a goal, never to an ordinary card.";
const COPY_OWNER_ONLY =
  "Only the owner (the board or their own chat) and the goal's planning run make or edit goals and their cards. Ask the owner.";

const setupGoals = (): Promise<P13Env> => setupP13(tr, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR }));

type ToolOutcome = { name: string; output: string; isError: boolean };
/** The board tool calls of a thread, oldest first, each with its result. */
const boardCalls = (e: P13Env, threadId: string): ToolOutcome[] => {
  const events = storedEvents(e.dataDir, threadId);
  const results = new Map(events.filter((ev) => ev.type === "tool-result").map((ev) => [String(ev.body.toolCallId), ev.body] as const));
  return events
    .filter((ev) => ev.type === "tool-call" && String(ev.body.name).startsWith(`mcp__${BOARD_SERVER}__`))
    .map((ev) => {
      const r = results.get(String(ev.body.toolCallId));
      return { name: String(ev.body.name).slice(`mcp__${BOARD_SERVER}__`.length), output: String(r?.output ?? ""), isError: r?.isError === true };
    });
};

type GoalView = {
  id: string;
  title: string;
  column: string;
  kind?: string;
  parentId?: string;
  badge: string | null;
  progress?: { done: number; total: number };
  childCounts?: Record<string, number>;
};
const boardCards = async (e: P13Env): Promise<GoalView[]> => (await boardSnapshot(e.page, e.projectId)).cards as unknown as GoalView[];
const byTitle = async (e: P13Env, title: string): Promise<GoalView> => {
  const found = (await boardCards(e)).find((c) => c.title === title);
  if (found === undefined) throw new Error(`no card “${title}” on the board`);
  return found;
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("goals-owner-chat-plans-a-goal", async () => {
  test.setTimeout(TEST_RUN_MS);
  // The owner's own chat plans a goal with the board tools: the goal, two cards (B after A), the
  // goal's status, the listing; then a move of the goal, a goal under a goal and a card under a
  // goal's card, all refused with their copy.
  const e = await setupGoals();
  await setWindowSize(e, WINDOW_WIDE);
  const chat = await createThread(e.page, e.projectId, "plan a goal");
  const turn = await sendRpc(e.page, chat.id, "goal-owner please");
  await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS);
  const calls = boardCalls(e, chat.id);
  expect(calls.map((c) => [c.name, c.isError])).toEqual([
    ["board_create_card", false],
    ["board_create_card", false],
    ["board_create_card", false],
    ["board_goal_status", false],
    ["board_list_cards", false],
    ["board_move_card", true],
    ["board_create_card", true],
    ["board_create_card", true],
  ]);
  const goal = JSON.parse(calls[0]!.output).card as { id: string; kind: string; column: string };
  expect(goal.kind).toBe("goal");
  // A goal is kept in Backlog whatever happens: no run column ever sees it.
  expect(goal.column).toBe("backlog");
  const a = JSON.parse(calls[1]!.output).card as { id: string; parentId: string };
  const b = JSON.parse(calls[2]!.output).card as { id: string; parentId: string; dependsOn: string[] };
  expect(a.parentId).toBe(goal.id);
  expect(b.parentId).toBe(goal.id);
  expect(b.dependsOn).toEqual([a.id]);

  // board_goal_status: B in To do makes the goal In progress; nothing resolved yet.
  const status = JSON.parse(calls[3]!.output) as {
    goal: { id: string; column: string };
    progress: { done: number; total: number };
    childCounts: Record<string, number>;
    children: { id: string; column: string }[];
    needsYou: unknown[];
  };
  expect(status.goal).toMatchObject({ id: goal.id, column: "in_progress" });
  expect(status.progress).toEqual({ done: 0, total: 2 });
  expect(status.childCounts).toMatchObject({ backlog: 1, todo: 1, done: 0, needsYou: 0 });
  expect(status.children.map((c) => [c.id, c.column])).toEqual(
    expect.arrayContaining([
      [a.id, "backlog"],
      [b.id, "todo"],
    ]),
  );
  expect(status.needsYou).toEqual([]);

  // board_list_cards shows kind and parent, and the goal in its derived column.
  const listed = (JSON.parse(calls[4]!.output) as { cards: { id: string; column: string; kind?: string; parentId?: string; progress?: unknown }[] }).cards;
  expect(listed.find((c) => c.id === goal.id)).toMatchObject({ kind: "goal", column: "in_progress", progress: { done: 0, total: 2 } });
  expect(listed.find((c) => c.id === a.id)).toMatchObject({ parentId: goal.id, column: "backlog" });

  expect(calls[5]!.output).toBe(COPY_GOAL_MOVE);
  expect(calls[6]!.output).toBe(COPY_GOAL_HAS_PARENT);
  expect(calls[7]!.output).toBe(COPY_PARENT_NOT_GOAL);

  // Goals 2: the board shows the goal in the goals strip (in no column), its cards where they are.
  await expect(e.page.getByTestId("goal-chip").filter({ hasText: "Ship goals" })).toHaveCount(1, { timeout: UI_MS });
  // (Its cards carry its title in their goal chip: match the card title itself.)
  await expect(card(e.page, "Ship goals")).toHaveCount(0);
  await expect(column(e.page, "backlog").getByTestId("board-card").filter({ hasText: "goal child a" })).toHaveCount(1, { timeout: UI_MS });
  await expect(column(e.page, "todo").getByTestId("board-card").filter({ hasText: "goal child b" })).toHaveCount(1, { timeout: UI_MS });
  // Nothing the refused calls asked for was made.
  const titles = (await boardCards(e)).map((c) => c.title);
  expect(titles).not.toContain("goal nested");
  expect(titles).not.toContain("under a child");
  // The goal never got a run or a thread.
  expect(((await cardDetail(e.page, goal.id)) as { card: { threadId: string | null }; runs: unknown[] }).card.threadId).toBeNull();
  await screenshot(e.page, "goals-owner-chat-plans-a-goal", "board");
  evidence("goals-owner-chat-plans-a-goal", {
    results: calls.map((c) => [c.name, c.isError]),
    goalColumn: "in_progress",
    progress: status.progress,
  });
});

test("goals-card-turn-cannot-plan", async () => {
  test.setTimeout(TEST_RUN_MS);
  // A card's own run (no owner chat): making a goal and adding a card to one are both refused,
  // before anything is made.
  const e = await setupGoals();
  const parent = await rpcCard(e.page, e.projectId, "goal-card parent");
  await rpcMove(e.page, parent.id, "in_progress", 0);
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = ((await cardDetail(e.page, parent.id)) as { card: { threadId: string | null } }).card.threadId;
        return threadId !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  await waitTurnEnd(e.dataDir, threadId!, undefined, TURN_MS);
  const calls = boardCalls(e, threadId!);
  expect(calls.map((c) => [c.name, c.isError, c.output])).toEqual([
    ["board_create_card", true, COPY_OWNER_ONLY],
    ["board_create_card", true, COPY_OWNER_ONLY],
  ]);
  const titles = (await boardCards(e)).map((c) => c.title);
  expect(titles).not.toContain("card-made goal");
  expect(titles).not.toContain("card-made child");
  evidence("goals-card-turn-cannot-plan", { refusals: calls.map((c) => c.output) });
});

test("goals-derived-status-and-archive-asks", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Through the owner's RPCs: a goal and its cards; the goal's column follows them (Backlog → In
  // progress → Done); its own move is refused; two levels and the sibling rule hold; archiving it
  // with open cards asks first, then archives them with it.
  const e = await setupGoals();
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Release goal", { kind: "goal" });
  const other = await rpcCard(e.page, e.projectId, "Other goal", { kind: "goal" });
  const a = await rpcCard(e.page, e.projectId, "release a", { column: "backlog", parentId: goal.id });
  const b = await rpcCard(e.page, e.projectId, "release b", { column: "backlog", parentId: goal.id });
  const x = await rpcCard(e.page, e.projectId, "other x", { column: "backlog", parentId: other.id });

  // Every card in Backlog: the goal is in Backlog.
  expect(await byTitle(e, "Release goal")).toMatchObject({ kind: "goal", column: "backlog", progress: { done: 0, total: 2 } });
  expect(await byTitle(e, "release a")).toMatchObject({ parentId: goal.id });

  // Two levels: a goal under a goal, a card under a goal's card.
  const nested = await rpcDetailed(e.page, "CreateCard", { projectId: e.projectId, column: "backlog", title: "nested", kind: "goal", parentId: goal.id });
  expect(nested.ok).toBe(false);
  expect(!nested.ok && nested.error?.reason).toBe("goal-level");
  const deep = await rpcDetailed(e.page, "CreateCard", { projectId: e.projectId, column: "backlog", title: "deep", parentId: a.id });
  expect(!deep.ok && deep.error?.reason).toBe("goal-level");
  // Siblings: a card of another goal is refused; a sibling is fine.
  const cross = await rawRpc(e.page, "UpdateCard", { cardId: b.id, dependsOn: [x.id] });
  expect(cross.ok ? "ok" : cross.tag).toBe("DependencyInvalid");
  expect((await rawRpc(e.page, "UpdateCard", { cardId: b.id, dependsOn: [a.id] })).ok).toBe(true);

  // A goal's own move is refused; it stays where its cards put it.
  const moved = await rpcDetailed(e.page, "MoveCard", { cardId: goal.id, toColumn: "in_progress", toIndex: 0 });
  expect(!moved.ok && moved.error?.reason).toBe("goal");

  // A card to To do: the goal is In progress, on the board too.
  await rpcMove(e.page, a.id, "todo", 0);
  await expect.poll(async () => (await byTitle(e, "Release goal")).column, { timeout: UI_MS, ...POLL }).toBe("in_progress");
  await expect(e.page.getByTestId("goal-chip").filter({ hasText: "Release goal" })).toHaveCount(1, { timeout: UI_MS });
  await expect(e.page.getByTestId("goal-chip").filter({ hasText: "Other goal" })).toHaveCount(1, { timeout: UI_MS });
  await screenshot(e.page, "goals-derived-status-and-archive-asks", "in-progress");

  // Archiving the goal with open cards asks first: nothing changes.
  const asked = await rpcDetailed(e.page, "SetCardArchived", { cardId: goal.id, archived: true });
  expect(!asked.ok && asked.error?.reason).toBe("goal-open-children");
  expect((await byTitle(e, "release a")).column).toBe("todo");
  expect((await byTitle(e, "Release goal")).badge).not.toBe("cancelled");

  // Confirmed: the goal and its open cards are archived, the cards back in Backlog.
  expect((await rawRpc(e.page, "SetCardArchived", { cardId: goal.id, archived: true, withChildren: true })).ok).toBe(true);
  await expect
    .poll(async () => (await boardCards(e)).filter((c) => c.parentId === goal.id || c.id === goal.id).map((c) => [c.title, c.column, c.badge]), {
      timeout: UI_MS,
      ...POLL,
    })
    .toEqual(
      expect.arrayContaining([
        ["Release goal", "backlog", "cancelled"],
        ["release a", "backlog", "cancelled"],
        ["release b", "backlog", "cancelled"],
      ]),
    );

  // The other goal: its only card Done → the goal is Done, 1/1.
  await rpcMove(e.page, x.id, "done", 0);
  await expect.poll(async () => (await byTitle(e, "Other goal")).column, { timeout: UI_MS, ...POLL }).toBe("done");
  expect((await byTitle(e, "Other goal")).progress).toEqual({ done: 1, total: 1 });
  // Goals 2: a done goal folds into the strip's "Done goals (N)".
  await expect(e.page.getByTestId("goals-done-toggle")).toHaveAttribute("data-count", "1", { timeout: UI_MS });
  await screenshot(e.page, "goals-derived-status-and-archive-asks", "done");
  evidence("goals-derived-status-and-archive-asks", {
    refusals: ["goal-level", "goal-level", "DependencyInvalid", "goal", "goal-open-children"],
    archivedWithGoal: 2,
    otherGoal: "done 1/1",
  });
});
