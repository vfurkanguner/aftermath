// "Pre-existing on main" (owner, 2026-12-07, third restart): a whole-suite run inherits main's
// failures in specs main's own affected-only runs never selected. When such a run fails, only the
// failed tests are run again at main's head, in a clean detached worktree of main (the same
// isolation as any board run: its own tree, data dirs, ports, output dir). A test that fails there
// too is main's: the report marks it (report.mjs `markPreExisting`) and it does not fail the card.
//
// Everything here is best effort: a main check that cannot run (no base, git, install or build
// fails) leaves every failure the card's, and the report says why.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ensureElectron } from "./electron.mjs";
import { failedKeys, passedKeys } from "./report.mjs";
import { grepOf, isSerialSpec } from "./select.mjs";
import { signalPids, treeOf } from "./tree.mjs";
import { needsWebFixture, prepareWebFixture } from "./web-fixture.mjs";

const PERF_GREP_INVERT = "@perf(?![\\w-])";
/** Less of the run's time left than this (install, build, the failed specs): the check is skipped. */
export const MAIN_CHECK_MIN_MS = 15 * 60_000;

/** The main-check worktree while one exists (`abandonMainCheck` removes it). */
let active = null;
/** The close of the main check's running step (install, build, run.mjs), while one runs. */
let stepClosed = null;

/** The running main-check step's close, or null: a stop waits for it as for the suite's own child. */
export const mainCheckStep = () => stepClosed;

/** Its dirs are named for the run's pid, so a later run can tell a dead run's leftovers. */
const DIR_PREFIX = "ae2e-main-";
const OWNED = /^ae2e-main-(\d+)-/;

/**
 * Removes a main-check worktree quickly: renamed aside first (one rename), so `git worktree prune`
 * drops its registration at once even if the delete of its installed, built tree is cut short (the
 * next run's `sweepMainChecks` deletes what is left: the name keeps its owner's pid).
 */
function removeWorktree(root, dir) {
  const trash = `${dir}-trash`;
  try {
    renameSync(dir, trash);
  } catch {
    // Already gone, or not renameable: git removes what it can.
    git(root, ["worktree", "remove", "--force", dir]);
  }
  git(root, ["worktree", "prune"]);
  rmSync(trash, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Removes the main-check worktree now, synchronously: the board stopped the run (SIGTERM) while the
 * check ran, and its `finally` will never run (review: a stopped check left a registered worktree
 * and an installed, built copy of the repo behind).
 */
export function abandonMainCheck() {
  releasePrepLock();
  if (active === null) return;
  const { root, dir } = active;
  active = null;
  removeWorktree(root, dir);
}

/** Adds the detached main-check worktree at `sha`; its dir, or null when git failed. */
export function addMainCheckWorktree(root, sha) {
  const dir = mkdtempSync(join(tmpdir(), `${DIR_PREFIX}${process.pid}-`));
  rmSync(dir, { recursive: true, force: true });
  if (git(root, ["worktree", "add", "--detach", dir, sha]) === null) return null;
  active = { root, dir };
  return dir;
}

/** Whether process `pid` still runs (one we may not signal counts as running). */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/*
 * Review 2026-12-14: every failed card run now checks main, each in its own main worktree with its
 * own install and build. Three failing at once must not run three installs and builds at once (the
 * load that stalled the machine before), so the install and build of a main check take one lock
 * shared by every worktree of the repo (a dir in git's common dir, holding its owner's pid). The
 * failed tests themselves run outside it, in the run's own slot. A dead owner's lock is taken over;
 * a lock still held after `PREP_LOCK_WAIT_MS` is passed by (the check runs rather than miss its run).
 */
const PREP_LOCK = "ae2e-main-prep.lock";
export const PREP_LOCK_WAIT_MS = 20 * 60_000;
/** A lock dir with no pid yet this old: its owner died between the two writes. */
const PREP_LOCK_UNOWNED_MS = 60_000;
/** The lock dir this run holds, or null. */
let heldLock = null;

/** The prep lock's dir for `root`'s repo, or null when git cannot say. */
export const prepLockPath = (root) => {
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common === null ? null : join(common, PREP_LOCK);
};

/**
 * Takes the prep lock at `lockDir`, waiting while a live run holds it. Resolves true once held,
 * false when it was passed by (could not be made, or waited `waitMs`).
 */
export async function takePrepLock(lockDir, { isAlive = alive, pollMs = 2_000, waitMs = PREP_LOCK_WAIT_MS, now = Date.now } = {}) {
  const until = now() + waitMs;
  let announced = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      heldLock = lockDir;
      return true;
    } catch (e) {
      if (e?.code !== "EEXIST") return false;
    }
    let owner = null;
    try {
      owner = Number(readFileSync(join(lockDir, "pid"), "utf8").trim());
    } catch {
      // No pid yet: just made, or its owner died before writing it.
    }
    const stale =
      owner !== null && Number.isInteger(owner) && owner > 0
        ? owner !== process.pid && !isAlive(owner)
        : (() => {
            try {
              return now() - statSync(lockDir).mtimeMs > PREP_LOCK_UNOWNED_MS;
            } catch {
              return true;
            }
          })();
    if (stale) {
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    if (now() >= until) return false;
    if (!announced) {
      console.log(`[main check] waiting for another main check's install and build (${owner ?? "starting"})`);
      announced = true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Releases the prep lock if this run holds it. */
export function releasePrepLock() {
  if (heldLock === null) return;
  const dir = heldLock;
  heldLock = null;
  rmSync(dir, { recursive: true, force: true });
}

/** The paths (main-check dirs) whose owning run is gone: `isAlive(pid)` false. */
export const staleMainChecks = (paths, isAlive = alive) =>
  paths.filter((p) => {
    const m = OWNED.exec(basename(p));
    return m !== null && Number(m[1]) !== process.pid && !isAlive(Number(m[1]));
  });

/**
 * Removes what a killed run's main check left (follow-ups B): its registered worktree and its dir,
 * in the temp dir or wherever git lists it. A live run's check is left alone (three runs at once).
 */
export function sweepMainChecks(root, { dir = tmpdir(), isAlive = alive } = {}) {
  const listed = (git(root, ["worktree", "list", "--porcelain"]) ?? "")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
  let local = [];
  try {
    local = readdirSync(dir)
      .filter((n) => n.startsWith(DIR_PREFIX))
      .map((n) => join(dir, n));
  } catch {
    // No temp dir to read: only git's list.
  }
  // One path per dir: git lists real paths (/private/tmp), the temp dir may be a symlink (/tmp).
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const stale = staleMainChecks([...new Set([...listed, ...local].map(real))], isAlive);
  for (const p of stale) removeWorktree(root, p);
  if (stale.length === 0) git(root, ["worktree", "prune"]);
  return stale;
}

/**
 * Whether a run checks its failures at main's head. Harness 2026-12-14 (card "main's test baseline
 * is empty"): it was the whole suite's alone, but card runs are affected-only since 12-13, so it
 * never ran, main's baseline (`main_test_results`, fed by `run.mainCheck`) stayed empty, and every
 * test red on main cost the card a round. Now every card run's failures are asked of main: just
 * the failed tests, at main's head, inside the run's own slot. Never the nightly or a bisection
 * probe (both run at main already), nor with `--no-main-check`.
 */
export const mainCheckApplies = ({ enabled, nightly, probe }) => enabled && !nightly && !probe;

/** Why the check must not start with `remainingMs` of the run left, or null. */
export const tooLateFor = (remainingMs) =>
  remainingMs !== null && remainingMs < MAIN_CHECK_MIN_MS
    ? `only ${Math.max(0, Math.round(remainingMs / 60_000))} min of the run's time left (it needs ${MAIN_CHECK_MIN_MS / 60_000})`
    : null;

const git = (root, args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** main's head (`base`, else `origin/<base>`) as a full sha, or null. */
export function headOf(root, base) {
  return git(root, ["rev-parse", "--verify", `${base}^{commit}`]) ?? git(root, ["rev-parse", "--verify", `origin/${base}^{commit}`]);
}

/**
 * The `--grep` and spec files that run exactly these tests (`failedTests` of report.mjs), keeping
 * only the specs main has (a spec new in the card cannot be main's failure). A serial spec
 * (`isSerial`) runs whole (follow-ups B): its tests build on the ones before them, so one run alone
 * at main would fail for that reason and hide the card's regression as main's.
 */
export function rerunPlan(tests, specExists, isSerial = () => false) {
  const byFile = new Map();
  for (const t of tests) {
    if (!specExists(t.file)) continue;
    if (isSerial(t.file)) {
      byFile.set(t.file, null);
      continue;
    }
    // A file already marked whole (null) stays whole, whatever `isSerial` says now.
    if (byFile.get(t.file) === null) continue;
    const list = byFile.get(t.file) ?? [];
    list.push({ title: t.titlePath.at(-1) ?? "" });
    byFile.set(t.file, list);
  }
  const run = [...byFile].map(([name, list]) => ({ name, tests: list }));
  return { specs: run.map((r) => r.name), grep: run.length === 0 ? null : grepOf({ run }) };
}

/** How long a step stopped at its limit gets between SIGTERM and SIGKILL. */
const STOP_WAIT_MS = 2_000;

/**
 * Runs a step; its exit code, null when it did not start. `limitMs` (null: none): then its tree
 * (e2e/run.mjs, Playwright, Electron) is stopped and `onTimeUp` called, as board-e2e.mjs `run` does.
 */
const step = (command, args, { cwd, env = {}, limitMs = null, onTimeUp = () => {} }) =>
  new Promise((done) => {
    console.log(`\n[main check] $ ${[command, ...args].join(" ")}`);
    const child = spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
    const closed = new Promise((settle) => child.on("close", settle));
    stepClosed = closed;
    const timer =
      limitMs === null
        ? null
        : setTimeout(() => {
            console.log(`[main check] the step ran out of its ${Math.round(limitMs / 60_000)} min; stopping it`);
            const tree = treeOf(child.pid);
            signalPids(tree, "SIGTERM");
            setTimeout(() => signalPids(tree, "SIGKILL"), STOP_WAIT_MS).unref();
            onTimeUp();
          }, Math.max(0, limitMs));
    void closed.then(() => {
      if (timer !== null) clearTimeout(timer);
      if (stepClosed === closed) stepClosed = null;
    });
    child.on("error", () => done(null));
    child.on("close", (code) => done(code));
  });

const readLanes = (dir) => {
  if (!existsSync(dir)) return [];
  const lanes = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    try {
      lanes.push({ lane: f.slice(0, -".json".length), report: JSON.parse(readFileSync(join(dir, f), "utf8")) });
    } catch {
      // A torn lane report counts nothing.
    }
  }
  return lanes;
};

/*
 * Harness 2026-12-15 (card "a test that also fails on main never counts against the card"): two
 * cards failed only on tests red on main, but main's run left those tests without a result ("did not
 * run there"), so they counted against the cards, cost a fix round and kept them in Test for hours.
 * Now each such failure runs once more at main, alone, before the card is blamed: one that fails
 * there is main's (`failedAlone`), one that passes there is the card's.
 */
/** At most this many failures run alone at main (more: the rest still count). */
export const ALONE_MAX = 5;
/** Less of the run's time left than this: no further test runs alone at main. */
export const ALONE_MIN_MS = 5 * 60_000;
/** The run's time an alone run leaves for what follows it (the report, the board's write-up). */
export const ALONE_RESERVE_MS = 2 * 60_000;

/**
 * The failed tests main's run left without a result whose spec main has (`specExists`) and is not
 * serial (`isSerial`). A serial spec's test never runs alone (review: as `rerunPlan`, its tests build
 * on the ones before them): main's run skipped it because an earlier one failed there, and run alone
 * it would fail for want of their setup, putting a regression of the card's on main.
 */
export const unseenAtMain = (tests, onMain, passedOnMain, specExists, isSerial = () => false) =>
  tests.filter((t) => !onMain.has(t.key) && !passedOnMain.has(t.key) && specExists(t.file) && !isSerial(t.file));

/**
 * Runs each test of `tests` alone at main (`runOne(test, i, limitMs)` → its Playwright lanes; an
 * alone run stopped at `limitMs`, null for no deadline, gives none), at most `ALONE_MAX`, while
 * `remainingMs()` allows. Resolves `{ failed, passed }`: the keys that failed there (any failure:
 * main's run had no result to compare with) and those that passed there.
 */
export async function checkAlone({ tests, runOne, remainingMs = () => null }) {
  const failed = new Set();
  const passed = new Set();
  for (const [i, t] of tests.slice(0, ALONE_MAX).entries()) {
    const left = remainingMs();
    if (left !== null && left < ALONE_MIN_MS) break;
    const lanes = await runOne(t, i, left === null ? null : left - ALONE_RESERVE_MS);
    if (failedKeys(lanes).has(t.key)) failed.add(t.key);
    else if (passedKeys(lanes).has(t.key)) passed.add(t.key);
  }
  return { failed, passed };
}

/**
 * Runs `tests` at main's head. Resolves `{ sha, onMain, passedOnMain, failedAlone }` (`onMain`: the
 * tests that failed there too, key → failure signature; report.mjs `failedKeys`; `passedOnMain`:
 * the keys of those that ran there and passed, `passedKeys`; `failedAlone`: the keys of those main's
 * run left without a result that then failed there run alone, `checkAlone`) or `{ error }` (why no
 * failure could be attributed to main). A test in none never ran at main.
 */
export async function failuresOnMain({ root, base, tests, env = {}, remainingMs = () => null }) {
  const sha = headOf(root, base);
  if (sha === null) return { error: `no ${base} to compare with` };
  const dir = addMainCheckWorktree(root, sha);
  if (dir === null) return { error: "git worktree add failed" };
  try {
    const plan = rerunPlan(
      tests,
      (file) => existsSync(join(dir, "e2e", file)),
      (file) => isSerialSpec(readFileSync(join(dir, "e2e", file), "utf8")),
    );
    if (plan.specs.length === 0) return { sha, onMain: new Map(), passedOnMain: new Set(), failedAlone: new Set() };
    // One main check's install and build at a time across the repo's runs (review 2026-12-14).
    const lock = prepLockPath(root);
    if (lock !== null) await takePrepLock(lock);
    try {
      const installed = await step("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: dir });
      if (installed !== 0) return { error: `pnpm install failed at main's head (exit ${installed ?? "none: pnpm did not start"})` };
      const built = await step("npx", ["vp", "run", "-r", "build"], { cwd: dir });
      if (built !== 0) return { error: `the build failed at main's head (exit ${built ?? "none"})` };
    } finally {
      releasePrepLock();
    }
    const missing = ensureElectron({ root: dir });
    if (missing !== null) return { error: missing };
    const sources = plan.specs.map((s) => readFileSync(join(dir, "e2e", s), "utf8"));
    if (needsWebFixture(sources)) {
      const notReady = prepareWebFixture({ root: dir });
      if (notReady !== null) return { error: `the e2e-web fixture is not ready at main's head: ${notReady}` };
    }
    const jsonDir = join(dir, ".aftermath", "main-check");
    mkdirSync(jsonDir, { recursive: true });
    await step(
      process.execPath,
      [
        join(dir, "e2e", "run.mjs"),
        "--all",
        ...plan.specs,
        // Every spec serial (run whole): no --grep.
        ...(plan.grep === null ? [] : ["--grep", plan.grep]),
        "--grep-invert",
        PERF_GREP_INVERT,
      ],
      { cwd: dir, env: { ...env, AFTERMATH_E2E_TARGET: "dev", AFTERMATH_E2E_JSON_DIR: jsonDir } },
    );
    const lanes = readLanes(jsonDir);
    if (lanes.length === 0) return { error: "the run at main's head wrote no report" };
    const onMain = failedKeys(lanes);
    const passedOnMain = passedKeys(lanes);
    // Harness 2026-12-15: a failure main's run left without a result is run alone there, in this
    // same worktree, before the card is blamed for it.
    const alone = await checkAlone({
      tests: unseenAtMain(
        tests,
        onMain,
        passedOnMain,
        (file) => existsSync(join(dir, "e2e", file)),
        (file) => isSerialSpec(readFileSync(join(dir, "e2e", file), "utf8")),
      ),
      remainingMs,
      runOne: async (t, i, limitMs) => {
        const aloneDir = join(dir, ".aftermath", `main-check-alone-${i}`);
        mkdirSync(aloneDir, { recursive: true });
        let timedOut = false;
        await step(
          process.execPath,
          [join(dir, "e2e", "run.mjs"), "--all", t.file, "--grep", grepOf({ run: [{ name: t.file, tests: [{ title: t.titlePath.at(-1) ?? "" }] }] }), "--grep-invert", PERF_GREP_INVERT],
          { cwd: dir, env: { ...env, AFTERMATH_E2E_TARGET: "dev", AFTERMATH_E2E_JSON_DIR: aloneDir }, limitMs, onTimeUp: () => (timedOut = true) },
        );
        // Stopped at its limit: whatever it wrote says nothing about main.
        return timedOut ? [] : readLanes(aloneDir);
      },
    });
    for (const key of alone.passed) passedOnMain.add(key);
    return { sha, onMain, passedOnMain, failedAlone: alone.failed };
  } finally {
    abandonMainCheck();
  }
}
