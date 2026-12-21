import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_RULE_CHAIN_DEPTH_MAX,
  type Board,
  type BoardCard,
  type BoardColumn,
  type BoardColumnDef,
  type BoardRule,
  type CardType,
  defaultBoardColumns,
} from "@aftermath/contracts";
import { Effect, Exit, PubSub, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Cards from "../db/cards.js";
import * as CardRuns from "../db/card-runs.js";
import { endedRunsSince } from "../db/card-runs.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import {
  boardRulesKey,
  ChainGuard,
  CHAIN_TTL_MS,
  conditionsHold,
  type EndedRun,
  planFirings,
  readAllBoardRules,
  readBoardRules,
  RULE_RATE_MAX,
  RULE_RATE_WINDOW_MS,
  type RuleCard,
  ruleCardsOf,
  type RuleEvent,
  RulesTracker,
  runEventOf,
  triggerMatches,
  writeBoardRules,
} from "./rules.js";
import { type RuleActions, watchBoardRules } from "./rules-watch.js";

/* UI v3 P7f: the board's automation rules (store, events, matching, loop guard, durations). */

const rule = (id: string, over: Partial<BoardRule> = {}): BoardRule => ({
  id,
  name: `Rule ${id}`,
  enabled: true,
  trigger: { kind: "enters-column", columnId: "todo" },
  actions: [{ kind: "notify", to: "me" }],
  ...over,
});

const rc = (id: string, over: Partial<RuleCard> = {}): RuleCard => ({
  id,
  title: `Card ${id}`,
  stage: "todo",
  columnId: "todo",
  type: null,
  priority: "medium",
  risk: null,
  needs: null,
  merged: false,
  archived: false,
  ...over,
});

const cardsMap = (...cards: RuleCard[]) => new Map(cards.map((c) => [c.id, c]));

describe("matching", () => {
  test("column triggers match their column only", () => {
    const r = rule("r", { trigger: { kind: "enters-column", columnId: "review" } });
    expect(triggerMatches(r, { kind: "enters-column", cardId: "a", columnId: "review" })).toBe(true);
    expect(triggerMatches(r, { kind: "enters-column", cardId: "a", columnId: "todo" })).toBe(false);
    expect(triggerMatches(r, { kind: "leaves-column", cardId: "a", columnId: "review" })).toBe(false);
  });

  test("review, tests and label triggers match their values", () => {
    const changes = rule("r", { trigger: { kind: "review-result", verdict: "changes" } });
    expect(triggerMatches(changes, { kind: "review-result", cardId: "a", verdict: "changes" })).toBe(true);
    expect(triggerMatches(changes, { kind: "review-result", cardId: "a", verdict: "approve" })).toBe(false);
    const anyTest = rule("r", { trigger: { kind: "tests" } });
    expect(triggerMatches(anyTest, { kind: "tests", cardId: "a", result: "fail" })).toBe(true);
    const failed = rule("r", { trigger: { kind: "tests", result: "fail" } });
    expect(triggerMatches(failed, { kind: "tests", cardId: "a", result: "pass" })).toBe(false);
    const bug = rule("r", { trigger: { kind: "label-added", label: "bug" } });
    expect(triggerMatches(bug, { kind: "label-added", cardId: "a", label: "bug" })).toBe(true);
    expect(triggerMatches(bug, { kind: "label-added", cardId: "a", label: "chore" })).toBe(false);
  });

  test("needs-you and schedule events are for their own rule", () => {
    const r = rule("r", { trigger: { kind: "needs-you", minutes: 60 } });
    expect(triggerMatches(r, { kind: "needs-you", cardId: "a", ruleId: "r" })).toBe(true);
    expect(triggerMatches(r, { kind: "needs-you", cardId: "a", ruleId: "other" })).toBe(false);
  });

  test("conditions: every one must hold; none hold without a card", () => {
    const card = rc("a", { type: "bug", priority: "high", risk: "strict", columnId: "review" });
    expect(conditionsHold(undefined, card)).toBe(true);
    expect(conditionsHold([{ kind: "label", label: "bug" }, { kind: "risk", level: "strict" }], card)).toBe(true);
    expect(conditionsHold([{ kind: "label", label: "bug" }, { kind: "priority", priority: "low" }], card)).toBe(false);
    expect(conditionsHold([{ kind: "column", columnId: "review" }], card)).toBe(true);
    expect(conditionsHold([{ kind: "lines-changed", over: 20 }], card)).toBe(false);
    expect(conditionsHold([{ kind: "label", label: "bug" }], undefined)).toBe(false);
  });

  test("planFirings: disabled rules and archived cards never fire", () => {
    const events: RuleEvent[] = [{ kind: "enters-column", cardId: "a", columnId: "todo" }, { kind: "enters-column", cardId: "b", columnId: "todo" }];
    const plan = planFirings({
      rules: [rule("on"), rule("off", { enabled: false })],
      events,
      cards: cardsMap(rc("a"), rc("b", { archived: true })),
      guard: new ChainGuard(),
      nowMs: 0,
    });
    expect(plan.firings.map((f) => `${f.rule.id}:${f.cardId}`)).toEqual(["on:a"]);
  });

  test("a scheduled rule acts on the cards its conditions pick, or once with none", () => {
    const cards = cardsMap(rc("a", { type: "bug" }), rc("b"), rc("c", { type: "bug", archived: true }));
    const picked = planFirings({
      rules: [rule("s", { trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }, conditions: [{ kind: "label", label: "bug" }] })],
      events: [{ kind: "schedule", ruleId: "s" }],
      cards,
      guard: new ChainGuard(),
      nowMs: 0,
    });
    expect(picked.firings.map((f) => f.cardId)).toEqual(["a"]);
    const once = planFirings({
      rules: [rule("s", { trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" } })],
      events: [{ kind: "schedule", ruleId: "s" }],
      cards,
      guard: new ChainGuard(),
      nowMs: 0,
    });
    expect(once.firings.map((f) => f.cardId)).toEqual([null]);
  });
});

describe("events", () => {
  test("the first look is silent; then moves, types, merges and new cards are events", () => {
    const t = new RulesTracker();
    expect(t.observe("p", [rc("a"), rc("b")], 0)).toEqual([]);
    const events = t.observe("p", [rc("a", { columnId: "in_progress", stage: "in_progress" }), rc("b", { type: "bug", merged: true }), rc("c")], 1);
    expect(events).toEqual([
      { kind: "leaves-column", cardId: "a", columnId: "todo" },
      { kind: "enters-column", cardId: "a", columnId: "in_progress" },
      { kind: "label-added", cardId: "b", label: "bug" },
      { kind: "merged", cardId: "b" },
      { kind: "enters-column", cardId: "c", columnId: "todo" },
    ]);
    // Nothing changed: nothing again.
    expect(t.observe("p", [rc("a", { columnId: "in_progress", stage: "in_progress" }), rc("b", { type: "bug", merged: true }), rc("c")], 2)).toEqual([]);
  });

  test("a board's cards resolve to their board column", () => {
    const columns: BoardColumnDef[] = [...defaultBoardColumns()];
    columns.splice(4, 0, { id: "security", name: "Security", countsAs: "review" });
    const board = {
      projectId: "p",
      autoRounds: 3,
      cards: [{ id: "a", column: "review", columnId: "security", title: "x", badge: null, type: "bug" } as unknown as BoardCard],
    } as unknown as Board;
    expect(ruleCardsOf(board, columns)[0]).toMatchObject({ columnId: "security", stage: "review", type: "bug" });
  });

  test("ended runs: agent, review verdicts and tests; each read once past the watermark", () => {
    const run = (id: string, kind: string, state: string, endedAt: string, verdict: string | null = null): EndedRun => ({
      id,
      cardId: "a",
      kind,
      state,
      endedAt,
      verdict,
    });
    expect(runEventOf(run("1", "fix", "completed", "t"))).toEqual({ kind: "agent-finished", cardId: "a" });
    expect(runEventOf(run("1", "first", "stopped", "t"))).toBeNull();
    expect(runEventOf(run("1", "review", "completed", "t", "changes"))).toEqual({ kind: "review-result", cardId: "a", verdict: "changes" });
    expect(runEventOf(run("1", "review", "failed", "t", null))).toBeNull();
    expect(runEventOf({ ...run("1", "test", "failed", "t"), testsFailed: 2 })).toEqual({ kind: "tests", cardId: "a", result: "fail" });
    // A test run that failed with no failing test (its set-up, the app) is not "tests fail".
    expect(runEventOf(run("1", "test", "failed", "t"))).toBeNull();
    expect(runEventOf(run("1", "setup", "completed", "t"))).toBeNull();

    const t = new RulesTracker();
    const since = t.runsSince("p", Date.parse("2026-12-18T10:00:00.000Z"));
    expect(since).toBe("2026-12-18T09:59:50.000Z");
    // A run that ended before the first look is the past.
    expect(t.runEvents("p", [run("old", "first", "completed", "2026-12-18T09:59:55.000Z")], 0)).toEqual([]);
    const a = run("a1", "first", "completed", "2026-12-18T10:00:01.000Z");
    const b = run("b1", "test", "completed", "2026-12-18T10:00:01.000Z");
    expect(t.runEvents("p", [a], 0)).toHaveLength(1);
    // The same end time is read again (>=): the run already read is not an event twice.
    expect(t.runEvents("p", [a, b], 0)).toEqual([{ kind: "tests", cardId: "a", result: "pass" }]);
    expect(t.runsSince("p", 0)).toBe("2026-12-18T09:59:51.000Z");
    // A run whose end was written after a later one's (out of order) is still read, once.
    const late = run("late", "review", "completed", "2026-12-18T10:00:00.500Z", "approve");
    const next = run("next", "first", "completed", "2026-12-18T10:00:03.000Z");
    expect(t.runEvents("p", [a, b, late, next], 0).map((e) => e.kind)).toEqual(["review-result", "agent-finished"]);
    expect(t.runEvents("p", [late, next], 0)).toEqual([]);
  });
});

describe("durations", () => {
  test("needs-you fires once its time has passed, once per episode", () => {
    const t = new RulesTracker();
    const hour = rule("h", { trigger: { kind: "needs-you", minutes: 60 } });
    t.observe("p", [rc("a", { needs: "review-error@review" })], 0);
    expect(t.needsYouDue("p", [hour], 59 * 60_000)).toEqual([]);
    expect(t.needsYouDue("p", [hour], 60 * 60_000)).toEqual([{ kind: "needs-you", cardId: "a", ruleId: "h" }]);
    expect(t.needsYouDue("p", [hour], 120 * 60_000)).toEqual([]);
    // The card stops needing you, then needs you again: a new episode, a new clock.
    t.observe("p", [rc("a")], 121 * 60_000);
    t.observe("p", [rc("a", { needs: "review-error@review" })], 122 * 60_000);
    expect(t.needsYouDue("p", [hour], 150 * 60_000)).toEqual([]);
    expect(t.needsYouDue("p", [hour], 182 * 60_000)).toEqual([{ kind: "needs-you", cardId: "a", ruleId: "h" }]);
  });

  test("a different need starts a new episode; a disabled rule never fires", () => {
    const t = new RulesTracker();
    const r = rule("h", { trigger: { kind: "needs-you", minutes: 1 } });
    t.observe("p", [rc("a", { needs: "x@review" })], 0);
    t.observe("p", [rc("a", { needs: "y@review" })], 50_000);
    expect(t.needsYouDue("p", [r], 60_000)).toEqual([]);
    expect(t.needsYouDue("p", [{ ...r, enabled: false }], 200_000)).toEqual([]);
    expect(t.needsYouDue("p", [r], 110_000)).toHaveLength(1);
  });

  test("a schedule is due when a run time passed since its last check (the first check only starts it)", () => {
    const t = new RulesTracker();
    const r = rule("s", { trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" } });
    const at = (iso: string) => Date.parse(iso);
    expect(t.scheduleDue("p", [r], at("2026-12-18T08:59:00Z"))).toEqual([]);
    expect(t.scheduleDue("p", [r], at("2026-12-18T08:59:30Z"))).toEqual([]);
    expect(t.scheduleDue("p", [r], at("2026-12-18T09:00:10Z"))).toEqual([{ kind: "schedule", ruleId: "s" }]);
    expect(t.scheduleDue("p", [r], at("2026-12-18T09:00:40Z"))).toEqual([]);
  });
});

describe("loop guard", () => {
  test("a rule never fires twice in one chain on the same card", () => {
    const guard = new ChainGuard();
    const r = rule("r", { trigger: { kind: "enters-column", columnId: "todo" } });
    const first = planFirings({ rules: [r], events: [{ kind: "enters-column", cardId: "a", columnId: "todo" }], cards: cardsMap(rc("a")), guard, nowMs: 0 });
    expect(first.firings).toHaveLength(1);
    guard.extend("a", first.firings[0]!.chain, "r", 0);
    const again = planFirings({ rules: [r], events: [{ kind: "enters-column", cardId: "a", columnId: "todo" }], cards: cardsMap(rc("a")), guard, nowMs: 1_000 });
    expect(again.firings).toEqual([]);
    expect(again.held).toEqual([{ ruleId: "r", cardId: "a", why: "loop" }]);
    // The chain was taken: the card's next change (the owner's) is a new chain.
    const later = planFirings({ rules: [r], events: [{ kind: "enters-column", cardId: "a", columnId: "todo" }], cards: cardsMap(rc("a")), guard, nowMs: 2_000 });
    expect(later.firings).toHaveLength(1);
  });

  test("a rule fires at most RULE_RATE_MAX times per card per hour (loops through real runs)", () => {
    const guard = new ChainGuard();
    const r = rule("r", { trigger: { kind: "agent-finished" } });
    const fire = (nowMs: number) =>
      planFirings({ rules: [r], events: [{ kind: "agent-finished", cardId: "a" }], cards: cardsMap(rc("a")), guard, nowMs });
    for (let i = 0; i < RULE_RATE_MAX; i++) expect(fire(i * 60_000).firings).toHaveLength(1);
    expect(fire(RULE_RATE_MAX * 60_000).held).toEqual([{ ruleId: "r", cardId: "a", why: "rate" }]);
    // Another card is counted on its own; an hour later the rule fires again.
    expect(
      planFirings({ rules: [r], events: [{ kind: "agent-finished", cardId: "b" }], cards: cardsMap(rc("b")), guard, nowMs: 0 }).firings,
    ).toHaveLength(1);
    expect(fire(RULE_RATE_WINDOW_MS + 60_000).firings).toHaveLength(1);
  });

  test("a chain ends after its time", () => {
    const guard = new ChainGuard();
    guard.extend("a", { depth: 0, fired: new Set() }, "r", 0);
    expect(guard.take("a", CHAIN_TTL_MS + 1).fired.size).toBe(0);
  });

  test("the chain's depth is capped across different rules", () => {
    const guard = new ChainGuard();
    let chain = { depth: 0, fired: new Set<string>() } as { depth: number; fired: ReadonlySet<string> };
    for (let i = 0; i < BOARD_RULE_CHAIN_DEPTH_MAX; i++) {
      guard.extend("a", chain, `r${i}`, 0);
      chain = guard.take("a", 0);
    }
    expect(chain.depth).toBe(BOARD_RULE_CHAIN_DEPTH_MAX);
    guard.extend("a", { depth: chain.depth - 1, fired: new Set(["r0", "r1"]) }, "r2", 0);
    const plan = planFirings({
      rules: [rule("fresh")],
      events: [{ kind: "enters-column", cardId: "a", columnId: "todo" }],
      cards: cardsMap(rc("a")),
      guard,
      nowMs: 0,
    });
    expect(plan.held).toEqual([{ ruleId: "fresh", cardId: "a", why: "depth" }]);
  });

  test("two rules moving a card back and forth stop (the watch, end to end)", async () => {
    const stages: Record<string, BoardColumn> = { a: "backlog" };
    const moves: string[] = [];
    const board = (): Board =>
      ({
        projectId: "p",
        maxRunning: 3,
        runningAll: 0,
        autoPull: false,
        git: null,
        mergePaused: false,
        mergeAuto: true,
        autoRounds: 3,
        cards: Object.entries(stages).map(([id, column]) => ({ id, column, title: id, badge: null }) as unknown as BoardCard),
      }) as Board;
    const rules = [
      rule("to-backlog", { trigger: { kind: "enters-column", columnId: "todo" }, actions: [{ kind: "move", columnId: "backlog" }] }),
      rule("to-todo", { trigger: { kind: "enters-column", columnId: "backlog" }, actions: [{ kind: "move", columnId: "todo" }] }),
    ];
    const logs: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* PubSub.unbounded<string>();
          const reds = yield* PubSub.unbounded<{ projectId: string; cardId: string }>();
          const act: RuleActions = {
            move: (cardId, stage) =>
              Effect.gen(function* () {
                stages[cardId] = stage;
                moves.push(`${cardId}->${stage}`);
                yield* PubSub.publish(hub, "p");
              }),
            setLabel: () => Effect.void,
            runColumnAction: () => Effect.void,
            notify: () => Effect.void,
            addCard: () => Effect.succeed("x"),
            activity: () => Effect.void,
          };
          yield* watchBoardRules({
            signals: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
            all: "*",
            mainRed: Effect.map(PubSub.subscribe(reds), Stream.fromSubscription),
            rules: Effect.succeed(new Map([["p", rules]])),
            columns: () => defaultBoardColumns(),
            snapshot: () => Effect.sync(board),
            projectName: () => Effect.succeed(undefined),
            endedRuns: () => Effect.succeed([]),
            act,
            throttleMs: 5,
            tickMs: 60_000,
            log: (line) => Effect.sync(() => void logs.push(line)),
          });
          // The owner moves the card into To do.
          stages.a = "todo";
          yield* PubSub.publish(hub, "p");
          // AFT-614: wait for the chain's end (the held log line), not a fixed time: under the full
          // suite's load 150 ms did not always cover its three throttled passes. Then a little more,
          // so a move the guard failed to hold would still show.
          for (let i = 0; i < 200 && !logs.some((l) => l.includes("held on card a")); i += 1) yield* Effect.sleep("25 millis");
          yield* Effect.sleep("100 millis");
        }),
      ),
    );
    // to-backlog fires, to-todo fires on its move, then to-backlog is held: it already fired in the chain.
    expect(moves).toEqual(["a->backlog", "a->todo"]);
    expect(logs.some((l) => l.includes("rule to-backlog held on card a (loop)"))).toBe(true);
    // Logs name ids and kinds only.
    expect(logs.every((l) => !l.includes("Rule "))).toBe(true);
  });
});

describe("baseline on save", () => {
  const notifyOnTodo = [rule("on-todo", { trigger: { kind: "enters-column", columnId: "todo" }, actions: [{ kind: "notify", to: "me" }] })];
  /** The watch over one board `p`; `stored` is what the rules store reads, and may change. */
  const watchOne = (stages: Record<string, BoardColumn>, stored: { rules: ReadonlyArray<BoardRule> }, notified: string[]) =>
    Effect.gen(function* () {
      const hub = yield* PubSub.unbounded<string>();
      const reds = yield* PubSub.unbounded<{ projectId: string; cardId: string }>();
      const board = (): Board =>
        ({
          projectId: "p",
          cards: Object.entries(stages).map(([id, column]) => ({ id, column, title: id, badge: null }) as unknown as BoardCard),
        }) as unknown as Board;
      const watch = yield* watchBoardRules({
        signals: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
        all: "*",
        mainRed: Effect.map(PubSub.subscribe(reds), Stream.fromSubscription),
        rules: Effect.sync(() => new Map([["p", stored.rules]])),
        columns: () => defaultBoardColumns(),
        snapshot: () => Effect.sync(board),
        projectName: () => Effect.succeed(undefined),
        endedRuns: () => Effect.succeed([]),
        act: {
          move: () => Effect.void,
          setLabel: () => Effect.void,
          runColumnAction: () => Effect.void,
          notify: (_to, text) => Effect.sync(() => void notified.push(text.title)),
          addCard: () => Effect.succeed("x"),
          activity: () => Effect.void,
        },
        throttleMs: 5,
        tickMs: 60_000,
        log: () => Effect.void,
      });
      return { watch, signal: PubSub.publish(hub, "p") };
    });

  test("a card moved right after the rules are saved fires the rule", async () => {
    const stages: Record<string, BoardColumn> = { a: "backlog" };
    const stored: { rules: ReadonlyArray<BoardRule> } = { rules: [] };
    const notified: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { watch, signal } = yield* watchOne(stages, stored, notified);
          // The save: stored, then the baseline (as `SetBoardRules` does), then the move at once.
          stored.rules = notifyOnTodo;
          yield* watch.baseline("p", notifyOnTodo);
          stages.a = "todo";
          yield* signal;
          yield* Effect.sleep("100 millis");
        }),
      ),
    );
    expect(notified).toEqual(["Automation: Rule on-todo"]);
  });

  test("the startup look stays silent, and a later baseline keeps it", async () => {
    const stages: Record<string, BoardColumn> = { a: "todo" };
    const stored: { rules: ReadonlyArray<BoardRule> } = { rules: notifyOnTodo };
    const notified: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { watch, signal } = yield* watchOne(stages, stored, notified);
          // Started with the card already in To do: nothing fires; a later baseline keeps the known look.
          yield* watch.baseline("p", notifyOnTodo);
          yield* signal;
          yield* Effect.sleep("100 millis");
        }),
      ),
    );
    expect(notified).toEqual([]);
  });
});

describe("store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const run = <A>(body: (projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
    const dir = mkdtempSync(join(tmpdir(), "board-rules-"));
    dirs.push(dir);
    mkdirSync(join(dir, "proj"));
    return Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
        return yield* body(project.id);
      }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped),
    );
  };

  test("writes, reads back trimmed, and an empty list deletes", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const bug: CardType = "bug";
        const saved = yield* writeBoardRules(
          projectId,
          [rule("r1", { name: "  Bugs to To do ", trigger: { kind: "label-added", label: bug }, actions: [{ kind: "move", columnId: "todo" }] })],
          defaultBoardColumns(),
        );
        expect(saved.rules[0]?.name).toBe("Bugs to To do");
        expect((yield* readBoardRules(projectId))[0]?.name).toBe("Bugs to To do");
        expect((yield* readAllBoardRules).get(projectId)).toHaveLength(1);
        yield* writeBoardRules(projectId, [], defaultBoardColumns());
        expect(yield* readBoardRules(projectId)).toEqual([]);
      }),
    );
  });

  test("endedRunsSince: the project's ended runs past `since`, with verdicts and failed counts", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        yield* Cards.insert({
          id: "c1",
          projectId,
          column: "review",
          rank: "a0",
          title: "c1",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
        const add = (id: string, kind: "review" | "test" | "first", endedAt: string | null) =>
          Effect.gen(function* () {
            yield* CardRuns.insert({
              id,
              cardId: "c1",
              kind,
              state: "running",
              fromColumn: null,
              fromRank: null,
              titleSnapshot: "",
              descriptionSnapshot: "",
              contentRev: 0,
            });
            if (endedAt !== null) yield* CardRuns.setState(id, "running", kind === "test" ? "failed" : "completed", { endedAt });
          });
        yield* add("old", "first", "2026-12-18T09:00:00.000Z");
        yield* add("rev", "review", "2026-12-18T10:00:00.000Z");
        yield* CardRuns.setReviewReport("rev", { verdict: "changes", summary: "s", findings: [] });
        yield* add("tst", "test", "2026-12-18T10:00:01.000Z");
        yield* CardRuns.setTestReport("tst", { passed: 1, failed: 2, durationMs: 5, failures: [] });
        yield* add("live", "first", null);
        const rows = yield* endedRunsSince(projectId, "2026-12-18T09:30:00.000Z", 10);
        expect(rows.map((r) => [r.id, r.state, r.verdict, r.testsFailed])).toEqual([
          ["rev", "completed", "changes", null],
          ["tst", "failed", null, 2],
        ]);
        expect(yield* endedRunsSince("other", "2026-12-18T09:30:00.000Z", 10)).toEqual([]);
      }),
    );
  });

  test("a refused rule writes nothing; an unreadable value reads as none", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          writeBoardRules(projectId, [rule("r1", { actions: [{ kind: "move", columnId: "nope" }] })], defaultBoardColumns()),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* readBoardRules(projectId)).toEqual([]);
        yield* Settings.set(boardRulesKey(projectId), "{not json");
        expect(yield* readBoardRules(projectId)).toEqual([]);
      }),
    );
  });
});
