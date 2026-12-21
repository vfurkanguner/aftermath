import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumn, CardInvalid, DEFAULT_MODEL_ID, DependencyInvalid } from "@aftermath/contracts";
import { Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as ThreadMoves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { BoardService, boardServiceLayer } from "./board-service.js";
import { checkDependsOn } from "./dependencies.js";
import { autoPullable, startStillAllowed, todoWaitingFor } from "./dispatcher.js";
import { archiveGoalCardsWrite, KanbanEngine } from "./engine.js";
import {
  GOAL_HAS_PARENT,
  goalMoveRefused,
  goalStatusOf,
  mayManageGoal,
  openChildrenOf,
  PARENT_NOT_GOAL,
  placementRefusal,
  shownColumnOf,
} from "./goals.js";
import { ownerChatMove } from "./pipeline.js";

/*
 * Goals 1 (owner decision 2026-12-11): goal cards and their cards. Two levels only, a goal's
 * column derived from its cards, a goal never dispatched, the sibling dependency rule, who may
 * make a goal's cards, the cap, and archiving a goal asking before it archives its open cards.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const kid = (column: BoardColumn, attention: string | null = null) => ({ column, attention });
const ARCHIVED = kid("backlog", "cancelled");

describe("derived status: a goal's column follows its cards", () => {
  test("no cards, or every card in Backlog (archived included): Backlog", () => {
    expect(goalStatusOf([]).column).toBe("backlog");
    expect(goalStatusOf([kid("backlog")]).column).toBe("backlog");
    expect(goalStatusOf([kid("backlog"), kid("backlog")]).column).toBe("backlog");
    expect(goalStatusOf([kid("backlog"), ARCHIVED]).column).toBe("backlog");
    // Every card archived and none Done: nothing was delivered, the goal is back in Backlog.
    expect(goalStatusOf([ARCHIVED, ARCHIVED]).column).toBe("backlog");
  });

  test("any card in To do … Merge: In progress", () => {
    for (const column of ["todo", "in_progress", "review", "test", "merge"] as const) {
      expect(goalStatusOf([kid("backlog"), kid(column)]).column).toBe("in_progress");
      expect(goalStatusOf([kid("done"), kid(column)]).column).toBe("in_progress");
      expect(goalStatusOf([ARCHIVED, kid(column)]).column).toBe("in_progress");
      expect(goalStatusOf([kid(column)]).column).toBe("in_progress");
    }
    // A card that needs the owner still counts where it is.
    expect(goalStatusOf([kid("review", "rounds-exhausted"), kid("done")]).column).toBe("in_progress");
  });

  test("some Done and some still in Backlog: In progress (not all in Backlog, not all Done)", () => {
    expect(goalStatusOf([kid("done"), kid("backlog")]).column).toBe("in_progress");
  });

  test("every card Done, or Done and archived: Done", () => {
    expect(goalStatusOf([kid("done")]).column).toBe("done");
    expect(goalStatusOf([kid("done"), kid("done")]).column).toBe("done");
    expect(goalStatusOf([kid("done"), ARCHIVED]).column).toBe("done");
  });

  test("progress counts resolved cards (Done or archived) of all; counts per column; needs-you", () => {
    const children = [kid("done"), ARCHIVED, kid("backlog"), kid("review", "tests-failed"), kid("todo")];
    const status = goalStatusOf(children, (c) => c.attention === "tests-failed");
    // AFT-564 / AFT-570: `merged` counts archived children like `done` so `merged > done` stays accurate.
    expect(status.progress).toEqual({ done: 2, total: 5, merged: 2 });
    expect(status.childCounts).toEqual({
      backlog: 1,
      todo: 1,
      in_progress: 0,
      review: 1,
      test: 0,
      merge: 0,
      done: 1,
      archived: 1,
      needsYou: 1,
    });
    expect(goalStatusOf([]).progress).toEqual({ done: 0, total: 0, merged: 0 });
  });

  // AFT-564: a goal whose cards all merged but still sit in Merge read "0/3" (nothing closed).
  test("progress counts merged cards apart: merged in Merge counts as merged, not as closed", () => {
    const inMerge = (mergeState: string | null) => ({ column: "merge" as const, attention: null, mergeState });
    const status = goalStatusOf([inMerge("merged"), inMerge("merged"), inMerge("merged")]);
    expect(status.progress).toEqual({ done: 0, total: 3, merged: 3 });
    expect(status.column).toBe("in_progress");
    // Queued or conflicting in Merge: not merged.
    expect(goalStatusOf([inMerge("queued"), inMerge("conflict"), { column: "done" as const, attention: null }]).progress).toEqual({
      done: 1,
      total: 3,
      merged: 1,
    });
    // AFT-570: archived children do not hide merged-in-Merge cards (`merged` stays > `done`).
    expect(goalStatusOf([ARCHIVED, ARCHIVED, inMerge("merged")]).progress).toEqual({
      done: 2,
      total: 3,
      merged: 3,
    });
  });

  test("the column shown for a goal is derived; an archived goal stays archived in Backlog", () => {
    const goal = { id: "g", title: "G", column: "backlog" as const, attention: null, kind: "goal" as const, parentId: null };
    const child = { id: "c", title: "C", column: "review" as const, attention: null, kind: null, parentId: "g" };
    expect(shownColumnOf(goal, [goal, child])).toBe("in_progress");
    expect(shownColumnOf(child, [goal, child])).toBe("review");
    const archivedGoal = { ...goal, attention: "cancelled" };
    expect(shownColumnOf(archivedGoal, [archivedGoal, child])).toBe("backlog");
  });
});

describe("two levels only, and the cap", () => {
  const goal = { kind: "goal" as const, parentId: null };
  test("a goal has no parent; a child's parent is a goal; a child is no goal", () => {
    expect(placementRefusal({ kind: null, parent: null, childCount: 0, max: 7 })).toBeNull();
    expect(placementRefusal({ kind: "goal", parent: null, childCount: 0, max: 7 })).toBeNull();
    expect(placementRefusal({ kind: null, parent: goal, childCount: 0, max: 7 })).toBeNull();
    // A goal under a goal.
    expect(placementRefusal({ kind: "goal", parent: goal, childCount: 0, max: 7 })).toEqual({ reason: "goal-level", text: GOAL_HAS_PARENT });
    // A child under an ordinary card, or under another goal's child (three levels).
    expect(placementRefusal({ kind: null, parent: { kind: null, parentId: null }, childCount: 0, max: 7 })).toEqual({
      reason: "goal-level",
      text: PARENT_NOT_GOAL,
    });
    expect(placementRefusal({ kind: null, parent: { kind: null, parentId: "g" }, childCount: 0, max: 7 })?.reason).toBe("goal-level");
  });

  test("past the cap a new child is refused, with a clear text", () => {
    expect(placementRefusal({ kind: null, parent: goal, childCount: 6, max: 7 })).toBeNull();
    const refusal = placementRefusal({ kind: null, parent: goal, childCount: 7, max: 7 });
    expect(refusal?.reason).toBe("goal-full");
    expect(refusal?.text).toContain("already has 7 cards");
  });
});

describe("a goal is never moved, run or dispatched", () => {
  test("a goal's move to another column is refused; ordinary cards are not", () => {
    for (const column of ["todo", "in_progress", "review", "test", "merge", "done"] as const) {
      expect(goalMoveRefused({ kind: "goal", column: "backlog" }, column)).toBe(true);
      expect(goalMoveRefused({ kind: null, column: "backlog" }, column)).toBe(false);
    }
    expect(goalMoveRefused({ kind: "goal", column: "backlog" }, "backlog")).toBe(false);
  });

  test("the dispatcher never pulls a goal, even one found in To do", () => {
    expect(autoPullable({ column: "todo", kind: "goal" })).toBe(false);
    expect(autoPullable({ column: "todo", kind: null })).toBe(true);
    expect(
      startStillAllowed({
        card: { id: "g", projectId: "p", column: "todo", attention: null, dependsOn: [], kind: "goal" },
        projectId: "p",
        pickedDependsOn: [],
        held: false,
        hasLiveRun: false,
        slotFree: true,
        autoPull: true,
        satisfied: () => true,
      }),
    ).toBe(false);
    expect(todoWaitingFor({ column: "backlog", kind: "goal" }, true, () => null)).toBeNull();
  });
});

describe("siblings: a goal's card depends only on its goal's cards or on cards with no goal", () => {
  const cards = [
    { id: "g1", title: "Goal one", dependsOn: [], kind: "goal" as const, parentId: null },
    { id: "g2", title: "Goal two", dependsOn: [], kind: "goal" as const, parentId: null },
    { id: "a", title: "A", dependsOn: [], kind: null, parentId: "g1" },
    { id: "b", title: "B", dependsOn: [], kind: null, parentId: "g1" },
    { id: "x", title: "X", dependsOn: [], kind: null, parentId: "g2" },
    { id: "free", title: "Free", dependsOn: [], kind: null, parentId: null },
  ];
  test("a sibling, or a card with no goal: allowed", () => {
    expect(checkDependsOn({ cardId: "b", ids: ["a"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "b", ids: ["a", "free"], cards })).toBeNull();
    // A new card (not on the board yet) names its goal.
    expect(checkDependsOn({ cardId: null, ids: ["a"], cards, self: { kind: null, parentId: "g1" } })).toBeNull();
  });
  test("a card of another goal: refused, naming it", () => {
    expect(checkDependsOn({ cardId: "b", ids: ["x"], cards })).toContain("“X” belongs to another goal");
    expect(checkDependsOn({ cardId: null, ids: ["x"], cards, self: { kind: null, parentId: "g1" } })).toContain("another goal");
  });
  test("AFT-606: any card may depend on a goal other than its own; a goal on other goals only", () => {
    expect(checkDependsOn({ cardId: "free", ids: ["g1"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "x", ids: ["g1"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "a", ids: ["g1"], cards })).toContain("its own goal");
    expect(checkDependsOn({ cardId: null, ids: ["g1"], cards, self: { kind: null, parentId: "g1" } })).toContain("its own goal");
    // A phase 2 goal waits on phase 1.
    expect(checkDependsOn({ cardId: "g2", ids: ["g1"], cards })).toBeNull();
    expect(checkDependsOn({ cardId: "g1", ids: ["free"], cards })).toContain("waits only on other goals");
    expect(checkDependsOn({ cardId: "g1", ids: [], cards })).toBeNull();
  });
  test("AFT-606: loops through goals are refused", () => {
    const phased = [
      { id: "g1", title: "Phase 1", dependsOn: [], kind: "goal" as const, parentId: null },
      { id: "g2", title: "Phase 2", dependsOn: ["g1"], kind: "goal" as const, parentId: null },
      { id: "a", title: "A", dependsOn: [], kind: null, parentId: "g1" },
      { id: "x", title: "X", dependsOn: [], kind: null, parentId: "g2" },
      { id: "free", title: "Free", dependsOn: ["x"], kind: null, parentId: null },
    ];
    // A (phase 1) waiting on Free, which waits on X (phase 2, which waits on phase 1): a loop.
    expect(checkDependsOn({ cardId: "a", ids: ["free"], cards: phased })).toContain("loop");
    // Phase 1 waiting on phase 2: a loop.
    expect(checkDependsOn({ cardId: "g1", ids: ["g2"], cards: phased })).toContain("loop");
    // A goal's new list closing a loop that runs through its card, not through the goal itself:
    // X (phase 2) would wait on phase 1, whose A waits on Free, which waits on X.
    const unphased = [
      { id: "g1", title: "Phase 1", dependsOn: [], kind: "goal" as const, parentId: null },
      { id: "g2", title: "Phase 2", dependsOn: [], kind: "goal" as const, parentId: null },
      { id: "a", title: "A", dependsOn: ["free"], kind: null, parentId: "g1" },
      { id: "x", title: "X", dependsOn: [], kind: null, parentId: "g2" },
      { id: "free", title: "Free", dependsOn: ["x"], kind: null, parentId: null },
    ];
    expect(checkDependsOn({ cardId: "g2", ids: ["g1"], cards: unphased })).toContain("loop");
    expect(checkDependsOn({ cardId: "free", ids: ["g2"], cards: phased })).toBeNull();
  });
  test("a card with no goal may still depend on a goal's card (unchanged rules)", () => {
    expect(checkDependsOn({ cardId: "free", ids: ["a"], cards })).toBeNull();
  });
});

describe("who may make or edit a goal's cards", () => {
  const OWNER_CHAT = { origin: "owner", caller: "local", cardTurn: false, cardRun: false } as const;
  test("the owner's own chat: any goal, and a new goal", () => {
    const ownerChat = ownerChatMove(OWNER_CHAT);
    expect(mayManageGoal({ ownerChat, callerCardId: null, goalId: "g" })).toBe(true);
    expect(mayManageGoal({ ownerChat, callerCardId: null, goalId: null })).toBe(true);
  });
  test("the goal's planning run (the goal's own turn): its own goal only", () => {
    const ownerChat = ownerChatMove({ ...OWNER_CHAT, origin: "board", cardTurn: true, cardRun: true });
    expect(mayManageGoal({ ownerChat, callerCardId: "g", goalId: "g" })).toBe(true);
    expect(mayManageGoal({ ownerChat, callerCardId: "g", goalId: "other" })).toBe(false);
    expect(mayManageGoal({ ownerChat, callerCardId: "g", goalId: null })).toBe(false);
  });
  test("a card turn: never, its own goal's included", () => {
    for (const turn of [
      { ...OWNER_CHAT, cardTurn: true },
      { ...OWNER_CHAT, origin: "board", cardTurn: true, cardRun: true },
    ] as const) {
      const ownerChat = ownerChatMove(turn);
      expect(mayManageGoal({ ownerChat, callerCardId: "child", goalId: "g" })).toBe(false);
      expect(mayManageGoal({ ownerChat, callerCardId: "child", goalId: null })).toBe(false);
    }
    // A scheduled run or a grantee's chat is no owner chat either.
    expect(mayManageGoal({ ownerChat: ownerChatMove({ ...OWNER_CHAT, origin: "board" }), callerCardId: null, goalId: "g" })).toBe(false);
    expect(
      mayManageGoal({ ownerChat: ownerChatMove({ ...OWNER_CHAT, caller: "remote-non-owner" }), callerCardId: null, goalId: "g" }),
    ).toBe(false);
  });
});

/* The board service and the archive write against a real database. */

const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      return () => Effect.void;
    },
  }) as T;

const engineStub = stub<KanbanEngine["Service"]>({
  withProject: (_: string, effect: Effect.Effect<unknown>) => effect,
  liveRunOf: () => undefined,
  waitingForOf: () => undefined,
  todoWaitingOf: () => null,
  retryAtOf: () => null,
  mainRedSlotOf: () => null,
  missingOf: () => undefined,
  unsavedEndOf: () => undefined,
  gitOf: () => undefined,
  mergeHooks: () => null,
  autoPullOf: () => Effect.succeed(false),
  agentSettings: () => ({ autoRounds: 3, agentRunDepth: 3, agentsManageCards: true }),
  maxRunning: () => 3,
  usedSlots: () => 0,
  testRunsRunning: () => 0,
  wholeSuiteRunning: () => 0,
});

const withBoard = <A>(body: (board: BoardService["Service"], projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "goals-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  const deps = Layer.mergeAll(
    Layer.succeed(KanbanEngine, engineStub),
    Layer.succeed(ChatService, stub<ChatService["Service"]>()),
    Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
    Layer.succeed(
      AgentRegistry,
      stub<AgentRegistry["Service"]>({
        list: () => [{ id: "claude" }],
        get: () => ({ info: { label: "Claude", models: [{ id: DEFAULT_MODEL_ID }] } }),
      }),
    ),
    Layer.succeed(AccountService, stub<AccountService["Service"]>({ defaultFor: () => Effect.succeed({ id: "claude-default" }) })),
    Layer.succeed(TerminalService, stub<TerminalService["Service"]>()),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const board = yield* Effect.gen(function* () {
        return yield* BoardService;
      }).pipe(Effect.provide(boardServiceLayer().pipe(Layer.provide(deps))));
      return yield* body(board, project.id);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const failureOf = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.flip(effect).pipe(Effect.map((e) => e as unknown));

describe("BoardService: goals and their cards", () => {
  test("the migration follows 0054 and adds cards.parent_id", () => {
    const keys = Object.keys(migrations);
    expect(keys[keys.indexOf("0054_auth_methods") + 1]).toBe("0055_goal_cards");
  });

  test("a goal is kept in Backlog whatever column was asked; its card points at it", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const goal = yield* board.create({ projectId, column: "todo", title: "Ship goals", kind: "goal" });
        expect(goal.kind).toBe("goal");
        expect(goal.column).toBe("backlog");
        expect(goal.progress).toEqual({ done: 0, total: 0, merged: 0 });
        const child = yield* board.create({ projectId, column: "todo", title: "Model", parentId: goal.id });
        expect(child.parentId).toBe(goal.id);
        expect(child.kind).toBeUndefined();
        const row = Option.getOrThrow(yield* Cards.get(goal.id));
        expect(row.column).toBe("backlog");
      }),
    );
  });

  test("two levels: a goal under a goal, a card under an ordinary card or a child: refused", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const goal = yield* board.create({ projectId, column: "backlog", title: "G", kind: "goal" });
        const plain = yield* board.create({ projectId, column: "backlog", title: "Plain" });
        const child = yield* board.create({ projectId, column: "backlog", title: "C", parentId: goal.id });
        const level = (p: Parameters<typeof board.create>[0]) =>
          failureOf(board.create(p)).pipe(Effect.map((e) => (e instanceof CardInvalid ? e.reason : e)));
        expect(yield* level({ projectId, column: "backlog", title: "G2", kind: "goal", parentId: goal.id })).toBe("goal-level");
        expect(yield* level({ projectId, column: "backlog", title: "X", parentId: plain.id })).toBe("goal-level");
        expect(yield* level({ projectId, column: "backlog", title: "X", parentId: child.id })).toBe("goal-level");
        expect(yield* level({ projectId, column: "backlog", title: "X", parentId: "no-such-card" })).toBe("goal-level");
        expect((yield* Cards.listByProject(projectId)).length).toBe(3);
      }),
    );
  });

  test("the cap (board.goalChildrenMax, default 7) refuses the next card", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const goal = yield* board.create({ projectId, column: "backlog", title: "G", kind: "goal" });
        for (let i = 0; i < 7; i++) yield* board.create({ projectId, column: "backlog", title: `C${i}`, parentId: goal.id });
        const full = yield* failureOf(board.create({ projectId, column: "backlog", title: "C7", parentId: goal.id }));
        expect(full).toBeInstanceOf(CardInvalid);
        expect((full as CardInvalid).reason).toBe("goal-full");
        // A lower setting applies to the next card.
        const other = yield* board.create({ projectId, column: "backlog", title: "G2", kind: "goal" });
        yield* Settings.set("board.goalChildrenMax", "1");
        yield* board.create({ projectId, column: "backlog", title: "D0", parentId: other.id });
        const second = yield* failureOf(board.create({ projectId, column: "backlog", title: "D1", parentId: other.id }));
        expect((second as CardInvalid).reason).toBe("goal-full");
      }),
    );
  });

  test("the goal's follow-up child (the harness's) takes no place under the cap", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        yield* Settings.set("board.goalChildrenMax", "1");
        const goal = yield* board.create({ projectId, column: "backlog", title: "G", kind: "goal" });
        yield* Cards.insert({ id: "fu", projectId, column: "todo", rank: "a0", title: "Follow-ups: G", description: "", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default", kind: "follow-up", parentId: goal.id });
        expect(yield* Cards.childCount(goal.id)).toBe(0);
        yield* board.create({ projectId, column: "backlog", title: "D0", parentId: goal.id });
        const second = yield* failureOf(board.create({ projectId, column: "backlog", title: "D1", parentId: goal.id }));
        expect((second as CardInvalid).reason).toBe("goal-full");
      }),
    );
  });

  test("the sibling rule holds on create and on edit", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const g1 = yield* board.create({ projectId, column: "backlog", title: "G1", kind: "goal" });
        const g2 = yield* board.create({ projectId, column: "backlog", title: "G2", kind: "goal" });
        const a = yield* board.create({ projectId, column: "backlog", title: "A", parentId: g1.id });
        const x = yield* board.create({ projectId, column: "backlog", title: "X", parentId: g2.id });
        const b = yield* board.create({ projectId, column: "todo", title: "B", parentId: g1.id, dependsOn: [a.id] });
        expect(b.dependsOn).toEqual([a.id]);
        const made = yield* failureOf(board.create({ projectId, column: "backlog", title: "C", parentId: g1.id, dependsOn: [x.id] }));
        expect(made).toBeInstanceOf(DependencyInvalid);
        const edited = yield* failureOf(board.setDependsOn(b.id, [x.id]));
        expect(edited).toBeInstanceOf(DependencyInvalid);
        // AFT-606: another goal as a whole may be depended on; the card's own goal may not.
        const onGoal = yield* board.update({ cardId: a.id, dependsOn: [g2.id] });
        expect(onGoal.card.dependsOn).toEqual([g2.id]);
        const onOwnGoal = yield* failureOf(board.update({ cardId: b.id, dependsOn: [g1.id] }));
        expect(onOwnGoal).toBeInstanceOf(DependencyInvalid);
        // A phase 2 goal waits on phase 1; a loop through the goals' cards is refused.
        const phase2 = yield* board.create({ projectId, column: "backlog", title: "Phase 2", kind: "goal" });
        yield* board.setDependsOn(phase2.id, [g1.id]);
        const loop = yield* failureOf(board.setDependsOn(g2.id, [phase2.id]));
        expect(loop).toBeInstanceOf(DependencyInvalid);
      }),
    );
  });

  test("the board shows a goal in its derived column, with progress and counts", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const goal = yield* board.create({ projectId, column: "backlog", title: "G", kind: "goal" });
        const a = yield* board.create({ projectId, column: "backlog", title: "A", parentId: goal.id });
        const b = yield* board.create({ projectId, column: "backlog", title: "B", parentId: goal.id });
        const shown = () => board.snapshot(projectId).pipe(Effect.map((s) => s.cards.find((c) => c.id === goal.id)!));
        expect((yield* shown()).column).toBe("backlog");
        yield* Cards.move(a.id, "review", "a0");
        const working = yield* shown();
        expect(working.column).toBe("in_progress");
        expect(working.childCounts).toMatchObject({ backlog: 1, review: 1, done: 0 });
        // The board is still in column order with the goal in its shown column.
        const snapshot = yield* board.snapshot(projectId);
        const order = snapshot.cards.map((c) => c.column);
        expect([...order].sort((l, r) => COLUMN_ORDER.indexOf(l) - COLUMN_ORDER.indexOf(r))).toEqual(order);
        yield* Cards.move(a.id, "done", "a0");
        yield* Cards.setAttention(b.id, "cancelled", "archived");
        const done = yield* shown();
        expect(done.column).toBe("done");
        expect(done.progress).toEqual({ done: 2, total: 2, merged: 2 });
        // The single-card view agrees with the board.
        expect((yield* board.cardView(goal.id)).column).toBe("done");
      }),
    );
  });

  test("a deleted goal leaves its cards as ordinary cards", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const goal = yield* board.create({ projectId, column: "backlog", title: "G", kind: "goal" });
        const a = yield* board.create({ projectId, column: "backlog", title: "A", parentId: goal.id });
        yield* board.remove(goal.id);
        expect(Option.getOrThrow(yield* Cards.get(a.id)).parentId).toBeNull();
      }),
    );
  });
});

const COLUMN_ORDER: ReadonlyArray<BoardColumn> = ["backlog", "todo", "in_progress", "review", "test", "merge", "done"];

describe("archiving a goal asks before it archives its open cards", () => {
  const seed = (projectId: string) =>
    Effect.gen(function* () {
      const insert = (id: string, column: BoardColumn, extra: { kind?: "goal"; parentId?: string } = {}) =>
        Cards.insert({
          id,
          projectId,
          column,
          rank: `a${id}`,
          title: id.toUpperCase(),
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          ...extra,
        });
      yield* insert("g", "backlog", { kind: "goal" });
      yield* insert("open1", "backlog", { parentId: "g" });
      yield* insert("open2", "in_progress", { parentId: "g" });
      yield* insert("shipped", "done", { parentId: "g" });
    });
  const run = <A>(body: (projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
    const dir = mkdtempSync(join(tmpdir(), "goal-archive-"));
    dirs.push(dir);
    return Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
        yield* seed(project.id);
        return yield* body(project.id);
      }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
    );
  };
  const write = (projectId: string, withChildren: boolean, busy: (id: string) => boolean = () => false) =>
    archiveGoalCardsWrite({ projectId, goalId: "g", withChildren, busy, beforeArchive: () => Effect.void });

  test("unconfirmed: it asks, naming the open cards, and writes nothing", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const outcome = yield* write(projectId, false);
        expect(outcome).toEqual({ kind: "ask", titles: ["OPEN1", "OPEN2"] });
        expect(Option.getOrThrow(yield* Cards.get("open2")).column).toBe("in_progress");
        expect(Option.getOrThrow(yield* Cards.get("open1")).attention).toBeNull();
      }),
    );
  });

  test("confirmed: the open cards go to Backlog archived; Done ones stay", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const outcome = yield* write(projectId, true);
        expect(outcome).toEqual({ kind: "archived", archived: ["open1", "open2"] });
        for (const id of ["open1", "open2"]) {
          const row = Option.getOrThrow(yield* Cards.get(id));
          expect([row.column, row.attention]).toEqual(["backlog", "cancelled"]);
        }
        expect(Option.getOrThrow(yield* Cards.get("shipped")).column).toBe("done");
        expect(openChildrenOf(yield* Cards.listByProject(projectId), "g")).toEqual([]);
      }),
    );
  });

  test("a card with a live run: nothing is archived", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        expect(yield* write(projectId, true, (id) => id === "open2")).toEqual({ kind: "busy" });
        expect(Option.getOrThrow(yield* Cards.get("open1")).attention).toBeNull();
      }),
    );
  });

  test("a card whose chat a thread move holds: nothing is archived", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        yield* Threads.insert({ id: "t-2", projectId, title: "c", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
        yield* Cards.setThread("open2", "t-2");
        yield* ThreadMoves.setThreadMove("t-2", "moving", { name: "B", hostId: "host-B" });
        expect(yield* write(projectId, true)).toEqual({ kind: "busy" });
        expect(Option.getOrThrow(yield* Cards.get("open2")).column).toBe("in_progress");
        expect(Option.getOrThrow(yield* Cards.get("open1")).attention).toBeNull();
      }),
    );
  });

  test("a goal whose cards are all Done or archived archives without asking", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        yield* write(projectId, true);
        expect(yield* write(projectId, false)).toEqual({ kind: "archived", archived: [] });
      }),
    );
  });
});
