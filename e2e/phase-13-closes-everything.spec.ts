// Hotfix 2026-12-09 (owner rule): a test whose work is finished is closed, every process it
// started, every time. Found that day: 32 leaked fake suites (load ~440 on 10 cores) and an idle
// simulator still booted in Aftermath's own set.
//
// Here, through the real app:
// - a card test run that PASSES and one that FAILS leave nothing behind: every process that loaded
//   the suite's config (the e2e CLI, its workers) is gone and the dev server's port is free (the
//   timeout and the stop cases are `test-run-timeout-kills-tree` and `test-run-cancelled-by-move`
//   in phase-13-test-runs.spec.ts);
// - harness 2026-12-13: a suite runner that hangs (prints nothing, uses no CPU; follow-up
//   2026-12-14: even behind a wrapper, where the hung runner is itself a live child) is stopped
//   as hung within its silence limit (`AFTERMATH_TEST_SUITE_IDLE_MS` here; `board.watchdog`'s
//   `suiteIdleMin`, 10 min, otherwise), is gone, and its run is tried once more by itself; the
//   second hang stops the card with its "Harness: …" card for the owner (no round spent);
// - the device service's idle reaper shuts down a simulator left booted in Aftermath's set that
//   nothing owns, and never touches one that is down, nor any set but its own. A stand-in `xcrun`
//   answers for the set (no real simulator boots), and the reaper's idle time is shortened.
//
// How this can fail (written before the code):
// - a run that ends normally leaves its workers or its dev server running (only a timeout or a
//   stop used to kill the tree);
// - a simulator Aftermath's set holds stays booted until the app quits;
// - the reaper shuts down a simulator that is already down, or calls simctl without its set.
// - a hung runner holds its test slot until the run's time limit (or forever, while the board has
//   not answered its plan), or is stopped without a retry, or its retry is never tried.
import { expect, test } from "@playwright/test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import {
  alive,
  detailOf,
  e2eLaunchEnv,
  disposeP13,
  freePort,
  listening,
  makeProbeDir,
  newP13Tracker,
  p13,
  readProbes,
  setupP13,
  setupP13E2e,
  setWindowSize,
  TEST_RUN_MS,
  UI_MS,
  waitColumn,
  WINDOW_WIDE,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
/** After a run ends, every process of its suite is gone within this. */
const GONE_MS = 15_000;
const POLL = { intervals: [250] };
/** The reaper's idle time in this spec (`AFTERMATH_TEST_SIM_REAP_MS`); its tick is a quarter of it. */
const SIM_REAP_MS = 2_000;
/** A suite runner silent this long, its process tree using no CPU, is hung (`AFTERMATH_TEST_SUITE_IDLE_MS`). */
const SUITE_IDLE_MS = 3_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** Runs `title`'s card through Test (e2e) and waits for `column`; returns what the suite left alive. */
async function runToEnd(title: string, column: "done" | "in_progress") {
  const port = await freePort();
  const probeDir = makeProbeDir(tr);
  const e = await setupP13E2e(tr, { FIXTURE_APP_PORT: String(port), FIXTURE_PROBE_DIR: probeDir });
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, title);
  await expect(card(e.page, title)).toBeVisible({ timeout: UI_MS });
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, title, column, TEST_RUN_MS);
  // The snapshot of what ran: every process that loaded the suite's config noted its pid.
  const pids = readProbes(probeDir).map((p) => p.pid);
  expect(pids.length).toBeGreaterThanOrEqual(2);
  // ...and after: none of them is alive, and the dev server's port is free.
  await expect.poll(() => pids.filter(alive), { timeout: GONE_MS, ...POLL }).toEqual([]);
  await expect.poll(() => listening(port), { timeout: GONE_MS, ...POLL }).toBe(false);
  return { e, c, pids, port };
}

test("closes-everything-after-pass", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const { e, c, pids, port } = await runToEnd("e2e-pass closes", "done");
  await expect(card(e.page, "e2e-pass closes")).not.toHaveAttribute("data-badge", "running");
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  await screenshot(e.page, "closes-everything-after-pass", "done");
  evidence("closes-everything-after-pass", {
    column: "done",
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
  });
});

test("closes-everything-after-fail", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const { e, c, pids, port } = await runToEnd("e2e-fail closes", "in_progress");
  await expect(card(e.page, "e2e-fail closes")).toHaveAttribute("data-badge", "tests-failed", { timeout: UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:failed"]);
  await screenshot(e.page, "closes-everything-after-fail", "tests-failed");
  evidence("closes-everything-after-fail", {
    column: "in_progress",
    processesSeen: pids.length,
    processesAlive: pids.filter(alive).length,
    portFree: !(await listening(port)),
  });
});

/**
 * A stand-in `xcrun` for Aftermath's set: logs every call; `list` answers U1 (booted until a
 * `shutdown U1`) and U2 (always down); `shutdown <udid>` marks it down.
 */
function standInXcrun(dir: string): { xcrun: string; set: string; calls: string } {
  const set = join(dir, "set");
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  const xcrun = join(dir, "xcrun");
  writeFileSync(
    xcrun,
    `#!/bin/sh
echo "$*" >> '${calls}'
case "$4" in
  list)
    if [ -e '${dir}'/down-U1 ]; then s=Shutdown; else s=Booted; fi
    printf '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{"udid":"U1","name":"Left booted","state":"%s","isAvailable":true},{"udid":"U2","name":"Never booted","state":"Shutdown","isAvailable":true}]}}' "$s"
    ;;
  shutdown) touch '${dir}'/down-"$5" ;;
esac
exit 0
`,
  );
  chmodSync(xcrun, 0o755);
  return { xcrun, set, calls };
}

test("idle-simulator-in-aftermaths-set-shut-down", async () => {
  test.setTimeout(TEST_RUN_MS);
  const dir = mkdtempSync(join(tmpdir(), "aftermath-sim-reap-"));
  tr.dirs.push(dir);
  const fake = standInXcrun(dir);
  const startedAt = Date.now();
  const e = await setupP13(
    tr,
    e2eLaunchEnv({
      AFTERMATH_TEST_DEVICE_SET: fake.set,
      AFTERMATH_TEST_XCRUN: fake.xcrun,
      AFTERMATH_TEST_SIM_REAP_MS: String(SIM_REAP_MS),
    }),
  );
  await expect(e.page.getByTestId("board-running")).toBeVisible({ timeout: UI_MS });
  // Nothing owns U1 (no Device tab, no chat): once idle for the reap time, it is shut down.
  await expect.poll(() => existsSync(join(dir, "down-U1")), { timeout: SIM_REAP_MS * 4 + UI_MS, ...POLL }).toBe(true);
  const shutAfterMs = Date.now() - startedAt;
  const lines = readFileSync(fake.calls, "utf8").trim().split("\n").filter((l) => l !== "");
  const simctl = lines.filter((l) => l.startsWith("simctl "));
  // Every simctl call names Aftermath's set, never the owner's default set.
  expect(simctl.length).toBeGreaterThan(0);
  for (const line of simctl) expect(line.startsWith(`simctl --set ${fake.set} `)).toBe(true);
  // Only the idle booted one was shut down, once; the one already down was never touched.
  expect(simctl.filter((l) => l.includes(" shutdown "))).toEqual([`simctl --set ${fake.set} shutdown U1`]);
  // It stays down: the next reaps leave it alone.
  await new Promise((resolve) => setTimeout(resolve, SIM_REAP_MS));
  const after = readFileSync(fake.calls, "utf8").split("\n").filter((l) => l.includes(" shutdown "));
  expect(after).toHaveLength(1);
  await screenshot(e.page, "idle-simulator-in-aftermaths-set-shut-down", "board");
  evidence("idle-simulator-in-aftermaths-set-shut-down", {
    reapMs: SIM_REAP_MS,
    shutdowns: after.length,
    shutDownWithinMs: shutAfterMs,
    everyCallNamedTheSet: true,
  });
});

/**
 * A stand-in suite runner that hangs as the Codex card's did (2026-12-13): it notes its pid, says
 * one line, then waits forever with no child process, no output and no CPU use. Harness follow-up
 * 2026-12-14: it runs behind a wrapper (as `pnpm e2e` runs `node scripts/board-e2e.mjs`), so the
 * hung runner is itself a live child: a live process alone must not count as progress. Guarded:
 * both exit by themselves after 5 min, so a failed run never leaks them.
 */
function hungRunner(dir: string): { command: string; pids: () => number[]; wrappers: () => number[] } {
  const script = join(dir, "hung-runner.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(dir)} + "/hung-" + process.pid, "");
console.log("Tests: selecting the affected tests");
setInterval(() => {}, 1_000);
setTimeout(() => process.exit(9), 300_000).unref();
`,
  );
  const wrapper = join(dir, "wrap-runner.cjs");
  writeFileSync(
    wrapper,
    `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(dir)} + "/wrap-" + process.pid, "");
const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(script)}], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
setTimeout(() => process.exit(9), 300_000).unref();
`,
  );
  const pidsOf = (prefix: string) =>
    readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && !n.endsWith(".cjs"))
      .map((n) => Number(n.slice(prefix.length)));
  return {
    command: `node '${wrapper}'`,
    pids: () => pidsOf("hung-"),
    wrappers: () => pidsOf("wrap-"),
  };
}

test("hung-runner-stopped-retried-once-then-owner", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const dir = mkdtempSync(join(tmpdir(), "aftermath-hung-runner-"));
  tr.dirs.push(dir);
  const runner = hungRunner(dir);
  const e = await setupP13E2e(tr, { AFTERMATH_TEST_SUITE_IDLE_MS: String(SUITE_IDLE_MS) });
  await setWindowSize(e, WINDOW_WIDE);
  const set = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, testTurn: "never", e2eCommand: runner.command });
  expect(set.ok, `SetTestSettings ${JSON.stringify(set)}`).toBe(true);
  const title = "hung runner";
  const c = await rpcCard(e.page, e.projectId, title);
  await expect(card(e.page, title)).toBeVisible({ timeout: UI_MS });
  const startedAt = Date.now();
  await rpcMove(e.page, c.id, "test", 0);
  // The first run hangs and is stopped; the board tries once more; that one hangs too.
  await expect
    .poll(async () => (await detailOf(e, c.id)).runs.map((r) => `${r.kind}:${r.state}`), { timeout: TEST_RUN_MS, intervals: [500] })
    .toEqual(["test:failed", "test:failed"]);
  const stoppedWithinMs = Date.now() - startedAt;
  // Both runners started, and both are gone (the board killed them; their guard is 5 min away).
  await expect.poll(() => runner.pids().length, { timeout: GONE_MS, ...POLL }).toBe(2);
  await expect.poll(() => runner.pids().filter(alive), { timeout: GONE_MS, ...POLL }).toEqual([]);
  // Their wrappers too (each one's live, idle runner child never counted as progress).
  expect(runner.wrappers().length).toBe(2);
  await expect.poll(() => runner.wrappers().filter(alive), { timeout: GONE_MS, ...POLL }).toEqual([]);
  // The card stays in Test for the owner: a harness error, no round spent, its Harness card opened.
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "harness-error", { timeout: UI_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError ?? "").toContain("the test runner hung");
  expect(d.lastError ?? "").toContain("Stopped after 2 identical failures");
  await expect(card(e.page, "Harness: Test run — the test runner hung (no output, no CPU use)")).toBeVisible({ timeout: UI_MS });
  // Two hangs, each found within a few silence limits (never the run's time limit).
  expect(stoppedWithinMs).toBeLessThan(TEST_RUN_MS);
  await screenshot(e.page, "hung-runner-stopped-retried-once-then-owner", "harness-error");
  evidence("hung-runner-stopped-retried-once-then-owner", {
    suiteIdleMs: SUITE_IDLE_MS,
    runs: d.runs.map((r) => `${r.kind}:${r.state}`),
    runnersSeen: runner.pids().length,
    runnersAlive: runner.pids().filter(alive).length,
    wrappersAlive: runner.wrappers().filter(alive).length,
    harnessCard: "Harness: Test run — the test runner hung (no output, no CPU use)",
    stoppedWithinMs,
    badge: "harness-error",
  });
});
