// Owner 2026-12-08 (the whole-suite slot): a stand-in "E2E command" that speaks the board's plan
// handshake the way scripts/board-e2e.mjs does. A card whose worktree folder (its slug,
// `.aftermath/worktrees/<slug>`) names "whole" plans a whole-suite run; any other an affected-tests
// run. It writes its plan to `E2E_PLAN_FILE`, waits for the board's go (`E2E_GO_FILE`), records the
// go in `FIXTURE_PROBE_DIR` (`go-<slug>.json`: the go, when it came, when the plan was written),
// then holds until the test drops `release-<slug>` there, and passes with one test. Anything that
// stops it early is written to `error-<slug>.txt` there too.
// Usage: node tools/plan-suite.mjs --output <dir>
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const at = process.argv.indexOf("--output");
const output = resolve(process.argv[at + 1] ?? ".e2e");
const probeDir = process.env.FIXTURE_PROBE_DIR;
const planFile = process.env.E2E_PLAN_FILE;
const goFile = process.env.E2E_GO_FILE;
// The card's slug: its worktree folder's name (no git needed), without the card key the board puts
// first (`pev-3-whole-one` → `whole-one`; card keys, 2026-12-15), so the test names it by title.
const branch = basename(process.cwd()).replace(/^[a-z][a-z0-9]*-\d+-/, "");
const stop = (why) => {
  console.error(`ERROR plan-suite: ${why}`);
  if (probeDir) writeFileSync(join(probeDir, `error-${branch}.txt`), `${why}\n`);
  process.exit(2);
};
if (!probeDir) stop("no FIXTURE_PROBE_DIR");
if (!planFile || !goFile) stop("no plan handshake (E2E_PLAN_FILE / E2E_GO_FILE)");
process.on("uncaughtException", (e) => stop(String(e?.stack ?? e)));
writeFileSync(join(probeDir, `start-${branch}.json`), JSON.stringify({ cwd: process.cwd(), at: Date.now() }));
const wholeSuite = branch.includes("whole");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const plannedAt = Date.now();
mkdirSync(dirname(planFile), { recursive: true });
// The branch `FIXTURE_RESERVE_BRANCH` asks the board to reserve `FIXTURE_RESERVE_MS` up front (the
// main check's budget): that run may outlive the base timeout; every other one has only the base.
const reserveMs = branch === process.env.FIXTURE_RESERVE_BRANCH ? Number(process.env.FIXTURE_RESERVE_MS ?? "0") : 0;
// 2026-12-13: a whole-suite plan says why, naming the changed file (as scripts/board-e2e.mjs does);
// the board puts it in the card's activity.
const reasons = wholeSuite ? [`e2e/run.mjs changed: the e2e runner (${branch}), a global input of every test`] : [];
writeFileSync(`${planFile}.tmp`, JSON.stringify({ wholeSuite, tests: 1, suiteTests: 1, reserveMs, reasons }));
renameSync(`${planFile}.tmp`, planFile);
writeFileSync(join(probeDir, `plan-${branch}.json`), JSON.stringify({ wholeSuite, plannedAt }));

while (!existsSync(goFile)) await sleep(100);
const go = JSON.parse(readFileSync(goFile, "utf8"));
writeFileSync(join(probeDir, `go-${branch}.json`), JSON.stringify({ ...go, wholeSuite, plannedAt, goAt: Date.now() }));

while (!existsSync(join(probeDir, `release-${branch}`))) await sleep(100);
writeFileSync(join(probeDir, `done-${branch}.json`), JSON.stringify({ doneAt: Date.now() }));

mkdirSync(output, { recursive: true });
writeFileSync(
  join(output, "report.json"),
  JSON.stringify({
    schemaVersion: "report-1",
    run: {
      durationMs: Date.now() - plannedAt,
      results: [{ titlePath: [branch], file: "tests/plan.e2e.ts", status: "passed" }],
      summary: { selected: 1, passed: 1, failed: 0, flaky: 0 },
    },
  }),
);
process.exit(0);
