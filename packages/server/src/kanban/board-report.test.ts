import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardCard, BoardReport, CardMetrics } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { listReports, makeReport, periodNumbers } from "../db/board-reports.js";
import * as CardRuns from "../db/card-runs.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import { makeReportNotices, ReportBatch } from "../notify/report-notices.js";
import { buildBoardReport, reportHeadline, reportNotice, stuckOf } from "./board-report.js";
import { deriveCardMetrics } from "./metrics.js";

/** Metrics 2: the daily report's content, the stuck list, and the one coalesced notification. */

const T0 = Date.parse("2026-12-10T06:00:00.000Z");
const HOUR = 3_600_000;
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();

const base = deriveCardMetrics(
  { card: { id: "x", title: "x", column: "todo", createdAt: at(-100), mergeState: null }, transitions: [], runs: [], ownerLines: [] },
  T0,
);
const card = (over: Partial<CardMetrics>): CardMetrics => ({ ...base, ...over });

describe("buildBoardReport", () => {
  const cards = [
    card({ cardId: "m1", title: "Old merge", merged: true, mergedAt: at(-30) }),
    card({ cardId: "m2", title: "Login fix", merged: true, mergedAt: at(-5) }),
    card({ cardId: "m3", title: "Dark mode", merged: true, mergedAt: at(-2) }),
    card({ cardId: "r1", title: "Bad merge", merged: true, mergedAt: at(-40), reverted: true, revertedAt: at(-1) }),
  ];
  const report = buildBoardReport({
    id: "rep-1",
    projectId: "p1",
    sinceMs: T0 - 24 * HOUR,
    nowMs: T0,
    cards,
    stuck: [{ cardId: "s1", title: "Search", reason: "Tests failed", action: "Restart with the findings" }],
    rateLimit: { pauses: 2, pausedMs: 35 * 60_000 },
    costUsd: 4.2,
  });

  test("what merged and reverted in the period (by their own times), what is stuck, pauses, $", () => {
    expect(report).toMatchObject({
      id: "rep-1",
      projectId: "p1",
      at: at(0),
      since: at(-24),
      merged: [
        { cardId: "m2", title: "Login fix" },
        { cardId: "m3", title: "Dark mode" },
      ],
      reverted: [{ cardId: "r1", title: "Bad merge" }],
      rateLimit: { pauses: 2, pausedMs: 35 * 60_000 },
      costUsd: 4.2,
      headline: "2 merged, 1 reverted, 1 stuck",
    });
    expect(report.text.split("\n")).toEqual([
      "Merged: “Login fix”, “Dark mode”.",
      "Reverted: “Bad merge”.",
      "Stuck: 1 card.",
      "• “Search”: Tests failed. Restart with the findings.",
      "Rate-limit pauses: 2 (35 min lost).",
      "Spent: $4.20.",
    ]);
  });

  test("a quiet day; long lists are named up to five", () => {
    const quiet = buildBoardReport({ id: "q", projectId: "p1", sinceMs: T0 - HOUR, nowMs: T0, cards: [], stuck: [], rateLimit: { pauses: 0, pausedMs: 0 }, costUsd: 0 });
    expect(quiet.headline).toBe("0 merged, 0 stuck");
    expect(quiet.text).toBe("Nothing merged.\nNothing is stuck.\nSpent: $0.00.");
    const many = Array.from({ length: 7 }, (_, i) => card({ cardId: `c${i}`, title: `C${i}`, merged: true, mergedAt: at(-1) }));
    const busy = buildBoardReport({ id: "b", projectId: "p1", sinceMs: T0 - HOUR * 2, nowMs: T0, cards: many, stuck: [], rateLimit: { pauses: 0, pausedMs: 0 }, costUsd: 0 });
    expect(busy.text.split("\n")[0]).toBe("Merged: “C0”, “C1”, “C2”, “C3”, “C4” and 2 more.");
  });

  test("the headline names a revert only when there is one", () => {
    expect(reportHeadline({ merged: 6, reverted: 0, stuck: 1 })).toBe("6 merged, 1 stuck");
    expect(reportHeadline({ merged: 0, reverted: 2, stuck: 0 })).toBe("0 merged, 2 reverted, 0 stuck");
  });
});

describe("stuckOf", () => {
  const boardCard = (over: Partial<BoardCard>): BoardCard => ({
    id: "c1",
    projectId: "p1",
    column: "in_progress",
    rank: "a0",
    title: "Fix login",
    agent: "claude",
    model: "m",
    permissionMode: "auto",
    accountId: "acc",
    threadId: "t1",
    branch: null,
    worktree: "active",
    badge: null,
    failureReason: null,
    waitingFor: null,
    retryAt: null,
    queuePosition: null,
    undoRunId: null,
    undoRemainingMs: null,
    imageCount: 0,
    testsPassed: null,
    liveKind: null,
    createdBy: null,
    dependsOn: [],
    todoWaiting: null,
    merge: null,
    baseBehind: null,
    updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  });

  test("the cards that need the owner, each with the one action that unblocks it", () => {
    const stuck = stuckOf({
      autoRounds: 3,
      cards: [
        boardCard({ id: "a", title: "Search", column: "test", badge: "tests-failed" }),
        boardCard({ id: "b", title: "Fine", column: "review" }),
        boardCard({ id: "c", title: "Conflict", column: "merge", merge: { state: "conflict", reason: "x.ts", queuedBy: "pipeline", mergedSha: null, position: null } }),
      ],
    });
    expect(stuck.map((s) => s.cardId)).toEqual(["a", "c"]);
    expect(stuck[0]).toMatchObject({ title: "Search", reason: "Tests failed" });
    expect(stuck[0]!.action).not.toBe("");
    expect(stuck[1]!.action).not.toBe("");
  });
});

const report = (projectId: string, over: Partial<BoardReport> = {}): BoardReport => ({
  id: `r-${projectId}`,
  projectId,
  at: at(0),
  since: at(-24),
  merged: [],
  reverted: [],
  stuck: [],
  rateLimit: { pauses: 0, pausedMs: 0 },
  costUsd: 0,
  headline: "0 merged, 0 stuck",
  text: "",
  ...over,
});
const merged = (n: number) => Array.from({ length: n }, (_, i) => ({ cardId: `m${i}`, title: `M${i}` }));

describe("the report's notification", () => {
  test("one project: headline title; the stuck cards, pauses and $ in the body", () => {
    const n = reportNotice([
      {
        projectName: "aftermath",
        report: report("p1", {
          merged: merged(6),
          stuck: [{ cardId: "s", title: "Search", reason: "Tests failed", action: "Restart" }],
          rateLimit: { pauses: 1, pausedMs: 20 * 60_000 },
          costUsd: 4.2,
        }),
      },
    ]);
    expect(n).toEqual({
      title: "Aftermath: 6 merged, 1 stuck",
      body: "aftermath · “Search”: Tests failed · 1 rate-limit pause (20 min) · $4.20 spent",
    });
  });

  test("several projects: the counts summed in the title, each project's headline in the body, clipped", () => {
    const n = reportNotice([
      { projectName: "a", report: report("p1", { merged: merged(4), headline: "4 merged, 1 stuck", stuck: [{ cardId: "s", title: "S", reason: "r", action: "x" }], costUsd: 1 }) },
      { projectName: "b", report: report("p2", { merged: merged(2), headline: "2 merged, 0 stuck", costUsd: 2.5 }) },
    ]);
    expect(n).toEqual({ title: "Aftermath: 6 merged, 1 stuck", body: "a: 4 merged, 1 stuck · b: 2 merged, 0 stuck · $3.50 spent" });
    const long = reportNotice(
      Array.from({ length: 12 }, (_, i) => ({ projectName: `project-number-${i}`, report: report(`p${i}`, { headline: "0 merged, 0 stuck" }) })),
    );
    expect(long.body.length).toBe(160);
    expect(long.body.endsWith("…")).toBe(true);
  });
});

describe("coalescing", () => {
  test("ReportBatch: a project's newer report replaces its older; take empties it", () => {
    const batch = new ReportBatch();
    expect(batch.add({ report: report("p1", { merged: merged(1) }), projectName: "a" })).toBe(true);
    expect(batch.add({ report: report("p2"), projectName: "b" })).toBe(false);
    expect(batch.add({ report: report("p1", { merged: merged(3) }), projectName: "a" })).toBe(false);
    expect(batch.size).toBe(2);
    const out = batch.take();
    expect(out).toMatchObject({ title: "Aftermath: 3 merged, 0 stuck", projectIds: ["p1", "p2"] });
    expect(batch.take()).toBeNull();
    // Empty again: the next report opens a new window.
    expect(batch.add({ report: report("p3"), projectName: "c" })).toBe(true);
  });

  test("reports made within the window are one notification; a later one is the next", async () => {
    const sent: Array<{ title: string; projectIds: ReadonlyArray<string> }> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const notices = yield* makeReportNotices({
          projectName: (id) => Effect.succeed(id.toUpperCase()),
          send: (n) => Effect.sync(() => void sent.push({ title: n.title, projectIds: n.projectIds })),
          windowMs: 40,
          log: () => Effect.void,
        });
        yield* notices.add(report("p1", { merged: merged(4) }));
        yield* notices.add(report("p2", { merged: merged(2), stuck: [{ cardId: "s", title: "S", reason: "r", action: "x" }] }));
        expect(sent).toEqual([]);
        yield* Effect.sleep(120);
        expect(sent).toEqual([{ title: "Aftermath: 6 merged, 1 stuck", projectIds: ["p1", "p2"] }]);
        yield* notices.add(report("p1"));
        yield* Effect.sleep(120);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual({ title: "Aftermath: 0 merged, 0 stuck", projectIds: ["p1"] });
        expect(notices.pending()).toBe(0);
      }),
    );
  });
});

// The repository: the period's rate-limit requeues and $ on a real database, stored reports.
describe("board_reports", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
    const dir = mkdtempSync(join(tmpdir(), "board-reports-"));
    dirs.push(dir);
    return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
  };
  const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(text, params));

  test("0059_board_reports follows 0058 in the list", () => {
    const keys = Object.keys(migrations);
    expect(keys[58]).toBe("0059_board_reports");
  });

  test("period numbers: requeues requested in the period and their wait; $ of the project's turns in it", async () => {
    await boot(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/board-reports-proj" });
        const now = at(0);
        yield* sqlRun(
          `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at) VALUES ('T1', ?, 't', 'claude', 'm', 'auto', ?, ?)`,
          [project.id, now, now],
        );
        yield* sqlRun(
          `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, thread_id, created_at, updated_at)
           VALUES ('c1', ?, 'in_progress', 'a0', 'Card', '', 'claude', 'm', 'auto', 'claude-default', 'T1', ?, ?)`,
          [project.id, now, now],
        );
        const addRun = (id: string, requested: string, started: string | null, streak: number) =>
          Effect.gen(function* () {
            yield* CardRuns.insert({
              id,
              cardId: "c1",
              kind: "continue",
              state: "queued",
              fromColumn: null,
              fromRank: null,
              titleSnapshot: "t",
              descriptionSnapshot: "",
              contentRev: 1,
            });
            yield* sqlRun(`UPDATE card_runs SET requested_at = ?, started_at = ?, rate_limit_streak = ? WHERE id = ?`, [requested, started, streak, id]);
          });
        // In the period: 30 min and (still waiting) 1 h to now. Before it: not counted. Not a requeue: not counted.
        yield* addRun("r1", at(-5), at(-4.5), 1);
        yield* addRun("r2", at(-1), null, 2);
        yield* addRun("r3", at(-30), at(-29), 1);
        yield* addRun("r4", at(-2), at(-2), 0);
        const usage = (seq: number, atMs: number, cost: number | null) =>
          sqlRun(
            `INSERT INTO usage_turns (thread_id, seq, turn_id, project_id, agent, model, at_ms, input_tokens, output_tokens, cache_read_tokens, cost_usd)
             VALUES ('T1', ?, ?, ?, 'claude', 'm', ?, 1, 1, 0, ?)`,
            [seq, `turn-${seq}`, project.id, atMs, cost],
          );
        yield* usage(1, T0 - 2 * HOUR, 1.25);
        yield* usage(2, T0 - HOUR, null);
        yield* usage(3, T0 - 48 * HOUR, 9);
        const period = yield* periodNumbers(project.id, T0 - 24 * HOUR, T0);
        expect(period).toEqual({ rateLimit: { pauses: 2, pausedMs: 90 * 60_000 }, costUsd: 1.25 });
        // A turn stamped exactly at a report's time belongs to the period it ends, not the next.
        yield* usage(4, T0 - 24 * HOUR, 5);
        expect((yield* periodNumbers(project.id, T0 - 24 * HOUR, T0)).costUsd).toBe(1.25);
        expect((yield* periodNumbers(project.id, T0 - 48 * HOUR, T0 - 24 * HOUR)).costUsd).toBe(5);

        // The first report covers the day before; the next starts where it ended.
        const first = yield* makeReport({ projectId: project.id, runId: null, nowMs: T0, stuck: [] });
        expect(first).toMatchObject({ since: at(-24), at: at(0), costUsd: 1.25, rateLimit: { pauses: 2 } });
        const second = yield* makeReport({ projectId: project.id, runId: "run-2", nowMs: T0 + HOUR, stuck: [] });
        expect(second.since).toBe(at(0));
        expect((yield* listReports(project.id)).map((r) => r.id)).toEqual([second.id, first.id]);
      }),
    );
  });
});
