import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBLEM_MESSAGE_MAX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as ProblemReports from "../db/problem-reports.js";
import * as Projects from "../db/projects.js";
import { problemReportWrite } from "./harness-write.js";
import { metricsSummary } from "./metrics.js";
import {
  PROBLEM_KIND_INVALID,
  PROBLEM_MESSAGE_EMPTY,
  PROBLEM_REPEAT_WINDOW_MS,
  builtBeforeLastFix,
  parseProblemInput,
  problemActivityLine,
  problemHarnessTitle,
  problemRepeated,
  problemsSummaryLine,
} from "./problem-reports.js";

/**
 * 2026-12-12 `board_report_problem`: a card's agent reports a problem with its task or its
 * environment. The report is stored (Metrics), adds a line to the card's activity, and repeated
 * environment reports open one "Harness: agents report …" card. The card itself is never touched.
 */

describe("parseProblemInput", () => {
  it("takes a known kind and folds the message's whitespace", () => {
    expect(parseProblemInput({ kind: "browser", message: "  Chromium\n failed:  EPERM " })).toEqual({
      kind: "browser",
      message: "Chromium failed: EPERM",
    });
  });
  it("refuses an unknown kind and an empty message", () => {
    expect(parseProblemInput({ kind: "weather", message: "x" })).toEqual({ refused: PROBLEM_KIND_INVALID });
    expect(parseProblemInput({ message: "x" })).toEqual({ refused: PROBLEM_KIND_INVALID });
    expect(parseProblemInput({ kind: "mcp", message: "   " })).toEqual({ refused: PROBLEM_MESSAGE_EMPTY });
  });
  it("clips a long message", () => {
    const out = parseProblemInput({ kind: "tool", message: "a".repeat(PROBLEM_MESSAGE_MAX + 50) });
    expect("message" in out && out.message.length).toBe(PROBLEM_MESSAGE_MAX);
  });
});

describe("problemRepeated", () => {
  it("repeats an environment kind from the second reporting card; never the task's own", () => {
    expect(problemRepeated("dependencies", 1)).toBe(false);
    expect(problemRepeated("dependencies", 2)).toBe(true);
    expect(problemRepeated("task", 5)).toBe(false);
  });
});

describe("problemsSummaryLine", () => {
  it("counts by kind, most first; null with none", () => {
    expect(problemsSummaryLine([])).toBeNull();
    expect(problemsSummaryLine([{ kind: "mcp" }, { kind: "browser" }, { kind: "browser" }])).toBe(
      "Problems agents reported: 3 (browser ×2, mcp ×1).",
    );
  });
  it("is in board_metrics' summary", () => {
    const aggregates = {
      cards: 0,
      finished: 0,
      merged: 0,
      reverted: 0,
      firstPassYieldPct: null,
      meanRounds: null,
      approvedToTest: { count: 0, medianMs: null, p90Ms: null },
      testToMerge: { count: 0, medianMs: null, p90Ms: null },
      testRun: { count: 0, medianMs: null, p90Ms: null },
      columns: {},
      costUsd: 0,
      costPerFinishedCardUsd: null,
      topStallReasons: [],
      approvedToMerge: { count: 0, medianMs: null, p90Ms: null },
      stuck: 0,
      testTime: { wholeMs: 0, affectedMs: 0, otherMs: 0 },
      rateLimit: { pauses: 0, pausedMs: 0 },
      behind: {},
      byRisk: [],
      problems: [{ id: "p1", cardId: "c", cardTitle: "C", kind: "browser" as const, message: "m", at: "2026-12-12T00:00:00.000Z" }],
    };
    expect(metricsSummary({ cards: [], aggregates } as unknown as Parameters<typeof metricsSummary>[0])).toContain(
      "Problems agents reported: 1 (browser ×1).",
    );
  });
});

// ---------------------------------------------------------------- the database side

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "problem-reports-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      projectId = project.id;
      for (const [i, id] of ["card-1", "card-2", "card-3"].entries()) {
        yield* Cards.insert({
          id,
          projectId: project.id,
          column: "in_progress",
          rank: `a${i}`,
          title: `Card ${id}`,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
      }
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const card = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));
const harnessCards = () =>
  Cards.listByProject(projectId).pipe(Effect.map((rows) => rows.filter((r) => r.title.startsWith("Harness: "))));
const T0 = Date.parse("2026-12-12T10:00:00.000Z");
const MIN = 60_000;

test("a report is stored, lines the card's activity, and leaves the card where it is", async () => {
  await boot(
    Effect.gen(function* () {
      const title = yield* problemReportWrite(yield* card("card-1"), {
        id: "r1",
        kind: "browser",
        message: "Chromium could not launch: sandbox denied mach-lookup",
        nowMs: T0,
      });
      expect(title).toBeNull();
      const after = yield* card("card-1");
      expect(after.column).toBe("in_progress");
      expect(after.attention).toBeNull();
      const lines = (yield* CardActivity.list("card-1", 50)).map((a) => a.text);
      expect(lines).toContain(problemActivityLine("browser", "Chromium could not launch: sandbox denied mach-lookup"));
      expect(yield* ProblemReports.list(projectId, null, 50)).toEqual([
        {
          id: "r1",
          cardId: "card-1",
          cardTitle: "Card card-1",
          kind: "browser",
          message: "Chromium could not launch: sandbox denied mach-lookup",
          at: new Date(T0).toISOString(),
        },
      ]);
      expect(yield* harnessCards()).toEqual([]);
    }),
  );
});

test("the same environment kind reported again opens one Harness card with every reporting card; a third card is added once", async () => {
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "mcp", message: "e2e MCP server did not connect", nowMs: T0 });
      const title = yield* problemReportWrite(yield* card("card-2"), { id: "r2", kind: "mcp", message: "e2e MCP: connection refused", nowMs: T0 + MIN });
      expect(title).toBe(problemHarnessTitle("mcp"));
      const [opened, ...more] = yield* harnessCards();
      expect(more).toEqual([]);
      expect(opened!.column).toBe("todo");
      expect(opened!.title).toBe(problemHarnessTitle("mcp"));
      expect(opened!.description).toContain("(card-1)");
      expect(opened!.description).toContain("(card-2)");
      expect(opened!.description).toContain("e2e MCP: connection refused");
      yield* problemReportWrite(yield* card("card-3"), { id: "r3", kind: "mcp", message: "again", nowMs: T0 + 2 * MIN });
      yield* problemReportWrite(yield* card("card-3"), { id: "r4", kind: "mcp", message: "and again", nowMs: T0 + 3 * MIN });
      const [same] = yield* harnessCards();
      expect(same!.id).toBe(opened!.id);
      expect(same!.description.split("(card-3)").length - 1).toBe(1);
    }),
  );
});

test("one card reporting the same environment kind twice opens no Harness card: it takes a second card", async () => {
  // Review of the report-a-problem card: one agent's two "mcp" reports for one flaky connection
  // opened "Harness: agents report …", which says card agents keep reporting it.
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "mcp", message: "e2e MCP did not connect", nowMs: T0 });
      expect(yield* problemReportWrite(yield* card("card-1"), { id: "r2", kind: "mcp", message: "still not", nowMs: T0 + MIN })).toBeNull();
      expect(yield* harnessCards()).toEqual([]);
      expect(yield* problemReportWrite(yield* card("card-2"), { id: "r3", kind: "mcp", message: "here too", nowMs: T0 + 2 * MIN })).toBe(
        problemHarnessTitle("mcp"),
      );
      const [opened] = yield* harnessCards();
      expect(opened!.description).toContain("(card-1)");
      expect(opened!.description).toContain("(card-2)");
    }),
  );
});

test("reports a Done harness card already held do not count again: one new report does not reopen it", async () => {
  // Harness card -6 (2026-12-12): the first report after the "MCP did not connect" card merged
  // reopened it at once with all 12 old reports. Real time: the card's Done time is wall-clock.
  const t = Date.now() - 60 * MIN;
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t });
      yield* problemReportWrite(yield* card("card-2"), { id: "r2", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t + MIN });
      const [first] = yield* harnessCards();
      expect(first).toBeDefined();
      yield* Cards.move(first!.id, "done", "z0");
      const now = Date.now() + MIN;
      expect(yield* problemReportWrite(yield* card("card-3"), { id: "r3", kind: "mcp", message: "once more", nowMs: now })).toBeNull();
      expect((yield* harnessCards()).map((c) => c.column)).toEqual(["done"]);
      // Two new reports after it: the problem is back, so a new card opens with only those.
      expect(yield* problemReportWrite(yield* card("card-1"), { id: "r4", kind: "mcp", message: "back again", nowMs: now + MIN })).toBe(
        problemHarnessTitle("mcp"),
      );
      const reopened = (yield* harnessCards()).find((c) => c.column === "todo");
      expect(reopened!.description).toContain("(card-3)");
      expect(reopened!.description).toContain("back again");
      expect(reopened!.description).not.toContain("(card-2)");
    }),
  );
});

test("an app built before a Done harness card's fix reopens nothing; a build after it does", async () => {
  // Harness card -7 (2026-12-12): the installed app, built at 04:53, predated six merged "MCP did
  // not connect" fixes; its test turns kept failing the same way and reopened the card each round.
  const t = Date.now() - 60 * MIN;
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t });
      yield* problemReportWrite(yield* card("card-2"), { id: "r2", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t + MIN });
      const [first] = yield* harnessCards();
      yield* Cards.move(first!.id, "done", "z0");
      const now = Date.now() + MIN;
      const stale = new Date(t - 60 * MIN).toISOString();
      yield* problemReportWrite(yield* card("card-3"), { id: "r3", kind: "mcp", message: "stale 1", nowMs: now, builtAt: stale });
      expect(yield* problemReportWrite(yield* card("card-1"), { id: "r4", kind: "mcp", message: "stale 2", nowMs: now + MIN, builtAt: stale })).toBeNull();
      expect((yield* harnessCards()).map((c) => c.column)).toEqual(["done"]);
      // Both reports are still on record (Metrics), only the card stays shut.
      expect((yield* ProblemReports.list(projectId, new Date(now - MIN).toISOString(), 50)).map((r) => r.id)).toEqual(["r4", "r3"]);
      // A build made after the fix: the stale reports never count toward reopening, so one fresh
      // report alone does not reopen it; a second does (the problem is real).
      const fresh = new Date(now + MIN).toISOString();
      expect(yield* problemReportWrite(yield* card("card-2"), { id: "r5", kind: "mcp", message: "fresh", nowMs: now + 2 * MIN, builtAt: fresh })).toBeNull();
      expect(yield* problemReportWrite(yield* card("card-3"), { id: "r6", kind: "mcp", message: "fresh again", nowMs: now + 3 * MIN, builtAt: fresh })).toBe(
        problemHarnessTitle("mcp"),
      );
      // The reopened card's evidence is the fresh builds' only.
      const reopened = (yield* harnessCards()).find((c) => c.column !== "done")!;
      expect(reopened.description).not.toContain("stale");
    }),
  );
});

test("a build made after the harness card moved to Done is not stale because a later write touched that card", async () => {
  // Review of harness card -7: the fix time was the Done card's updated_at, which any later write
  // (a progress note, a harness streak, a thread) bumps, so a build made after the real move into
  // Done read as stale and its reports, a real regression included, opened nothing.
  const t = Date.now() - 60 * MIN;
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t });
      yield* problemReportWrite(yield* card("card-2"), { id: "r2", kind: "mcp", message: "e2e MCP: Connection closed", nowMs: t + MIN });
      const [first] = yield* harnessCards();
      yield* Cards.move(first!.id, "done", "z0");
      yield* Effect.sleep("30 millis");
      const builtAt = new Date().toISOString();
      yield* Effect.sleep("30 millis");
      // Something writes the Done card after the build: its updated_at moves past builtAt.
      yield* Cards.setHarness(first!.id, null, 0);
      yield* Cards.setAutoRounds(first!.id, 1);
      const now = Date.now() + MIN;
      yield* problemReportWrite(yield* card("card-3"), { id: "r3", kind: "mcp", message: "still broken 1", nowMs: now, builtAt });
      expect(yield* problemReportWrite(yield* card("card-1"), { id: "r4", kind: "mcp", message: "still broken 2", nowMs: now + MIN, builtAt })).toBe(
        problemHarnessTitle("mcp"),
      );
      expect((yield* harnessCards()).map((c) => c.column).sort()).toEqual(["done", "todo"]);
    }),
  );
});

test("builtBeforeLastFix: only a known build time earlier than a known Done time", () => {
  expect(builtBeforeLastFix("2026-12-12T01:53:00.000Z", "2026-12-12T10:16:04.000Z")).toBe(true);
  expect(builtBeforeLastFix("2026-12-12T11:00:00.000Z", "2026-12-12T10:16:04.000Z")).toBe(false);
  expect(builtBeforeLastFix(null, "2026-12-12T10:16:04.000Z")).toBe(false);
  expect(builtBeforeLastFix("", "2026-12-12T10:16:04.000Z")).toBe(false);
  expect(builtBeforeLastFix("2026-12-12T01:53:00.000Z", null)).toBe(false);
});

test("the task's own problems and reports outside the window open no Harness card", async () => {
  await boot(
    Effect.gen(function* () {
      yield* problemReportWrite(yield* card("card-1"), { id: "r1", kind: "task", message: "the brief contradicts itself", nowMs: T0 });
      expect(yield* problemReportWrite(yield* card("card-2"), { id: "r2", kind: "task", message: "same", nowMs: T0 + MIN })).toBeNull();
      yield* problemReportWrite(yield* card("card-1"), { id: "r3", kind: "dependencies", message: "node_modules missing", nowMs: T0 });
      const later = T0 + PROBLEM_REPEAT_WINDOW_MS + MIN;
      expect(yield* problemReportWrite(yield* card("card-2"), { id: "r4", kind: "dependencies", message: "again", nowMs: later })).toBeNull();
      expect(yield* harnessCards()).toEqual([]);
      // Metrics lists them newest first, a window keeps only its own.
      expect((yield* ProblemReports.list(projectId, null, 50)).map((r) => r.id)).toEqual(["r4", "r2", "r3", "r1"]);
      expect((yield* ProblemReports.list(projectId, new Date(T0 + 30_000).toISOString(), 50)).map((r) => r.id)).toEqual(["r4", "r2"]);
    }),
  );
});
