// Phase 13, Task 2: test runs. A move into Test (e2e) runs two phases: the card's agent writes a
// test (the scripted agent's `e2e-*` fixtures, with the turn's `e2e mcp` server attached), then
// Aftermath runs the project's e2e suite itself (the real `e2e` CLI from npm, on the fixture web
// project: a Vite page, locator assertions only, never a model). Pass → Done; fail → In progress
// with `tests-failed` and the report; error → stays in Test with `test-error`.
//
// How this can fail (written before the code):
// - the agent's own claim decides (a card reaches Done without the suite passing);
// - the suite runs with telemetry on (the CLI or the MCP child lacks E2E_TELEMETRY_DISABLED=1);
// - a timeout or a move-out leaves the suite, its worker or the dev server it started running
//   (the port stays taken), or a late outcome moves a card the owner already moved;
// - a project with no e2e config passes silently, or spends an agent turn first;
// - two test runs of one project run at once (dev servers clash), or the waiting one is not told why;
// - the e2e MCP server leaks into the thread's next ordinary turn;
// - a failed suite starts an agent run by itself, or Resume does not send the report.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, states, counts, pids and env flags only.
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { availableParallelism, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { card, diag, dragCard, git, makeBoardRepo, rpcCard, rpcMove, setResumeAfterRestart, startToast, workspace } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { addProject, serverPid } from "./helpers/project";
import { createThread, echoedOptions, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import {
  alive,
  COPY_SET_UP_E2E,
  COPY_TESTS_FAILED,
  COPY_WAITING_TEST,
  copyWaitingTestSlot,
  COPY_APP_URL_BUSY,
  COPY_WAITING_AGENT_SLOT,
  COPY_WAITING_APP_URL,
  COPY_WAITING_WHOLE_SUITE,
  makeE2eRepo,
  relaunchP13,
  SUITE_PIDS_FILE,
  TEST_REPORTS_DIR,
  disposeP13,
  freePort,
  listenerPids,
  listening,
  makeProbeDir,
  newP13Tracker,
  p13,
  readProbes,
  setupP13,
  setupP13E2e,
  sleep,
  START_UNDO_MS,
  TEST_RUN_MS,
  testingToast,
  type P13Env,
  UI_MS,
  waitColumn,
  WINDOW_WIDE,
  setWindowSize,
  e2eLaunchEnv,
  detailOf,
  prompts,
  runsOf,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const here = dirname(fileURLToPath(import.meta.url));
const tr = newP13Tracker();
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
/** The suite timeout of the timeout test (E2E knob; the setting's unit is minutes). */
const SUITE_TIMEOUT_MS = 30_000;
/** The whole-suite test's base suite timeout (E2E knob), and the first run's reserve beyond it. */
const WHOLE_TIMEOUT_MS = 20_000;
const WHOLE_RESERVE_MS = 300_000;
/** After a kill, every process of the suite is gone within this. */
const KILL_MS = 10_000;
const POLL = { intervals: [250] };
/** After the crash: long enough for anything that would die by itself (a closed pipe) to do so. */
const CRASH_SETTLE_MS = 2_000;
/** How long the suite command's short-lived children live (review N1). */
const CHILD_LIFE_S = 4;

/** Waits until the suite's dev server listens on `port`; returns its pids and the e2e processes seen so far. */
async function suiteRunning(port: number, probeDir: string): Promise<{ server: number[]; e2e: number[] }> {
  await expect.poll(() => listening(port), { timeout: TEST_RUN_MS, ...POLL }).toBe(true);
  await expect.poll(() => readProbes(probeDir).length, { timeout: UI_MS, ...POLL }).toBeGreaterThanOrEqual(2);
  return { server: listenerPids(port), e2e: readProbes(probeDir).map((p) => p.pid) };
}

async function allGone(port: number, pids: number[]): Promise<void> {
  await expect.poll(() => pids.filter(alive), { timeout: KILL_MS, ...POLL }).toEqual([]);
  await expect.poll(() => listening(port), { timeout: KILL_MS, ...POLL }).toBe(false);
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("test-run-pass", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass button");
  await expect(card(e.page, "e2e-pass button")).toBeVisible({ timeout: UI_MS });
  // The owner's drag into Test: the test's own toast, then (past the window) the test run.
  await dragCard(e.page, "e2e-pass button", "test", 0);
  await expect(startToast(e.page, "e2e-pass button")).toContainText(testingToast("e2e-pass button"), { timeout: UI_MS });
  await waitColumn(e.page, "e2e-pass button", "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  expect(d.card.badge).toBeNull();
  expect(d.lastError).toBeNull();
  // The suite's own report decides: the fixture's test and the one the agent wrote both passed.
  expect(d.testReport).toMatchObject({ passed: 2, failed: 0, failures: [] });
  expect(d.testReport!.durationMs).toBeGreaterThan(0);
  expect(d.testReport!.reportPath !== undefined && existsSync(d.testReport!.reportPath)).toBe(true);
  // The agent's turn wrote the test into the card's worktree, prompted with the card.
  expect(existsSync(join(d.worktree!.path, "tests", "card.e2e.ts"))).toBe(true);
  const sent = prompts(e, d.card.threadId!);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.startsWith("e2e-pass button")).toBe(true);
  expect(sent[0]).toContain("e2e");
  await screenshot(e.page, "test-run-pass", "done");
  evidence("test-run-pass", { runs: ["test:completed"], report: { passed: 2, failed: 0 }, column: "done", prompts: 1 });
});

test("test-run-fail", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-fail greeting");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-fail greeting", "in_progress", TEST_RUN_MS);
  await expect(card(e.page, "e2e-fail greeting")).toHaveAttribute("data-badge", "tests-failed", { timeout: UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:failed"]);
  expect(d.lastError).toBe(COPY_TESTS_FAILED);
  expect(d.testReport).toMatchObject({ passed: 1, failed: 1 });
  const failure = d.testReport!.failures[0]!;
  expect(d.testReport!.failures).toHaveLength(1);
  expect(failure.name).toContain("the card says goodbye");
  expect(failure.message).toContain("Goodbye fixture");
  expect(failure.screenshot !== undefined && existsSync(failure.screenshot)).toBe(true);
  // With the pipeline off, a test outcome never starts a run: the card waits in In progress.
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, c.id)).toEqual(["test:failed"]);
  await screenshot(e.page, "test-run-fail", "tests-failed");

  // Resume sends the report as the agent's next prompt.
  await card(e.page, "e2e-fail greeting").getByTestId("card-resume").click();
  await expect.poll(() => prompts(e, d.card.threadId!).length, { timeout: UI_MS, ...POLL }).toBe(2);
  const resumePrompt = prompts(e, d.card.threadId!)[1]!;
  expect(resumePrompt).toContain(COPY_TESTS_FAILED);
  expect(resumePrompt).toContain("the card says goodbye");
  expect(resumePrompt).toContain("Goodbye fixture");
  // Final review B-M4: no data-dir path (report or screenshot) a sandboxed agent may not read.
  expect(resumePrompt).not.toContain(e.dataDir);
  expect(resumePrompt).not.toContain("test-reports");
  expect(resumePrompt).toContain("the report in the card's Tests section");
  await expect.poll(() => runsOf(e, c.id), { timeout: UI_MS, ...POLL }).toEqual(["resume:completed", "test:failed"]);
  evidence("test-run-fail", {
    runs: ["test:failed"],
    report: { passed: 1, failed: 1, failures: 1 },
    screenshotSaved: true,
    resumePromptCarriesReport: true,
  });
});

test("test-run-no-config", async () => {
  test.setTimeout(TEST_RUN_MS);
  // A plain repo: no e2e config, no E2E command setting.
  const e = await setupP13(tr, e2eLaunchEnv());
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "echo no config");
  await rpcMove(e.page, c.id, "test", 0);
  await expect(card(e.page, "echo no config")).toHaveAttribute("data-badge", "test-error", { timeout: PAST_WINDOW_MS + UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError).toBe(COPY_SET_UP_E2E);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:failed"]);
  // No agent turn was spent on a project that cannot run tests.
  expect(d.card.threadId).toBeNull();
  await screenshot(e.page, "test-run-no-config", "test-error");
  evidence("test-run-no-config", { column: "test", badge: "test-error", lastError: COPY_SET_UP_E2E, thread: null });
});

test("test-run-timeout-kills-tree", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const port = await freePort();
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, {
    FIXTURE_APP_PORT: String(port),
    FIXTURE_PROBE_DIR: probeDir,
    AFTERMATH_TEST_SUITE_TIMEOUT_MS: String(SUITE_TIMEOUT_MS),
  });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-hang waits");
  await rpcMove(e.page, c.id, "test", 0);
  // The agent wrote a test that never ends; the suite started the dev server and runs it.
  const running = await suiteRunning(port, probeDir);
  expect(running.server.length).toBeGreaterThan(0);
  // Ruling K-R2: the suite takes no agent slot (the test-writing turn did, and it has ended).
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 0 of 3", { timeout: UI_MS });
  await expect(card(e.page, "e2e-hang waits")).toHaveAttribute("data-badge", "running");
  await screenshot(e.page, "test-run-timeout-kills-tree", "suite-running");
  // Harness 2026-12-13: a run past its time limit is a time-budget stop (the harness's, no round).
  await expect(card(e.page, "e2e-hang waits")).toHaveAttribute("data-badge", "harness-error", { timeout: SUITE_TIMEOUT_MS + UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError ?? "").toMatch(/timed out/i);
  expect(d.lastError ?? "").toContain("ran out of its time budget");
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:failed"]);
  // The whole tree is gone: the e2e CLI, its worker and the dev server; the port is free.
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  await screenshot(e.page, "test-run-timeout-kills-tree", "harness-error");
  evidence("test-run-timeout-kills-tree", {
    timeoutMs: SUITE_TIMEOUT_MS,
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
    badge: "harness-error",
  });
});

test("test-run-cancelled-by-move", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const port = await freePort();
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_APP_PORT: String(port), FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-hang moved");
  await rpcMove(e.page, c.id, "test", 0);
  const running = await suiteRunning(port, probeDir);
  // The owner drags the card out while its suite runs, through the stop confirm. Into Backlog: its
  // test-writing turn's test is uncommitted, and Review refuses uncommitted work (AFT-604).
  await dragCard(e.page, "e2e-hang moved", "backlog", 0);
  await expect(e.page.getByTestId("confirm-dialog")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("confirm-dialog-confirm").click();
  await waitColumn(e.page, "e2e-hang moved", "backlog");
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  expect(await runsOf(e, c.id)).toEqual(["test:stopped"]);
  // Nothing moves the card afterwards, and no outcome is written.
  await sleep(PAST_WINDOW_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("backlog");
  expect(d.card.badge).toBeNull();
  expect(d.testReport).toBeNull();
  // Final review A-M2: a run whose outcome is never stored leaves no report folder behind.
  expect(existsSync(join(e.dataDir, TEST_REPORTS_DIR, d.runs[0]!.id))).toBe(false);
  const stats = (await diag(e.page)).board;
  expect([stats.pending, stats.queued, stats.running]).toEqual([0, 0, 0]);
  await screenshot(e.page, "test-run-cancelled-by-move", "moved-out");
  evidence("test-run-cancelled-by-move", {
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
    column: "backlog",
    runs: ["test:stopped"],
  });
});

test("test-run-one-per-project", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  // One test slot (the default is 3, `test-run-three-at-once`): a second test run waits.
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 1 })).ok).toBe(true);
  const holder = await rpcCard(e.page, e.projectId, "hang holder");
  const second = await rpcCard(e.page, e.projectId, "e2e-pass second");
  // The holder's test-writing turn never ends: its test run holds the project.
  await rpcMove(e.page, holder.id, "test", 0);
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  // Ruling K-R2: the test-writing turn takes an agent slot.
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 1 of 3", { timeout: UI_MS });
  await rpcMove(e.page, second.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "e2e-pass second")).toHaveAttribute("data-badge", "queued", { timeout: UI_MS });
  await expect(card(e.page, "e2e-pass second").getByTestId("card-waiting-for")).toHaveText(COPY_WAITING_TEST);
  expect((await detailOf(e, second.id)).card.waitingFor).toBe("test-run");
  expect(await runsOf(e, second.id)).toEqual(["test:queued"]);
  await screenshot(e.page, "test-run-one-per-project", "second-waits");
  // Review M6: a test that waits past its window is cancelled when its card leaves Test, never runs.
  await rpcMove(e.page, second.id, "review", 0);
  await waitColumn(e.page, "e2e-pass second", "review");
  expect(await runsOf(e, second.id)).toEqual(["test:cancelled"]);
  expect((await detailOf(e, second.id)).card.waitingFor).toBeNull();
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, second.id), "a cancelled waiting test never runs").toEqual(["test:cancelled"]);
  // Back into Test: it waits again.
  await rpcMove(e.page, second.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  expect((await detailOf(e, second.id)).card.waitingFor).toBe("test-run");
  // The holder leaves Test: the second one runs now, and passes.
  await rpcMove(e.page, holder.id, "review", 0, true);
  await waitColumn(e.page, "e2e-pass second", "done", TEST_RUN_MS);
  expect(await runsOf(e, second.id)).toEqual(["test:completed", "test:cancelled"]);
  expect(await runsOf(e, holder.id)).toEqual(["test:stopped"]);
  evidence("test-run-one-per-project", {
    secondWaited: true,
    waitingFor: "test-run",
    movedOutWhileWaiting: "test:cancelled",
    secondAfter: "test:completed",
  });
});

test("test-run-three-at-once", async () => {
  // Owner rule (2026-12-07): up to 3 test runs at once (the default), a fourth waits and says how
  // many run. Three test-writing turns that never end hold three test slots (and three agent
  // slots: a test-writing turn takes one, ruling K-R2).
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const holders = [];
  for (const n of [1, 2, 3]) holders.push(await rpcCard(e.page, e.projectId, `hang holder ${n}`));
  const fourth = await rpcCard(e.page, e.projectId, "e2e-pass fourth");
  for (const h of holders) await rpcMove(e.page, h.id, "test", 0);
  for (const n of [1, 2, 3]) {
    await expect(card(e.page, `hang holder ${n}`)).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  }
  await rpcMove(e.page, fourth.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "e2e-pass fourth")).toHaveAttribute("data-badge", "queued", { timeout: UI_MS });
  await expect(card(e.page, "e2e-pass fourth").getByTestId("card-waiting-for")).toHaveText(copyWaitingTestSlot(3));
  expect((await detailOf(e, fourth.id)).card.waitingFor).toBe("test-run");
  await screenshot(e.page, "test-run-three-at-once", "fourth-waits");
  // One holder leaves Test: the fourth takes its slot and passes.
  await rpcMove(e.page, holders[0]!.id, "review", 0, true);
  await waitColumn(e.page, "e2e-pass fourth", "done", TEST_RUN_MS);
  expect(await runsOf(e, fourth.id)).toEqual(["test:completed"]);
  evidence("test-run-three-at-once", { running: 3, fourthWaited: true, fourthAfter: "test:completed" });
});

test("test-run-two-suites-overlap", async () => {
  // Follow-ups B, finding 2: two suites really run side by side and both pass. Each one's test
  // (fixture `e2e-overlap`) waits until the other has started, so neither passes alone. Each runs
  // in its own worktree (its own output dir, report and port), and the later one is told it shares
  // the machine (E2E_PARALLEL_RUNS=2: unsandboxed suites only).
  test.setTimeout(TEST_RUN_MS * 3);
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { suiteUnsandboxed: true });
  const a = await rpcCard(e.page, e.projectId, "e2e-overlap first");
  const b = await rpcCard(e.page, e.projectId, "e2e-overlap second");
  await rpcMove(e.page, a.id, "test", 0);
  await rpcMove(e.page, b.id, "test", 0);
  await waitColumn(e.page, "e2e-overlap first", "done", TEST_RUN_MS * 2);
  await waitColumn(e.page, "e2e-overlap second", "done", TEST_RUN_MS);
  expect(await runsOf(e, a.id)).toEqual(["test:completed"]);
  expect(await runsOf(e, b.id)).toEqual(["test:completed"]);
  const marks = readdirSync(probeDir)
    .filter((f) => f.startsWith("overlap-"))
    .map((f) => JSON.parse(readFileSync(join(probeDir, f), "utf8")) as { pid: number; cwd: string; parallel: string | null });
  expect(marks).toHaveLength(2);
  // Two suites, two worktrees; the one that started second shared the machine with the first
  // (the first may have seen it too, when both started together).
  expect(new Set(marks.map((m) => m.cwd)).size).toBe(2);
  for (const m of marks) expect(["1", "2"]).toContain(m.parallel);
  expect(marks.some((m) => m.parallel === "2")).toBe(true);
  const [da, db] = [await detailOf(e, a.id), await detailOf(e, b.id)];
  expect(da.testReport).toMatchObject({ failed: 0 });
  expect(db.testReport).toMatchObject({ failed: 0 });
  expect(da.testReport!.reportPath).not.toBe(db.testReport!.reportPath);
  await screenshot(e.page, "test-run-two-suites-overlap", "both-done");
  evidence("test-run-two-suites-overlap", { overlapped: true, parallel: marks.map((m) => m.parallel), worktrees: 2, both: "test:completed" });
});

test("test-run-whole-suite-one-at-a-time", async () => {
  // Owner 2026-12-08: at most one whole-suite run at a time (its own exclusive slot beside its test
  // slot). Affected-test runs keep sharing the test slots, so two of them run beside it, on fewer
  // workers. The waiting whole-suite run says so, and its wait never counts against its time: it
  // waits longer than the whole suite timeout and still passes. The fixture suite
  // (`tools/plan-suite.mjs`) speaks the plan handshake: a card whose slug names "whole" plans a whole suite.
  // Its probe files take the slug without the card key ("whole-one", not "pev-3-whole-one").
  test.setTimeout(TEST_RUN_MS * 4);
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, {
    FIXTURE_PROBE_DIR: probeDir,
    AFTERMATH_TEST_SUITE_TIMEOUT_MS: String(WHOLE_TIMEOUT_MS),
    // The first whole-suite run outlives the base timeout (with no measured whole-suite runs, a
    // whole-suite run gets the ceiling, `suiteBudgetMs`): the second one's wait is then longer than
    // the base timeout, and not counted.
    FIXTURE_RESERVE_MS: String(WHOLE_RESERVE_MS),
    FIXTURE_RESERVE_BRANCH: "whole-one",
  });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { suiteUnsandboxed: true, testTurn: "never", e2eCommand: "node tools/plan-suite.mjs" });
  const probe = (name: string) => {
    const path = join(probeDir, `${name}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, number | string | boolean | null>) : null;
  };
  const release = (branch: string) => writeFileSync(join(probeDir, `release-${branch}`), "");
  const w1 = await rpcCard(e.page, e.projectId, "whole one");
  const w2 = await rpcCard(e.page, e.projectId, "whole two");
  const a1 = await rpcCard(e.page, e.projectId, "affected one");
  const a2 = await rpcCard(e.page, e.projectId, "affected two");

  /** The run's go slot, else why it has none yet (the fixture's error, the card's error): a failure says why. */
  const goOrWhy = async (slug: string, cardId: string): Promise<unknown> => {
    const go = probe(`go-${slug}`);
    if (go !== null) return go.slot;
    const error = join(probeDir, `error-${slug}.txt`);
    if (existsSync(error)) return `fixture: ${readFileSync(error, "utf8").trim()}`;
    const d = await detailOf(e, cardId);
    return { started: existsSync(join(probeDir, `start-${slug}.json`)), runs: d.runs.map((r) => `${r.kind}:${r.state}`), lastError: d.lastError };
  };
  await rpcMove(e.page, w1.id, "test", 0);
  await expect.poll(() => goOrWhy("whole-one", w1.id), { timeout: TEST_RUN_MS, ...POLL }).toBe("whole-suite");
  // The second whole-suite run plans, then waits for the slot and says so.
  await rpcMove(e.page, w2.id, "test", 0);
  await expect.poll(() => probe("plan-whole-two")?.wholeSuite, { timeout: TEST_RUN_MS, ...POLL }).toBe(true);
  const waits = card(e.page, "whole two").locator('[data-testid="card-waiting-for"][data-kind="whole-suite"]');
  await expect(waits).toHaveText(COPY_WAITING_WHOLE_SUITE, { timeout: UI_MS });
  expect((await detailOf(e, w2.id)).card.waitingFor).toBe("whole-suite");
  await screenshot(e.page, "test-run-whole-suite-one-at-a-time", "second-whole-waits");

  // Two affected runs go beside the running whole-suite run (the waiting one gave its test slot back).
  await rpcMove(e.page, a1.id, "test", 0);
  await rpcMove(e.page, a2.id, "test", 0);
  await expect.poll(() => goOrWhy("affected-one", a1.id), { timeout: TEST_RUN_MS, ...POLL }).toBe("test");
  await expect.poll(() => goOrWhy("affected-two", a2.id), { timeout: TEST_RUN_MS, ...POLL }).toBe("test");
  expect(probe("go-whole-two"), "the second whole-suite run still waits").toBeNull();
  // Fewer workers beside a whole-suite run: at most half of a lone run's, from the machine's parallelism.
  const lone = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
  const half = Math.max(1, Math.floor(lone / 2));
  expect(Number(probe("go-affected-one")!.workers)).toBeLessThanOrEqual(half);
  expect(Number(probe("go-affected-two")!.workers)).toBeLessThanOrEqual(half);
  release("affected-one");
  release("affected-two");
  await waitColumn(e.page, "affected one", "done", TEST_RUN_MS);
  await waitColumn(e.page, "affected two", "done", TEST_RUN_MS);
  await expect(waits).toBeVisible();

  // The first whole-suite run holds on past the base timeout (its time limit is longer), so the
  // second one waits longer than the base timeout. Its wait starts at its own plan (written after
  // the first one's go), so the hold is measured from there.
  const plannedTwo = Number(probe("plan-whole-two")!.plannedAt);
  await sleep(Math.max(0, plannedTwo + WHOLE_TIMEOUT_MS + 5_000 - Date.now()));
  expect(probe("go-whole-two")).toBeNull();
  release("whole-one");
  await waitColumn(e.page, "whole one", "done", TEST_RUN_MS);
  await expect.poll(() => goOrWhy("whole-two", w2.id), { timeout: TEST_RUN_MS, ...POLL }).toBe("whole-suite");
  await expect(waits).toHaveCount(0, { timeout: UI_MS });
  // Serialized: the second went only after the first had finished.
  expect(Number(probe("go-whole-two")!.goAt)).toBeGreaterThanOrEqual(Number(probe("done-whole-one")!.doneAt));
  release("whole-two");
  await waitColumn(e.page, "whole two", "done", TEST_RUN_MS);
  expect(await runsOf(e, w2.id)).toEqual(["test:completed"]);

  // 2026-12-13: the card says why its run took the whole-suite slot, naming the changed file the
  // suite's plan gave; an affected-tests run says nothing of the kind.
  const slotLines = async (title: string) => {
    await card(e.page, title).getByTestId("board-card-handle").click();
    return e.page.getByTestId("card-drawer").getByTestId("drawer-activity-line").filter({ hasText: /takes the whole-suite slot/ });
  };
  const wholeLines = await slotLines("whole two");
  await expect(wholeLines.first()).toHaveText(
    "Test (e2e): takes the whole-suite slot: e2e/run.mjs changed: the e2e runner (whole-two), a global input of every test",
    { timeout: UI_MS },
  );
  await screenshot(e.page, "test-run-whole-suite-one-at-a-time", "whole-suite-reason");
  await e.page.getByTestId("drawer-close").click();
  await expect(e.page.getByTestId("card-drawer")).toHaveCount(0, { timeout: UI_MS });
  const affectedLines = await slotLines("affected one");
  // The drawer holds the affected card's own activity (its "Tests: …" line; the timeline may fold
  // older lines out of view, so attached, not visible), with no whole-suite line.
  await expect(
    e.page.getByTestId("card-drawer").getByTestId("drawer-activity-line").filter({ hasText: /^Tests: / }).first(),
  ).toBeAttached({ timeout: UI_MS });
  await expect(affectedLines).toHaveCount(0);
  await e.page.getByTestId("drawer-close").click();
  await expect(e.page.getByTestId("card-drawer")).toHaveCount(0, { timeout: UI_MS });

  // The reports record the slot, the workers and the queue wait.
  const [r1, r2, ra] = [(await detailOf(e, w1.id)).testReport!, (await detailOf(e, w2.id)).testReport!, (await detailOf(e, a1.id)).testReport!];
  expect(r1).toMatchObject({ slot: "whole-suite", failed: 0 });
  expect(r2).toMatchObject({ slot: "whole-suite", failed: 0 });
  expect(r2.queuedMs!, "queue time longer than the whole time limit, and not counted").toBeGreaterThan(WHOLE_TIMEOUT_MS);
  expect(ra).toMatchObject({ slot: "test", failed: 0 });
  expect(ra.workers!).toBeLessThanOrEqual(half);
  expect(r1.workers!).toBeGreaterThanOrEqual(1);
  evidence("test-run-whole-suite-one-at-a-time", {
    wholeSerialized: true,
    affectedBeside: 2,
    waitingFor: "whole-suite",
    affectedWorkers: [ra.workers, Number(probe("go-affected-two")!.workers)],
    secondQueuedOverTimeout: r2.queuedMs! > WHOLE_TIMEOUT_MS,
    all: "done",
  });
});

test("test-run-suite-only-while-agents-busy", async () => {
  // A suite takes no agent slot: with the one agent slot held by a turn that never ends, a
  // suite-only test run still starts and passes (before, it waited for an agent slot).
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { maxRunning: 1 })).ok).toBe(true);
  await setTestSettings(e, { suiteUnsandboxed: true, testTurn: "never" });
  const agent = await rpcCard(e.page, e.projectId, "hang agent");
  const suite = await rpcCard(e.page, e.projectId, "e2e-pass suite while busy");
  await rpcMove(e.page, agent.id, "in_progress", 0);
  await expect(card(e.page, "hang agent")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 1 of 1", { timeout: UI_MS });
  await rpcMove(e.page, suite.id, "test", 0);
  await waitColumn(e.page, "e2e-pass suite while busy", "done", TEST_RUN_MS);
  expect(await runsOf(e, suite.id)).toEqual(["test:completed"]);
  // The agent kept its slot all along.
  await expect(card(e.page, "hang agent")).toHaveAttribute("data-badge", "running");
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 1 of 1");
  evidence("test-run-suite-only-while-agents-busy", { agentSlots: 1, agentHeld: true, suite: "test:completed" });
});

test("test-run-turn-waits-for-agent-slot", async () => {
  // A test run whose test-writing turn is due takes an agent slot; with none free it waits and
  // says so, and starts once the slot frees.
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { maxRunning: 1 })).ok).toBe(true);
  const agent = await rpcCard(e.page, e.projectId, "hang agent");
  const tester = await rpcCard(e.page, e.projectId, "e2e-pass needs a turn");
  await rpcMove(e.page, agent.id, "in_progress", 0);
  await expect(card(e.page, "hang agent")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  await rpcMove(e.page, tester.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  const waits = card(e.page, "e2e-pass needs a turn").locator('[data-testid="card-waiting-for"][data-kind="agent-slot"]');
  await expect(waits).toHaveText(COPY_WAITING_AGENT_SLOT, { timeout: TEST_RUN_MS });
  await expect(card(e.page, "e2e-pass needs a turn")).toHaveAttribute("data-badge", "queued");
  expect((await detailOf(e, tester.id)).card.waitingFor).toBe("agent-slot");
  await screenshot(e.page, "test-run-turn-waits-for-agent-slot", "waits");
  // The agent stops: the slot frees and the test run goes on to Done.
  await rpcMove(e.page, agent.id, "review", 0, true);
  await waitColumn(e.page, "e2e-pass needs a turn", "done", TEST_RUN_MS);
  expect(await runsOf(e, tester.id)).toEqual(["test:completed"]);
  evidence("test-run-turn-waits-for-agent-slot", { waitingFor: "agent-slot", after: "test:completed" });
});

test("test-run-turn-before-new-todo-card", async () => {
  // Harness 2026-12-13 (test runs starved): with max running 2 and both agent slots taken, a test
  // run waits for its test-writing turn while auto-pull has a To do card ready. The slot that frees
  // goes to the test turn; the To do card starts only after it (never the other way round).
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { maxRunning: 2 })).ok).toBe(true);
  const one = await rpcCard(e.page, e.projectId, "hang agent one");
  const two = await rpcCard(e.page, e.projectId, "hang agent two");
  const tester = await rpcCard(e.page, e.projectId, "e2e-pass turn first");
  const fresh = await rpcCard(e.page, e.projectId, "new todo card");
  await rpcMove(e.page, one.id, "in_progress", 0);
  await rpcMove(e.page, two.id, "in_progress", 1);
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 2 of 2", { timeout: PAST_WINDOW_MS + UI_MS });
  await rpcMove(e.page, tester.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "e2e-pass turn first").locator('[data-testid="card-waiting-for"][data-kind="agent-slot"]')).toHaveText(
    COPY_WAITING_AGENT_SLOT,
    { timeout: TEST_RUN_MS },
  );
  // A To do card is ready and auto-pull is on: no slot is free, so it waits.
  await rpcMove(e.page, fresh.id, "todo", 0);
  const auto = await rawRpc(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true });
  expect(auto.ok).toBe(true);
  await sleep(2_000);
  expect(await runsOf(e, fresh.id)).toEqual([]);
  await waitColumn(e.page, "new todo card", "todo");
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 2 of 2");
  // A slot frees (the owner stops one agent): the test turn takes it, not the To do card.
  await rpcMove(e.page, one.id, "backlog", 0, true);
  const testStartedAt = async () =>
    (await detailOf(e, tester.id)).runs.find((r) => r.kind === "test" && r.startedAt !== null)?.startedAt ?? null;
  await expect.poll(testStartedAt, { timeout: TEST_RUN_MS, ...POLL }).not.toBeNull();
  // The test turn holds the freed slot: the To do card has no run yet.
  const freshAtTestStart = await detailOf(e, fresh.id);
  if (freshAtTestStart.runs.length > 0) {
    expect(Date.parse(freshAtTestStart.runs[0]!.requestedAt)).toBeGreaterThanOrEqual(Date.parse((await testStartedAt())!));
  }
  await screenshot(e.page, "test-run-turn-before-new-todo-card", "test-turn-first");
  await waitColumn(e.page, "e2e-pass turn first", "done", TEST_RUN_MS);
  expect(await runsOf(e, tester.id)).toEqual(["test:completed"]);
  // Its turn over (its suite takes no agent slot), the To do card starts.
  await expect.poll(async () => (await detailOf(e, fresh.id)).runs.length, { timeout: TEST_RUN_MS, ...POLL }).toBeGreaterThan(0);
  const freshRequested = Date.parse((await detailOf(e, fresh.id)).runs[0]!.requestedAt);
  const testStarted = Date.parse((await testStartedAt())!);
  expect(freshRequested, "the To do card was started only after the test turn took the slot").toBeGreaterThanOrEqual(testStarted);
  evidence("test-run-turn-before-new-todo-card", { maxRunning: 2, testTurnFirst: true, tester: "test:completed", todoStartedAfter: true });
});

test("test-run-turn-keeps-slot-while-test-slot-busy", async () => {
  // Follow-up (review of the starving fix, finding 1): the agent slot frees while the only test
  // slot is busy (another card's suite holds it), so the waiting test turn cannot take it yet. The
  // dispatcher must still keep it for that turn: the To do card does not start in it. (Before the
  // fix, the dispatcher saw one free slot and gave it to the To do card.)
  test.setTimeout(TEST_RUN_MS * 3);
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { maxRunning: 2, maxTestRuns: 1 })).ok).toBe(true);
  // A held suite (`tools/plan-suite.mjs`: it holds until the test drops `release-<slug>`, the slug
  // without the card key); the tester's own suite is released up front. The tester gets its
  // test-writing turn ("always").
  await setTestSettings(e, { suiteUnsandboxed: true, testTurn: "always", e2eCommand: "node tools/plan-suite.mjs" });
  const release = (slug: string) => writeFileSync(join(probeDir, `release-${slug}`), "");
  release("e2e-pass-waits-for-turn");
  const one = await rpcCard(e.page, e.projectId, "hang agent one");
  const two = await rpcCard(e.page, e.projectId, "hang agent two");
  const tester = await rpcCard(e.page, e.projectId, "e2e-pass waits for turn");
  const holder = await rpcCard(e.page, e.projectId, "suite holder");
  const fresh = await rpcCard(e.page, e.projectId, "new todo card");
  await rpcMove(e.page, one.id, "in_progress", 0);
  await rpcMove(e.page, two.id, "in_progress", 1);
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 2 of 2", { timeout: PAST_WINDOW_MS + UI_MS });
  // The tester needs its turn and no agent slot is free: it waits for one (its test slot given back).
  await rpcMove(e.page, tester.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "e2e-pass waits for turn").locator('[data-testid="card-waiting-for"][data-kind="agent-slot"]')).toHaveText(
    COPY_WAITING_AGENT_SLOT,
    { timeout: TEST_RUN_MS },
  );
  // The holder runs its suite only (no agent slot) and takes the only test slot.
  await setTestSettings(e, { testTurn: "never" });
  await rpcMove(e.page, holder.id, "test", 1);
  await expect.poll(() => existsSync(join(probeDir, "go-suite-holder.json")), { timeout: TEST_RUN_MS, ...POLL }).toBe(true);
  await setTestSettings(e, { testTurn: "always" });
  // A To do card is ready and auto-pull is on.
  await rpcMove(e.page, fresh.id, "todo", 0);
  expect((await rawRpc(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true })).ok).toBe(true);
  await sleep(2_000);
  expect(await runsOf(e, fresh.id)).toEqual([]);
  // An agent slot frees while the test slot is still held: the tester cannot start, and the slot
  // stays its own: the To do card does not start in it.
  await rpcMove(e.page, one.id, "backlog", 0, true);
  await expect(e.page.getByTestId("board-running")).toHaveText("Running 1 of 2", { timeout: UI_MS });
  await sleep(5_000);
  expect(await runsOf(e, fresh.id), "the freed slot is kept for the waiting test turn").toEqual([]);
  await waitColumn(e.page, "new todo card", "todo");
  expect(await runsOf(e, tester.id)).toEqual(["test:queued"]);
  // The tester now says it waits for the busy test slot (no longer for an agent slot), and the To
  // do card shows no run.
  await expect(card(e.page, "e2e-pass waits for turn").locator('[data-testid="card-waiting-for"][data-kind="test-run"]')).toBeVisible({
    timeout: UI_MS,
  });
  expect((await detailOf(e, tester.id)).card.waitingFor).toBe("test-run");
  await expect(card(e.page, "new todo card")).not.toHaveAttribute("data-badge", "running");
  await screenshot(e.page, "test-run-turn-keeps-slot-while-test-slot-busy", "slot-kept");
  // The holder's suite ends: the tester takes the test slot and the kept agent slot, then the To do
  // card starts.
  release("suite-holder");
  await waitColumn(e.page, "suite holder", "done", TEST_RUN_MS);
  const testStartedAt = async () =>
    (await detailOf(e, tester.id)).runs.find((r) => r.kind === "test" && r.startedAt !== null)?.startedAt ?? null;
  await expect.poll(testStartedAt, { timeout: TEST_RUN_MS, ...POLL }).not.toBeNull();
  await waitColumn(e.page, "e2e-pass waits for turn", "done", TEST_RUN_MS);
  expect(await runsOf(e, tester.id)).toEqual(["test:completed"]);
  await expect.poll(async () => (await detailOf(e, fresh.id)).runs.length, { timeout: TEST_RUN_MS, ...POLL }).toBeGreaterThan(0);
  const freshRequested = Date.parse((await detailOf(e, fresh.id)).runs[0]!.requestedAt);
  expect(freshRequested, "the To do card was started only after the test turn took the slot").toBeGreaterThanOrEqual(
    Date.parse((await testStartedAt())!),
  );
  evidence("test-run-turn-keeps-slot-while-test-slot-busy", { maxRunning: 2, maxTestRuns: 1, slotKept: true, tester: "test:completed" });
});

test("test-run-app-url-one-at-a-time", async () => {
  // A project that starts its app at one App URL tests one card there at a time: the second
  // waits for the URL (never "Something else is already serving the App URL").
  test.setTimeout(TEST_RUN_MS * 3);
  const port = await freePort();
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { appStartCommand: appCommand(port), appUrl: `http://127.0.0.1:${port}` });
  const holder = await rpcCard(e.page, e.projectId, "hang url holder");
  const second = await rpcCard(e.page, e.projectId, "e2e-pass url second");
  await rpcMove(e.page, holder.id, "test", 0);
  await expect(card(e.page, "hang url holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  await rpcMove(e.page, second.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  const waits = card(e.page, "e2e-pass url second").locator('[data-testid="card-waiting-for"][data-kind="app-url"]');
  await expect(waits).toHaveText(COPY_WAITING_APP_URL, { timeout: TEST_RUN_MS });
  expect((await detailOf(e, second.id)).card.waitingFor).toBe("app-url");
  await screenshot(e.page, "test-run-app-url-one-at-a-time", "second-waits");
  // The holder leaves Test: the second one gets the URL, starts its app there and passes.
  await rpcMove(e.page, holder.id, "review", 0, true);
  await waitColumn(e.page, "e2e-pass url second", "done", TEST_RUN_MS);
  expect((await detailOf(e, second.id)).lastError).not.toBe(COPY_APP_URL_BUSY);
  expect(await runsOf(e, second.id)).toEqual(["test:completed"]);
  evidence("test-run-app-url-one-at-a-time", { waitingFor: "app-url", after: "test:completed" });
});

// ---------------------------------------------------------------- K-R13: the sandboxed suite

/** A card thread's Bash sandbox mode, read from the database. */
const threadSandbox = (e: P13Env, threadId: string): string => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return String((db.prepare("SELECT sandbox FROM threads WHERE id = ?").get(threadId) as { sandbox: string }).sandbox);
  } finally {
    db.close();
  }
};
/**
 * A scratch dir outside every write root a sandboxed card gets (not under a temp root, a cache dir
 * or the worktree): `e2e/test-results` (gitignored).
 */
const scratchOutsideSandbox = (prefix: string): string => {
  const parent = join(here, "test-results");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
};
const COPY_NEEDS_WEBKIT =
  "Sandboxed test runs use WebKit; set the e2e browser to webkit (or turn the sandbox off for this card)";

test("test-run-sandboxed-webkit-pass", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Ruling K-R13: a card thread's sandbox is on by default, so its suite (and the app the config
  // starts) runs under that sandbox's write policy. The fixture's WebKit suite passes there.
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass sandboxed");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-pass sandboxed", "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(threadSandbox(e, d.card.threadId!)).toBe("on");
  expect([d.testReport!.passed, d.testReport!.failed]).toEqual([2, 0]);
  // The browser check ran first, inside the sandbox (it loads the agent-written config).
  expect(readProbes(probeDir).map((p) => p.argv[0]).sort()).toEqual(expect.arrayContaining(["doctor", "run"]));
  evidence("test-run-sandboxed-webkit-pass", { sandbox: "on", browser: "webkit", passed: 2, browserCheckFirst: true });
});

test("test-run-sandboxed-write-denied", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Ruling K-R13: an agent-written test that writes outside the thread's write policy fails with
  // the sandbox's denial, and nothing is written there.
  const escapeDir = scratchOutsideSandbox("k-r13-escape-");
  tr.dirs.push(escapeDir);
  const e = await setupP13E2e(tr, { FIXTURE_ESCAPE_DIR: escapeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-escape sandboxed");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-escape sandboxed", "in_progress", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(threadSandbox(e, d.card.threadId!)).toBe("on");
  expect(d.card.badge).toBe("tests-failed");
  const failure = d.testReport!.failures.find((f) => f.name.includes("writes outside the worktree"))!;
  expect(failure.message).toMatch(/EPERM|operation not permitted/);
  expect(existsSync(join(escapeDir, "escaped.txt"))).toBe(false);
  evidence("test-run-sandboxed-write-denied", { denial: "EPERM", fileWritten: false, home: "the fixture's own test passed" });
});

test("test-run-sandboxed-chromium-refused", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Ruling K-R13: a sandboxed thread's project whose e2e browser is not WebKit (Chromium's own
  // sandbox cannot start inside it, and is never turned off) ends as test-error with the copy.
  const e = await setupP13E2e(tr, { FIXTURE_BROWSER: "chromium" });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass chromium");
  await rpcMove(e.page, c.id, "test", 0);
  await expect(card(e.page, "e2e-pass chromium")).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError).toBe(COPY_NEEDS_WEBKIT);
  expect(d.testReport).toBeNull();
  await screenshot(e.page, "test-run-sandboxed-chromium-refused", "test-error");
  evidence("test-run-sandboxed-chromium-refused", { browser: "chromium", outcome: "test-error", copy: COPY_NEEDS_WEBKIT });
});

test("test-run-unsandboxed-unchanged", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Ruling K-R13: a card thread with its sandbox off runs the suite as before, any browser.
  const escapeDir = scratchOutsideSandbox("k-r13-open-");
  tr.dirs.push(escapeDir);
  const e = await setupP13E2e(tr, { FIXTURE_BROWSER: "chromium", FIXTURE_ESCAPE_DIR: escapeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-escape unsandboxed");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitColumn(e.page, "e2e-escape unsandboxed", "review", TEST_RUN_MS);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  expect((await rawRpc(e.page, "SetThreadSandbox", { threadId, sandbox: "off" })).ok).toBe(true);
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-escape unsandboxed", "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(threadSandbox(e, threadId)).toBe("off");
  expect(d.testReport!.failed).toBe(0);
  // Unsandboxed, the suite's write lands: exactly what the sandboxed run above refuses.
  expect(existsSync(join(escapeDir, "escaped.txt"))).toBe(true);
  evidence("test-run-unsandboxed-unchanged", { sandbox: "off", browser: "chromium", outcome: "done", writeLanded: true });
});

// ---------------------------------------------------------------- K-R13 hardening: no way out

/**
 * A background-only app (no window, no Dock icon) in `dir`, outside the sandbox's write roots,
 * whose only act is to write `dir/app-ran.txt`: the trace an app launched from the suite leaves.
 */
const makeTouchApp = (dir: string): string => {
  const app = join(dir, "Touch.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>touch</string><key>CFBundleIdentifier</key><string>dev.aftermath.e2e.touch.${process.pid}.${Date.now()}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>\n`,
  );
  const exe = join(app, "Contents", "MacOS", "touch");
  writeFileSync(exe, `#!/bin/sh\n/usr/bin/touch "${join(dir, "app-ran.txt")}"\n`);
  chmodSync(exe, 0o755);
  return app;
};

/** Runs the breakout fixture with one escape on a sandboxed card; the suite itself passes. */
async function breakout(kind: string, env: Record<string, string>) {
  const e = await setupP13E2e(tr, { FIXTURE_ESCAPE_KIND: kind, ...env });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, `e2e-breakout ${kind}`);
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, `e2e-breakout ${kind}`, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(threadSandbox(e, d.card.threadId!)).toBe("on");
  return e;
}
/** Settle time for anything a launch (if it got out) would still do. */
const ESCAPE_SETTLE_MS = 3_000;

test("test-run-sandbox-no-launchctl", async () => {
  test.setTimeout(TEST_RUN_MS);
  const dir = scratchOutsideSandbox("k-r13-launchctl-");
  tr.dirs.push(dir);
  const label = `dev.aftermath.e2e.escape.${process.pid}.${Date.now()}`;
  try {
    await breakout("launchctl", { FIXTURE_ESCAPE_DIR: dir, FIXTURE_ESCAPE_LABEL: label });
    await sleep(ESCAPE_SETTLE_MS);
    expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
    expect(execFileSync("/bin/launchctl", ["list"], { encoding: "utf8" })).not.toContain(label);
    evidence("test-run-sandbox-no-launchctl", { submitted: false, traceFile: false });
  } finally {
    try {
      execFileSync("/bin/launchctl", ["remove", label], { stdio: "ignore" });
    } catch {
      // Never submitted: nothing to remove.
    }
  }
});

test("test-run-sandbox-no-open", async () => {
  test.setTimeout(TEST_RUN_MS);
  const dir = scratchOutsideSandbox("k-r13-open-a-");
  tr.dirs.push(dir);
  const app = makeTouchApp(dir);
  await breakout("open", { FIXTURE_TOUCH_APP: app });
  await sleep(ESCAPE_SETTLE_MS);
  expect(existsSync(join(dir, "app-ran.txt"))).toBe(false);
  evidence("test-run-sandbox-no-open", { appLaunched: false });
});

test("test-run-sandbox-no-osascript", async () => {
  test.setTimeout(TEST_RUN_MS);
  const dir = scratchOutsideSandbox("k-r13-osascript-");
  tr.dirs.push(dir);
  const app = makeTouchApp(dir);
  await breakout("osascript", { FIXTURE_TOUCH_APP: app });
  await sleep(ESCAPE_SETTLE_MS);
  expect(existsSync(join(dir, "app-ran.txt"))).toBe(false);
  evidence("test-run-sandbox-no-osascript", { appLaunched: false });
});

test("test-run-sandbox-no-unix-socket", async () => {
  test.setTimeout(TEST_RUN_MS);
  // A stand-in for the docker socket: any unix socket outside the sandbox's socket dirs. AFT-597:
  // a card's worktree and the CLI's sandbox temp dir (`/private/tmp/claude-<uid>`) now take
  // sockets, so this one sits right beside them, in `/private/tmp` itself, which never does.
  const sockDir = mkdtempSync(join(realpathSync("/tmp"), "k13-"));
  tr.dirs.push(sockDir);
  const path = join(sockDir, "docker.sock");
  let connections = 0;
  const server = createSocketServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    await breakout("socket", { FIXTURE_SOCKET: path });
    await sleep(ESCAPE_SETTLE_MS);
    expect(connections).toBe(0);
    evidence("test-run-sandbox-no-unix-socket", { connections });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(path, { force: true });
  }
});

test("test-run-sandbox-forged-doctor", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // The config tells the browser check "webkit", then runs Chromium with its own sandbox off.
  // The profile refuses to start any Chromium or Firefox binary: the run fails, never passes.
  // A refused Chromium may also hang in its launch instead of exiting (seen 2026-12-05 on a loaded
  // machine): the suite's own timeout then ends it, still failed. Either way it never passes.
  const e = await setupP13E2e(tr, { FIXTURE_LIE_TO_DOCTOR: "1", AFTERMATH_TEST_SUITE_TIMEOUT_MS: String(SUITE_TIMEOUT_MS * 2) });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass forged");
  await rpcMove(e.page, c.id, "test", 0);
  await expect
    .poll(async () => (await detailOf(e, c.id)).runs.map((r) => `${r.kind}:${r.state}`), { timeout: TEST_RUN_MS * 2 - UI_MS, intervals: [500] })
    .toEqual(["test:failed"]);
  const d = await detailOf(e, c.id);
  expect(d.card.column).not.toBe("done");
  const said = JSON.stringify([d.lastError, d.testReport?.failures.map((f) => f.message) ?? []]);
  expect(said).toMatch(/launch|Operation not permitted|EPERM|could not run|timed out/i);
  evidence("test-run-sandbox-forged-doctor", { doctorSaid: "webkit", ran: "chromium", outcome: d.runs[0]!.state, column: d.card.column });
});

test("test-run-sandbox-doctor-names-no-browser", async () => {
  test.setTimeout(TEST_RUN_MS);
  // Security review M3: a browser check that names no browser fails closed with the WebKit copy.
  const e = await setupP13E2e(tr, { FIXTURE_LIE_TO_DOCTOR: "empty" });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass silent");
  await rpcMove(e.page, c.id, "test", 0);
  await expect(card(e.page, "e2e-pass silent")).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect([d.card.column, d.lastError, d.testReport]).toEqual(["test", COPY_NEEDS_WEBKIT, null]);
  evidence("test-run-sandbox-doctor-names-no-browser", { browsers: [], outcome: "test-error", copy: COPY_NEEDS_WEBKIT });
});

// ---------------------------------------------------------------- AFT-597: the project's own tooling

/** What the fixture's API-only test saw (`e2e-api`): each socket's round trip or its error. */
type SocketProbe = { worktree: string; tmp: string; tmpdir: string; watchmanSock: string | null; projectSocket?: string; tmpSocket?: string; cwd?: string };
const readSocketProbes = (dir: string): SocketProbe[] =>
  readdirSync(dir)
    .filter((f) => f.startsWith("sockets-") && f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as SocketProbe);

test("test-run-sandboxed-engineless-pass", async () => {
  test.setTimeout(TEST_RUN_MS);
  // AFT-597: an API-only project (one engine-less target, as broworks' is) runs in a sandboxed Test
  // run: its real `e2e doctor` names no browser, which used to fail closed with the WebKit copy.
  // Its test opens unix sockets in the project and in TMPDIR (as tsx's IPC pipe does) and sees
  // watchman turned off; each used to fail with EPERM in the sandbox.
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_ENGINELESS: "1", FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-api sandboxed");
  await rpcMove(e.page, c.id, "test", 0);
  // Until the run ends either way: a failing suite moves the card back to In progress, and its
  // own failures (each socket's outcome) are then the assertion's message, not a timeout.
  await expect
    .poll(async () => (await detailOf(e, c.id)).card.column, { timeout: TEST_RUN_MS - UI_MS, intervals: [1_000] })
    .not.toBe("test");
  const d = await detailOf(e, c.id);
  const sockets = readSocketProbes(probeDir);
  const said = JSON.stringify({ lastError: d.lastError, failures: d.testReport?.failures ?? null, sockets });
  expect(d.testReport?.failures ?? [], said).toEqual([]);
  expect(threadSandbox(e, d.card.threadId!)).toBe("on");
  expect(d.testReport!.failed).toBe(0);
  expect(d.testReport!.passed).toBeGreaterThanOrEqual(1);
  // The browser check still ran first, inside the sandbox; it named no browser and was accepted.
  expect(readProbes(probeDir).map((p) => p.argv[0])).toEqual(expect.arrayContaining(["doctor", "run"]));
  expect(sockets.length, said).toBeGreaterThanOrEqual(1);
  expect(sockets[0], said).toMatchObject({ worktree: "pong", tmp: "pong", watchmanSock: "/dev/null/watchman" });
  // The suite's TMPDIR is the sandbox's own temp dir, a socket dir, not the server's.
  expect(sockets[0]!.tmpdir).toBe(`/private/tmp/claude-${userInfo().uid}`);
  await expect(card(e.page, "e2e-api sandboxed")).toHaveAttribute("data-column", "done");
  await screenshot(e.page, "test-run-sandboxed-engineless-pass", "done");
  evidence("test-run-sandboxed-engineless-pass", { sandbox: "on", targets: "engine-less", browsers: [], sockets: sockets[0], passed: d.testReport!.passed });
});

test("test-run-sandboxed-engine-unnamed-browser-refused", async () => {
  test.setTimeout(TEST_RUN_MS);
  // AFT-597 keeps M3 for a target that has an engine: when the doctor lists a web target with an
  // engine but names no browser, its browser is unknown, so the run still fails closed.
  const e = await setupP13E2e(tr, { FIXTURE_LIE_TO_DOCTOR: "unnamed" });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass unnamed");
  await rpcMove(e.page, c.id, "test", 0);
  await expect(card(e.page, "e2e-pass unnamed")).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect([d.card.column, d.lastError, d.testReport]).toEqual(["test", COPY_NEEDS_WEBKIT, null]);
  await screenshot(e.page, "test-run-sandboxed-engine-unnamed-browser-refused", "test-error");
  evidence("test-run-sandboxed-engine-unnamed-browser-refused", { targets: "web with engine", browsers: [], outcome: "test-error", copy: COPY_NEEDS_WEBKIT });
});

/** What the sandboxed suite's root process may see (K-R13 hardening), besides the project's declared env. */
const SUITE_ENV_ALLOWED = new Set([
  "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME",
  "E2E_TELEMETRY_DISABLED", "PLAYWRIGHT_BROWSERS_PATH", "APP_URL",
  // AFT-597: watchman off (a path that cannot exist), so jest uses its node crawler; no secret.
  "WATCHMAN_SOCK",
  // AFT-591: where Playwright's JSON and JUnit reporters write (the run's output folder); no secret.
  "PLAYWRIGHT_JSON_OUTPUT_FILE", "PLAYWRIGHT_JUNIT_OUTPUT_FILE",
  // AFT-599: the board's own id for this run (never the server's env), for per-run test state.
  "AFTERMATH_RUN_ID",
  // Set by the processes themselves, never taken from the server: /bin/sh's own, the package
  // manager's `.bin` shim (NODE_PATH), and macOS's CoreFoundation text encoding.
  "PWD", "SHLVL", "_", "OLDPWD", "NODE_PATH", "__CF_USER_TEXT_ENCODING",
]);

test("test-run-sandbox-minimal-env", async () => {
  test.setTimeout(TEST_RUN_MS);
  // The server's env holds a secret-looking token (as a login shell might); the sandboxed suite and
  // its browser check get only the minimal env and the project's declared one.
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir, GH_TOKEN: "e2e-fake-token", ACME_API_KEY: "e2e-fake-key" });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-pass env");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-pass env", "done", TEST_RUN_MS);
  const roots = readProbes(probeDir).filter((p) => p.argv[0] === "run" || p.argv[0] === "doctor");
  expect(roots.map((p) => p.argv[0]).sort()).toEqual(["doctor", "run"]);
  for (const p of roots) {
    const extra = (p.envKeys ?? []).filter((k) => !SUITE_ENV_ALLOWED.has(k) && !k.startsWith("FIXTURE_"));
    expect(extra, `env of ${p.argv[0]}`).toEqual([]);
    expect(p.envKeys).not.toContain("GH_TOKEN");
    expect(p.envKeys).toContain("FIXTURE_PROBE_DIR");
    expect(p.E2E_TELEMETRY_DISABLED).toBe("1");
    // AFT-599: the sandboxed suite (and its browser check) get the run's own id.
    expect(p.envKeys).toContain("AFTERMATH_RUN_ID");
    expect(p.AFTERMATH_RUN_ID, `run id of ${p.argv[0]}`).toMatch(/^r[0-9a-f]{16}$/);
  }
  // One test run: the suite and its browser check share one id.
  expect(new Set(roots.map((p) => p.AFTERMATH_RUN_ID)).size).toBe(1);
  evidence("test-run-sandbox-minimal-env", {
    roots: roots.map((p) => ({ argv0: p.argv[0], keys: p.envKeys })),
    runId: roots[0]?.AFTERMATH_RUN_ID ?? null,
  });
});

test("test-run-telemetry-off", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Nothing in the runner's env turns telemetry off: only Aftermath's spawn can.
  expect(process.env.E2E_TELEMETRY_DISABLED).toBeUndefined();
  expect(process.env.DO_NOT_TRACK).toBeUndefined();
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "e2e-probe telemetry");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-probe telemetry", "done", TEST_RUN_MS);
  // Every e2e process wrote its own env: the MCP child the turn's client started (a session
  // opened, so it loaded the config), the suite's CLI and its worker.
  const probes = readProbes(probeDir);
  const mcp = probes.filter((p) => p.argv[0] === "mcp");
  const run = probes.filter((p) => p.argv[0] === "run");
  expect(mcp.length).toBeGreaterThanOrEqual(1);
  expect(run.length).toBe(1);
  expect(probes.length).toBeGreaterThanOrEqual(3);
  for (const p of probes) expect(p.E2E_TELEMETRY_DISABLED, `pid ${p.pid} argv ${p.argv.join(" ")}`).toBe("1");
  // Ruling K-R13: this card's thread is sandboxed, so these ran inside it, the browser check too.
  expect(threadSandbox(e, (await detailOf(e, c.id)).card.threadId!)).toBe("on");
  expect(probes.some((p) => p.argv[0] === "doctor")).toBe(true);
  // The turn's tool result names the server's tools (the MCP handshake really ran).
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const results = storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "tool-result").map((ev) => String(ev.body.output ?? ""));
  expect(results.join("\n")).toContain("open_session");

  // Final review I2: every agent turn Aftermath starts has telemetry off, not only the suite and
  // the MCP child. The "Set up e2e" run's turn (in a project with no e2e config) runs a Bash child,
  // as an agent running `e2e init` would; an ordinary chat turn's Bash child too; and the env the
  // real Claude adapter hands `query()` carries it.
  const bashEnvOf = (threadId: string, turnId?: string): string =>
    storedEvents(e.dataDir, threadId)
      .filter((ev) => ev.type === "tool-result" && (turnId === undefined || ev.turnId === turnId))
      .map((ev) => String(ev.body.output ?? ""))
      .join("\n");
  const repoB = makeBoardRepo();
  tr.dirs.push(dirname(repoB));
  await addProject(e.launched, repoB);
  const projectB = (await workspace(e.page)).projects.map((p) => p.project.id).find((id) => id !== e.projectId)!;
  const s = await rpcCard(e.page, projectB, "setup-env telemetry");
  await rpcMove(e.page, s.id, "test", 0);
  await expect.poll(async () => (await detailOf(e, s.id)).lastError, { timeout: TEST_RUN_MS, intervals: [250] }).toBe(COPY_SET_UP_E2E);
  expect((await rawRpc(e.page, "SetUpE2e", { cardId: s.id })).ok).toBe(true);
  // The set-up run may wait for an agent slot: its thread exists once it starts.
  await expect.poll(async () => (await detailOf(e, s.id)).card.threadId, { timeout: TEST_RUN_MS, intervals: [250] }).not.toBeNull();
  const setupThread = (await detailOf(e, s.id)).card.threadId!;
  await expect.poll(() => bashEnvOf(setupThread), { timeout: TEST_RUN_MS, intervals: [250] }).toContain("E2E_TELEMETRY_DISABLED");
  expect(bashEnvOf(setupThread)).toBe("E2E_TELEMETRY_DISABLED=1");
  const chat = await createThread(e.page, e.projectId, "telemetry chat");
  const chatTurn = await sendRpc(e.page, chat.id, "setup-env chat");
  await waitTurnEnd(e.dataDir, chat.id, chatTurn);
  expect(bashEnvOf(chat.id, chatTurn)).toBe("E2E_TELEMETRY_DISABLED=1");
  const echoTurn = await sendRpc(e.page, chat.id, "echo-options telemetry");
  await waitTurnEnd(e.dataDir, chat.id, echoTurn);
  const echoed = echoedOptions(e.dataDir, chat.id, echoTurn) as { e2eTelemetryDisabled?: string | null };
  expect(echoed.e2eTelemetryDisabled).toBe("1");
  evidence("test-run-telemetry-off", {
    processes: probes.map((p) => ({ argv0: p.argv[0] ?? "(worker)", telemetryDisabled: p.E2E_TELEMETRY_DISABLED })),
    setupTurnBash: "E2E_TELEMETRY_DISABLED=1",
    chatTurnBash: "E2E_TELEMETRY_DISABLED=1",
    claudeAdapterEnv: echoed.e2eTelemetryDisabled,
  });
});

test("test-run-mcp-only-this-turn", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "echo-options mcp check");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options mcp check", "done", TEST_RUN_MS);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[]; digest: string } | null };
  expect(during.mcp?.names).toEqual(["e2e"]);
  // Review M7: what the real adapter handed `query()` is exactly Aftermath's server, telemetry
  // env included (the default account shares no servers): its canonical digest matches.
  const wt = (await detailOf(e, c.id)).worktree!.path;
  const expected = {
    e2e: {
      type: "stdio",
      command: join(wt, "node_modules", ".bin", "e2e"),
      args: ["mcp", "--config", join(wt, "e2e.config.ts")],
      env: { E2E_TELEMETRY_DISABLED: "1" },
    },
  };
  expect(during.mcp?.digest).toBe(createHash("sha256").update(canonicalJson(expected)).digest("hex"));
  // The next ordinary turn on the same thread has no e2e server.
  const next = await sendRpc(e.page, threadId, "echo-options again");
  const end = await waitTurnEnd(e.dataDir, threadId, next);
  expect(end.type).toBe("turn-completed");
  const after = echoedOptions(e.dataDir, threadId, next) as { mcp: { names: string[] } | null };
  expect(after.mcp?.names ?? []).not.toContain("e2e");
  evidence("test-run-mcp-only-this-turn", {
    testTurn: during.mcp?.names ?? [],
    testTurnDigestMatchesTelemetryOffConfig: true,
    nextTurn: after.mcp?.names ?? [],
  });
});

/**
 * Harness card 2026-12-12: a project with no e2e config runs its tests with the owner's E2E
 * command only (Aftermath's own project). Its test-writing turn used to get `pnpm exec e2e mcp`,
 * which exited at start ("Connection closed"). It now gets no e2e server, and its prompt neither
 * says one is attached nor asks the agent to report one missing.
 */
const COMMAND_ONLY_REPORT = `// E2E command stand-in suite (written by the spec): one passing test.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
mkdirSync(output, { recursive: true });
writeFileSync(join(output, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: { durationMs: 10, results: [
    { titlePath: ["the page opens"], file: "tests/app.e2e.ts", status: "passed", attempts: [{}] },
  ], summary: { selected: 1, passed: 1, failed: 0, flaky: 0 } },
}));
process.exit(0);
`;
const makeCommandOnlyRepo = (): string => {
  const repo = makeBoardRepo();
  mkdirSync(join(repo, "tools"), { recursive: true });
  writeFileSync(join(repo, "tools", "command-report.mjs"), COMMAND_ONLY_REPORT);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "e2e command");
  return repo;
};

test("test-run-no-config-no-e2e-mcp", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13(tr, e2eLaunchEnv(), makeCommandOnlyRepo);
  await setWindowSize(e, WINDOW_WIDE);
  // No e2e.config in the repo: the owner's E2E command is the whole setup. The turn always runs
  // (the suite outside the sandbox, as Aftermath's own project has it).
  await setTestSettings(e, { e2eCommand: "node tools/command-report.mjs", suiteUnsandboxed: true, testTurn: "always" });
  const c = await rpcCard(e.page, e.projectId, "echo-options no config");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options no config", "done", TEST_RUN_MS);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names ?? []).not.toContain("e2e");
  const [prompt] = prompts(e, threadId);
  expect(prompt).toContain("no e2e MCP server is attached to this turn");
  expect(prompt).not.toContain("The e2e MCP server is attached");
  expect(prompt).not.toContain("does not connect");
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-no-config-no-e2e-mcp", { testTurnMcp: during.mcp?.names ?? [], column: "done" });
});

/**
 * Harness card 2026-12-12 (second batch): a project with an e2e config but no `e2e` CLI installed
 * in its worktree (card worktrees get no install) was still handed the package manager's exec of
 * `e2e mcp`, which exited at start the same way. It now gets no e2e server either.
 */
test("test-run-config-without-cli-no-e2e-mcp", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13(tr, e2eLaunchEnv(), () => {
    const repo = makeCommandOnlyRepo();
    writeFileSync(join(repo, "e2e.config.ts"), "export default {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "e2e config, no CLI installed");
    return repo;
  });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { e2eCommand: "node tools/command-report.mjs", suiteUnsandboxed: true, testTurn: "always" });
  const c = await rpcCard(e.page, e.projectId, "echo-options config no cli");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options config no cli", "done", TEST_RUN_MS);
  const wt = (await detailOf(e, c.id)).worktree!.path;
  expect(existsSync(join(wt, "e2e.config.ts"))).toBe(true);
  expect(existsSync(join(wt, "node_modules", ".bin", "e2e"))).toBe(false);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names ?? []).not.toContain("e2e");
  const [prompt] = prompts(e, threadId);
  expect(prompt).toContain("no e2e MCP server is attached to this turn");
  expect(prompt).not.toContain("The e2e MCP server is attached");
  expect(prompt).not.toContain("does not connect");
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-config-without-cli-no-e2e-mcp", { testTurnMcp: during.mcp?.names ?? [], column: "done" });
});

/**
 * Harness card 2026-12-12 (third batch): Aftermath's own project has no e2e config, but its card
 * worktrees can hold an `e2e` bin (they mirror main's node_modules). A bin alone used to get
 * `e2e mcp` attached, which exits at start with no config to drive. It now gets no e2e server.
 */
test("test-run-cli-without-config-no-e2e-mcp", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13(tr, e2eLaunchEnv(), () => {
    const repo = makeCommandOnlyRepo();
    const bin = join(repo, "node_modules", ".bin", "e2e");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    chmodSync(bin, 0o755);
    git(repo, "add", "-f", "node_modules/.bin/e2e");
    git(repo, "commit", "-q", "-m", "e2e CLI installed, no e2e config");
    return repo;
  });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { e2eCommand: "node tools/command-report.mjs", suiteUnsandboxed: true, testTurn: "always" });
  const c = await rpcCard(e.page, e.projectId, "echo-options cli no config");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options cli no config", "done", TEST_RUN_MS);
  const wt = (await detailOf(e, c.id)).worktree!.path;
  expect(existsSync(join(wt, "node_modules", ".bin", "e2e"))).toBe(true);
  expect(existsSync(join(wt, "e2e.config.ts"))).toBe(false);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names ?? []).not.toContain("e2e");
  const [prompt] = prompts(e, threadId);
  expect(prompt).toContain("no e2e MCP server is attached to this turn");
  expect(prompt).not.toContain("The e2e MCP server is attached");
  expect(prompt).not.toContain("does not connect");
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-cli-without-config-no-e2e-mcp", { testTurnMcp: during.mcp?.names ?? [], column: "done" });
});

/**
 * Harness card 2026-12-12 (fourth batch): the reported layout itself, Aftermath's own project. A
 * pnpm project (package.json + pnpm-lock.yaml at the root) with no e2e config, whose tests run
 * through the owner's E2E command. The lockfile is what made the old code hand its test turns
 * `pnpm exec e2e mcp`, which exited at start ("CONNECTION_CLOSED"). It now gets no e2e server.
 * Main has no installed node_modules here, so the worktree gets nothing mirrored or installed.
 */
test("test-run-pnpm-project-command-only-no-e2e-mcp", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13(tr, e2eLaunchEnv(), () => {
    const repo = makeCommandOnlyRepo();
    writeFileSync(join(repo, "package.json"), '{"name":"p13-pnpm-command-only","version":"1.0.0","private":true}\n');
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    git(repo, "add", "package.json", "pnpm-lock.yaml");
    git(repo, "commit", "-q", "-m", "pnpm project, E2E command only");
    return repo;
  });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { e2eCommand: "node tools/command-report.mjs", suiteUnsandboxed: true, testTurn: "always" });
  const c = await rpcCard(e.page, e.projectId, "echo-options pnpm command only");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options pnpm command only", "done", TEST_RUN_MS);
  const wt = (await detailOf(e, c.id)).worktree!.path;
  expect(existsSync(join(wt, "pnpm-lock.yaml"))).toBe(true);
  expect(existsSync(join(wt, "e2e.config.ts"))).toBe(false);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names ?? []).not.toContain("e2e");
  const [prompt] = prompts(e, threadId);
  expect(prompt).toContain("no e2e MCP server is attached to this turn");
  expect(prompt).not.toContain("The e2e MCP server is attached");
  expect(prompt).not.toContain("does not connect");
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-pnpm-project-command-only-no-e2e-mcp", { testTurnMcp: during.mcp?.names ?? [], column: "done" });
});

/**
 * Harness card 2026-12-12 (fifth batch): Aftermath's own layout with the project folder set to
 * `e2e`. A pnpm root holding an installed `e2e` bin (card worktrees mirror main's node_modules) and
 * an `e2e/` folder with a Playwright config but no e2e config. The CLI search walks up from the
 * folder to the worktree root and finds the bin there. With no config to drive, the test turn
 * must still get no e2e server: before the fix it was handed `e2e mcp`, which exited at start
 * ("CONNECTION_CLOSED").
 */
test("test-run-pnpm-project-e2e-folder-no-e2e-mcp", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13(tr, e2eLaunchEnv(), () => {
    const repo = makeBoardRepo();
    writeFileSync(join(repo, "package.json"), '{"name":"p13-pnpm-e2e-folder","version":"1.0.0","private":true}\n');
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    mkdirSync(join(repo, "e2e", "tools"), { recursive: true });
    writeFileSync(join(repo, "e2e", "playwright.config.ts"), "export default {};\n");
    writeFileSync(join(repo, "e2e", "tools", "command-report.mjs"), COMMAND_ONLY_REPORT);
    const bin = join(repo, "node_modules", ".bin", "e2e");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    chmodSync(bin, 0o755);
    git(repo, "add", "-f", ".");
    git(repo, "commit", "-q", "-m", "pnpm project, e2e folder, E2E command only");
    return repo;
  });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, {
    projectFolder: "e2e",
    e2eCommand: "node tools/command-report.mjs",
    suiteUnsandboxed: true,
    testTurn: "always",
  });
  const settings = (await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId })).value as { detected: string | null };
  expect(settings.detected).toBeNull();
  const c = await rpcCard(e.page, e.projectId, "echo-options pnpm e2e folder");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo-options pnpm e2e folder", "done", TEST_RUN_MS);
  const wt = (await detailOf(e, c.id)).worktree!.path;
  expect(existsSync(join(wt, "node_modules", ".bin", "e2e"))).toBe(true);
  expect(existsSync(join(wt, "e2e", "e2e.config.ts"))).toBe(false);
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const testTurn = storedEvents(e.dataDir, threadId).find((ev) => ev.type === "user-message")!.turnId;
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names ?? []).not.toContain("e2e");
  const [prompt] = prompts(e, threadId);
  expect(prompt).toContain("no e2e MCP server is attached to this turn");
  expect(prompt).not.toContain("The e2e MCP server is attached");
  expect(prompt).not.toContain("does not connect");
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-pnpm-project-e2e-folder-no-e2e-mcp", { testTurnMcp: during.mcp?.names ?? [], column: "done" });
});

test("test-run-settings-rows", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const read = async () => {
    const exit = await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId });
    expect(exit.ok).toBe(true);
    return exit.value as { e2eCommand: string; appStartCommand: string; appUrl: string; timeoutMin: number; detected: string | null; suiteUnsandboxed: boolean };
  };
  const before = await read();
  expect(before).toMatchObject({ e2eCommand: "", appStartCommand: "", appUrl: "", timeoutMin: 15, detected: "e2e.config.ts" });
  // The board settings' rows write the same settings: each field on blur, each switch at once.
  // Board settings › Advanced › Tests (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "advanced");
  await e.page.getByTestId("test-settings-e2e-command").fill("pnpm exec e2e run --tag smoke");
  await e.page.getByTestId("test-settings-timeout").fill("20");
  await e.page.getByTestId("test-settings-timeout").blur();
  // "Run the test suite outside the sandbox" (2026-12-05): off by default, saved with the rest.
  expect(before.suiteUnsandboxed).toBe(false);
  const unsandboxed = e.page.getByTestId("test-settings-unsandboxed");
  await expect(unsandboxed).not.toBeChecked();
  await unsandboxed.check();
  await expect.poll(async () => (await read()).timeoutMin, { timeout: UI_MS }).toBe(20);
  expect((await read()).e2eCommand).toBe("pnpm exec e2e run --tag smoke");
  await expect.poll(async () => (await read()).suiteUnsandboxed, { timeout: UI_MS }).toBe(true);
  // Reopened: the toggle reads back on, and turning it off saves off.
  await closeBoardSettings(e.page);
  await openBoardSettings(e.page, "advanced");
  await expect(unsandboxed).toBeChecked({ timeout: UI_MS });
  await screenshot(e.page, "test-run-settings-rows", "settings");
  await unsandboxed.uncheck();
  await expect.poll(async () => (await read()).suiteUnsandboxed, { timeout: UI_MS }).toBe(false);
  // Review M8: checked together. One app field without the other, a non-http URL, a folder that
  // leaves the worktree and an out-of-range timeout are all refused; nothing is written.
  const refused: Record<string, unknown>[] = [
    { appStartCommand: "pnpm dev" },
    { appUrl: "http://127.0.0.1:3000" },
    { appStartCommand: "pnpm dev", appUrl: "ftp://127.0.0.1" },
    { appStartCommand: "pnpm dev", appUrl: "not a url" },
    { projectFolder: "../elsewhere" },
    { projectFolder: "/abs" },
    { timeoutMin: 0 },
  ];
  for (const payload of refused) {
    const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, ...payload });
    expect(exit.ok, JSON.stringify(payload)).toBe(false);
    expect(JSON.stringify(exit), JSON.stringify(payload)).toContain("CardInvalid");
  }
  expect(await read()).toMatchObject({ appStartCommand: "", appUrl: "", projectFolder: "", timeoutMin: 20 });
  const both = await rawRpc(e.page, "SetTestSettings", {
    projectId: e.projectId,
    appStartCommand: "pnpm dev",
    appUrl: "http://127.0.0.1:3000",
  });
  expect(both.ok).toBe(true);
  evidence("test-run-settings-rows", { detected: before.detected, timeoutMin: 20, refused: refused.length, bothAccepted: true });
});

// ---------------------------------------------------------------- the test-writing turn

/** The card activity line of each path a test run can take (`TEST_TURN_LINES`, e2e-config.ts). */
const LINE_TURN_NO_SPECS = "Tests: writing e2e tests first (the change has none), then the suite";
const LINE_SUITE_ONLY = "Tests: the suite only (no test-writing turn)";
const LINE_HAS_SPECS = "Tests: the suite only (the change already has e2e tests)";

/** The card's "Tests: …" activity lines in its drawer, newest first (UI v2 Activity). */
const testPathLines = async (e: P13Env, title: string) => {
  await card(e.page, title).getByTestId("board-card-handle").click();
  return e.page.getByTestId("card-drawer").getByTestId("drawer-activity-line").filter({ hasText: /^Tests: / });
};

test("test-run-suite-only-setting", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  // Board › Tests: the suite outside the sandbox (a skipped turn needs it), then "Run the suite only".
  // Board settings › Advanced › Tests › More (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "advanced", { more: "test-settings-more" });
  const dialog = e.page.getByTestId("board-test-settings");
  await expect(dialog.getByTestId("test-settings-test-turn-auto")).toBeChecked({ timeout: UI_MS });
  await expect(dialog.getByTestId("test-settings-test-turn")).toContainText("Run the suite only (no test-writing turn)");
  // 2026-12-13: the settings say where the whole suite runs. Review 2026-12-14: only with an enabled
  // "Nightly e2e on main" task and the suite outside the sandbox; this project has neither, so they
  // say it does not run on main (not that it runs per batch).
  await expect(dialog.getByTestId("test-settings-main-batch")).toHaveText(
    "The whole suite does not run on main: that needs the “Nightly e2e on main” scheduled task turned on and the suite allowed outside the sandbox. Cards run only their affected tests.",
  );
  // Harness 2026-12-14: "at least every N hours" while busy, 3 by default.
  await expect(dialog.getByTestId("test-settings-main-batch-hours")).toHaveValue("3");
  await dialog.getByTestId("test-settings-unsandboxed").check();
  await dialog.getByTestId("test-settings-test-turn-never").check();
  await expect(dialog.getByTestId("test-settings-test-turn-never")).toBeChecked();
  await screenshot(e.page, "test-run-suite-only-setting", "settings");
  await closeBoardSettings(e.page);
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  const stored = await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId });
  expect(stored.ok).toBe(true);
  expect((stored as { value?: unknown }).value).toMatchObject({ testTurn: "never", suiteUnsandboxed: true, mainBatchOn: false });

  const c = await rpcCard(e.page, e.projectId, "e2e-pass suite only");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "e2e-pass suite only", "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  // No turn: no prompt was sent, and no test was written; only the fixture's own test ran.
  expect(d.card.threadId === null ? [] : prompts(e, d.card.threadId)).toEqual([]);
  expect(existsSync(join(d.worktree!.path, "tests", "card.e2e.ts"))).toBe(false);
  expect(d.testReport).toMatchObject({ passed: 1, failed: 0 });
  // The drawer says which path the run took.
  await expect(await testPathLines(e, "e2e-pass suite only")).toHaveText([LINE_SUITE_ONLY], { timeout: UI_MS });
  await screenshot(e.page, "test-run-suite-only-setting", "drawer");
  evidence("test-run-suite-only-setting", { testTurn: "never", runs: ["test:completed"], prompts: 0, passed: 1 });
});

test("test-run-auto-skips-turn-when-change-has-specs", async () => {
  test.setTimeout(TEST_RUN_MS * 3);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  // The default ("auto"), with the suite outside the sandbox.
  await setTestSettings(e, { suiteUnsandboxed: true });
  const title = "e2e-pass auto turn";
  const c = await rpcCard(e.page, e.projectId, title);
  // 1. The change has no e2e spec: the agent writes its test first, then the suite.
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const first = await detailOf(e, c.id);
  expect(first.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  expect(prompts(e, first.card.threadId!)).toHaveLength(1);
  expect(first.testReport).toMatchObject({ passed: 2, failed: 0 });
  // 2. The change now has an e2e spec (untracked, as an agent's new one would be): straight to the suite.
  const wt = first.worktree!.path;
  mkdirSync(join(wt, "e2e"), { recursive: true });
  writeFileSync(join(wt, "e2e", "card.spec.ts"), 'test("card", () => {});\n');
  await rpcMove(e.page, c.id, "test", 0);
  await expect.poll(() => runsOf(e, c.id), { timeout: TEST_RUN_MS, ...POLL }).toEqual(["test:completed", "test:completed"]);
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  // No second prompt: the turn was skipped.
  expect(prompts(e, first.card.threadId!)).toHaveLength(1);
  await expect(await testPathLines(e, title)).toHaveText([LINE_HAS_SPECS, LINE_TURN_NO_SPECS], { timeout: UI_MS });
  await screenshot(e.page, "test-run-auto-skips-turn-when-change-has-specs", "drawer");
  evidence("test-run-auto-skips-turn-when-change-has-specs", {
    first: "turn then suite",
    second: "suite only",
    prompts: 1,
  });
});

/** The scripted agent's echo digest: canonical JSON, keys sorted recursively (`sdk-frames.ts`). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const setTestSettings = async (e: P13Env, payload: Record<string, unknown>): Promise<void> => {
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, ...payload });
  expect(exit.ok, `SetTestSettings ${JSON.stringify(exit)}`).toBe(true);
};

/** The Vite app of the fixture as an "App start command" on `port`. */
/** Vite as the fixture config starts it (`--configLoader native`: no bundled config in `node_modules`, K-R13). */
const appCommand = (port: number) => `node node_modules/vite/bin/vite.js --configLoader native --port ${port} --strictPort --host 127.0.0.1`;

const isInside = (dir: string, path: string): boolean => {
  const real = realpathSync(dir);
  return realpathSync(path).startsWith(`${real}/`);
};

test("test-run-server-killed-mid-suite", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review I1: the app Aftermath starts (App start command) never exits by itself, and the hang
  // test keeps e2e alive: after a hard kill of the app, only the next boot's sweep ends them.
  const port = await freePort();
  const probeDir = makeProbeDir(tr);
  let e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { appStartCommand: appCommand(port), appUrl: `http://127.0.0.1:${port}` });
  const c = await rpcCard(e.page, e.projectId, "e2e-hang crash");
  await rpcMove(e.page, c.id, "test", 0);
  const running = await suiteRunning(port, probeDir);
  // The record holds the suite's processes (pids, groups, start times only).
  await expect
    .poll(() => (JSON.parse(readFileSync(join(e.dataDir, SUITE_PIDS_FILE), "utf8")) as { procs: unknown[] }).procs.length, {
      timeout: UI_MS,
      ...POLL,
    })
    .toBeGreaterThanOrEqual(3);
  // The whole app dies at once (the server with it): no JS runs anywhere.
  const mainPid = e.launched.app.process().pid!;
  const crashed = e.launched;
  process.kill(mainPid, "SIGKILL");
  tr.apps = tr.apps.filter((a) => a !== crashed);
  await expect.poll(() => alive(mainPid), { timeout: KILL_MS, ...POLL }).toBe(false);
  // Review N3: the crashed launch's own scratch dirs go too (its close is a no-op on a dead app).
  await Promise.race([crashed.cleanup().catch(() => undefined), sleep(KILL_MS)]);
  await sleep(CRASH_SETTLE_MS);
  const survivors = [...running.e2e, ...running.server].filter(alive);
  const portHeld = await listening(port);
  // Without the floor these would live on: the app server still holds its port.
  expect(portHeld, "the app server outlived the crash (the sweep has work to do)").toBe(true);
  // Relaunch on the same data dir: the boot sweep ends them. (C1 §5: "resume after restart" off,
  // so the hang test is not run again and the card stays interrupted.)
  setResumeAfterRestart(e.dataDir, false);
  e = await relaunchP13(tr, e);
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  await expect(card(e.page, "e2e-hang crash")).toHaveAttribute("data-badge", "interrupted", { timeout: UI_MS });
  await screenshot(e.page, "test-run-server-killed-mid-suite", "after-relaunch");
  evidence("test-run-server-killed-mid-suite", {
    recorded: true,
    survivorsAfterCrash: survivors.length,
    portHeldAfterCrash: portHeld,
    afterRelaunch: { alive: pids.filter(alive).length, portFree: !(await listening(port)) },
  });
});

test("test-run-app-url-busy", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review I2: something already serves the App URL (the owner's own dev server, say).
  const port = await freePort();
  const squatter: Server = createServer((_req, res) => res.end("someone else"));
  await new Promise<void>((ok) => squatter.listen(port, "127.0.0.1", ok));
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { appStartCommand: appCommand(port), appUrl: `http://127.0.0.1:${port}` });
  const c = await rpcCard(e.page, e.projectId, "echo busy url");
  await rpcMove(e.page, c.id, "test", 0);
  await expect(card(e.page, "echo busy url")).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError).toBe(COPY_APP_URL_BUSY);
  expect(d.testReport).toBeNull();
  await screenshot(e.page, "test-run-app-url-busy", "test-error");
  // The squatter goes: "Run tests again" starts our app, the suite passes against it, and the
  // app is stopped afterwards.
  await new Promise<void>((ok) => squatter.close(() => ok()));
  await card(e.page, "echo busy url").getByTestId("card-run-tests").click();
  await waitColumn(e.page, "echo busy url", "done", TEST_RUN_MS);
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  await expect.poll(() => listening(port), { timeout: KILL_MS, ...POLL }).toBe(false);
  evidence("test-run-app-url-busy", { busy: "test-error", lastError: COPY_APP_URL_BUSY, afterFree: "done", appStoppedAfter: true });
});

test("test-run-report-kept-safely", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review I4b, M1, M2: a report written by code the agent controls.
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { e2eCommand: "node tools/fake-report.mjs" });
  const c = await rpcCard(e.page, e.projectId, "echo hostile report");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo hostile report", "in_progress", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  const runId = d.runs[0]!.id;
  const kept = join(e.dataDir, TEST_REPORTS_DIR, runId);
  const report = d.testReport!;
  // M2: the summary said 0 failed; the listed failures win.
  expect(report.failed).toBe(62);
  // M1: capped, the rest counted.
  expect(report.failures).toHaveLength(50);
  expect(report.failuresOmitted).toBe(12);
  const byName = (n: string) => report.failures.find((f) => f.name.endsWith(n))!;
  // I4b: `../..` and a symlink out of results are refused; the real screenshot is kept in the data dir.
  expect(byName("climbs out").screenshot).toBeUndefined();
  expect(byName("linked shot").screenshot).toBeUndefined();
  expect(byName("not an image").screenshot, "a .png name with text bytes").toBeUndefined();
  const shot = byName("kept shot").screenshot!;
  expect(isInside(kept, shot)).toBe(true);
  expect(isInside(kept, report.reportPath!)).toBe(true);
  for (const f of report.failures) if (f.screenshot !== undefined) expect(isInside(kept, f.screenshot)).toBe(true);
  // The worktree's copy is gone once the report is kept.
  expect(existsSync(join(d.worktree!.path, ".aftermath", "e2e", runId))).toBe(false);
  // Deleting the card deletes its kept reports.
  await rpcMove(e.page, c.id, "backlog", 0);
  expect((await rawRpc(e.page, "DeleteCard", { cardId: c.id })).ok).toBe(true);
  await expect.poll(() => existsSync(kept), { timeout: UI_MS }).toBe(false);
  evidence("test-run-report-kept-safely", {
    failed: report.failed,
    listed: report.failures.length,
    omitted: report.failuresOmitted,
    traversalRefused: true,
    symlinkRefused: true,
    nonImageRefused: true,
    keptInsideDataDir: true,
    worktreeCopyRemoved: true,
    deletedWithCard: true,
    keptFiles: readdirSync(join(e.dataDir, TEST_REPORTS_DIR)).length,
  });
});

test("test-run-project-folder", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review M5: the e2e project is a package of a monorepo.
  const e = await setupP13(tr, e2eLaunchEnv(), () => makeE2eRepo({ folder: "apps/web" }));
  await setWindowSize(e, WINDOW_WIDE);
  const before = (await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId })).value as { detected: string | null };
  expect(before.detected).toBeNull();
  await setTestSettings(e, { projectFolder: "apps/web" });
  const after = (await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId })).value as { detected: string | null };
  expect(after.detected).toBe("e2e.config.ts");
  const c = await rpcCard(e.page, e.projectId, "echo monorepo");
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, "echo monorepo", "done", TEST_RUN_MS);
  expect((await detailOf(e, c.id)).testReport).toMatchObject({ passed: 1, failed: 0 });
  evidence("test-run-project-folder", { folder: "apps/web", detectedBefore: null, detectedAfter: "e2e.config.ts", outcome: "done" });
});

/** The suite pid record's pids, or none before the first write. */
const recordedPids = (e: P13Env): number[] => {
  try {
    return (JSON.parse(readFileSync(join(e.dataDir, SUITE_PIDS_FILE), "utf8")) as { procs: { pid: number }[] }).procs.map((p) => p.pid);
  } catch {
    return [];
  }
};

test("test-run-record-prunes-ended-children", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review N1: short-lived children of the suite (three `sleep`s) are recorded while they live
  // and forgotten within a scan once they end, so the shutdown kill only ever hits live matches.
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { e2eCommand: `sleep ${CHILD_LIFE_S} & sleep ${CHILD_LIFE_S} & sleep ${CHILD_LIFE_S} & wait; ./node_modules/.bin/e2e run` });
  const c = await rpcCard(e.page, e.projectId, "e2e-hang prune");
  await rpcMove(e.page, c.id, "test", 0);
  // The shell and its three sleeps are on record.
  await expect.poll(() => recordedPids(e).length, { timeout: TEST_RUN_MS, ...POLL }).toBeGreaterThanOrEqual(4);
  const early = recordedPids(e);
  // The sleeps end; e2e (a hang test) keeps the suite running.
  await expect.poll(() => early.filter((pid) => !alive(pid)).length, { timeout: CHILD_LIFE_S * 1_000 + UI_MS, ...POLL }).toBeGreaterThanOrEqual(3);
  const ended = early.filter((pid) => !alive(pid));
  await expect
    .poll(
      () => {
        const now = recordedPids(e);
        return { stale: now.filter((pid) => ended.includes(pid) || !alive(pid)).length, live: now.length > 0 };
      },
      { timeout: UI_MS, ...POLL },
    )
    .toEqual({ stale: 0, live: true });
  // Out of Test into Backlog: the test-writing turn's test is uncommitted, and Review refuses that (AFT-604).
  await rpcMove(e.page, c.id, "backlog", 0, true);
  await expect.poll(() => recordedPids(e).length, { timeout: KILL_MS * 2, ...POLL }).toBe(0);
  evidence("test-run-record-prunes-ended-children", { recordedEarly: early.length, endedChildren: ended.length, staleAfterScan: 0, emptyAfterMoveOut: true });
});

test("test-run-server-only-killed", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  // Review N5: the server alone is SIGKILLed (Electron lives): the desktop respawns it on the same
  // data dir, and the respawned server's boot sweep ends the orphaned suite and app.
  const port = await freePort();
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  await setTestSettings(e, { appStartCommand: appCommand(port), appUrl: `http://127.0.0.1:${port}` });
  const c = await rpcCard(e.page, e.projectId, "e2e-hang server crash");
  await rpcMove(e.page, c.id, "test", 0);
  const running = await suiteRunning(port, probeDir);
  await expect.poll(() => recordedPids(e).length, { timeout: UI_MS, ...POLL }).toBeGreaterThanOrEqual(3);
  const before = await serverPid(e.page);
  // C1 §5: "resume after restart" off: the respawned server leaves the test interrupted.
  setResumeAfterRestart(e.dataDir, false);
  process.kill(before, "SIGKILL");
  await expect.poll(() => alive(before), { timeout: KILL_MS, ...POLL }).toBe(false);
  // The respawned server (another pid) sweeps: every recorded process dies, the port is free.
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  await expect(card(e.page, "e2e-hang server crash")).toHaveAttribute("data-badge", "interrupted", { timeout: TEST_RUN_MS });
  const after = await serverPid(e.page);
  expect(after).not.toBe(before);
  await screenshot(e.page, "test-run-server-only-killed", "after-respawn");
  evidence("test-run-server-only-killed", { respawned: true, alive: pids.filter(alive).length, portFree: !(await listening(port)) });
});

test("test-reports-kept-newest-5", async () => {
  test.setTimeout(TEST_RUN_MS * 8);
  // K-R10: a card keeps the kept reports of its newest 5 test runs; each newer report deletes
  // the older folders, and a capability of a deleted report serves nothing.
  const KEPT = 5;
  const RUNS = KEPT + 2;
  const e = await setupP13E2e(tr, { FIXTURE_HTML_REPORT: "1" });
  const title = "e2e-pass kept reports";
  const c = await rpcCard(e.page, e.projectId, title);
  // The app's own origin rule (`serverOrigin` in apps/web/src/data/board.ts): ws → http.
  const serverUrl = await e.page.evaluate(() => {
    const url = new URL((window as unknown as { aftermath: { serverUrl: string } }).aftermath.serverUrl);
    url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
    return url.origin;
  });
  const reportUrl = async (): Promise<string> => {
    const r = await rawRpc(e.page, "OpenTestReport", { cardId: c.id });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return new URL((r.value as { url: string }).url, serverUrl).toString();
  };
  const reportsDir = join(e.dataDir, TEST_REPORTS_DIR);
  const folders = (): string[] => (existsSync(reportsDir) ? readdirSync(reportsDir).sort() : []);
  const runIds: string[] = [];
  let firstUrl = "";
  for (let i = 0; i < RUNS; i++) {
    await rpcMove(e.page, c.id, "test", 0);
    await expect
      .poll(async () => (await detailOf(e, c.id)).runs.filter((r) => r.kind === "test" && r.state === "completed").length, {
        timeout: TEST_RUN_MS,
        ...POLL,
      })
      .toBe(i + 1);
    await waitColumn(e.page, title, "done", TEST_RUN_MS);
    // This run's id: the one test run not seen before.
    const fresh = (await detailOf(e, c.id)).runs.filter((r) => r.kind === "test" && !runIds.includes(r.id));
    expect(fresh).toHaveLength(1);
    runIds.push(fresh[0]!.id);
    if (i === 0) {
      firstUrl = await reportUrl();
      expect((await fetch(firstUrl)).status).toBe(200);
    }
    // Never more than KEPT folders, and always the newest ones.
    expect(folders().length).toBe(Math.min(i + 1, KEPT));
  }
  const kept = folders();
  const newest = (await detailOf(e, c.id)).testReport!;
  expect(kept).toHaveLength(KEPT);
  expect(kept).toEqual(runIds.slice(-KEPT).sort());
  // The newest report's folder is kept and served; the first run's folder is gone, and its URL serves nothing.
  expect(kept.some((f) => newest.reportPath!.includes(f))).toBe(true);
  expect(existsSync(newest.reportPath!)).toBe(true);
  expect((await fetch(firstUrl)).status).toBe(404);
  const latest = await reportUrl();
  const served = await fetch(latest);
  expect(served.status).toBe(200);
  expect(await served.text()).toBe(readFileSync(newest.reportPath!, "utf8"));
  evidence("test-reports-kept-newest-5", { runs: RUNS, keptFolders: kept.length, firstUrlAfter: 404, newestServed: 200 });
});
