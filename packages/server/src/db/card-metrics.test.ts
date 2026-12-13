import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "./card-activity.js";
import { boardMetrics, recordBeforeDelete } from "./card-metrics.js";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** Metrics 1: migration 0058, the `cards` triggers, run usage attribution and `card_metrics`. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-metrics-"));
  dirs.push(dir);
  return dir;
};
const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(text, params));

const seed = (dataDir: string, id: string, column = "todo") =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const now = new Date().toISOString();
    yield* sqlRun(
      `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
       VALUES (?, ?, 'impl', 'claude', 'm', 'auto', ?, ?)`,
      [`T-${id}`, project.id, now, now],
    );
    yield* sqlRun(
      `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, thread_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', 'claude', 'm', 'auto', 'claude-default', ?, ?, ?)`,
      [id, project.id, column, `a${id}`, `Card ${id}`, `T-${id}`, now, now],
    );
    return project.id;
  });

const addRun = (cardId: string, kind: "first" | "review" | "test" | "fix", turnId: string, extra: { review?: string; test?: string } = {}) =>
  Effect.gen(function* () {
    const r = yield* CardRuns.insert({
      id: `${cardId}-${turnId}`,
      cardId,
      kind,
      state: "running",
      fromColumn: null,
      fromRank: null,
      titleSnapshot: "t",
      descriptionSnapshot: "",
      contentRev: 1,
    });
    const now = new Date().toISOString();
    yield* sqlRun(`UPDATE card_runs SET turn_id = ?, started_at = ?, ended_at = ?, state = 'completed', review_report = ?, test_report = ? WHERE id = ?`, [
      turnId,
      now,
      now,
      extra.review ?? null,
      extra.test ?? null,
      r.id,
    ]);
  });

const addUsage = (cardId: string, projectId: string, turnId: string, seq: number, cost: number | null) =>
  sqlRun(
    `INSERT INTO usage_turns (thread_id, seq, turn_id, project_id, agent, model, at_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?, ?, ?, ?, 'claude', 'm', ?, 100, 10, 0, ?)`,
    [`T-${cardId}`, seq, turnId, projectId, Date.now(), cost],
  );

test("0058_card_metrics is in the list, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys[57]).toBe("0058_card_metrics");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("the triggers record a card's columns, attention, merge states and owner resets", async () => {
  const dir = freshDir();
  const rows = await boot(
    dir,
    Effect.gen(function* () {
      yield* seed(dir, "c1");
      yield* Cards.move("c1", "in_progress", "b0");
      yield* Cards.move("c1", "in_progress", "b1"); // same column: nothing
      yield* Cards.setAttention("c1", "rounds-exhausted", "x");
      yield* Cards.setAttention("c1", "rounds-exhausted", "y"); // same attention: nothing
      yield* Cards.setAutoRounds("c1", 2);
      yield* Cards.setAutoRounds("c1", 0); // the owner's fresh rounds
      yield* Cards.setAutoRounds("c1", 0); // already 0: nothing
      yield* Cards.setAttention("c1", null, null);
      yield* Cards.move("c1", "merge", "c0");
      yield* Cards.setMerge("c1", { state: "merging", reason: null });
      yield* Cards.setMerge("c1", { state: "merged", reason: null, mergedSha: "abc" });
      return yield* sqlRun(`SELECT field, value FROM card_transitions WHERE card_id = 'c1' ORDER BY at, rowid`);
    }),
  );
  expect(rows.map((r) => [r.field, r.value])).toEqual([
    ["column", "todo"],
    ["column", "in_progress"],
    ["attention", "rounds-exhausted"],
    ["owner", null],
    ["attention", null],
    ["column", "merge"],
    ["merge", "merging"],
    ["merge", "merged"],
  ]);
});

test("BoardMetrics: runs, usage by run (review threads included), stalls; finished cards recorded once", async () => {
  const dir = freshDir();
  const result = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "c1");
      yield* Cards.move("c1", "in_progress", "b0");
      yield* addRun("c1", "first", "turn-1");
      yield* addUsage("c1", projectId, "turn-1", 1, 1.25);
      // A review run on its own thread: its usage is the card's too.
      yield* addRun("c1", "review", "turn-2", { review: JSON.stringify({ verdict: "approve" }) });
      const now = new Date().toISOString();
      yield* sqlRun(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
         VALUES ('R1', ?, 'review', 'claude', 'm', 'auto', ?, ?)`,
        [projectId, now, now],
      );
      yield* sqlRun(`UPDATE card_runs SET thread_id = 'R1' WHERE id = 'c1-turn-2'`);
      yield* sqlRun(
        `INSERT INTO usage_turns (thread_id, seq, turn_id, project_id, agent, model, at_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd)
         VALUES ('R1', 1, 'turn-2', ?, 'claude', 'm', ?, 50, 5, 0, 0.5)`,
        [projectId, Date.now()],
      );
      // Someone else's turn on the card's thread is not the card's.
      yield* addUsage("c1", projectId, "turn-other", 2, 9);
      yield* addRun("c1", "test", "turn-3", { test: JSON.stringify({ passed: 3, failed: 0, durationMs: 1000, runMs: 2000, slot: "whole-suite", failures: [] }) });
      yield* Cards.setAttention("c1", "harness-error", "x");
      yield* CardActivity.add("c1", "Resumed now by the owner");
      yield* Cards.setAttention("c1", null, null);
      yield* Cards.move("c1", "merge", "y0");
      yield* Cards.setMerge("c1", { state: "merged", reason: null, mergedSha: "abc" });
      yield* Cards.move("c1", "done", "z0");
      // A goal has no metrics.
      yield* seed(dir, "g1", "backlog");
      yield* sqlRun(`UPDATE cards SET kind = 'goal' WHERE id = 'g1'`);
      const first = yield* boardMetrics(projectId, null);
      yield* boardMetrics(projectId, null);
      const recorded = yield* sqlRun(`SELECT card_id FROM card_metrics`);
      return { first, recorded };
    }),
  );
  expect(result.first.cards.map((c) => c.cardId)).toEqual(["c1"]);
  const c1 = result.first.cards[0]!;
  expect(c1.runs).toEqual({ implement: 1, review: 1, test: 1, fix: 0, mergeCheck: 0 });
  expect(c1.cost).toEqual({ inputTokens: 150, outputTokens: 15, costUsd: 1.75, unknownCostTurns: 0 });
  expect(c1.testRuns).toEqual([{ runId: "c1-turn-3", durationMs: 2000, scope: "whole", passed: true, queuedMs: expect.any(Number) }]);
  expect(c1.merged).toBe(true);
  expect(c1.firstPassYield).toBe(true);
  expect(c1.stalls).toMatchObject([{ reason: "harness-error", ownerActed: true }]);
  expect(c1.recorded).toBe(false);
  expect(result.first.aggregates.firstPassYieldPct).toBe(100);
  expect(result.recorded).toEqual([{ card_id: "c1" }]);
});

test("a deleted card keeps its final metrics, finished or not", async () => {
  const dir = freshDir();
  const m = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "c1");
      yield* seed(dir, "c2");
      yield* Cards.move("c1", "merge", "y0");
      yield* Cards.setMerge("c1", { state: "merged", reason: null, mergedSha: "abc" });
      yield* Cards.move("c1", "done", "z0");
      yield* addRun("c1", "fix", "turn-1");
      yield* recordBeforeDelete("c1", projectId);
      yield* recordBeforeDelete("c2", projectId);
      yield* Cards.remove("c1");
      yield* Cards.remove("c2");
      const left = yield* sqlRun(`SELECT COUNT(*) AS n FROM card_transitions`);
      expect(left[0]!.n).toBe(0);
      return yield* boardMetrics(projectId, null);
    }),
  );
  expect(m.cards.map((c) => [c.cardId, c.recorded, c.rounds, c.firstPassYield]).sort()).toEqual([
    ["c1", true, 1, false],
    ["c2", true, 0, null],
  ]);
  expect(m.aggregates.firstPassYieldPct).toBe(0);
});

test("a card deleted unfinished counts as on the way only in windows that start before its delete", async () => {
  const dir = freshDir();
  const deletedAt = Date.now();
  const m = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "c1", "review");
      yield* recordBeforeDelete("c1", projectId, deletedAt);
      yield* Cards.remove("c1");
      return {
        before: yield* boardMetrics(projectId, deletedAt - 60_000, deletedAt + 120_000),
        after: yield* boardMetrics(projectId, deletedAt + 60_000, deletedAt + 120_000),
        all: yield* boardMetrics(projectId, null, deletedAt + 120_000),
      };
    }),
  );
  expect(m.before.cards.map((c) => c.cardId)).toEqual(["c1"]);
  expect(m.after.cards).toEqual([]);
  expect(m.all.cards.map((c) => [c.cardId, c.recorded])).toEqual([["c1", true]]);
});

test("a card recorded in Done, then reverted, parked in Backlog and deleted, counts as reverted", async () => {
  const dir = freshDir();
  const m = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "c1");
      yield* Cards.move("c1", "merge", "y0");
      yield* Cards.setMerge("c1", { state: "merged", reason: null, mergedSha: "abc" });
      yield* Cards.move("c1", "done", "z0");
      // Read in Done: its first-pass row is recorded.
      const before = yield* boardMetrics(projectId, null);
      expect(before.cards[0]).toMatchObject({ reverted: false, firstPassYield: true });
      // C3 revert: parked in Backlog with the `reverted` merge state, then deleted.
      yield* Cards.move("c1", "backlog", "a1");
      yield* Cards.setMerge("c1", { state: "reverted", reason: null });
      yield* recordBeforeDelete("c1", projectId);
      yield* Cards.remove("c1");
      const rows = yield* sqlRun(`SELECT COUNT(*) AS n FROM card_metrics`);
      expect(rows[0]!.n).toBe(2);
      return yield* boardMetrics(projectId, Date.now() - 60_000);
    }),
  );
  expect(m.cards).toHaveLength(1);
  expect(m.cards[0]).toMatchObject({ cardId: "c1", recorded: true, reverted: true, merged: true, column: "backlog" });
  expect(m.aggregates.reverted).toBe(1);
});

test("since keeps the cards finished in the window and the ones on the way", async () => {
  const dir = freshDir();
  const m = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "old");
      yield* seed(dir, "live");
      yield* Cards.move("old", "done", "z0");
      yield* sqlRun(`UPDATE card_transitions SET at = '2026-01-01T00:00:00.000Z' WHERE card_id = 'old'`);
      return yield* boardMetrics(projectId, Date.parse("2026-06-01T00:00:00.000Z"));
    }),
  );
  expect(m.cards.map((c) => c.cardId)).toEqual(["live"]);
  expect(m.since).toBe("2026-06-01T00:00:00.000Z");
});

test("passedTestSummaries reads only passed and durationMs of the newest report (a report listing every test stays cheap)", async () => {
  const dir = freshDir();
  const results = Array.from({ length: 3 }, (_, i) => ({ file: "a.e2e.ts", title: `t${i}`, status: "passed" }));
  const summaries = await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir, "D1", "done");
      yield* seed(dir, "D2", "merge");
      yield* seed(dir, "D3", "done");
      yield* seed(dir, "T1", "todo");
      yield* addRun("D1", "test", "u1", { test: JSON.stringify({ passed: 3, failed: 0, durationMs: 4200, failures: [], results }) });
      yield* addRun("D2", "test", "u2", { test: JSON.stringify({ passed: 1.5, failed: 0, durationMs: 10, failures: [] }) });
      yield* addRun("D3", "test", "u3", { test: "not json" });
      yield* addRun("T1", "test", "u4", { test: JSON.stringify({ passed: 9, failed: 0, durationMs: 1, failures: [] }) });
      return yield* CardRuns.passedTestSummaries(projectId);
    }),
  );
  expect([...summaries]).toEqual([["D1", { passed: 3, durationMs: 4200 }]]);
});
