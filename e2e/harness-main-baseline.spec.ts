// Harness 2026-12-13 (card "compare test failures with main's baseline and re-run only the failed
// tests"): a card's Test failure is compared with the latest result of that test on main
// (`main_test_results`, written by the nightly and the adapter's main check).
//
// - Own failure: the test passes on main at a commit the card's branch has → back to the agent as
//   a fix round at once, the activity naming the test and main's sha (never "Tests failed on an old
//   main → testing again").
// - Red on main: the test fails on main too → not the card's: it is listed in the report as
//   pre-existing on main (with main's sha), does not count, and the card goes on to Done.
//
// How it could fail (written before the code): the baseline is never read, so the own failure gets
// a plain "Tests failed → fix run" with no line naming main, and the red-on-main failure sends the
// card back to In progress; or the red-on-main failure still counts in the report's `failed`.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13E2e, TEST_RUN_MS } from "./helpers/phase13";
import { PIPELINE_ENV, pipelineDetail, runsOf } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

/** Normal risk, so an approve goes to Test (the fixtures change only card.txt and a test). */
const withNormalRisk = (e: P13Env): P13Env => {
  writeFileSync(join(e.repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", ".aftermath-risk.json"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "risk policy"], { cwd: e.repo });
  return e;
};

type Report = { failed: number; failures: { name: string; message: string }[]; preExisting?: { name: string; message: string }[] };

/** The card's newest stored test report. */
const lastReport = (e: P13Env, cardId: string): Report | null => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT test_report FROM card_runs WHERE card_id = ? AND kind = 'test' AND test_report IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(cardId) as { test_report: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.test_report) as Report);
  } finally {
    db.close();
  }
};

/** Main's baseline for one test, as the nightly would write it. */
const seedBaseline = (e: P13Env, name: string, failed: boolean, sha: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO main_test_results (project_id, name, failed, sha, source, at) VALUES (?, ?, ?, ?, 'nightly', ?)
       ON CONFLICT (project_id, name) DO UPDATE SET failed = excluded.failed, sha = excluded.sha, at = excluded.at`,
    ).run(e.projectId, name, failed ? 1 : 0, sha, new Date().toISOString());
  } finally {
    db.close();
  }
};

/** Through Review to Test, whose suite fails "the card says goodbye" (the pipe-testfail fixture). */
async function failingTestRun(e: P13Env, title: string) {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => (await runsOf(e, c.id)).filter((r) => r.startsWith("test:")).length, { timeout: TEST_RUN_MS * 2, ...POLL })
    .toBe(1);
  await expect.poll(async () => (await runsOf(e, c.id)).find((r) => r.startsWith("test:")), { timeout: TEST_RUN_MS * 2, ...POLL }).not.toBe("test:running");
  return c;
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("main-baseline-own-failure-fix-round-and-red-on-main-not-blocking", async () => {
  test.setTimeout(TEST_RUN_MS * 8);
  const t = "main-baseline-own-failure-fix-round-and-red-on-main-not-blocking";
  const e = withNormalRisk(await setupP13E2e(tr, PIPELINE_ENV));
  // Merge is passed through: this is about Test deciding, not the merge queue's own checks.
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  const mainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.repo }).toString().trim();

  // 1. No baseline yet: the failure is unknown to main → a fix round, as before. Its name is the key.
  const first = await failingTestRun(e, "pipe-testfail baseline first");
  await expect.poll(async () => (await pipelineDetail(e, first.id)).autoRounds, { timeout: TEST_RUN_MS, ...POLL }).toBe(1);
  const name = lastReport(e, first.id)?.failures[0]?.name ?? "";
  expect(name).toContain("the card says goodbye");
  await rpcMove(e.page, first.id, "backlog", 0, true);

  // 2. Own failure: the test passes on main at a commit the branch has → a fix round now, named.
  seedBaseline(e, name, false, mainSha);
  const own = await failingTestRun(e, "pipe-testfail baseline own");
  const ownLine = `Own failure: “${name}” passes on main at ${mainSha.slice(0, 7)} → back to the agent as a fix round`;
  await expect.poll(async () => (await pipelineDetail(e, own.id)).activity.map((a) => a.text), { timeout: TEST_RUN_MS, ...POLL }).toContain(ownLine);
  const ownDetail = await pipelineDetail(e, own.id);
  expect(ownDetail.activity.map((a) => a.text)).toContain("Tests failed → fix run 1/3");
  expect(ownDetail.activity.some((a) => a.text.startsWith("Tests failed on an old "))).toBe(false);
  expect(ownDetail.autoRounds).toBe(1);
  expect(lastReport(e, own.id)?.failures[0]?.message).toMatch(new RegExp(`^Passes on main at ${mainSha.slice(0, 7)}\\. `));
  await screenshot(e.page, t, "own-failure");
  await rpcMove(e.page, own.id, "backlog", 0, true);

  // 3. Red on main: the test fails on main too → listed, not counted, and the card goes on to Done.
  seedBaseline(e, name, true, mainSha);
  const red = await failingTestRun(e, "pipe-testfail baseline red");
  await expect.poll(async () => (await pipelineDetail(e, red.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  const redDetail = await pipelineDetail(e, red.id);
  expect(redDetail.activity.map((a) => a.text)).toContain(
    `Red on main: “${name}” also fails on main at ${mainSha.slice(0, 7)} → not blocking, listed in the test report`,
  );
  expect(redDetail.autoRounds).toBe(0);
  expect(await runsOf(e, red.id)).toEqual(["test:completed", "review:completed", "first:completed"]);
  const report = lastReport(e, red.id);
  expect(report).toMatchObject({ failed: 0, failures: [] });
  expect(report?.preExisting?.map((f) => f.name)).toEqual([name]);
  expect(report?.preExisting?.[0]?.message).toMatch(new RegExp(`^Also fails on main at ${mainSha.slice(0, 7)}\\. `));
  await screenshot(e.page, t, "red-on-main-done");
  evidence(t, { name, mainSha, own: own.id, red: red.id });
});
