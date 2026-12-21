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
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// Follow-ups of the review of 2026-12-14 (card "main's test baseline is empty", step 3): the same
// test red on main on two cards opens the project's one "main is red" card.
// - An open card the owner made whose title names the failing spec is that card: no second one is
//   opened beside it; it only gets an activity line (f947d86ee).
// - The board's own card is made by the board: no scheduled run id is stored, only its label, and
//   it carries the board's opening line, not the nightly's (fbbb963cf).
// - A later sighting never rewrites the open card: only an activity line (f33b5a857).
//
// How it could fail (written before the code): a second "main is red: tests/home.e2e.ts" card opens
// beside the owner's; the board's card stores the card run's id as a scheduled run and the nightly's
// opening line; or the third card's sighting rewrites the description down to its own copy.
type MainRedRow = { id: string; title: string; description: string; column_id: string; created_by_task_run: string | null; created_by_label: string | null };

/** The project's cards whose title starts "main is red: " (any case). */
const mainRedRows = (e: P13Env): MainRedRow[] => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id, title, description, column_id, created_by_task_run, created_by_label FROM cards WHERE project_id = ? AND lower(title) LIKE 'main is red: %' ORDER BY rowid",
      )
      .all(e.projectId) as MainRedRow[];
  } finally {
    db.close();
  }
};

/** Moves a card to Done in the database (the owner closing it), so it is no longer open. */
const closeCard = (e: P13Env, cardId: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // Its own rank in Done: ranks are unique per column, and the Done cards above hold the low ones.
    db.prepare("UPDATE cards SET column_id = 'done', rank = ? WHERE id = ?").run(`zzzz-${cardId}`, cardId);
  } finally {
    db.close();
  }
};

test("main-red-on-cards-owner-card-reused-board-card-marked-later-sighting-only-a-line", async () => {
  test.setTimeout(TEST_RUN_MS * 12);
  const t = "main-red-on-cards-owner-card-reused-board-card-marked-later-sighting-only-a-line";
  const e = withNormalRisk(await setupP13E2e(tr, PIPELINE_ENV));
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  const gateFour = join(e.dataDir, "gate-four.go");
  // Wait for `gateFour` in card `four`'s test suite so `four` is already in `test:running` when
  // `three` opens the board's main-red card (the main-red hold pauses queued Test runs, never one
  // already running, so this reproduces two concurrent Test runs hitting the same main-red failure).
  const suiteWithGate = MAIN_CHECK_SUITE.replace(
    'const onMain = readFileSync("on-main.txt", "utf8").trim();',
    `const gate = ${JSON.stringify(gateFour)};
const branch = (() => { try { return execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim(); } catch { return ""; } })();
if (branch.includes("red-on-cards-four")) {
  const { existsSync } = await import("node:fs");
  const deadline = Date.now() + 120_000;
  while (!existsSync(gate) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}
const onMain = readFileSync("on-main.txt", "utf8").trim();`,
  );
  writeFileSync(join(e.repo, "main-check-suite.mjs"), suiteWithGate);
  execFileSync("git", ["add", "main-check-suite.mjs"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "stand-in suite"], { cwd: e.repo });
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 2 })).ok).toBe(true);
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, e2eCommand: "node main-check-suite.mjs" });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  const name = "tests/home.e2e.ts › greets the owner";
  const redSha = setOnMain(e, "red");
  const seen = `Also failing on main at ${redSha.slice(0, 10)}`;

  // 1. The owner's own card for it, in Backlog (never started): it names the spec ("home").
  const owner = await rpcCard(e.page, e.projectId, "Main is red: home greets the owner", { column: "backlog" });
  const ownerBefore = mainRedRows(e).find((r) => r.id === owner.id)!;
  expect(ownerBefore).toBeDefined();
  for (const title of ["pipe-testfail red on cards one", "pipe-testfail red on cards two"]) {
    const c = await testRun(e, title);
    await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  }
  // The second card's sighting reaches the owner's card as a line; no second card is opened.
  await expect
    .poll(async () => (await pipelineDetail(e, owner.id)).activity.map((a) => a.text).filter((l) => l.startsWith(seen)).length, {
      timeout: TEST_RUN_MS,
      ...POLL,
    })
    .toBe(1);
  expect(mainRedRows(e).map((r) => r.id)).toEqual([owner.id]);
  const ownerAfter = await pipelineDetail(e, owner.id);
  expect(ownerAfter.card.column).toBe("backlog");
  expect(mainRedRows(e).find((r) => r.id === owner.id)).toEqual(ownerBefore);
  expect(ownerAfter.activity.find((a) => a.text.startsWith(seen))?.text).toContain(name);
  await screenshot(e.page, t, "owner-card-reused");

  // 2. The owner closes theirs: start card `four` first so it is already `test:running` in slot 1
  // (waiting on `gateFour`), then run `three` in slot 2 to open the board's own main-red card.
  // A Test run queued *after* the main-red card opens is intentionally held until main is green;
  // an already-running Test run finishes and posts the later sighting line in step 3.
  closeCard(e, owner.id);
  const four = await rpcCard(e.page, e.projectId, "pipe-testfail red on cards four");
  await rpcMove(e.page, four.id, "in_progress", 0);
  await expect
    .poll(async () => (await runsOf(e, four.id)).find((r) => r.startsWith("test:")) ?? "none", { timeout: TEST_RUN_MS * 2, ...POLL })
    .toBe("test:running");
  const three = await testRun(e, "pipe-testfail red on cards three");
  await expect.poll(async () => (await pipelineDetail(e, three.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  await expect.poll(() => mainRedRows(e).filter((r) => r.id !== owner.id).length, { timeout: TEST_RUN_MS, ...POLL }).toBe(1);
  const board = mainRedRows(e).find((r) => r.id !== owner.id)!;
  expect(board.title).toBe("main is red: tests/home.e2e.ts");
  expect(board.created_by_task_run, "the board's card stores no scheduled run").toBeNull();
  expect(board.created_by_label).toBe("the board (red on main on 3 cards)");
  expect(board.description).toContain("## Seen on");
  expect(board.description).toContain("- pipe-testfail red on cards three");
  const boardLines = (await pipelineDetail(e, board.id)).activity.map((a) => a.text);
  expect(boardLines).toContain("Opened by the board: the same tests fail on main and on cards' test runs");
  expect(boardLines).not.toContain("Opened by the nightly e2e run on main");
  await screenshot(e.page, t, "board-card-opened");

  // 3. A later sighting: release `four` (already running); still one board card, its title and description untouched, one line more.
  writeFileSync(gateFour, "go\n");
  await expect.poll(async () => (await pipelineDetail(e, four.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  await expect
    .poll(async () => (await pipelineDetail(e, board.id)).activity.map((a) => a.text).filter((l) => l.startsWith(seen)).length, {
      timeout: TEST_RUN_MS,
      ...POLL,
    })
    .toBe(1);
  const after = mainRedRows(e).filter((r) => r.id !== owner.id);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ id: board.id, title: board.title, description: board.description });
  await screenshot(e.page, t, "later-sighting-only-a-line");
  evidence(t, { name, redSha, owner: owner.id, board: board.id, three: three.id, four: four.id });
});

// Harness 2026-12-15 (card "a test that also fails on main never counts against the card"): the
// auth URL and repo hygiene cards failed only on tests red on main, but main's check left those
// tests without a result ("did not run there"), so they counted against the cards: a fix round,
// hours in Test. Now such a failure runs once more at main, alone (scripts/board-e2e/main-check.mjs
// `checkAlone`), before the card is blamed. This stand-in suite runs the adapter's own judging
// (`judgeFailures`, `unseenAtMain`, `checkAlone`, the report) with main's batch run leaving the test
// without a result and its alone run as `alone.txt` on main says, then hands the board its report.
//
// How it could fail (written before the code): the failure keeps "[checked against main …: did not
// run there]", counts against the card and costs a fix round; or the alone failure is not in
// `run.mainCheck.failed`, so main's baseline never learns that main is red.
const ADAPTER = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "board-e2e")).href;
const ALONE_SUITE = `// A stand-in e2e command: one failed test, judged by the adapter's own code.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const { judgeFailures } = await import("@ADAPTER@/judge.mjs");
const { checkAlone, unseenAtMain } = await import("@ADAPTER@/main-check.mjs");
const { failedKeys, passedKeys, toReportDocument } = await import("@ADAPTER@/report.mjs");
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
mkdirSync(output, { recursive: true });
const head = (b) => { try { return execFileSync("git", ["rev-parse", "--verify", "-q", b], { encoding: "utf8" }).trim(); } catch { return ""; } };
const sha = head("refs/heads/main") || head("refs/heads/master");
const alone = readFileSync("alone.txt", "utf8").trim();
const FILE = "tests/home.e2e.ts";
const TITLE = "greets the owner";
// One Playwright lane report: TITLE passed, or failed with that message.
const lane = (outcome) => ({
  lane: "functional",
  report: {
    stats: { duration: 1 },
    suites: [{ title: FILE, file: FILE, specs: [{ title: TITLE, file: FILE, tests: [{
      status: outcome === "pass" ? "expected" : "unexpected",
      results: [outcome === "pass" ? { status: "passed" } : { status: "failed", error: { message: outcome } }],
    }] }] }],
  },
});
const first = toReportDocument([lane("expected hello")]).doc;
const judged = await judgeFailures(first, {
  retry: false,
  mainCheck: true,
  base: "main",
  sha,
  remainingMs: () => null,
  rerun: async () => ({ why: "no retry here" }),
  // Main's batch run leaves the test without a result; then it runs alone there.
  onMain: async (tests) => {
    const onMain = new Map();
    const passedOnMain = new Set();
    const checked = await checkAlone({
      tests: unseenAtMain(tests, onMain, passedOnMain, () => true),
      runOne: async () => [lane(alone === "red" ? "Timed out waiting for the main-red card" : "pass")],
    });
    for (const key of checked.passed) passedOnMain.add(key);
    return { sha, onMain, passedOnMain, failedAlone: checked.failed };
  },
});
writeFileSync(join(output, "report.json"), JSON.stringify(judged.doc));
process.exit(judged.exit);
`.replaceAll("@ADAPTER@", ADAPTER);

/** Commits `alone.txt` (what the test does run alone at main) on main; returns main's new sha. */
const setAlone = (e: P13Env, verdict: "red" | "green"): string => {
  writeFileSync(join(e.repo, "alone.txt"), `${verdict}\n`);
  execFileSync("git", ["add", "alone.txt"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `alone at main: ${verdict}`], { cwd: e.repo });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.repo }).toString().trim();
};

test("main-check-no-result-at-main-runs-alone-fails-there-not-the-cards-passes-there-a-fix-round", async () => {
  test.setTimeout(TEST_RUN_MS * 8);
  const t = "main-check-no-result-at-main-runs-alone-fails-there-not-the-cards-passes-there-a-fix-round";
  const e = withNormalRisk(await setupP13E2e(tr, PIPELINE_ENV));
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  writeFileSync(join(e.repo, "alone-suite.mjs"), ALONE_SUITE);
  execFileSync("git", ["add", "alone-suite.mjs"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "stand-in suite"], { cwd: e.repo });
  // Outside the sandbox, as the other stand-in suites run: it reads main's head with git and loads
  // the adapter's modules from this checkout.
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, e2eCommand: "node alone-suite.mjs" });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  const name = "tests/home.e2e.ts › greets the owner";
  expect(baselineRow(e, name), "the baseline starts empty").toBeNull();

  // 1. Fails at main run alone: main's. Not counted, no round, the card goes on to Done, the report
  // says it also fails on main, and main's baseline records it red.
  const redSha = setAlone(e, "red");
  const red = await testRun(e, "pipe-testfail alone red");
  await expect.poll(async () => (await pipelineDetail(e, red.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  const redDetail = await pipelineDetail(e, red.id);
  // The adapter marked it main's, so the suite passed: no "Tests failed" line, no fix round.
  const redLines = redDetail.activity.map((a) => a.text);
  expect(redLines.some((l) => l.startsWith("Tests failed"))).toBe(false);
  expect(redDetail.autoRounds, redLines.join("\n")).toBe(0);
  const redReport = lastReport(e, red.id);
  expect(redReport).toMatchObject({ failed: 0, failures: [] });
  expect(redReport?.preExisting?.map((f) => f.name)).toEqual([name]);
  expect(redReport?.preExisting?.[0]?.message).toContain(`[also fails on main (checked ${redSha.slice(0, 10)}), so not this change's]`);
  expect(redReport?.preExisting?.[0]?.message).not.toContain("did not run there");
  expect(baselineRow(e, name)).toEqual({ failed: 1, sha: redSha, source: "main-check" });
  await screenshot(e.page, t, "alone-red-on-main-done");

  // 2. Passes at main run alone: the card's own. A fix round at once, naming main.
  const greenSha = setAlone(e, "green");
  const own = await testRun(e, "pipe-testfail alone green");
  const ownLine = `Own failure: “${name}” passes on main at ${greenSha.slice(0, 7)} → back to the agent as a fix round`;
  await expect.poll(async () => (await pipelineDetail(e, own.id)).activity.map((a) => a.text), { timeout: TEST_RUN_MS, ...POLL }).toContain(ownLine);
  await expect.poll(async () => (await pipelineDetail(e, own.id)).autoRounds, { timeout: TEST_RUN_MS, ...POLL }).toBe(1);
  expect(baselineRow(e, name)).toEqual({ failed: 0, sha: greenSha, source: "main-check" });
  await screenshot(e.page, t, "alone-green-on-main-fix-round");
  await rpcMove(e.page, own.id, "backlog", 0, true);
  evidence(t, { name, redSha, greenSha, red: red.id, own: own.id });
});

// AFT-592 (ROV-2 stopped on 5 tests it did not break): a project with its own e2e command gives no
// adapter main check (`run.mainCheck`) and no nightly ran, so main's baseline was empty and every
// failure stopped the card. Now, when a card's unsandboxed suite fails with failures main's
// baseline cannot place, the board runs the project's own e2e command on main at the card's merge
// base (a fresh worktree under `.aftermath/main-check/`), records its per-test results as main's
// baseline and judges again. This stand-in "own command" writes a report with no main check: in
// main's tree its test fails or passes as `on-main.txt` says, in the card's tree it always fails.
//
// How it could fail (written before the code): no main check runs, the baseline stays empty, the
// failure stays unknown → "Tests failed → fix run 1/3" for a test red on main (a round spent); or
// the board's main results are not recorded, so the green-on-main case gets no "Own failure" line.
const OWN_COMMAND_SUITE = `// A stand-in for a project's own e2e command: no adapter, no main check of its own.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
mkdirSync(output, { recursive: true });
// The board's main check runs this same command in main's own tree.
const inMainTree = process.cwd().split("\\\\").join("/").includes("/.aftermath/main-check/");
// Its greeting needs the project's var (AFT-610): main's run without it fails the test there too,
// which would wrongly excuse the card's own failure in the green-on-main case.
const fails = inMainTree ? process.env.AFT592_GREETING !== "hello" || readFileSync("on-main.txt", "utf8").trim() === "red" : true;
const results = [
  { file: "tests/home.e2e.ts", titlePath: ["loads the home"], selected: true, status: "passed", attempts: [{}] },
  fails
    ? { file: "tests/home.e2e.ts", titlePath: ["greets the owner"], selected: true, status: "failed", attempts: [{ error: { message: "expected hello" } }] }
    : { file: "tests/home.e2e.ts", titlePath: ["greets the owner"], selected: true, status: "passed", attempts: [{}] },
];
writeFileSync(join(output, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: { durationMs: 10, results, summary: { selected: 2, passed: fails ? 1 : 2, failed: fails ? 1 : 0 } },
}));
process.exit(fails ? 1 : 0);
`;

/**
 * Through Review to Test, as `testRun`, with room for the hand-in checks (AFT-608) before Review
 * and the board's main check after the suite; a card that never gets there says where it stopped.
 */
async function ownCommandTestRun(e: P13Env, title: string) {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  try {
    await expect
      .poll(async () => (await runsOf(e, c.id)).find((r) => r.startsWith("test:")) ?? "none", { timeout: TEST_RUN_MS * 4, ...POLL })
      .toMatch(/^test:(?!running|queued|pending)/);
  } catch (err) {
    const d = await pipelineDetail(e, c.id).catch(() => null);
    const where = d === null ? "unread" : `${d.card.column}; runs ${(await runsOf(e, c.id)).join(", ")}\n${d.activity.map((a) => a.text).join("\n")}`;
    throw new Error(`${title} never finished a Test run: ${where}\n${String(err)}`);
  }
  return c;
}

test("own-e2e-command-board-checks-main-red-on-main-moves-on-green-on-main-a-fix-round", async () => {
  test.setTimeout(TEST_RUN_MS * 14);
  const t = "own-e2e-command-board-checks-main-red-on-main-moves-on-green-on-main-a-fix-round";
  const e = withNormalRisk(await setupP13E2e(tr, PIPELINE_ENV));
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  writeFileSync(join(e.repo, "own-suite.mjs"), OWN_COMMAND_SUITE);
  execFileSync("git", ["add", "own-suite.mjs"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "own e2e command"], { cwd: e.repo });
  // The board checks main only for a suite that runs outside the sandbox.
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, e2eCommand: "node own-suite.mjs" });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  // AFT-610: main's run gets the project's vars, as the card's suite does (review 2026-12-19).
  const envSet = await rawRpc(e.page, "SetEnvironment", { projectId: e.projectId, vars: { AFT592_GREETING: "hello" } });
  expect(envSet.ok, `SetEnvironment ${JSON.stringify(envSet).slice(0, 300)}`).toBe(true);
  const name = "tests/home.e2e.ts › greets the owner";
  const passing = "tests/home.e2e.ts › loads the home";
  expect(baselineRow(e, name), "the baseline starts empty").toBeNull();

  // 1. Red on main: the board runs main's suite at the card's base, records it, and the card moves
  // on to Done with the failure listed, not counted, and no round spent.
  const redSha = setOnMain(e, "red");
  const red = await ownCommandTestRun(e, "pipe-testfail own command red");
  await expect.poll(async () => (await pipelineDetail(e, red.id)).card.column, { timeout: TEST_RUN_MS, ...POLL }).toBe("done");
  const redLines = (await pipelineDetail(e, red.id)).activity.map((a) => a.text);
  expect(redLines).toContain(`Main check at ${redSha.slice(0, 7)}: ran the e2e command on main to see which failure is new`);
  expect(redLines).toContain(`Red on main: “${name}” also fails on main at ${redSha.slice(0, 7)} → not blocking, listed in the test report`);
  expect((await pipelineDetail(e, red.id)).autoRounds, redLines.join("\n")).toBe(0);
  expect(baselineRow(e, name)).toEqual({ failed: 1, sha: redSha, source: "main-check" });
  expect(baselineRow(e, passing)).toEqual({ failed: 0, sha: redSha, source: "main-check" });
  const redReport = lastReport(e, red.id);
  expect(redReport).toMatchObject({ failed: 0, failures: [] });
  expect(redReport?.preExisting?.map((f) => f.name)).toEqual([name]);
  expect(redReport?.preExisting?.[0]?.message).toMatch(new RegExp(`^Also fails on main at ${redSha.slice(0, 7)}\\. `));
  await screenshot(e.page, t, "own-command-red-on-main-done");

  // 2. Green on main (a newer main): the board's check passes it there → the card's own, a fix round.
  const greenSha = setOnMain(e, "green");
  const own = await ownCommandTestRun(e, "pipe-testfail own command green");
  const ownLine = `Own failure: “${name}” passes on main at ${greenSha.slice(0, 7)} → back to the agent as a fix round`;
  await expect.poll(async () => (await pipelineDetail(e, own.id)).activity.map((a) => a.text), { timeout: TEST_RUN_MS, ...POLL }).toContain(ownLine);
  await expect.poll(async () => (await pipelineDetail(e, own.id)).autoRounds, { timeout: TEST_RUN_MS, ...POLL }).toBe(1);
  expect(baselineRow(e, name)).toEqual({ failed: 0, sha: greenSha, source: "main-check" });
  await screenshot(e.page, t, "own-command-green-on-main-fix-round");
  await rpcMove(e.page, own.id, "backlog", 0, true);
  evidence(t, { name, redSha, greenSha, red: red.id, own: own.id });
});
