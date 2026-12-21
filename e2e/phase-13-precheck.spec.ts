// 2026-12-11: card agents run their affected e2e tests before review (`board_run_e2e`). A card's
// implement turn (the scripted agent's `precheck` fixture) asks the harness to run the project's
// E2E command in the card's worktree, outside the sandbox, on the shared test slots, and gets the
// result back as the tool's answer: pass or fail, the failing tests, and where the report is.
//
// How this can fail (written before the code):
// - the tool is not offered to a card turn, or is offered and hangs (the turn never ends);
// - it runs while the owner keeps the suite in the sandbox (Electron cannot start there);
// - the result does not say pass or fail, or the report is somewhere the agent cannot read;
// - the run is not counted in the card's test time, or it moves the card (the Test stage must still run).
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; the suite is the
// real `e2e` CLI on the fixture web project (a Vite page, locator assertions only).
import { expect, test } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rawRpc } from "./helpers/observe";
import { rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { storedEvents, waitTurnEnd } from "./helpers/phase9";
import { detailOf, disposeP13, newP13Tracker, p13, setupP13E2e, TEST_RUN_MS, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const TOOL = "mcp__aftermath-board__board_run_e2e";
/** `kanban/precheck.ts` copy. */
const COPY_SANDBOXED =
  "Pre-review e2e runs need “Run the test suite outside the sandbox” on for this project (Board → Tests): the owner's choice. The Test stage runs the tests after review.";
/** AFT-595: every run says what it was; the round's first unlabelled run is the card's run. */
const ACTIVITY_PREFIX = "Card's run: ran its affected e2e tests before review (asked by Claude): ";
/** A bug card's unlabelled run (with or without its fix is not said). */
const RUN_UNSAID = "Run not labelled (with or without the fix not said)";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const setTestSettings = async (e: P13Env, payload: Record<string, unknown>): Promise<void> => {
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, ...payload });
  expect(exit.ok, `SetTestSettings ${JSON.stringify(exit)}`).toBe(true);
};

/** Starts the card's implement run and waits for its turn (and so its `board_run_e2e` call) to end; the call's result. */
async function runCard(e: P13Env, title: string, type?: "bug"): Promise<{ cardId: string; output: string; isError: boolean }> {
  const c = await rpcCard(e.page, e.projectId, title);
  if (type !== undefined) {
    const set = await rawRpc(e.page, "SetCardFields", { cardId: c.id, type });
    expect(set.ok, `SetCardFields ${JSON.stringify(set)}`).toBe(true);
  }
  await rpcMove(e.page, c.id, "in_progress", 0);
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, c.id)).card.threadId;
        return threadId !== null;
      },
      { timeout: TEST_RUN_MS, ...POLL },
    )
    .toBe(true);
  await waitTurnEnd(e.dataDir, threadId!, undefined, TEST_RUN_MS);
  const events = storedEvents(e.dataDir, threadId!);
  const call = events.find((ev) => ev.type === "tool-call" && ev.body.name === TOOL);
  expect(call, "the card's turn called board_run_e2e").toBeDefined();
  const result = events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call!.body.toolCallId);
  expect(result, "board_run_e2e answered").toBeDefined();
  return { cardId: c.id, output: String(result!.body.output), isError: result!.body.isError === true };
}

test("precheck-card-run-gets-result", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupP13E2e(tr);

  // The owner keeps the suite in the sandbox (the default): refused with why, nothing runs.
  const sandboxed = await runCard(e, "precheck while sandboxed");
  expect([sandboxed.isError, sandboxed.output]).toEqual([true, COPY_SANDBOXED]);

  // Outside the sandbox: the card's affected tests run and the turn gets the result.
  await setTestSettings(e, { suiteUnsandboxed: true });
  const ran = await runCard(e, "precheck the affected tests");
  expect(ran.isError, ran.output).toBe(false);
  const result = JSON.parse(ran.output) as {
    run?: string;
    result: string;
    passed: number;
    failed: number;
    reportPath?: string;
    runsLeftThisRound: number;
    note: string;
  };
  expect(result).toMatchObject({ run: "Card's run", result: "passed", failed: 0, runsLeftThisRound: 1 });
  expect(result.passed).toBeGreaterThan(0);
  expect(result.note).toContain("Test stage still runs");
  // The report sits in the card's own worktree, where its agent can read it.
  const d = await detailOf(e, ran.cardId);
  expect(result.reportPath).toBeDefined();
  expect(existsSync(result.reportPath!)).toBe(true);
  expect(realpathSync(result.reportPath!).startsWith(`${realpathSync(d.worktree!.path)}/.aftermath/e2e-precheck/`)).toBe(true);
  // It never moved the card into Test, and the card says what ran.
  expect(d.card.column).not.toBe("test");
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  const activity = (db.prepare("SELECT text FROM card_activity WHERE card_id = ? ORDER BY at").all(ran.cardId) as { text: string }[]).map((a) => a.text);
  db.close();
  expect(activity.some((t) => t.startsWith(`${ACTIVITY_PREFIX}Passed:`)), activity.join("\n")).toBe(true);

  // It counts toward the card's test time in Metrics, marked as a pre-review run.
  const metrics = await rpcDetailed(e.page, "BoardMetrics", { projectId: e.projectId });
  expect(metrics.ok).toBe(true);
  const cards = (metrics.ok ? (metrics.value as { cards: { cardId: string; testRuns: { precheck?: boolean; passed: boolean | null }[] }[] }).cards : []);
  const testRuns = cards.find((c) => c.cardId === ran.cardId)?.testRuns ?? [];
  expect(testRuns).toEqual([expect.objectContaining({ precheck: true, passed: true })]);
  evidence("precheck-card-run-gets-result", { sandboxedRefused: true, result: result.result, reportInWorktree: true, counted: true });
});

// Harness 2026-12-14 (agents reported `board_run_e2e` hanging until the turn's watchdog, and a bug
// card running out of runs before it could see its regression test fail and pass). In the real
// app, the call is bounded by the turn's own time limit (90 min by default: far from refusing) and
// a bug card's round has three runs, so after one it has two left; a feature card has one.
test("precheck-bug-card-gets-a-third-run", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setTestSettings(e, { suiteUnsandboxed: true });
  const ran = await runCard(e, "precheck a bug fix", "bug");
  expect(ran.isError, ran.output).toBe(false);
  const result = JSON.parse(ran.output) as { run?: string; result: string; failed: number; runsLeftThisRound: number };
  // AFT-595: the fixture says nothing about its fix, so a bug card's run says it is not labelled.
  expect(result).toMatchObject({ run: RUN_UNSAID, result: "passed", failed: 0, runsLeftThisRound: 2 });
  const d = await detailOf(e, ran.cardId);
  expect(d.card.column).not.toBe("test");
  evidence("precheck-bug-card-gets-a-third-run", { result: result.result, runsLeftThisRound: result.runsLeftThisRound });
});

// Harness 2026-12-14 (the dock-tabs card's `board_run_e2e`: "the runner hung after the tests ended,
// no output, no CPU for 10 min", its report.json written). The E2E runner here writes a passing
// report, leaves a process behind that still holds its output (as an app or server it started
// would), and exits. The run must end on the runner's exit: the call answers "passed" well inside
// the turn, and the leftover is killed. Before the fix the board waited for the output to close,
// so the call hung until the 10 min no-progress stop (past this test's turn wait) and then came
// back as a stopped run, not a pass.
test("precheck-run-ends-when-the-runner-exits-leaving-a-process", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  const scratch = mkdtempSync(join(tmpdir(), "p13-leftover-"));
  const pidFile = join(scratch, "leftover.pid");
  const runner = join(scratch, "runner.cjs");
  const report = {
    schemaVersion: "report-1",
    run: {
      durationMs: 500,
      results: [{ titlePath: ["leftover", "ran"], file: "leftover.spec.ts", status: "passed" }],
      summary: { selected: 1, passed: 1, failed: 0 },
    },
  };
  writeFileSync(
    runner,
    `const fs = require("node:fs");
const path = require("node:path");
const out = path.resolve(process.argv[process.argv.indexOf("--output") + 1]);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(report))});
const left = require("node:child_process").spawn("/bin/sleep", ["300"], { stdio: "inherit" });
left.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(left.pid));
console.log("1 passed");
process.exit(0);
`,
  );
  try {
    await setTestSettings(e, { suiteUnsandboxed: true, e2eCommand: `'${process.execPath}' '${runner}'` });
    const started = Date.now();
    const ran = await runCard(e, "precheck with a runner that leaves a process");
    expect(ran.isError, ran.output).toBe(false);
    const result = JSON.parse(ran.output) as { result: string; failed: number };
    expect(result).toMatchObject({ result: "passed", failed: 0 });
    expect(Date.now() - started).toBeLessThan(TEST_RUN_MS);
    // The process the runner left behind is killed with the run's tree.
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(alive, { timeout: 15_000, ...POLL }).toBe(false);
    evidence("precheck-run-ends-when-the-runner-exits-leaving-a-process", { result: result.result, leftoverKilled: true });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** `kanban/precheck.ts` `precheckNoTimeCopy(0)`: a turn with under the 5 min margin left. */
const COPY_NO_TIME =
  "This turn has too little time left for an e2e run (0 min before it must end; a run needs at least 10). Hand the card in: the Test stage runs them after review.";

// The real tool path reads the turn's time left from the live turn and the watchdog's limit. With
// a 1 min implement limit there is less than the margin left, so the call answers at once with
// why, instead of waiting for a slot past the turn's end (the reported hang). Were the turn's time
// not found, the suite (outside the sandbox here) would run and pass instead.
test("precheck-refused-when-the-turn-has-too-little-time", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setTestSettings(e, { suiteUnsandboxed: true });
  const set = await rawRpc(e.page, "SetBoardSettings", {
    watchdog: { idleMin: 20, implementMin: 1, reviewMin: 30, testMin: 45, suiteIdleMin: 10 },
  });
  expect(set.ok, `SetBoardSettings ${JSON.stringify(set)}`).toBe(true);
  const ran = await runCard(e, "precheck with a short turn");
  expect([ran.isError, ran.output]).toEqual([true, COPY_NO_TIME]);
  // Nothing ran: no pre-review run in the card's test time.
  const metrics = await rpcDetailed(e.page, "BoardMetrics", { projectId: e.projectId });
  expect(metrics.ok).toBe(true);
  const cards = metrics.ok ? (metrics.value as { cards: { cardId: string; testRuns: unknown[] }[] }).cards : [];
  expect(cards.find((c) => c.cardId === ran.cardId)?.testRuns ?? []).toEqual([]);
  evidence("precheck-refused-when-the-turn-has-too-little-time", { refused: true });
});

/** `kanban/precheck.ts` `precheckErroredCapCopy(PRECHECK_ERRORED_RUNS_PER_ROUND)`. */
const COPY_ERRORED_CAP =
  "This round's e2e runs already errored 3 times without judging the change, the most per round. Read the errors: if your change causes them (the app does not start, the command fails), fix that and hand the card in; if they are not your change's, report them with board_report_problem. The Test stage runs the tests after review.";

// Follow-ups 2026-12-14: an errored run (the suite could not judge the change) does not use up the
// round's runs, since many errors are the harness's. But an error the change causes repeats on
// every call, and each call takes a shared test slot outside the sandbox, so a round gets at most
// three errored runs. The scripted agent (`precheck-errors` fixture) calls the tool four times in
// one turn with an E2E command that exits at once: three errors, then a refusal saying why.
// Without the cap the fourth call would run (and error) again.
test("precheck-errored-runs-are-capped-per-round", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setTestSettings(e, { suiteUnsandboxed: true, e2eCommand: "node -e 'process.exit(3)'" });
  const c = await rpcCard(e.page, e.projectId, "precheck-errors until the round's cap");
  await rpcMove(e.page, c.id, "in_progress", 0);
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, c.id)).card.threadId;
        return threadId !== null;
      },
      { timeout: TEST_RUN_MS, ...POLL },
    )
    .toBe(true);
  await waitTurnEnd(e.dataDir, threadId!, undefined, TEST_RUN_MS);
  const events = storedEvents(e.dataDir, threadId!);
  const calls = events.filter((ev) => ev.type === "tool-call" && ev.body.name === TOOL);
  expect(calls, "the card's turn called board_run_e2e four times").toHaveLength(4);
  const answers = calls.map((call) => {
    const result = events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call.body.toolCallId);
    expect(result, "board_run_e2e answered").toBeDefined();
    return { output: String(result!.body.output), isError: result!.body.isError === true };
  });

  // Three errored runs: each says it could not judge the change; the round's runs stay until the
  // errored ones reach their own cap, then none are left.
  const errored = answers.slice(0, 3).map((a) => {
    expect(a.isError, a.output).toBe(true);
    return JSON.parse(a.output) as { result: string; summary: string; runsLeftThisRound: number };
  });
  expect(errored.map((r) => r.result)).toEqual(["error", "error", "error"]);
  expect(errored.map((r) => r.runsLeftThisRound)).toEqual([2, 2, 0]);
  for (const r of errored) expect(r.summary).toContain("could not judge the change");
  // The fourth call is refused up front, with why and what to do.
  expect(answers[3]).toEqual({ isError: true, output: COPY_ERRORED_CAP });

  // The card stays where its agent works; the Test stage still runs after review.
  const d = await detailOf(e, c.id);
  expect(d.card.column).not.toBe("test");
  evidence("precheck-errored-runs-are-capped-per-round", { errored: 3, refused: true });
});
