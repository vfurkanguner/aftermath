// Review: never block on missing e2e evidence (owner 2026-12-09, the `dragCard` hotfix `c4a978c9`).
// A review sandbox cannot launch the app and the Test stage only runs after an approve, so a review
// that asked for changes because "no e2e run exists" deadlocked the card until its rounds ran out.
//
// How it can fail (written before the tests):
// - a review whose only findings ask for a run still sends the card back to In progress;
// - a blocker that only says "no e2e run exists" (not marked as evidence) is accepted;
// - the review's test instructions are lost: the test turn is not told them, or the suite does not
//   get the extra spec and the repeat count;
// - a real code blocker beside an evidence finding stops blocking.
//
// The agent is the scripted one (`fixtures/agent/phase-13-pipeline`): a card's title picks the
// fixture its implement run, its review and its test turn play. Evidence holds ids, states and
// counts only.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, makeBoardRepo, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { storedEvents } from "./helpers/phase9";
import {
  detailOf,
  disposeP13,
  newP13Tracker,
  type P13Env,
  p13,
  setupP13,
  setupP13E2e,
  TEST_RUN_MS,
  UI_MS,
  waitColumn,
} from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, prompts, runsOf, waitRuns } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const PIPELINE_MS = PIPELINE_TURN_MS * 6;
const POLL = { intervals: [250] };
/** An approve in a repo with no e2e setup: the card waits in Test (e2e) with `test-error`. */
const APPROVED_RUNS = ["test:failed", "review:completed", "first:completed"];
const REVIEW_APPROVED_LINE = "Review approved → Test (e2e)";
/** `EVIDENCE_NOT_A_BLOCKER`'s core (packages/server/src/kanban/review-tool.ts). */
const EVIDENCE_REFUSAL = "is never a blocker or major finding";
/** The test turn's intro to the review's instructions (`TEST_INSTRUCTIONS_INTRO`, prompt.ts). */
const TEST_INSTRUCTIONS_INTRO = "The review that approved this card asked the Test stage for this verification:";
/** What the suite is told (`E2E_TEST_INSTRUCTIONS`): the review's spec, run 3 times. */
const TOLD = JSON.stringify({ specs: ["tests/home.e2e.ts"], repeatEach: 3 });

type TestInstructionView = { spec?: string; repeat?: number; note?: string };
type ReportView = { verdict: string; findings: { text: string; severity: string }[]; testInstructions?: TestInstructionView[] };
const reportOf = async (e: P13Env, cardId: string): Promise<ReportView | null> =>
  ((await pipelineDetail(e, cardId)).review?.report ?? null) as ReportView | null;

/** The tool results (text) of the card's newest review thread. */
const reviewToolResults = async (e: P13Env, cardId: string): Promise<{ text: string; isError: boolean }[]> => {
  const threadId = (await pipelineDetail(e, cardId)).review?.threadId ?? null;
  if (threadId === null) return [];
  return storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "tool-result")
    .map((ev) => ({ text: String(ev.body.output ?? ""), isError: ev.body.isError === true }));
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

// A review whose only findings are evidence ones is an approve; the Test stage gets its
// instructions: the test turn is told them, and the suite gets the extra spec and the repeat count.
test("review-evidence-only-approves-and-test-applies-instructions", async () => {
  test.setTimeout(PIPELINE_MS + TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr, PIPELINE_ENV);
  // A stand-in E2E command: it passes only when the board told it the review's spec and repeat.
  const tool = join(e.repo, "tools", "told-report.mjs");
  mkdirSync(join(e.repo, "tools"), { recursive: true });
  writeFileSync(
    tool,
    `import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
mkdirSync(output, { recursive: true });
const told = process.env.E2E_TEST_INSTRUCTIONS ?? "none";
const ok = told === ${JSON.stringify(TOLD)};
const result = { titlePath: ["told " + told], file: "tests/home.e2e.ts", selected: true, status: ok ? "passed" : "failed",
  attempts: [ok ? {} : { error: { message: "told " + told } }] };
writeFileSync(join(output, "report.json"), JSON.stringify({ schemaVersion: "report-1",
  run: { durationMs: 1, results: [result], summary: { selected: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1 } } }));
process.exit(ok ? 0 : 1);
`,
  );
  // Risk policy (2026-12-12): the fixture's implement run writes only `card.txt`, which the
  // built-in default reads as docs only, i.e. light (Review → Merge, no Test). This test is about
  // Review → Test, so the project's policy (read at the card's base) makes every path normal.
  writeFileSync(join(e.repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", "tools/told-report.mjs", ".aftermath-risk.json"], { cwd: e.repo });
  execFileSync("git", ["commit", "-q", "-m", "told-report"], { cwd: e.repo });
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, e2eCommand: "node tools/told-report.mjs" });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  // The Merge column's queue runs default checks that cannot pass in the fixture repo (the card
  // would go back to work from Merge): this test is about Review → Test → Done, so the queue is off
  // and Merge is passed through (as in `pipeline-test-without-approval-owner-done`).
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);

  const title = "pipe-evidence one";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  // Never back to In progress: the review approves, the suite runs with the instructions, Done.
  await waitColumn(e.page, title, "done", PIPELINE_MS + TEST_RUN_MS);
  await expect(card(e.page, title)).toHaveAttribute("data-column", "done", { timeout: UI_MS });

  const d = await pipelineDetail(e, c.id);
  const report = (await reportOf(e, c.id))!;
  expect(report.verdict).toBe("approve");
  expect(report.findings).toEqual([]);
  expect(report.testInstructions).toEqual([
    { spec: "tests/home.e2e.ts", repeat: 3, note: "EVIDENCE-NOTE: run the home spec 3 times" },
    { note: "EVIDENCE-RUN: no e2e run exists on this HEAD" },
    { spec: "tests/home.e2e.ts", note: "EVIDENCE-3X: the required 3x verification is missing" },
  ]);
  expect(d.activity.map((a) => a.text)).toContain(REVIEW_APPROVED_LINE);
  expect(d.runs.map((r) => r.kind)).not.toContain("fix");
  // The suite was told the spec and the repeat count (its stand-in passes only then).
  const tests = (await detailOf(e, c.id)).testReport;
  expect(tests, JSON.stringify(tests)).toMatchObject({ passed: 1, failed: 0 });
  // The test turn (on the card's own thread) was told the review's instructions.
  const testPrompt = prompts(e, d.card.threadId!).find((p) => p.includes(TEST_INSTRUCTIONS_INTRO)) ?? "";
  expect(testPrompt).toContain("spec `tests/home.e2e.ts`, repeat 3×");
  expect(testPrompt).toContain("EVIDENCE-NOTE: run the home spec 3 times");
  await screenshot(e.page, "review-evidence-only-approves-and-test-applies-instructions", "done");
  evidence("review-evidence-only-approves-and-test-applies-instructions", {
    cardId: c.id,
    runs: await runsOf(e, c.id),
    verdict: report.verdict,
    instructions: report.testInstructions?.length ?? 0,
    suitePassed: true,
  });
});

/**
 * A board repo whose risk policy makes every path normal: the pipeline fixtures change only
 * `card.txt`, which the built-in default reads as docs only (light: an approve goes to Merge, not
 * Test). Committed before any card starts, so it is the cards' base policy.
 */
const makeNormalRiskRepo = (): string => {
  const repo = makeBoardRepo();
  writeFileSync(join(repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", ".aftermath-risk.json"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "risk policy"], { cwd: repo });
  return repo;
};

// An unmarked blocker that only says no run exists is refused with the way forward; the reviewer
// then approves with test instructions.
test("review-evidence-unmarked-blocker-refused", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV, makeNormalRiskRepo);
  // AFT-563: this repo has no e2e, so a normal approve would skip Test unless e2e is required;
  // this test checks the approve's Test instructions on its way into Test.
  expect((await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, requireE2e: true })).ok).toBe(true);
  const title = "pipe-evrefuse one";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, APPROVED_RUNS);
  await expect(card(e.page, title)).toHaveAttribute("data-column", "test", { timeout: UI_MS });

  const errors = (await reviewToolResults(e, c.id)).filter((r) => r.isError).map((r) => r.text);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(EVIDENCE_REFUSAL);
  expect(errors[0]).toContain("testInstructions");
  const report = (await reportOf(e, c.id))!;
  expect(report.verdict).toBe("approve");
  expect(report.findings).toEqual([]);
  expect(report.testInstructions).toEqual([{ repeat: 5, note: "EVIDENCE-5X: run the drag spec 5 times" }]);
  evidence("review-evidence-unmarked-blocker-refused", { cardId: c.id, runs: await runsOf(e, c.id), refused: errors.length });
});

// A real code blocker still blocks; the evidence finding beside it never becomes a finding, and a
// `changes` verdict carries no test instructions.
test("review-evidence-code-blocker-still-blocks", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  const title = "pipe-evmixed one";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  // Read in one detail, as soon as the fix run starts (before any second review).
  await expect
    .poll(
      async () => {
        const d = await pipelineDetail(e, c.id);
        const report = (d.review?.report ?? null) as ReportView | null;
        return {
          column: d.card.column,
          newest: d.runs[0]?.kind ?? null,
          verdict: report?.verdict ?? null,
          findings: report?.findings.map((f) => `${f.severity}:${f.text}`) ?? null,
          instructions: report?.testInstructions ?? null,
        };
      },
      { timeout: PIPELINE_MS, ...POLL },
    )
    .toEqual({
      column: "in_progress",
      newest: "fix",
      verdict: "changes",
      findings: ["blocker:EVIDENCE-CODE: drop returns -1 for an empty column"],
      instructions: null,
    });
  await expect(card(e.page, title)).toHaveAttribute("data-column", "in_progress", { timeout: UI_MS });
  evidence("review-evidence-code-blocker-still-blocks", { cardId: c.id, runs: await runsOf(e, c.id), verdict: "changes" });
});
