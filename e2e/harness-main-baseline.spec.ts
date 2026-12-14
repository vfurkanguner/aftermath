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
       ON CONFLICT (project_id, name) DO UPDATE SET failed = excluded.failed, sha = excluded.sha, source = excluded.source, at = excluded.at`,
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

// Harness 2026-12-14 (card "main's test baseline is empty"): `main_test_results` had 0 rows. The
// adapter's main check (the failed tests re-run at main's head) ran only on whole-suite card runs,
// and card runs are affected-only, so nothing ever fed the baseline. Now every card run asks main;
// here a stand-in suite reports that main check (`run.mainCheck`) as the adapter does, with an
// empty baseline: the harness records it, then decides.
//
// How it could fail (written before the code): the main check is not recorded, so the failure stays
// unknown → a fix round for the test red on main (rounds spent), and no fix round line naming main
// for the test that passes there; or `main_test_results` stays empty.
const MAIN_CHECK_SUITE = `// A stand-in e2e command: one failed test, and the adapter's main check of it at main's head.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
mkdirSync(output, { recursive: true });
const onMain = readFileSync("on-main.txt", "utf8").trim();
const head = (b) => { try { return execFileSync("git", ["rev-parse", "--verify", "-q", b], { encoding: "utf8" }).trim(); } catch { return ""; } };
const sha = head("refs/heads/main") || head("refs/heads/master");
const name = "tests/home.e2e.ts › greets the owner";
const results = [{ file: "tests/home.e2e.ts", titlePath: ["greets the owner"], selected: true, status: "failed", attempts: [{ error: { message: "expected hello" } }] }];
writeFileSync(join(output, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: {
    durationMs: 10,
    results,
    summary: { selected: 1, passed: 0, failed: 1 },
    mainCheck: { sha, passed: onMain === "green" ? [name] : [], failed: onMain === "red" ? [name] : [] },
  },
}));
process.exit(1);
`;

/** Main's baseline row of one test (`main_test_results`), or null. */
const baselineRow = (e: P13Env, name: string): { failed: number; sha: string; source: string } | null => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT failed, sha, source FROM main_test_results WHERE project_id = ? AND name = ?").get(e.projectId, name) as
      | { failed: number; sha: string; source: string }
      | undefined;
    return row ?? null;
  } finally {
    db.close();
  }
};

/**
 * Commits `on-main.txt` (what the stand-in's main check says) on main; returns main's new sha.
 * "unrun": the test never ran at main (a spec main lacks, a title the --grep missed): the adapter
 * lists it in neither `passed` nor `failed` (review f7ba5cd18).
 */
const setOnMain = (e: P13Env, verdict: "red" | "green" | "unrun"): string => {
  writeFileSync(join(e.repo, "on-main.txt"), `${verdict}\n`);
  execFileSync("git", ["add", "on-main.txt"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `main is ${verdict}`], { cwd: e.repo });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.repo }).toString().trim();
};

/**
 * Through Review to Test, whose stand-in suite fails one test. The same scripted flow as
 * `failingTestRun` above (the pipe-testfail fixture, the default test turn): only the E2E command
 * differs.
 */
async function testRun(e: P13Env, title: string) {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => (await runsOf(e, c.id)).find((r) => r.startsWith("test:")) ?? "none", { timeout: TEST_RUN_MS * 2, ...POLL })
    .toMatch(/^test:(?!running|queued|pending)/);
  return c;
}

test("main-baseline-fed-by-the-main-check-red-on-main-costs-no-round-green-on-main-a-fix-round", async () => {
  test.setTimeout(TEST_RUN_MS * 8);
  const t = "main-baseline-fed-by-the-main-check-red-on-main-costs-no-round-green-on-main-a-fix-round";
  const e = withNormalRisk(await setupP13E2e(tr, PIPELINE_ENV));
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  writeFileSync(join(e.repo, "main-check-suite.mjs"), MAIN_CHECK_SUITE);
  execFileSync("git", ["add", "main-check-suite.mjs"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "stand-in suite"], { cwd: e.repo });
  // Outside the sandbox, as the other stand-in suites run: it reads main's head with git (the
  // repo's .git, outside the card's worktree), and a sandboxed read would leave it no sha.
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, e2eCommand: "node main-check-suite.mjs" });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  const name = "tests/home.e2e.ts › greets the owner";
  expect(baselineRow(e, name), "the baseline starts empty").toBeNull();

  // 1. Red on main (main's check fails it too): recorded, not the card's, and no round spent.
  const redSha = setOnMain(e, "red");
  const red = await testRun(e, "pipe-testfail main check red");
  await expect.poll(async () => (await pipelineDetail(e, red.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  const redDetail = await pipelineDetail(e, red.id);
  expect(redDetail.activity.map((a) => a.text)).toContain(
    `Red on main: “${name}” also fails on main at ${redSha.slice(0, 7)} → not blocking, listed in the test report`,
  );
  expect(redDetail.autoRounds, redDetail.activity.map((a) => a.text).join("\n")).toBe(0);
  expect(baselineRow(e, name)).toEqual({ failed: 1, sha: redSha, source: "main-check" });
  expect(lastReport(e, red.id)).toMatchObject({ failed: 0, failures: [] });
  await screenshot(e.page, t, "red-on-main-done");

  // 2. Green on main (main's check passes it): the card's own → a fix round at once, naming main.
  const greenSha = setOnMain(e, "green");
  const own = await testRun(e, "pipe-testfail main check green");
  const ownLine = `Own failure: “${name}” passes on main at ${greenSha.slice(0, 7)} → back to the agent as a fix round`;
  await expect.poll(async () => (await pipelineDetail(e, own.id)).activity.map((a) => a.text), { timeout: TEST_RUN_MS, ...POLL }).toContain(ownLine);
  await expect.poll(async () => (await pipelineDetail(e, own.id)).autoRounds, { timeout: TEST_RUN_MS, ...POLL }).toBe(1);
  expect(baselineRow(e, name)).toEqual({ failed: 0, sha: greenSha, source: "main-check" });
  await screenshot(e.page, t, "green-on-main-fix-round");
  await rpcMove(e.page, own.id, "backlog", 0, true);

  // 3. Never ran at main (review f7ba5cd18): the main check names it in neither list, so the
  // nightly's red row stays. Before the fix the adapter called it passed, the row became green and
  // the card got an "own" fix round for a test red on main.
  const unrunSha = setOnMain(e, "unrun");
  seedBaseline(e, name, true, unrunSha);
  const unrun = await testRun(e, "pipe-testfail main check unrun");
  await expect.poll(async () => (await pipelineDetail(e, unrun.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  const unrunDetail = await pipelineDetail(e, unrun.id);
  const unrunLines = unrunDetail.activity.map((a) => a.text);
  expect(unrunLines).toContain(`Red on main: “${name}” also fails on main at ${unrunSha.slice(0, 7)} → not blocking, listed in the test report`);
  expect(unrunLines.some((l) => l.startsWith("Own failure: "))).toBe(false);
  expect(unrunDetail.autoRounds, unrunLines.join("\n")).toBe(0);
  expect(baselineRow(e, name)).toEqual({ failed: 1, sha: unrunSha, source: "nightly" });
  await screenshot(e.page, t, "unrun-on-main-nightly-red-kept");
  evidence(t, { name, redSha, greenSha, unrunSha, red: red.id, own: own.id, unrun: unrun.id });
});
