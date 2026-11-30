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
import { existsSync } from "node:fs";
import { join } from "node:path";
import { card, cardDetail, diag, dragCard, rpcCard, rpcMove, startToast } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { echoedOptions, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import {
  alive,
  COPY_SET_UP_E2E,
  COPY_TESTS_FAILED,
  COPY_WAITING_TEST,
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
  type TestReportView,
  UI_MS,
  waitColumn,
  WINDOW_WIDE,
  setWindowSize,
  e2eLaunchEnv,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
/** The suite timeout of the timeout test (E2E knob; the setting's unit is minutes). */
const SUITE_TIMEOUT_MS = 30_000;
/** After a kill, every process of the suite is gone within this. */
const KILL_MS = 10_000;
const POLL = { intervals: [250] };

type Detail = Awaited<ReturnType<typeof cardDetail>> & {
  testReport: TestReportView | null;
  card: { waitingFor: string | null; threadId: string | null; badge: string | null };
};
const detailOf = async (e: P13Env, id: string): Promise<Detail> => (await cardDetail(e.page, id)) as Detail;
const runsOf = async (e: P13Env, id: string): Promise<string[]> => (await detailOf(e, id)).runs.map((r) => `${r.kind}:${r.state}`);

/** The user messages of a thread, oldest first (the prompts the board sent). */
const prompts = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "user-message")
    .map((ev) => String(ev.body.text ?? ""));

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
  // A test outcome never starts a run: the card waits in In progress.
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
  await expect(card(e.page, "e2e-hang waits")).toHaveAttribute("data-badge", "test-error", { timeout: SUITE_TIMEOUT_MS + UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError ?? "").toMatch(/timed out/i);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:failed"]);
  // The whole tree is gone: the e2e CLI, its worker and the dev server; the port is free.
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  await screenshot(e.page, "test-run-timeout-kills-tree", "test-error");
  evidence("test-run-timeout-kills-tree", {
    timeoutMs: SUITE_TIMEOUT_MS,
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
    badge: "test-error",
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
  // The owner drags the card out while its suite runs, through the stop confirm.
  await dragCard(e.page, "e2e-hang moved", "review", 0);
  await expect(e.page.getByTestId("confirm-dialog")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("confirm-dialog-confirm").click();
  await waitColumn(e.page, "e2e-hang moved", "review");
  const pids = [...running.e2e, ...running.server];
  await allGone(port, pids);
  expect(await runsOf(e, c.id)).toEqual(["test:stopped"]);
  // Nothing moves the card afterwards, and no outcome is written.
  await sleep(PAST_WINDOW_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.card.badge).toBeNull();
  expect(d.testReport).toBeNull();
  const stats = (await diag(e.page)).board;
  expect([stats.pending, stats.queued, stats.running]).toEqual([0, 0, 0]);
  await screenshot(e.page, "test-run-cancelled-by-move", "moved-out");
  evidence("test-run-cancelled-by-move", {
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
    column: "review",
    runs: ["test:stopped"],
  });
});

test("test-run-one-per-project", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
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
  // The holder leaves Test: the second one runs now, and passes.
  await rpcMove(e.page, holder.id, "review", 0, true);
  await waitColumn(e.page, "e2e-pass second", "done", TEST_RUN_MS);
  expect(await runsOf(e, second.id)).toEqual(["test:completed"]);
  expect(await runsOf(e, holder.id)).toEqual(["test:stopped"]);
  evidence("test-run-one-per-project", { secondWaited: true, waitingFor: "test-run", secondAfter: "test:completed" });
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
  // The turn's tool result names the server's tools (the MCP handshake really ran).
  const threadId = (await detailOf(e, c.id)).card.threadId!;
  const results = storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "tool-result").map((ev) => String(ev.body.output ?? ""));
  expect(results.join("\n")).toContain("open_session");
  evidence("test-run-telemetry-off", {
    processes: probes.map((p) => ({ argv0: p.argv[0] ?? "(worker)", telemetryDisabled: p.E2E_TELEMETRY_DISABLED })),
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
  const during = echoedOptions(e.dataDir, threadId, testTurn) as { mcp: { names: string[] } | null };
  expect(during.mcp?.names).toContain("e2e");
  // The next ordinary turn on the same thread has no e2e server.
  const next = await sendRpc(e.page, threadId, "echo-options again");
  const end = await waitTurnEnd(e.dataDir, threadId, next);
  expect(end.type).toBe("turn-completed");
  const after = echoedOptions(e.dataDir, threadId, next) as { mcp: { names: string[] } | null };
  expect(after.mcp?.names ?? []).not.toContain("e2e");
  evidence("test-run-mcp-only-this-turn", { testTurn: during.mcp?.names ?? [], nextTurn: after.mcp?.names ?? [] });
});

test("test-run-settings-rows", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const read = async () => {
    const exit = await rawRpc(e.page, "GetTestSettings", { projectId: e.projectId });
    expect(exit.ok).toBe(true);
    return exit.value as { e2eCommand: string; appStartCommand: string; appUrl: string; timeoutMin: number; detected: string | null };
  };
  const before = await read();
  expect(before).toMatchObject({ e2eCommand: "", appStartCommand: "", appUrl: "", timeoutMin: 15, detected: "e2e.config.ts" });
  // The board settings' rows write the same settings.
  await e.page.getByTestId("board-test-settings-open").click();
  await e.page.getByTestId("test-settings-e2e-command").fill("pnpm exec e2e run --tag smoke");
  await e.page.getByTestId("test-settings-timeout").fill("20");
  await e.page.getByTestId("test-settings-save").click();
  await expect.poll(async () => (await read()).timeoutMin, { timeout: UI_MS }).toBe(20);
  expect((await read()).e2eCommand).toBe("pnpm exec e2e run --tag smoke");
  await screenshot(e.page, "test-run-settings-rows", "settings");
  evidence("test-run-settings-rows", { detected: before.detected, timeoutMin: 20 });
});
