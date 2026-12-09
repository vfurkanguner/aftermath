import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { type CommandRow, ORPHAN_MIN_AGE_MS, orphanFakeSuites, parseCommandRows } from "../agents/orphan-suites.js";
import { EXIT_SELF_TIMEOUT, FAKE_SUITE_OWNER_ENV, isAlive, livePids, SuiteRuns } from "../test-support/fake-suite.js";
import { runSuite } from "./test-run.js";

/*
 * Hotfix 2026-12-09: the harness's own tests leaked fake suites (whole-suite-XXXXXX/suite.cjs) that
 * ran for days (load ~440 on 10 cores). Here: a fake suite ends on its own; the runner kills a
 * harness-shaped tree (a main-check re-run step, a flaky retry, a child in its own group) on a
 * timeout and on a stop; and the server's sweep picks only leaked fake suites.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (what()) return true;
    await sleep(50);
  }
  return what();
};

/** A guarded process that notes `<argv[2]>` and then never ends on its own (but for the guard). */
const sleeperSource = (options?: Parameters<SuiteRuns["guard"]>[0]) => `${runs.guard(options)}
require("node:fs").writeFileSync(process.argv[2], "");
setInterval(() => {}, 1_000);
`;

test("a fake suite whose owner dies exits on its own", async () => {
  const root = runs.root("whole-suite-");
  const script = join(root, "suite.cjs");
  writeFileSync(script, sleeperSource());
  // The owner starts the suite in its own group (as `spawnGroup` does) and dies.
  const owner = spawn(
    process.execPath,
    [
      "-e",
      `const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(script)}, ${JSON.stringify(join(root, "up-suite"))}],
        { detached: true, stdio: "ignore", env: { ...process.env, ${FAKE_SUITE_OWNER_ENV}: String(process.pid) } });
      c.unref(); console.log(c.pid); setTimeout(() => process.exit(0), 500);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let out = "";
  owner.stdout.on("data", (d: Buffer) => (out += d.toString()));
  await new Promise((resolve) => owner.on("close", resolve));
  const pid = Number(out.trim());
  expect(Number.isSafeInteger(pid)).toBe(true);
  expect(existsSync(join(root, "up-suite"))).toBe(true);
  // Gone within a few polls of its owner's death, without anyone killing it.
  expect(await until(() => !isAlive(pid), 5_000)).toBe(true);
}, 15_000);

test("a fake suite ends at its hard self-timeout even with its owner alive", async () => {
  const root = runs.root("whole-suite-");
  const script = join(root, "suite.cjs");
  writeFileSync(script, sleeperSource({ selfTimeoutMs: 700 }));
  const child = spawn(process.execPath, [script, join(root, "up")], { stdio: "ignore" });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  expect(code).toBe(EXIT_SELF_TIMEOUT);
}, 15_000);

/**
 * A process in another group is found only through `ps` (the runner's scan); a sandboxed card
 * thread may not run it, and there only the suite's own group can be killed (test-run.ts, M4).
 */
const PS_WORKS = spawnSync("/bin/ps", ["-p", String(process.pid)]).status === 0;

/**
 * A stand-in for `board-e2e.mjs`: starts a main-check re-run step (same group), then a flaky retry
 * (same group, after the step), and an app in its OWN group (as e2e starts Electron); all three
 * never end. `--output` is taken as the real CLI's.
 */
const harnessTree = (root: string) => {
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const sleeper = join(root, "sleeper.cjs");
  // No parent watch here: it is the runner that must end them, not their own guard.
  writeFileSync(sleeper, sleeperSource({ watchParent: false }));
  const suite = join(root, "suite.cjs");
  writeFileSync(
    suite,
    `${runs.guard({ watchParent: false })}
const { spawn } = require("node:child_process");
const at = (tag, opts = {}) => spawn(process.execPath, [${JSON.stringify(sleeper)}, ${JSON.stringify(root)} + "/up-" + tag], { stdio: "ignore", ...opts });
at("main-check-step");
setTimeout(() => at("flaky-retry"), 300);
${PS_WORKS ? 'at("app-own-group", { detached: true });' : ""}
setInterval(() => {}, 1_000);
`,
  );
  const ups = ["main-check-step", "flaky-retry", ...(PS_WORKS ? ["app-own-group"] : [])].map((t) => join(root, `up-${t}`));
  return {
    spec: {
      cwd: worktree,
      command: `'${process.execPath}' '${suite}'`,
      outputRel: ".aftermath/e2e/run",
      reportDir: join(root, "kept"),
      app: null,
      sandbox: null,
    },
    allUp: () => ups.every((u) => existsSync(u)),
  };
};

test("the runner's timeout kills the whole harness tree: main-check step, flaky retry, own-group app", async () => {
  const root = runs.root("whole-suite-");
  const tree = harnessTree(root);
  const outcome = runs.run(runSuite({ ...tree.spec, timeoutMs: 4_000 }));
  expect(await until(tree.allUp, 3_500)).toBe(true);
  expect(livePids(runs.pidsDir).length).toBe(PS_WORKS ? 4 : 3);
  expect((await outcome).kind).toBe("error");
  // The runner returns only once every process it saw is gone.
  expect(livePids(runs.pidsDir)).toEqual([]);
}, 30_000);

test("a stop (an interrupted run) kills the whole harness tree too", async () => {
  const root = runs.root("whole-suite-");
  const tree = harnessTree(root);
  void runs.run(runSuite({ ...tree.spec, timeoutMs: 60_000 })).catch(() => undefined);
  expect(await until(tree.allUp, 5_000)).toBe(true);
  // Let the runner's scan (every second) see the own-group app.
  await sleep(1_500);
  // `cleanup()` (afterEach) interrupts the run, then asserts nothing was left for it to kill.
}, 30_000);

// ---------------------------------------------------------------- the server's sweep

const NOW = Date.parse("2026-12-09T12:00:00Z");
const OLD = NOW - ORPHAN_MIN_AGE_MS - 1_000;
const SUITE = "/opt/node/bin/node /private/var/folders/x/T/whole-suite-AbC123/suite.cjs --output .aftermath/e2e/run";
const row = (over: Partial<CommandRow> = {}): CommandRow => ({ pid: 4242, ppid: 1, startedAt: OLD, command: SUITE, ...over });

test("the sweep takes an orphaned, old fake suite whose temp dir is gone, and nothing else", () => {
  const gone = () => false;
  expect(orphanFakeSuites([row()], NOW, gone).map((r) => r.pid)).toEqual([4242]);
  // Not orphaned, too young, or its dir still there: left alone.
  expect(orphanFakeSuites([row({ ppid: 777 })], NOW, gone)).toEqual([]);
  expect(orphanFakeSuites([row({ startedAt: NOW - 60_000 })], NOW, gone)).toEqual([]);
  expect(orphanFakeSuites([row()], NOW, () => true)).toEqual([]);
  // Any other command, even one that mentions a suite: never.
  for (const command of [
    "/opt/node/bin/node /Users/me/project/suite.cjs --output x",
    "/opt/node/bin/node /tmp/whole-suite-AbC123/other.cjs --output x",
    "/bin/sh -c '/opt/node/bin/node' '/tmp/whole-suite-AbC123/suite.cjs' \"$@\" sh --output x",
    "/usr/bin/vim /tmp/whole-suite-AbC123/suite.cjs --output x",
    "/opt/node/bin/node /tmp/whole-suite-AbC123/suite.cjs",
    "/Applications/Aftermath.app/Contents/MacOS/Aftermath",
  ]) {
    expect(orphanFakeSuites([row({ command })], NOW, gone)).toEqual([]);
  }
  expect(orphanFakeSuites([row({ pid: 1 })], NOW, gone)).toEqual([]);
});

test("the sweep reads `ps -o pid,ppid,lstart,command` rows", () => {
  const rows = parseCommandRows(
    ["  4242     1 Mon Dec  7 10:00:00 2026     " + SUITE, "garbage", "   12   1 Tue Dec  8 09:01:02 2026 /usr/sbin/syslogd"].join("\n"),
  );
  expect(rows.map((r) => [r.pid, r.ppid, r.command])).toEqual([
    [4242, 1, SUITE],
    [12, 1, "/usr/sbin/syslogd"],
  ]);
  expect(Number.isFinite(rows[0]?.startedAt)).toBe(true);
});
