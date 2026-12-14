import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { livePids, SuiteRuns } from "../test-support/fake-suite.js";
import { hungCopy, queueTimedOutCopy, runSuite, type SuiteGrant, type SuitePlan, suiteStopOf, timedOutCopy } from "./test-run.js";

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

test.skipIf(!PS_WORKS)("a silent runner with a live child process (a test worker) is never hung", async () => {
  const root = runs.root("suite-hung-");
  const worker = join(root, "worker.cjs");
  writeFileSync(worker, `${runs.guard({ watchParent: false })}\nsetInterval(() => {}, 1_000);\n`);
  const spec = fakeRunner(
    root,
    `const w = require("node:child_process").spawn(process.execPath, [${JSON.stringify(worker)}], { stdio: "ignore" });
setTimeout(() => { w.kill("SIGKILL"); writeReport(); process.exit(0); }, 4_000);`,
  );
  const outcome = await runs.run(runSuite({ ...spec, timeoutMs: 60_000, idleMs: 1_500 }));
  expect(outcome.kind).toBe("passed");
}, 30_000);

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
