import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { livePids, SuiteRuns } from "../test-support/fake-suite.js";
import { parsePsTable, psCpuMs } from "./suite-pids.js";
import {
  hungCopy,
  queueTimedOutCopy,
  runSuite,
  STEPS_FILE,
  SUITE_BUSY_CPU_SHARE,
  type SuiteGrant,
  type SuitePlan,
  suiteIdleCheck,
  suiteStopOf,
  timedOutCopy,
} from "./test-run.js";

/*
 * Harness 2026-12-13 (the Codex card's test run sat 2h38m: its `board-e2e.mjs` at 0% CPU with no
 * child process, and no limit ended it): a suite runner that prints nothing and has no child
 * process for `idleMs` is hung, and is stopped with every process it started; a report it wrote
 * is kept. The time limit runs on while the board answers the suite's plan, and stops only while
 * the suite waits in the whole-suite queue.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

/** A process in another group (a Playwright worker) is seen only through `ps`; a sandboxed thread may not run it. */
const PS_WORKS = spawnSync("/bin/ps", ["-p", String(process.pid)]).status === 0;

const REPORT = {
  schemaVersion: "report-1",
  run: {
    durationMs: 1_000,
    results: [{ titlePath: ["spec", "ran"], file: "a.spec.ts", status: "passed" }],
    summary: { selected: 3, passed: 1, failed: 0 },
  },
};

/**
 * A fake `board-e2e.mjs` in `<root>/wt`: `body` runs with `out` (its `--output` dir, made) and
 * `writeReport()` in scope. Guarded: it never outlives the test file.
 */
const fakeRunner = (root: string, body: string) => {
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "runner.cjs");
  writeFileSync(
    script,
    `${runs.guard({ watchParent: false })}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });
const writeReport = () => fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(REPORT))});
${body}
`,
  );
  return {
    cwd: worktree,
    command: `'${process.execPath}' '${script}'`,
    outputRel: ".aftermath/e2e/run",
    reportDir: join(root, "kept"),
    app: null,
    sandbox: null,
  } as const;
};

test("a runner that goes silent with no child process is stopped as hung, and every process it started is gone", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(root, `console.log("Tests: selecting"); setInterval(() => {}, 1_000);`);
  const started = Date.now();
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_500 }));
  expect(outcome).toMatchObject({ kind: "error", stop: "hung", message: hungCopy(1_500) });
  expect(suiteStopOf(outcome)).toBe("hung");
  // Stopped near its idle limit, long before its time limit.
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("a hung runner's partial report is kept, marked hung", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(root, `writeReport(); setInterval(() => {}, 1_000);`);
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_200 }));
  expect(outcome.kind).toBe("incomplete");
  if (outcome.kind !== "incomplete") return;
  expect(outcome.stop).toBe("hung");
  expect(outcome.report).toMatchObject({ passed: 1, failed: 0, incomplete: "hung" });
  expect(existsSync(join(root, "kept", "report.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(root, "kept", "report.json"), "utf8")).run.summary.selected).toBe(3);
  // The worktree's output dir goes once the trees are dead.
  expect(existsSync(join(spec.cwd, spec.outputRel))).toBe(false);
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("a runner that keeps printing is never hung: it ends on its own exit", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(
    root,
    `let n = 0; const t = setInterval(() => { console.log("test " + ++n); if (n === 12) { clearInterval(t); writeReport(); process.exit(0); } }, 250);`,
  );
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_000 }));
  expect(outcome.kind).toBe("passed");
  expect(suiteStopOf(outcome)).toBeNull();
}, 30_000);

/*
 * Harness 2026-12-14 (the dock-tabs card's board_run_e2e: "the runner hung after the tests ended,
 * no output, no CPU for 10 min", its report.json written): the runner exited, but a process it left
 * behind (an app or server it started) still held its stdout, so the child's `close` never came and
 * the run waited for the hung watch. The runner's own exit ends the run; what it left is killed.
 */
test("a runner that exits while a leftover process still holds its output ends on its exit, the leftover gone", async () => {
  const root = runs.root("suite-hung-");
  const leftover = join(root, "leftover.cjs");
  writeFileSync(leftover, `${runs.guard({ watchParent: false })}\nsetInterval(() => {}, 1_000);\n`);
  const spec = fakeRunner(
    root,
    `require("node:child_process").spawn(process.execPath, [${JSON.stringify(leftover)}], { stdio: "inherit" }).unref();
console.log("Tests: 1 passed"); writeReport(); setTimeout(() => process.exit(0), 300);`,
  );
  const started = Date.now();
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 8_000 }));
  expect(outcome.kind).toBe("passed");
  expect(suiteStopOf(outcome)).toBeNull();
  expect(Date.now() - started).toBeLessThan(7_000);
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test.skipIf(!PS_WORKS)("a silent runner with a working child process (a test worker) is never hung", async () => {
  const root = runs.root("suite-hung-");
  const worker = join(root, "worker.cjs");
  // Busy most of the time, as a browser or an app under test is.
  writeFileSync(
    worker,
    `${runs.guard({ watchParent: false })}\nsetInterval(() => { const end = Date.now() + 150; while (Date.now() < end); }, 200);\n`,
  );
  const spec = fakeRunner(
    root,
    `const w = require("node:child_process").spawn(process.execPath, [${JSON.stringify(worker)}], { stdio: "ignore" });
setTimeout(() => { w.kill("SIGKILL"); writeReport(); process.exit(0); }, 4_000);`,
  );
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_500 }));
  expect(outcome.kind).toBe("passed");
}, 30_000);

/*
 * Harness follow-up 2026-12-14 (review finding fbed74aef): behind a wrapper (`pnpm e2e` running
 * `node scripts/board-e2e.mjs`), the runner itself is a live child. A child that does nothing is no
 * progress: only output or CPU use is.
 */
test.skipIf(!PS_WORKS)("a wrapper whose runner child hangs (alive, silent, idle) is stopped as hung, both processes gone", async () => {
  const root = runs.root("suite-hung-");
  const runner = join(root, "inner-runner.cjs");
  writeFileSync(runner, `${runs.guard({ watchParent: false })}\nconsole.log("Tests: selecting");\nsetInterval(() => {}, 1_000);\n`);
  const spec = fakeRunner(
    root,
    `require("node:child_process").spawn(process.execPath, [${JSON.stringify(runner)}], { stdio: "inherit" });
setInterval(() => {}, 1_000);`,
  );
  const started = Date.now();
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_500 }));
  expect(outcome).toMatchObject({ kind: "error", stop: "hung", message: hungCopy(1_500) });
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

describe("suiteIdleCheck: output or CPU use is progress, a live process alone is not", () => {
  const IDLE = 10 * 60_000;
  const mark = { at: 0, cpuMs: 0 };
  test("a tree that used under 1% of the idle limit on CPU is hung once the limit passed", () => {
    // The wrapper's runner child alive at 0% CPU for 10 min (the Codex card's runner): hung.
    expect(suiteIdleCheck(mark, IDLE, 0, IDLE)).toEqual({ mark, hung: true });
    expect(suiteIdleCheck(mark, IDLE, IDLE * SUITE_BUSY_CPU_SHARE - 1, IDLE)).toEqual({ mark, hung: true });
  });
  test("before the limit, an idle tree is not hung yet", () => {
    expect(suiteIdleCheck(mark, IDLE - 1, 0, IDLE)).toEqual({ mark, hung: false });
  });
  test("a tree that used the busy share of CPU moves the mark and is not hung", () => {
    const cpu = IDLE * SUITE_BUSY_CPU_SHARE;
    expect(suiteIdleCheck(mark, IDLE * 2, cpu, IDLE)).toEqual({ mark: { at: IDLE * 2, cpuMs: cpu }, hung: false });
  });
});

describe("the process table's CPU time", () => {
  test("`ps time` reads in both macOS and procps forms", () => {
    expect(psCpuMs("0:00.05")).toBe(50);
    expect(psCpuMs("123:45.67")).toBe((123 * 60 + 45.67) * 1_000);
    expect(psCpuMs("01:02:03")).toBe((3_600 + 120 + 3) * 1_000);
    expect(psCpuMs("2-01:00:00")).toBe((2 * 86_400 + 3_600) * 1_000);
    expect(psCpuMs("-")).toBeNull();
  });
  test("a row keeps its group, start time and CPU time", () => {
    const table = parsePsTable("  412     1   412   0:01.50 Mon Nov 30 05:05:53 2026\nnoise\n");
    expect(table.get(412)).toEqual({ ppid: 1, pgid: 412, startedAt: Date.parse("Mon Nov 30 05:05:53 2026"), cpuMs: 1_500 });
  });
});

test("the time limit runs on while the board has not answered the suite's plan (a stop: time-budget)", async () => {
  const root = runs.root("suite-hung-");
  // Writes its plan, then waits silently for a go that never comes.
  const spec = fakeRunner(
    root,
    `fs.writeFileSync(process.env.E2E_PLAN_FILE, JSON.stringify({ wholeSuite: false, tests: 1, suiteTests: 9 }));
setInterval(() => {}, 1_000);`,
  );
  const outcome = await runs.run(
    runSuite({
      ...spec,
      timeoutMs: 2_000,
      idleMs: 60_000,
      plan: () => new Promise<SuiteGrant>(() => {}),
    }),
  );
  expect(outcome).toMatchObject({ kind: "error", stop: "time-budget", message: timedOutCopy(2_000) });
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("a suite waiting in the whole-suite queue is neither timed out nor hung; its limit starts at the go", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(
    root,
    `fs.writeFileSync(process.env.E2E_PLAN_FILE, JSON.stringify({ wholeSuite: true, tests: 9, suiteTests: 9 }));
const t = setInterval(() => {
  if (!fs.existsSync(process.env.E2E_GO_FILE)) return;
  clearInterval(t);
  console.log("go");
  writeReport();
  process.exit(0);
}, 100);`,
  );
  let asked: SuitePlan | null = null;
  const outcome = await runs.run(
    runSuite({
      ...spec,
      timeoutMs: 1_000,
      idleMs: 1_000,
      plan: (plan, queued) => {
        asked = plan;
        queued();
        // Queued 3 s: three times the limit and the idle limit.
        return new Promise<SuiteGrant>((resolve) => setTimeout(() => resolve({ slot: "whole-suite", workers: 2, timeoutMs: 20_000 }), 3_000));
      },
    }),
  );
  expect(asked).toMatchObject({ wholeSuite: true });
  expect(outcome.kind).toBe("passed");
  if (outcome.kind === "passed") expect(outcome.report).toMatchObject({ slot: "whole-suite", workers: 2 });
}, 30_000);

test("a whole-suite queue wait whose go never comes is bounded: a time-budget stop, every process gone", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(
    root,
    `fs.writeFileSync(process.env.E2E_PLAN_FILE, JSON.stringify({ wholeSuite: true, tests: 9, suiteTests: 9 }));
setInterval(() => {}, 1_000);`,
  );
  const outcome = await runs.run(
    runSuite({
      ...spec,
      timeoutMs: 60_000,
      idleMs: 60_000,
      queueMaxMs: 2_000,
      plan: (_, queued) => {
        queued();
        return new Promise<SuiteGrant>(() => {});
      },
    }),
  );
  expect(outcome).toMatchObject({ kind: "error", stop: "time-budget", message: queueTimedOutCopy(2_000) });
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("a run past its time limit is a time-budget stop, its partial report kept", async () => {
  const root = runs.root("suite-hung-");
  // Prints all the time (never hung), writes a report, never ends.
  const spec = fakeRunner(root, `writeReport(); setInterval(() => console.log("still going"), 200);`);
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 2_000, idleMs: 60_000 }));
  expect(outcome).toMatchObject({ kind: "incomplete", stop: "time-budget", message: timedOutCopy(2_000) });
  if (outcome.kind === "incomplete") expect(outcome.report.incomplete).toBe("time-budget");
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("AFT-560: a hard time-budget kill with no report still names the running step from steps.json", async () => {
  const root = runs.root("suite-hung-");
  const spec = fakeRunner(
    root,
    `fs.writeFileSync(path.join(out, ${JSON.stringify(STEPS_FILE)}), JSON.stringify({ active: { step: "install and build", startedAt: Date.now() }, steps: [] }));
setInterval(() => console.log("building"), 200);`,
  );
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 2_000, idleMs: 60_000 }));
  expect(outcome).toMatchObject({
    kind: "error",
    stop: "time-budget",
    message: `${timedOutCopy(2_000)} Stopped during install and build.`,
  });
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);
