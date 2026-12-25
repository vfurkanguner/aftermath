import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { copyFile, lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AFTERMATH_RUN_ID_ENV,
  E2E_QUARANTINE_AUTO_ENV,
  E2E_TELEMETRY_ENV,
  NonNegativeInt,
  SANDBOX_ENV_KEYS,
  SANDBOXED_TESTS_NEED_CHROMIUM_OR_WEBKIT_COPY,
  SANDBOXED_TESTS_NEED_WEBKIT_COPY,
  type SandboxPolicy,
  TEST_FAILURES_KEPT_MAX,
  QUARANTINE_KEPT_MAX,
  QUARANTINE_STATUSES,
  type QuarantinedTest,
  TEST_REPEAT_MAX,
  TEST_RESULTS_KEPT_MAX,
  TEST_SKIPS_KEPT_MAX,
  type TestInstruction,
  type TestResult,
  type TestResultStatus,
  type TestSkip,
  type TestFailure,
  type TestReport,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import {
  forgetProcs,
  matches,
  type ProcRow,
  processTable,
  recordProcs,
  signalProcs,
  type SuiteProc,
} from "./suite-pids.js";
import { forgetTestTree, registerTestTree } from "../resources/live-tests.js";
import { bwrapArgs, sandboxBrowsersFor, sandboxedArgv, type SuiteSandbox } from "../sandbox/suite-sandbox.js";
import { cliSandboxTempDirFor, computerUseBundleDenied, realpathOrSelf } from "../sandbox/policy.js";
import { projectReportEnv, readProjectReport, runnerErrorLine, runnerPassedCount } from "./project-report.js";

/*
 * The suite runner: Aftermath, not the agent, runs the project's e2e suite in the card's worktree
 * (in the project folder the settings name, M5) and judges it by the CLI's exit code and its
 * machine-readable report (`<output>/report.json`).
 *
 * Process ownership (Review Focus 1 and 2, review I1 and I3): the suite (and the app Aftermath
 * starts, when the project's settings name one) runs in its own process group. e2e starts its own
 * `app.command` (and its own CLI) in OTHER groups, so every descendant is recorded while the suite
 * runs (`ps`, every `SCAN_MS`): pid, group and start time, in memory and in `<dataDir>/suite-pids`
 * (`suite-pids.ts`: the boot sweep and the shutdown kill). A process is ours only while `ps` shows
 * it with that group and that start time; descendants are walked only from such live roots, so a
 * reused pid (or its children) is never taken for ours. On a timeout, a cancel (an interrupted
 * fiber: a move out of Test, Stop, the app quitting) and after a normal exit, every recorded group
 * is sent SIGTERM (e2e then stops its app servers), and after `KILL_GRACE_MS` SIGKILL; the runner
 * returns only once all of them are gone. If `ps` keeps failing, the recorded processes are
 * signalled without the check (review M3).
 *
 * Known limit (review M4): a command that daemonizes (a double fork whose middle process exits
 * within one `SCAN_MS`, `docker compose up -d`, `adb start-server`) leaves processes the scan never
 * saw, and macOS has no subreaper; those are not stopped.
 *
 * Every child gets `E2E_TELEMETRY_DISABLED=1` and none of the server's `AFTERMATH_*` variables.
 * Every child starts at one site (`spawnGroup`), which takes the sandbox profile a later ruling may
 * add (K-R6, pending). Logs carry exit codes and outcome tags only: never a path, a command or
 * test output.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const SHELL = "/bin/sh";
/** How often the suite's process tree is recorded. */
const SCAN_MS = 1_000;
/** SIGTERM first (e2e interrupts, stops its app servers, writes its report), SIGKILL after this. */
export const KILL_GRACE_MS = 5_000;
/** After SIGKILL, how long the runner waits for the kernel to reap. */
const KILL_WAIT_MS = 5_000;
/**
 * A kill that starts within this of the root's exit may still signal the root's (now leaderless)
 * group; a later one may not (the group id could lead someone else's group by then).
 */
const ROOT_GROUP_WINDOW_MS = 10_000;
const POLL_MS = 100;
/** The tail of the suite's output kept for an error line. */
const OUTPUT_TAIL_BYTES = 16 * 1024;
const MESSAGE_MAX = 2_000;
const NAME_MAX = 500;
/** The shell's "command not found". */
const EXIT_NOT_FOUND = 127;
/** e2e's exit codes (`e2e run --help`): 0 pass, 1 a test failed. */
const EXIT_PASSED = 0;
const EXIT_TESTS_FAILED = 1;
/** The suite could not run (scripts/board-e2e); also a run that stopped on its time budget. */
const EXIT_ERROR = 2;
const APP_POLL_MS = 250;
/** One "does the App URL answer" probe gives up after this. */
const APP_PROBE_TIMEOUT_MS = 1_000;
const REPORT_FILE = "report.json";
const HTML_REPORT_FILE = "report.html";
const RESULTS_DIR = "results";
const SCREENSHOTS_DIR = "screenshots";
const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "timed-out"]);
const SERVER_ENV_PREFIX = "AFTERMATH_";
const NAME_SEPARATOR = " › ";
const LAUNCHD_PID = 1;

export interface SuiteSpec {
  /** The e2e project folder in the card's worktree: the suite's cwd and e2e's project root. */
  readonly cwd: string;
  /** A shell command line; `--output <outputRel>` is appended as two arguments. */
  readonly command: string;
  /** Relative to `cwd` (e2e refuses an output outside the project root). */
  readonly outputRel: string;
  /** Where the kept report and screenshots go: `<dataDir>/test-reports/<runId>` (review I4b). */
  readonly reportDir: string;
  readonly timeoutMs: number;
  /** The owner's "App start command" and "App URL", when the e2e config does not start the app. */
  readonly app: { readonly command: string; readonly url: string } | null;
  /**
   * Ruling K-R13: the card thread's Bash sandbox, when on. The app, the suite and the browser
   * check before them then run under `sandbox-exec` with `seatbeltProfile(policy)`; null: as the
   * owner's own shell would (the thread's sandbox is off).
   */
  readonly sandbox: { readonly policy: SandboxPolicy; readonly doctorCommand: string } | null;
  /**
   * Extra env for the suite and the app (after the server's own is dropped): the board's
   * `E2E_PARALLEL_RUNS_ENV`, so a suite can share the machine with the other test runs. Unsandboxed
   * suites only: a sandboxed one keeps its minimal env.
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /**
   * AFT-610: the project environment's vars and secrets (`EnvironmentsService.runEnv`), owner-set
   * like the declared `e2e.env`, so a sandboxed suite gets them too (under the board's own keys).
   */
  readonly projectEnv?: Readonly<Record<string, string>>;
  /**
   * The plan handshake (owner 2026-12-08; unsandboxed suites only): the suite is told
   * `E2E_PLAN_FILE` / `E2E_GO_FILE`, writes its plan once it knows its selection, and waits for the
   * go. `plan` answers it (waiting for the whole-suite slot when the plan says so); the suite's
   * time limit then starts again at the go, from the grant's `timeoutMs`: time spent waiting for a
   * slot never counts. A suite that never writes a plan runs as before, on `timeoutMs`.
   *
   * Harness 2026-12-13: the time limit runs on while the board answers; only `queued` (called
   * once the board puts the suite in the whole-suite slot's queue, which its card shows) stops it
   * until the go. An answer that never comes no longer leaves the suite without a limit.
   */
  readonly plan?: (plan: SuitePlan, queued: () => void) => Promise<SuiteGrant>;
  /**
   * Harness 2026-12-13: the suite runner is hung once it printed nothing and its process tree used
   * almost no CPU (`SUITE_BUSY_CPU_SHARE`) for this long (`SUITE_IDLE_MS_DEFAULT` when absent): it is stopped like a run past its time
   * limit, with `stop: "hung"`. Never counted while the suite waits in the whole-suite queue.
   */
  readonly idleMs?: number;
  /**
   * Review of 2026-12-13: the longest the suite may wait in the whole-suite queue
   * (`SUITE_QUEUE_MAX_MS_DEFAULT` when absent); past it the run is a time-budget stop.
   */
  readonly queueMaxMs?: number;
  /** The workers this suite was told to share as it started (`E2E_PARALLEL_RUNS`), recorded in an unplanned run's report. */
  readonly workers?: number;
  /**
   * What the approving review asked the Test stage to run (owner 2026-12-09), told to the suite as
   * `E2E_TEST_INSTRUCTIONS_ENV` (`suiteInstructions`), sandboxed or not. Absent or empty: not set.
   */
  readonly testInstructions?: ReadonlyArray<TestInstruction>;
  /**
   * Harness 2026-12-15: a "Flaky: <spec › test>" card's tests (`spec › title`), each run `each`
   * times on its own (`--repeat-each`, no retry), told in `E2E_TEST_INSTRUCTIONS_ENV`. The review's
   * repeat then never multiplies the selection (`suiteInstructions`). Absent: not a flaky card.
   */
  readonly repeatTests?: FlakyRepeat;
  /**
   * 2026-12-14: a card's pre-review run (`all`): the suite is told `E2E_KEEP_SCREENSHOTS=all` and
   * every screenshot its report lists is kept beside the report (`keepAllScreenshots`, the same
   * checks as a failure's). Absent: only the failures' screenshots (the Test stage).
   */
  readonly keepScreenshots?: typeof KEEP_ALL_SCREENSHOTS;
}

/**
 * The review's test instructions for the suite, as JSON `{"specs":[…],"repeatEach":n}`: the
 * specs to run on top of its own selection, and how many times to run the selection (`--repeat-each`
 * for a Playwright-based suite). The suite applies them within its own caps (Aftermath's:
 * `scripts/board-e2e/instructions.mjs`, at most `--max` specs); the board's time limit stays the
 * owner's (the plan's budget never passes the whole suite's).
 */
export const E2E_TEST_INSTRUCTIONS_ENV = "E2E_TEST_INSTRUCTIONS";

/** A flaky test's card's own tests (`spec › title`) and how many times each runs alone. */
export interface FlakyRepeat {
  readonly tests: ReadonlyArray<string>;
  readonly each: number;
}

/** What the suite is told in `E2E_TEST_INSTRUCTIONS_ENV` (scripts/board-e2e/instructions.mjs). */
export interface SuiteInstructions {
  readonly specs: ReadonlyArray<string>;
  readonly repeatEach: number;
  readonly repeatTests?: ReadonlyArray<string>;
  readonly repeatTestsEach?: number;
}

/**
 * The suite's view of `instructions`, or null when they ask for no spec and no repeat.
 * Harness 2026-12-15: on a flaky test's card (`flaky`), that test is repeated alone and the
 * selection runs once: the review's repeat used to apply to the whole selection there, and
 * those cards ran thousands of tests until their time budget stopped them.
 */
export const suiteInstructions = (
  instructions: ReadonlyArray<TestInstruction>,
  flaky?: FlakyRepeat,
): SuiteInstructions | null => {
  const specs = [...new Set(instructions.flatMap((t) => (t.spec === undefined ? [] : [t.spec])))];
  if (flaky !== undefined && flaky.tests.length > 0)
    return { specs, repeatEach: 1, repeatTests: [...new Set(flaky.tests)], repeatTestsEach: Math.max(1, flaky.each) };
  const repeatEach = Math.min(TEST_REPEAT_MAX, Math.max(1, ...instructions.map((t) => t.repeat ?? 1)));
  return specs.length === 0 && repeatEach === 1 ? null : { specs, repeatEach };
};

/** What a suite says about its selection before it runs (`<output>/board-plan.json`). */
export interface SuitePlan {
  /** It runs the whole suite (the change touches the e2e harness or the app's boot path). */
  readonly wholeSuite: boolean;
  /** The tests it selected, and every runnable test of the suite (null: not said). */
  readonly tests: number | null;
  readonly suiteTests: number | null;
  /** Time to reserve after the tests (a whole-suite run's main check), ms. */
  readonly reserveMs: number;
  /**
   * 2026-12-13: why it takes the whole-suite slot, each naming the changed file that triggered it
   * (absent: not said). The card's activity shows them.
   */
  readonly reasons?: ReadonlyArray<string>;
}

/** At most this many plan reasons are kept, each cut to `PLAN_REASON_MAX` characters. */
const PLAN_REASONS_MAX = 6;
const PLAN_REASON_MAX = 400;

/**
 * The card's activity line for a whole-suite plan: why it takes the whole-suite slot (the suite's
 * reasons), or null for an affected-tests plan.
 */
export const wholeSuitePlanLine = (plan: SuitePlan): string | null => {
  if (!plan.wholeSuite) return null;
  const reasons = plan.reasons ?? [];
  return reasons.length === 0
    ? "Test (e2e): takes the whole-suite slot (the suite gave no reason)"
    : `Test (e2e): takes the whole-suite slot: ${reasons.join("; ")}`;
};

/** The board's go (`<output>/board-go.json`): the slot, the workers, and the run's own time limit. */
export interface SuiteGrant {
  readonly slot: "test" | "whole-suite";
  readonly workers: number;
  readonly timeoutMs: number;
}

export const E2E_PLAN_FILE_ENV = "E2E_PLAN_FILE";
export const E2E_GO_FILE_ENV = "E2E_GO_FILE";
const PLAN_FILE = "board-plan.json";
const GO_FILE = "board-go.json";
const PLAN_POLL_MS = 250;
const PLAN_MAX_BYTES = 16 * 1024;
const PLAN_COUNT_MAX = 1_000_000;

const countOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= PLAN_COUNT_MAX ? v : null;

/**
 * A plan file's text as a plan: what it does not say (or says wrongly) reads as an affected-tests
 * run of unknown size with nothing reserved. The suite's own code wrote it: nothing is trusted
 * beyond these four values, and the board caps the reserve (`RESERVE_MAX_MS`).
 */
export const parsePlan = (text: string): SuitePlan => {
  let doc: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
  } catch {
    // Unreadable: the defaults.
  }
  const reserve = doc["reserveMs"];
  const rawReasons = doc["reasons"];
  const reasons = Array.isArray(rawReasons)
    ? rawReasons
        .filter((r): r is string => typeof r === "string" && r.trim() !== "")
        .slice(0, PLAN_REASONS_MAX)
        .map((r) => (r.length > PLAN_REASON_MAX ? `${r.slice(0, PLAN_REASON_MAX - 1)}…` : r))
    : [];
  return {
    wholeSuite: doc["wholeSuite"] === true,
    tests: countOrNull(doc["tests"]),
    suiteTests: countOrNull(doc["suiteTests"]),
    reserveMs: typeof reserve === "number" && Number.isFinite(reserve) && reserve > 0 ? Math.round(reserve) : 0,
    ...(reasons.length > 0 ? { reasons } : {}),
  };
};

/** The plan file once it is complete (the suite renames it into place), else null. */
const readPlan = async (path: string): Promise<SuitePlan | null> => {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || stats.size > PLAN_MAX_BYTES) return stats.isFile() ? parsePlan("") : null;
    return parsePlan(await readFile(path, "utf8"));
  } catch {
    return null;
  }
};

/** Writes the go: a temp file renamed into place, so the suite never reads half of it. */
const writeGo = async (path: string, go: Record<string, unknown>): Promise<void> => {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(go)}\n`, { mode: 0o600 });
  await rename(temp, path);
};

/**
 * How many suites are running as this suite starts (itself included), told to every suite:
 * a suite that starts several workers of its own (Aftermath's: 4 Electron apps) takes its share, so
 * three runs at once do not start twelve apps on one Mac and fail on timing, while a lone run keeps
 * them all.
 */
export const E2E_PARALLEL_RUNS_ENV = "E2E_PARALLEL_RUNS";
/**
 * When the board stops an unsandboxed suite (epoch ms): a suite that does extra work after its
 * tests (scripts/board-e2e's re-run at main's head) skips it when too little time is left, instead
 * of being cut off mid-way.
 */
export const E2E_DEADLINE_ENV = "E2E_DEADLINE_MS";

/**
 * 2026-12-14 (precheck screenshots): a card's pre-review run asks the suite to keep every
 * screenshot its selected tests saved, passing ones included (`all`), listed in the report's
 * `screenshots` (each `path` relative to `<output>/results/`). The Test stage never sets it, so the
 * board's kept reports stay small.
 */
export const E2E_KEEP_SCREENSHOTS_ENV = "E2E_KEEP_SCREENSHOTS";
export const KEEP_ALL_SCREENSHOTS = "all";
/** The most screenshots a pre-review run keeps (the rest are counted in `screenshotsOmitted`). */
export const PRECHECK_SCREENSHOTS_KEPT_MAX = 100;
/** Where a kept report's every-test screenshots go, under its `screenshots/` folder. */
const ALL_SCREENSHOTS_DIR = "all";

/** A screenshot a test saved, kept with the report: whose it is and where the copy is. */
export interface KeptScreenshot {
  readonly name: string;
  readonly path: string;
}

/** Every screenshot a pre-review run kept (at most `PRECHECK_SCREENSHOTS_KEPT_MAX`), and how many more the suite listed. */
export interface KeptScreenshots {
  readonly screenshots: ReadonlyArray<KeptScreenshot>;
  readonly screenshotsOmitted?: number;
}

/**
 * `incomplete`: the suite stopped starting tests near its time limit and ended with the report it
 * had (`report.incomplete`): kept, but a harness failure, never the card's (no round spent).
 */
export type SuiteOutcome =
  | {
      readonly kind: "passed";
      readonly report: TestReport;
      readonly flakyAll?: ReadonlyArray<TestFailure>;
      readonly passedAll?: ReadonlyArray<string>;
      /** Every screenshot the tests saved (`SuiteSpec.keepScreenshots`), passing tests included. */
      readonly shots?: KeptScreenshots;
      /**
       * Harness 2026-12-14: the adapter's main check, when it ran (every failure it saw was main's,
       * so the run passed): main's baseline keeps it all the same.
       */
      readonly mainCheck?: SuiteMainCheck;
    }
  | {
      readonly kind: "failed";
      readonly report: TestReport;
      readonly shots?: KeptScreenshots;
      readonly flakyAll?: ReadonlyArray<TestFailure>;
      readonly passedAll?: ReadonlyArray<string>;
      /** Harness 2026-12-13: the adapter's main check (`reportMainCheck`), when it ran. */
      readonly mainCheck?: SuiteMainCheck;
    }
  | {
      readonly kind: "incomplete";
      readonly report: TestReport;
      readonly shots?: KeptScreenshots;
      readonly message: string;
      readonly flakyAll?: ReadonlyArray<TestFailure>;
      /** The board stopped the runner (its partial report kept); absent: the suite stopped itself near its limit. */
      readonly stop?: SuiteStop;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      /** The board stopped the runner, which left no readable report. */
      readonly stop?: SuiteStop;
      /** The suite's output tail when it exited without a report (the board classifies it). */
      readonly tail?: string;
      /**
       * 2026-12-10: the harness's failure, not the card's (a dependency the worktree lacks): the
       * detail for its harness error. Set by the engine (`missingDependencyFailure`).
       */
      readonly harness?: string;
    };
/**
 * Harness 2026-12-13: why the board stopped a suite runner: `time-budget`, its time limit passed;
 * `hung`, it printed nothing and its tree used no CPU for `SuiteSpec.idleMs`. Its process tree is
 * killed either way, and a report it had written is kept. AFT-605: `host-sleep`, the host slept
 * during a run that did not pass (the engine's `withHostSleep`; nothing was killed).
 */
export type SuiteStop = "time-budget" | "hung" | "host-sleep";

/** The board's stop of a suite runner, if the outcome is one. */
export const suiteStopOf = (outcome: SuiteOutcome): SuiteStop | null =>
  (outcome.kind === "incomplete" || outcome.kind === "error") && outcome.stop !== undefined ? outcome.stop : null;

/** Harness 2026-12-13: a suite runner silent this long, its tree using no CPU, is hung (`board.watchdog`'s default). */
export const SUITE_IDLE_MS_DEFAULT = 10 * 60_000;
/**
 * The longest a suite waits for the whole-suite slot: two runs at the suite ceiling (the holder's
 * and one ahead in the queue). Past it the go is taken as never coming.
 */
export const SUITE_QUEUE_MAX_MS_DEFAULT = 240 * 60_000;
/** How often a suite runner's progress is checked (at most; a short idle limit checks 4× per limit). */
const IDLE_POLL_MS = 5_000;
/**
 * Harness 2026-12-14: once the suite runner has exited, how long its output may still drain before
 * the run is judged on its exit code. A process it left behind (an app, a server) can hold its
 * stdout open for ever, so `close` alone never ends such a run.
 */
const SUITE_EXIT_DRAIN_MS = 2_000;
/**
 * Harness follow-up 2026-12-14: the share of the idle limit the suite's process tree must spend on
 * CPU to count as working (1%: 6 s of CPU in the default 10 min). A live process alone is not
 * progress: behind a wrapper (`pnpm e2e`), the runner itself is a live child, and the Codex card's
 * runner sat at 0% CPU. Running tests (a browser, an app, Playwright's workers) use far more; an
 * idle Node process far less.
 */
export const SUITE_BUSY_CPU_SHARE = 0.01;

/** When the suite last made progress, and the tree's CPU time (`cpuUsedMs`) then. */
export interface SuiteProgressMark {
  readonly at: number;
  readonly cpuMs: number;
}

/**
 * Harness follow-up 2026-12-14: one check of the no-progress watch. The tree is working once it
 * used `idleMs × SUITE_BUSY_CPU_SHARE` of CPU since the mark (the mark moves to now); it is hung
 * once `idleMs` passed since the mark without that. Output and the queue wait move the mark too
 * (the caller's).
 */
export const suiteIdleCheck = (
  mark: SuiteProgressMark,
  now: number,
  cpuMs: number,
  idleMs: number,
): { readonly mark: SuiteProgressMark; readonly hung: boolean } => {
  if (cpuMs - mark.cpuMs >= idleMs * SUITE_BUSY_CPU_SHARE) return { mark: { at: now, cpuMs }, hung: false };
  return { mark, hung: now - mark.at >= idleMs };
};

/** What the adapter's main check saw at main's head, by the report's test names. */
export interface SuiteMainCheck {
  readonly sha: string;
  readonly passed: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}

// `passedAll`: every test the run passed, by name (`reportPassedAll`): main's baseline reads a
// nightly's (kanban/main-baseline.ts).
// `flakyAll`: every flaky test of the run (`reportFlakyAll`; the report keeps at most
// `TEST_FAILURES_KEPT_MAX`): the flaky ledger's input. Absent: the report's list.

/**
 * AFT-599: a fresh id for one suite or check run (`AFTERMATH_RUN_ID_ENV`): `r` and 16 hex digits,
 * so a project can name a per-run database, schema or key prefix with it as it is.
 */
export const newRunId = (): string => `r${randomBytes(8).toString("hex")}`;

/** The env of every child: the server's (its login PATH merged), no `AFTERMATH_*`, telemetry off. */
export const childEnv = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith(SERVER_ENV_PREFIX)) continue;
    env[key] = value;
  }
  return { ...env, ...extra, ...E2E_TELEMETRY_ENV };
};

/** The project's own declared env for a sandboxed suite: `KEY=VALUE` lines beside its e2e config. */
export const E2E_ENV_FILE = "e2e.env";
const E2E_ENV_MAX_BYTES = 64 * 1024;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `dir/e2e.env` as env (blank lines and `#` comments skipped, one pair of surrounding quotes
 * dropped). It may not set the minimal keys, `AFTERMATH_*` or the telemetry switch. Absent,
 * unreadable or oversized: none. Its values are the project's (the agent may write the file;
 * it holds nothing of the server's).
 */
export const declaredEnv = (dir: string): Record<string, string> => {
  let text: string;
  try {
    const path = join(dir, E2E_ENV_FILE);
    if (statSync(path).size > E2E_ENV_MAX_BYTES) return {};
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const reserved = new Set<string>([...SANDBOX_ENV_KEYS, ...Object.keys(E2E_TELEMETRY_ENV), "APP_URL"]);
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!ENV_KEY.test(key) || reserved.has(key) || key.startsWith(SERVER_ENV_PREFIX)) continue;
    const value = line.slice(at + 1).trim();
    env[key] = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
  }
  return env;
};

/**
 * AFT-597: watchman off for sandboxed suites and checks. Jest (jest-haste-map) uses watchman when
 * it is installed and has no env switch; watchman's client then starts its daemon through
 * launchd, which the sandbox refuses (`/bin/launchctl` is exec-denied: `posix_spawnp: Operation
 * not permitted` killed broworks' jest), and an already running daemon's socket is outside the
 * socket dirs anyway. With `WATCHMAN_SOCK` set, fb-watchman connects there and never spawns; this
 * path can never exist (`/dev/null` is no dir), so the crawl fails at once and jest falls back to
 * its node crawler.
 */
export const SANDBOXED_TOOL_ENV: Readonly<Record<string, string>> = { WATCHMAN_SOCK: "/dev/null/watchman" };

/**
 * AFT-597: a sandboxed suite's or check's `TMPDIR`: the CLI's sandbox temp dir when the policy
 * lets unix sockets open there, so tools that put their IPC socket under `TMPDIR` (tsx's
 * `tsx-<uid>/<pid>.pipe`) can connect to it, as in the agent's own Bash. The server's own
 * `TMPDIR` (`/var/folders/…/T`) is no socket dir (other apps' sockets live there:
 * `unixSocketDirsFor`). Created when missing (0700, as the CLI makes it); none when the policy
 * names no such dir or it cannot be made (the inherited `TMPDIR` then stays).
 */
export const suiteTempEnv = (
  policy: SandboxPolicy,
  platform: NodeJS.Platform = process.platform,
  uid: number = userInfo().uid,
): Record<string, string> => {
  const dir = cliSandboxTempDirFor(platform, uid);
  if (dir === null || !(policy.allowUnixSockets ?? []).includes(dir)) return {};
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return {};
  }
  return { TMPDIR: dir };
};

/**
 * A sandboxed suite's env: the minimal keys, watchman off (`SANDBOXED_TOOL_ENV`), the project's
 * declared env, `extra`, telemetry off.
 */
export const sandboxedChildEnv = (dir: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of SANDBOX_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...SANDBOXED_TOOL_ENV, ...declaredEnv(dir), ...extra, ...E2E_TELEMETRY_ENV };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A process group Aftermath started and every descendant recorded while it ran. The server's own
 * group and launchd's are never recorded.
 */
class ProcessTree {
  private readonly seen = new Map<number, SuiteProc>();
  /** Each recorded process's CPU time at the last scan, and the tree's total (`cpuUsedMs`). */
  private readonly cpuSeen = new Map<number, number>();
  private cpuUsed = 0;
  private scanning: Promise<void> | null = null;
  private readonly timer: NodeJS.Timeout;
  private readonly rootPid: number | undefined;
  private readonly child: ChildProcess;
  /** When the root exited (null: not yet, or exited before we listened: then never trusted). */
  private rootExitedAt: number | null = null;
  /** This kill may probe and signal the root's group after the root was reaped (`rootGroupAlive`). */
  private groupTrusted = false;
  constructor(child: ChildProcess, cwd: string) {
    this.child = child;
    this.rootPid = child.pid;
    // The status bar's Resources shows the tree (attributed by its cwd) until it is killed.
    registerTestTree(this.rootPid, cwd);
    child.once("exit", () => {
      this.rootExitedAt = Date.now();
    });
    this.timer = setInterval(() => void this.scan(), SCAN_MS);
    void this.scan();
  }

  /**
   * Records the root (on its first sighting, with its start time) and every live descendant of a
   * live recorded process (orphans re-parented to launchd stay known through their own record).
   */
  scan(): Promise<void> {
    this.scanning ??= processTable()
      .then((table) => {
        if (table === null) return;
        const ownGroup = table.get(process.pid)?.pgid;
        const fresh: SuiteProc[] = [];
        const take = (pid: number, row: ProcRow) => {
          if (pid === process.pid || row.pgid === ownGroup || row.pgid <= LAUNCHD_PID || this.seen.has(pid)) return;
          const proc = { pid, pgid: row.pgid, startedAt: row.startedAt };
          this.seen.set(pid, proc);
          fresh.push(proc);
        };
        const root = this.rootPid === undefined ? undefined : table.get(this.rootPid);
        if (this.rootPid !== undefined && root !== undefined && !this.seen.has(this.rootPid)) take(this.rootPid, root);
        // Walk only from roots that are still the recorded process (review I3).
        // Review N1: a recorded process that ended (or is no longer the recorded one) is forgotten
        // here, every scan, so the record (and the shutdown kill) holds only verified matches.
        const gone = [...this.seen.values()].filter((p) => !matches(table, p)).map((p) => p.pid);
        if (gone.length > 0) {
          for (const pid of gone) this.seen.delete(pid);
          forgetProcs(gone);
        }
        // Build ppid -> child pids adjacency list once (O(P)) instead of O(depth * P) fixed-point scans.
        const byParent = new Map<number, number[]>();
        for (const [pid, row] of table) {
          let kids = byParent.get(row.ppid);
          if (kids === undefined) {
            kids = [];
            byParent.set(row.ppid, kids);
          }
          kids.push(pid);
        }
        const roots = new Set([...this.seen.values()].map((p) => p.pid));
        const queue = [...roots];
        for (let head = 0; head < queue.length; head += 1) {
          const kids = byParent.get(queue[head]!);
          if (kids === undefined) continue;
          for (const pid of kids) {
            if (roots.has(pid)) continue;
            roots.add(pid);
            const row = table.get(pid);
            if (row !== undefined) take(pid, row);
            queue.push(pid);
          }
        }
        if (fresh.length > 0) recordProcs(fresh);
        for (const pid of this.cpuSeen.keys()) if (!this.seen.has(pid)) this.cpuSeen.delete(pid);
        for (const pid of this.seen.keys()) {
          const cpuMs = table.get(pid)?.cpuMs;
          if (cpuMs === undefined) continue;
          this.cpuUsed += Math.max(0, cpuMs - (this.cpuSeen.get(pid) ?? 0));
          this.cpuSeen.set(pid, cpuMs);
        }
      })
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  /**
   * Harness follow-up 2026-12-14: the CPU time the tree used while it was watched (every recorded
   * process, the root included, summed over the scans; a process that ended keeps what it used).
   * 0 where `ps` is refused: nothing is ever recorded there.
   */
  cpuUsedMs(): number {
    return this.cpuUsed;
  }

  /** The recorded processes still alive as themselves; all of them when `ps` fails (M3). */
  private async living(): Promise<SuiteProc[]> {
    const table = await processTable();
    const all = [...this.seen.values()];
    if (table === null) return all;
    const alive = all.filter((p) => matches(table, p));
    const gone = all.filter((p) => !alive.includes(p)).map((p) => p.pid);
    if (gone.length > 0) {
      for (const pid of gone) this.seen.delete(pid);
      forgetProcs(gone);
    }
    return alive;
  }

  /**
   * Whether the root child is still unreaped: its pid (and so its group, which `spawnGroup` made
   * it lead) can be no one else's. Hotfix 2026-12-09: where `ps` is refused (a sandboxed card
   * thread running the server's tests), nothing is ever recorded, and a timed-out or stopped suite
   * used to be left running forever; its own group is now signalled directly.
   */
  private rootUnreaped(): boolean {
    return this.rootPid !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  /**
   * Whether the root's group still has a member. Review round 1, finding 4: members that outlive
   * the root (a same-group worker that ignored SIGTERM) are still ours. A group id is never
   * reused while the group has a member. Review round 2, finding 2: a kill that starts long after
   * the root went (the sandbox doctor's tree, killed only when the run settles) never probes the
   * group: the empty group's id may by then lead someone else's. Only a kill that started while
   * the root was unreaped, or within `ROOT_GROUP_WINDOW_MS` of its exit, may (`groupTrusted`).
   */
  private rootGroupAlive(): boolean {
    if (this.rootPid === undefined) return false;
    if (this.rootUnreaped()) return true;
    if (!this.groupTrusted) return false;
    try {
      process.kill(-this.rootPid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private signalRootGroup(sig: NodeJS.Signals): void {
    if (!this.rootGroupAlive()) return;
    try {
      process.kill(-(this.rootPid as number), sig);
    } catch {
      // Gone already.
    }
  }

  private async waitGone(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      if ((await this.living()).length === 0 && !this.rootGroupAlive()) return true;
      if (Date.now() >= deadline) return false;
      await sleep(POLL_MS);
    }
  }

  /** SIGTERM every recorded group (and the root's), SIGKILL after the grace; resolves once all are gone. */
  async kill(): Promise<void> {
    clearInterval(this.timer);
    forgetTestTree(this.rootPid);
    this.groupTrusted =
      this.rootUnreaped() || (this.rootExitedAt !== null && Date.now() - this.rootExitedAt <= ROOT_GROUP_WINDOW_MS);
    await this.scan();
    const first = await this.living();
    if (first.length === 0 && !this.rootGroupAlive()) return;
    signalProcs(first, "SIGTERM");
    this.signalRootGroup("SIGTERM");
    if (await this.waitGone(KILL_GRACE_MS)) return;
    await this.scan();
    signalProcs(await this.living(), "SIGKILL");
    this.signalRootGroup("SIGKILL");
    await this.waitGone(KILL_WAIT_MS);
  }
}

// ---------------------------------------------------------------- sandbox (ruling K-R13)

/** An SBPL string literal. */
const sbplString = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
/**
 * The device writes every process needs whatever the policy (security review M1): null, zero,
 * the controlling terminal, dtrace's helper and its own descriptors. Never another terminal.
 */
const DEVICE_WRITES =
  '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$")';

/**
 * K-R13 hardening (security review C1): no way out of the sandbox but the network.
 * - No launchd jobs (`launchctl submit`/`bootstrap` with a plist from a temp root): launchd would
 *   run them unsandboxed. (launchd already refuses a seatbelted caller; this says so explicitly.)
 * - No app launches or Apple Events: an app LaunchServices opens runs outside the sandbox.
 *   `lsopen` alone does not stop `open -a` (measured): LaunchServices launches on the caller's
 *   behalf over `com.apple.coreservices.launchservicesd`, which WebKit's own app needs (denying
 *   that lookup aborts WebKit, measured), so the tools that ask it to open an app may not run.
 * - No unix-socket connects (`docker.sock` and the like); WebKit and Vite need none (measured).
 * - No compiler or interpreter that reaches AppKit/LaunchServices from fresh code (swift, clang,
 *   xcrun and the developer tools).
 */
const ESCAPE_RULES: ReadonlyArray<string> = [
  "(deny job-creation)",
  "(deny lsopen)",
  "(deny appleevent-send)",
  '(deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver") (global-name "com.apple.lsd.open") (global-name "com.apple.lsd.openurl") (global-name "com.apple.lsd.modifydb") (global-name "com.apple.coreservices.appleevents"))',
  "(deny network-outbound (remote unix-socket))",
  `(deny process-exec ${[
    "/bin/launchctl",
    "/usr/bin/open",
    "/usr/bin/osascript",
    "/usr/bin/osacompile",
    "/usr/bin/shortcuts",
    "/usr/bin/automator",
    "/usr/bin/swift",
    "/usr/bin/swiftc",
    "/usr/bin/xcrun",
    "/usr/bin/clang",
    "/usr/bin/clang++",
    "/usr/bin/cc",
    "/usr/bin/c++",
    "/usr/bin/gcc",
    "/usr/bin/g++",
  ]
    .map((p) => `(literal ${sbplString(p)})`)
    .join(" ")} (subpath "/Library/Developer") (regex #"^/Applications/Xcode[^/]*\\.app/"))`,
];

/**
 * After `ESCAPE_RULES` (the later rule wins): git itself may run. On macOS `/usr/bin/git` is a shim
 * that executes the active developer dir's git (Xcode's or the Command Line Tools'), and its
 * subcommands live in that dir's `libexec/git-core`; the developer-tools ban above would otherwise
 * stop every `git` in a sandboxed suite or merge check (seen 2026-12-06: the merge queue's server
 * unit tests, which build temp repos, all failed with "can't exec …/Xcode.app/…/usr/bin/git").
 * Only git's own binaries, minus its credential helpers: the compilers and `xcrun` stay banned.
 */
const GIT_EXEC_RULES: ReadonlyArray<string> = [
  '(allow process-exec (regex #"^/Applications/Xcode[^/]*\\.app/Contents/Developer/usr/bin/git(-[A-Za-z0-9-]+)?$") (regex #"^/Applications/Xcode[^/]*\\.app/Contents/Developer/usr/libexec/git-core/") (regex #"^/Library/Developer/CommandLineTools/usr/bin/git(-[A-Za-z0-9-]+)?$") (subpath "/Library/Developer/CommandLineTools/usr/libexec/git-core"))',
  // Not git's credential helpers: `git-credential-osxkeychain` is the program the owner's Keychain
  // items trust, so `git credential fill` would hand a test the owner's tokens without a prompt.
  '(deny process-exec (regex #"^(/Applications/Xcode[^/]*\\.app/Contents/Developer|/Library/Developer/CommandLineTools)/usr/libexec/git-core/git-credential-"))',
];

/**
 * K-R13 hardening (security review I1): WebKit is enforced by the profile, not only by the
 * doctor's answer, which the agent-written config can forge. No Chromium, Chrome, Edge or Firefox
 * binary may start (Playwright's browser folders, any `chrom*`/`firefox*`/`msedge*` folder or file,
 * the installed apps), so a config that lies to the browser check fails instead of running a
 * browser with its own sandbox off.
 */
const OTHER_BROWSER_RULE =
  '(deny process-exec (regex #"/([Cc]hrom|[Ff]irefox|msedge)[^/]*(/|$)") (regex #"/(Google Chrome|Chromium|Firefox|Microsoft Edge)[^/]*\\.app/"))';

/**
 * AFT-597: an SBPL `path-regex` matching what is under `dir` (never `dir`'s siblings that share
 * its prefix): `^` + the Data volume's optional prefix (for a dir under the firmlinked `/private`)
 * + `dir`, regex-escaped, + `/`.
 */
export const socketDirRegex = (dir: string): string => {
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll('"', '\\"');
  const dataVolume = dir.startsWith("/private/") ? "(/System/Volumes/Data)?" : "";
  return `(path-regex #"^${dataVolume}${escaped}/")`;
};

/**
 * The seatbelt profile of a sandboxed card thread's suite: everything as the owner's shell may,
 * but file writes only inside the policy's `allowWrite`, and never inside its `denyWrite` (the
 * later rule wins in SBPL, so the denials come last), and none of `ESCAPE_RULES`' ways out. The
 * same write policy the thread's agent runs under; ports, the network and WebKit's launch stay
 * open (Fix round 1's experiments).
 *
 * C0 §2 "Reads": no reads inside the policy's `denyRead` (credential locations, account config
 * dirs, the data dir) except inside its `allowRead`, which comes after so it wins, as the agent's
 * own Bash sandbox does: a test the agent wrote cannot read `~/.ssh` in the Test column either.
 */
export const seatbeltProfile = (policy: SandboxPolicy, localOnly = false): string => {
  const subpaths = (paths: ReadonlyArray<string>) => paths.map((p) => `(subpath ${sbplString(p)})`).join(" ");
  const socketDirs = [...new Set((policy.allowUnixSockets ?? []).flatMap((p) => [p, realpathOrSelf(p)]))];
  return [
    "(version 1)",
    "(allow default)",
    ...(policy.denyRead.length === 0 ? [] : [`(deny file-read* ${subpaths(policy.denyRead)})`]),
    ...(policy.denyRead.length === 0 || policy.allowRead.length === 0
      ? []
      : [`(allow file-read* ${subpaths(policy.allowRead)})`]),
    "(deny file-write*)",
    `(allow file-write* ${subpaths(policy.allowWrite)} ${DEVICE_WRITES})`,
    ...(policy.denyWrite.length === 0 ? [] : [`(deny file-write* ${subpaths(policy.denyWrite)})`]),
    ...ESCAPE_RULES,
    // A background job while the project's allowed hosts are on: this computer alone (ports, a dev
    // server), as seatbelt cannot tell one internet host from another. DNS goes through a unix
    // socket, denied above.
    ...(localOnly ? ["(deny network-outbound)", '(allow network-outbound (remote ip "localhost:*"))'] : []),
    // AFT-597: after ESCAPE_RULES' unix-socket deny (the later rule wins), connects re-opened only
    // under the policy's socket dirs (the worktree, the CLI's sandbox temp dir); docker.sock and
    // every other daemon's socket stay denied. `sandboxPolicyFor`'s `unixSocketDirsFor` says why.
    // Each dir by its real path too: the kernel checks a socket by its real path, and a cwd reached
    // through a symlink is in the policy as spelled only (`unixSocketDirsFor`).
    // Each dir both as a `subpath` and as an anchored `path-regex` (the regex also takes the Data
    // volume's spelling of the firmlinked `/private`), and ONE RULE PER FILTER, as the Claude CLI
    // emits its own socket rules and as the working Muse DNS rule has it. Measured in the Test
    // stage: with every dir's filters in one `(remote unix-socket ...)`, a connect to
    // `/private/tmp/claude-<uid>/x.sock` stayed EPERM after a good bind, with `subpath`s alone and
    // with the regexes added; the filters of one socket address are not alternatives.
    ...socketDirs.flatMap((p) => [
      `(allow network-outbound (remote unix-socket (subpath ${sbplString(p)})))`,
      `(allow network-outbound (remote unix-socket ${socketDirRegex(p)}))`,
    ]),
    ...GIT_EXEC_RULES,
    OTHER_BROWSER_RULE,
    // Computer use (review round 4): last, so nothing re-allows it: a suite never runs or reads the
    // app that holds Screen Recording and Accessibility.
    ...(computerUseBundleDenied() === null ? [] : [`(deny file-read* process-exec (subpath ${sbplString(computerUseBundleDenied()!)}))`]),
  ].join("\n");
};

/** The browser check before a sandboxed suite gives up after this. */
const DOCTOR_TIMEOUT_MS = 60_000;
/** The most of `e2e doctor --json`'s output read. */
const DOCTOR_OUTPUT_MAX_BYTES = 256 * 1024;
export const DOCTOR_FAILED_COPY = "The e2e setup could not be checked inside the sandbox.";

/**
 * The browsers of the project's web targets, from `e2e doctor --json` (e2e 0.25.0: one `browser`
 * check per web target, whose message starts with the browser's name, e.g. "webkit is installed").
 * Null when the output is not a doctor report.
 */
export const doctorBrowsers = (stdout: string): ReadonlyArray<string> | null => {
  try {
    const doc = JSON.parse(stdout) as { schemaVersion?: unknown; checks?: unknown };
    if (typeof doc.schemaVersion !== "string" || !doc.schemaVersion.startsWith("doctor-") || !Array.isArray(doc.checks)) return null;
    return doc.checks
      .filter((c): c is { id: string; message?: unknown } => typeof c === "object" && c !== null && (c as { id?: unknown }).id === "browser")
      .map((c) => (typeof c.message === "string" ? (c.message.trim().split(/\s+/)[0] ?? "").toLowerCase() : ""));
  } catch {
    return null;
  }
};

/**
 * Whether every target the doctor resolved is engine-less (an API-only target: no `engine` in its
 * `config` check's `targets`, e2e doctor-1). Null when the report names no targets (an older e2e,
 * a failed config load): then nothing is known and nothing is assumed.
 */
export const doctorTargetsEngineless = (stdout: string): boolean | null => {
  try {
    const doc = JSON.parse(stdout) as { checks?: unknown };
    if (!Array.isArray(doc.checks)) return null;
    const config = doc.checks.find(
      (c): c is { id: string; status?: unknown; targets: unknown[] } =>
        typeof c === "object" && c !== null && (c as { id?: unknown }).id === "config" && Array.isArray((c as { targets?: unknown }).targets),
    );
    if (config === undefined || config.status !== "pass") return null;
    return config.targets.every((t) => typeof t === "object" && t !== null && (t as { engine?: unknown }).engine === undefined);
  } catch {
    return null;
  }
};

/**
 * Ruling K-R13's browser gate before a sandboxed suite, on `e2e doctor --json`'s output: `ok`, the
 * doctor's report unreadable (`doctor-failed`), or a browser the sandbox does not allow
 * (`browser`).
 *
 * AFT-597: a project whose every target is engine-less (an API-only e2e: HTTP calls, no browser)
 * passes with no browser named. Security review M3 failed it closed (zero browsers named), which
 * refused broworks' API-only suite and made the owner turn the sandbox off. The WebKit rule exists
 * to stop a browser that turns its own sandbox off; an engine-less target starts none. A target
 * with an engine and no browser named still fails closed (its browser is unknown). The doctor's
 * answer is agent-written config's, so this only keeps the copy honest: the seatbelt profile still
 * refuses every Chromium/Firefox/Edge binary (`OTHER_BROWSER_RULE`) whatever the config claims.
 */
export const sandboxedDoctorVerdict = (
  stdout: string,
  allowed: ReadonlyArray<string>,
): "ok" | "doctor-failed" | "browser" => {
  const browsers = doctorBrowsers(stdout);
  if (browsers === null) return "doctor-failed";
  if (browsers.some((b) => !allowed.includes(b))) return "browser";
  if (browsers.length > 0) return "ok";
  return doctorTargetsEngineless(stdout) === true ? "ok" : "browser";
};

/**
 * The suite sandbox for `policy` on `platform` (Cloud 1): macOS's seatbelt profile, or on Linux
 * the same policy as bubblewrap arguments (`sandbox/suite-sandbox.ts`). `localOnly`: no network but
 * this computer (a suite never asks for it: its network stays open).
 */
export const suiteSandboxFor = (policy: SandboxPolicy, platform: NodeJS.Platform = process.platform, localOnly = false): SuiteSandbox =>
  platform === "linux"
    ? { kind: "bwrap", args: bwrapArgs(policy, undefined, undefined, localOnly) }
    : { kind: "seatbelt", profile: seatbeltProfile(policy, localOnly) };

/**
 * The one place a suite or app child starts: `/bin/sh -c '<command> "$@"' sh …args` in `cwd`, in
 * its own process group. With `sandbox` (ruling K-R13: a card thread whose Bash sandbox is on),
 * the shell runs under `sandbox-exec -p <profile>` (macOS) or `bwrap` (Linux), and so does
 * everything it starts.
 */
export const spawnGroup = (
  command: string,
  args: ReadonlyArray<string>,
  opts: { readonly cwd: string; readonly env: Record<string, string>; readonly sandbox?: SuiteSandbox },
): ChildProcess => {
  const shellArgv = ["-c", `${command} "$@"`, "sh", ...args];
  const [file, argv] = sandboxedArgv(opts.sandbox, SHELL, shellArgv);
  return spawn(file, argv, {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
};

/** Keeps the last `OUTPUT_TAIL_BYTES` of a child's stdout and stderr (and keeps the pipes drained). */
const tailOf = (child: ChildProcess) => {
  let tail = "";
  const take = (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_BYTES);
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  return () => tail;
};

/** Whether `url` answers at all (any HTTP status). */
const answers = async (url: string): Promise<boolean> => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(APP_PROBE_TIMEOUT_MS), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
};

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const durationCopy = (ms: number) =>
  ms % MS_PER_MINUTE === 0 ? `${ms / MS_PER_MINUTE} min` : `${Math.max(1, Math.round(ms / MS_PER_SECOND))} s`;
/** AFT-560: step progress written by `scripts/board-e2e.mjs` into the output dir as it runs. */
export const STEPS_FILE = "steps.json";

const readStepDetail = async (outputDir: string): Promise<string | null> => {
  try {
    const raw = JSON.parse(await readFile(join(outputDir, STEPS_FILE), "utf8")) as {
      active?: { step?: unknown; startedAt?: unknown } | null;
      steps?: ReadonlyArray<unknown>;
    };
    const active =
      typeof raw?.active?.step === "string" && raw.active.step.trim() !== ""
        ? raw.active.step.trim()
        : null;
    const most = usedMostStepOf(raw?.steps);
    if (active !== null) {
      return `Stopped during ${active}${most !== null && most.step !== active ? ` (longest finished step: ${most.step})` : ""}.`;
    }
    if (most !== null) {
      return `Most of the time went to ${most.step} (${Math.max(1, Math.round(most.ms / MS_PER_MINUTE))} min).`;
    }
    return null;
  } catch {
    return null;
  }
};

export const timedOutCopy = (ms: number) => `The test run timed out after ${durationCopy(ms)}.`;
/** A suite whose whole-suite slot never came (`SuiteSpec.queueMaxMs`). */
export const queueTimedOutCopy = (ms: number) =>
  `The test run waited ${durationCopy(ms)} for the whole-suite slot and was stopped.`;
/** Harness 2026-12-13: a suite runner stopped as hung (`SuiteSpec.idleMs`). */
export const hungCopy = (ms: number) =>
  `The test runner was hung: no output and no CPU use for ${durationCopy(ms)}. It was stopped with every process it started.`;
export const APP_FAILED_COPY = "The app did not start.";
export const APP_URL_BUSY_COPY = "Something else is already serving the App URL.";
export const APP_STOPPED_COPY = "The app stopped during the test run.";
export const COMMAND_MISSING_COPY = "The e2e command was not found.";
export const COMMAND_FAILED_COPY = "The e2e command could not start.";
export const NO_TESTS_COPY = "The suite selected no tests.";
/** AFT-613: e2e's report.json is there but the board cannot read it (its shape changed). */
export const REPORT_UNREADABLE_COPY = "The suite's report.json is there but the board cannot read it (its format may have changed).";
export const REPORT_UNSAVED_COPY = "The test report could not be saved.";
/** Where a test run's harness failure happened (its "Harness: …" card names it). */
export const SUITE_HARNESS_WHERE = "Test run";
/** A suite that stopped near its time limit (`incomplete: time-budget`), with the tests it left unrun. */
export const incompleteTimeBudgetCopy = (notRun: number | null, usedMost: { readonly step: string; readonly ms: number } | null = null) =>
  `Incomplete: time budget. The test run stopped starting tests near its time limit${
    notRun === null || notRun === 0 ? "" : ` (${notRun} ${notRun === 1 ? "test" : "tests"} not run)`
  } and ended with the report it had.${
    usedMost === null ? "" : ` Most of the time went to ${usedMost.step} (${Math.max(1, Math.round(usedMost.ms / MS_PER_MINUTE))} min).`
  }`;

/**
 * AFT-559: the adapter's step that used the most of the run's time (`run.incomplete.steps`, read
 * leniently: a bad entry is ignored), or null.
 */
export const usedMostStepOf = (steps: ReadonlyArray<unknown> | undefined): { readonly step: string; readonly ms: number } | null => {
  let most: { step: string; ms: number } | null = null;
  for (const s of steps ?? []) {
    if (typeof s !== "object" || s === null) continue;
    const { step, ms } = s as { step?: unknown; ms?: unknown };
    if (typeof step !== "string" || step.trim() === "" || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) continue;
    if (most === null || ms > most.ms) most = { step: clip(step.trim(), 200), ms };
  }
  return most;
};
const exitedCopy = (code: number | null, line: string | null) =>
  `e2e could not run the suite (exit ${code ?? "signal"})${line === null ? "." : `: ${line}`}`;

// ---------------------------------------------------------------- report

/** The part of e2e's `report-1` document Aftermath reads; anything else is ignored. */
const ReportArtifact = Schema.Struct({ kind: Schema.String, path: Schema.optionalKey(Schema.String) });
const ReportAttempt = Schema.Struct({
  error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String), code: Schema.optionalKey(Schema.String) })),
  artifacts: Schema.optionalKey(Schema.Array(ReportArtifact)),
});
const ReportResult = Schema.Struct({
  titlePath: Schema.Array(Schema.String),
  file: Schema.optionalKey(Schema.String),
  selected: Schema.optionalKey(Schema.Boolean),
  status: Schema.String,
  /** How long the test took (scripts/board-e2e: its deciding attempt); a bad value is ignored. */
  durationMs: Schema.optionalKey(Schema.Unknown),
  attempts: Schema.optionalKey(Schema.Array(ReportAttempt)),
  /**
   * Set by an adapter that re-ran the failure at the base branch's head and saw it fail there too
   * (scripts/board-e2e: "pre-existing on main"): listed in the report, not this change's failure.
   */
  preExistingOnMain: Schema.optionalKey(Schema.Boolean),
  /** Playwright-style annotations: a `skip` / `fixme` one says why the test was skipped. */
  annotations: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.String, description: Schema.optionalKey(Schema.String) })),
  ),
});
/** Counts are non-negative integers: anything else makes the report unreadable (review M2). */
const ReportDocument = Schema.Struct({
  schemaVersion: Schema.String,
  /** The branch's commit the suite ran at (scripts/board-e2e's flaky retry writes it). */
  commit: Schema.optionalKey(Schema.String),
  /** The run's quarantine list (scripts/board-e2e `markQuarantined`): read leniently (`reportQuarantine`). */
  quarantine: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  /**
   * 2026-12-14: every screenshot the selected tests saved, when the board asked for them
   * (`E2E_KEEP_SCREENSHOTS_ENV`): read leniently (`keepAllScreenshots`), each `path` relative to
   * `<output>/results/`; `screenshotsOmitted`: how many more the adapter left out.
   */
  screenshots: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  screenshotsOmitted: Schema.optionalKey(Schema.Unknown),
  run: Schema.Struct({
    durationMs: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
    /** The adapter's re-run of failures at main's head took this long (scripts/board-e2e). */
    mainCheckMs: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
    /** The checks a card's sandbox blocks took this long, before the tests (scripts/board-e2e). */
    outsideChecksMs: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
    /**
     * Harness 2026-12-13: what the adapter's main check saw at main's head (scripts/board-e2e
     * report.mjs `mainCheckResults`): main's sha, the re-run failures that pass there and those that
     * fail there the same way. Main's baseline (kanban/main-baseline.ts).
     */
    mainCheck: Schema.optionalKey(
      Schema.Struct({ sha: Schema.String, passed: Schema.Array(Schema.String), failed: Schema.Array(Schema.String) }),
    ),
    /** The adapter stopped starting tests near the run's deadline (scripts/board-e2e/budget.mjs). */
    incomplete: Schema.optionalKey(
      Schema.Struct({
        reason: Schema.String,
        notRun: Schema.optionalKey(NonNegativeInt),
        /** AFT-559: each step's time (`{ step, ms }`), read leniently (`usedMostStepOf`). */
        steps: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    ),
    results: Schema.Array(ReportResult),
    summary: Schema.Struct({
      selected: NonNegativeInt,
      passed: NonNegativeInt,
      failed: NonNegativeInt,
      flaky: Schema.optionalKey(NonNegativeInt),
    }),
  }),
});
type ReportDocument = typeof ReportDocument.Type;
/** The one reason a suite ends incomplete (`TEST_RUN_INCOMPLETE_REASONS`). */
const TIME_BUDGET = "time-budget";
/** Exported for tests (the board adapter's report, scripts/board-e2e). */
export const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ReportDocument));

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const MAGIC_BYTES = 12;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF = Buffer.from("RIFF", "latin1");
const WEBP = Buffer.from("WEBP", "latin1");
const WEBP_TAG_AT = 8;

/** The first bytes of a file. */
const headOf = async (path: string): Promise<Buffer> => {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(MAGIC_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAGIC_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

/** `.png`, `.jpg` or `.webp` by magic bytes; null for anything else. */
const imageExtension = (head: Buffer): string | null => {
  if (head.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return ".png";
  if (head.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) return ".jpg";
  if (head.subarray(0, RIFF.length).equals(RIFF) && head.subarray(WEBP_TAG_AT, WEBP_TAG_AT + WEBP.length).equals(WEBP)) {
    return ".webp";
  }
  return null;
};

/** Whether `path` is `dir` or inside it (both already resolved). */
const inside = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/**
 * A failure screenshot e2e reported, copied into the kept report dir; null unless the path, once
 * resolved (symlinks included), is a regular image file inside `<output>/results` (review I4b: the
 * report is written by code the agent wrote, so `../..` and links are refused; review N4: the
 * results folder must be the output dir's own, and the type comes from the file's magic bytes).
 */
const keepScreenshot = async (outputDir: string, reported: string, keepDir: string, stem: number | string): Promise<string | null> => {
  try {
    // Review N4: `results` itself must be the output dir's own folder (not a link elsewhere).
    const output = await realpath(outputDir);
    const results = await realpath(join(outputDir, RESULTS_DIR));
    if (results !== join(output, RESULTS_DIR)) return null;
    const candidate = resolve(results, reported);
    if (!inside(results, candidate)) return null;
    const stats = await lstat(candidate);
    if (!stats.isFile()) return null;
    if ((await realpath(candidate)) !== candidate) return null;
    // The file's own bytes say what it is (PNG, JPEG or WebP), never its name.
    const extension = imageExtension(await headOf(candidate));
    if (extension === null) return null;
    const target = join(keepDir, SCREENSHOTS_DIR, `${stem}${extension}`);
    await copyFile(candidate, target);
    return target;
  } catch {
    return null;
  }
};

/**
 * 2026-12-14 (precheck screenshots): every screenshot the report lists (`doc.screenshots`, passing
 * tests included), copied into `<keepDir>/screenshots/all/` with `keepScreenshot`'s checks (inside
 * `<output>/results`, no links, an image by its magic bytes), at most `max`. An entry that is not
 * `{ name, path }` or fails a check is left out; the ones past the cap (here or the adapter's own
 * `screenshotsOmitted`) are counted.
 */
export const keepAllScreenshots = async (
  doc: ReportDocument,
  outputDir: string,
  keepDir: string,
  max: number = PRECHECK_SCREENSHOTS_KEPT_MAX,
): Promise<KeptScreenshots> => {
  const listed = (doc.screenshots ?? []).flatMap((raw) => {
    if (typeof raw !== "object" || raw === null) return [];
    const s = raw as Record<string, unknown>;
    return typeof s.name === "string" && typeof s.path === "string" ? [{ name: s.name, path: s.path }] : [];
  });
  const adapterOmitted =
    typeof doc.screenshotsOmitted === "number" && Number.isInteger(doc.screenshotsOmitted) && doc.screenshotsOmitted > 0
      ? doc.screenshotsOmitted
      : 0;
  const screenshots: KeptScreenshot[] = [];
  // A folder that cannot be made keeps none (each copy then fails its check): never the run's error.
  if (listed.length > 0) await mkdir(join(keepDir, SCREENSHOTS_DIR, ALL_SCREENSHOTS_DIR), { recursive: true, mode: 0o700 }).catch(() => undefined);
  for (const [index, shot] of listed.slice(0, max).entries()) {
    const kept = await keepScreenshot(outputDir, shot.path, keepDir, join(ALL_SCREENSHOTS_DIR, String(index)));
    if (kept !== null) screenshots.push({ name: clip(shot.name, NAME_MAX), path: kept });
  }
  const omitted = Math.max(0, listed.length - max) + adapterOmitted;
  return { screenshots, ...(omitted > 0 ? { screenshotsOmitted: omitted } : {}) };
};

/** A result's statuses that mean the test did not run (never a pass). */
const SKIPPED_STATUSES: ReadonlySet<string> = new Set(["skipped", "pending", "todo"]);
const SKIP_REASON_FALLBACK = "skipped (no reason given)";

/**
 * The tests a suite run skipped, with the reason (a `skip`/`fixme` annotation's description, else
 * the attempt's message), at most `TEST_SKIPS_KEPT_MAX`, and how many more were skipped.
 */
export const reportSkips = (doc: ReportDocument): { readonly skipped: ReadonlyArray<TestSkip>; readonly omitted: number } => {
  const results = doc.run.results.filter((r) => r.selected !== false && SKIPPED_STATUSES.has(r.status));
  const skipped = results.slice(0, TEST_SKIPS_KEPT_MAX).map((result) => {
    const note = result.annotations?.find((a) => (a.type === "skip" || a.type === "fixme") && a.description !== undefined)?.description;
    return {
      name: clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX),
      reason: clip(note ?? result.attempts?.at(-1)?.error?.message ?? SKIP_REASON_FALLBACK, MESSAGE_MAX),
    };
  });
  return { skipped, omitted: results.length - skipped.length };
};

/** A result's status as the Tests tab lists it; null for one it does not know (not listed). */
const resultStatus = (status: string): TestResultStatus | null =>
  status === "passed" || status === "flaky"
    ? status
    : FAILED_STATUSES.has(status)
      ? "failed"
      : SKIPPED_STATUSES.has(status)
        ? "skipped"
        : null;

/**
 * Every test of the run for the card's Tests tab (specs per file), in the suite's order: its file,
 * its title, its outcome and its time when the suite said, at most `TEST_RESULTS_KEPT_MAX`, and how
 * many more. Names are clipped like the failures' (so a failure's `name` is `file › title`).
 */
export const reportResults = (doc: ReportDocument): { readonly results: ReadonlyArray<TestResult>; readonly omitted: number } => {
  const listed: TestResult[] = [];
  for (const result of doc.run.results) {
    if (result.selected === false) continue;
    const status = resultStatus(result.status);
    if (status === null) continue;
    const took = result.durationMs;
    listed.push({
      file: clip(result.file ?? "", NAME_MAX),
      title: clip(result.titlePath.filter((p) => p !== "").join(NAME_SEPARATOR), NAME_MAX),
      status,
      ...(typeof took === "number" && Number.isFinite(took) && took >= 0 ? { durationMs: Math.round(took) } : {}),
      ...(status === "failed" && result.preExistingOnMain === true ? { preExisting: true } : {}),
    });
  }
  const results = listed.slice(0, TEST_RESULTS_KEPT_MAX);
  return { results, omitted: listed.length - results.length };
};

/** A commit sha as the suite may report it (anything else is not kept). */
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;

/**
 * Owner 2026-12-09 (flaky-test policy): the tests that failed, then passed (status `flaky`: the
 * adapter's retry on the branch, or the runner's own retries: both are flakiness, and the copy
 * says "a retry" for either; see flaky-tests.ts), each with its first attempt's message, at most
 * `TEST_FAILURES_KEPT_MAX`, and how many more.
 */
export const reportFlaky = (doc: ReportDocument): { readonly flaky: ReadonlyArray<TestFailure>; readonly omitted: number } => {
  const all = reportFlakyAll(doc);
  const flaky = all.slice(0, TEST_FAILURES_KEPT_MAX);
  return { flaky, omitted: all.length - flaky.length };
};

const QUARANTINE_REASON_MAX = 300;
const isQuarantineStatus = (v: unknown): v is QuarantinedTest["status"] =>
  typeof v === "string" && (QUARANTINE_STATUSES as readonly string[]).includes(v);

/**
 * Automatic quarantine (owner 2026-12-13): the run's quarantine list, each with its reason and how it
 * did here, at most `QUARANTINE_KEPT_MAX`. An entry it cannot read is left out (the list is shown,
 * never judged by).
 */
export const reportQuarantine = (doc: ReportDocument): ReadonlyArray<QuarantinedTest> => {
  const out: QuarantinedTest[] = [];
  for (const raw of doc.quarantine ?? []) {
    if (out.length >= QUARANTINE_KEPT_MAX) break;
    if (typeof raw !== "object" || raw === null) continue;
    const q = raw as Record<string, unknown>;
    if (typeof q.name !== "string" || typeof q.reason !== "string" || !isQuarantineStatus(q.status)) continue;
    const runIds = Array.isArray(q.runIds) ? q.runIds.filter((r): r is string => typeof r === "string").slice(0, 10) : [];
    out.push({
      name: clip(q.name, NAME_MAX),
      reason: clip(q.reason, QUARANTINE_REASON_MAX),
      ...(typeof q.since === "string" && q.since !== "" ? { since: clip(q.since, 40) } : {}),
      ...(q.source === "auto" || q.source === "file" ? { source: q.source } : {}),
      ...(runIds.length > 0 ? { runIds } : {}),
      status: q.status,
    });
  }
  return out;
};

/** Every flaky test of the report, uncapped (the flaky ledger records each; the kept report lists `reportFlaky`'s). */
export const reportFlakyAll = (doc: ReportDocument): ReadonlyArray<TestFailure> =>
  doc.run.results
    .filter((r) => r.selected !== false && r.status === "flaky")
    .map((result) => ({
      name: clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX),
      message: clip(result.attempts?.find((a) => a.error?.message !== undefined)?.error?.message ?? "flaky", MESSAGE_MAX),
    }));

/** The adapter's main check (`run.mainCheck`), its names clipped like the report's; null: none, or no sha. */
export const reportMainCheck = (doc: ReportDocument): SuiteMainCheck | null => {
  const m = doc.run.mainCheck;
  if (m === undefined || !COMMIT_SHA.test(m.sha)) return null;
  return { sha: m.sha.toLowerCase(), passed: m.passed.map((n) => clip(n, NAME_MAX)), failed: m.failed.map((n) => clip(n, NAME_MAX)) };
};

/** Every test the run passed (a flaky one included: it passed), by its report name, uncapped. */
export const reportPassedAll = (doc: ReportDocument): ReadonlyArray<string> =>
  doc.run.results
    .filter((r) => r.selected !== false && (r.status === "passed" || r.status === "expected" || r.status === "flaky"))
    .map((result) => clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX));

/**
 * UI 5: the failures the adapter saw at main's head too, each with its last attempt's message (no
 * screenshot), at most `TEST_FAILURES_KEPT_MAX`, and how many more. Listed, never counted.
 */
export const reportPreExisting = (
  doc: ReportDocument,
): { readonly failures: ReadonlyArray<TestFailure>; readonly omitted: number } => {
  const results = doc.run.results.filter(
    (r) => r.selected !== false && FAILED_STATUSES.has(r.status) && r.preExistingOnMain === true,
  );
  const failures = results.slice(0, TEST_FAILURES_KEPT_MAX).map((result) => ({
    name: clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX),
    message: clip(result.attempts?.at(-1)?.error?.message ?? result.status, MESSAGE_MAX),
  }));
  return { failures, omitted: results.length - failures.length };
};

/**
 * Keeps the report: `report.json` (and `report.html`, when the project writes one) and the failure
 * screenshots copied into `reportDir`; every stored path points there. The worktree's copy is
 * deleted afterwards (by the caller). Capped (review M1); `failed` never reads lower than the
 * failing tests listed (review M2).
 */
/**
 * Harness 2026-12-15: how each of a flaky fix card's tests (`spec › title`) did in the report: the
 * results whose spec file and last title are that test's, and how many passed on their first
 * attempt. A test the run never ran reads `runs: 0`.
 */
export const reportRepeated = (
  doc: ReportDocument,
  names: ReadonlyArray<string>,
): ReadonlyArray<{ readonly name: string; readonly runs: number; readonly passed: number }> =>
  [...new Set(names)].map((name) => {
    const parts = name.split(NAME_SEPARATOR);
    const spec = parts[0]?.trim() ?? "";
    const title = parts.at(-1)?.trim() ?? "";
    const mine = doc.run.results.filter(
      (r) => r.selected !== false && (r.file ?? "").split("/").pop() === spec && r.titlePath.at(-1)?.trim() === title,
    );
    const passed = mine.filter((r) => r.status === "passed" && (r.attempts?.length ?? 1) <= 1).length;
    return { name, runs: mine.length, passed };
  });

const keepReport = async (doc: ReportDocument, outputDir: string, reportDir: string, repeatedNames: ReadonlyArray<string> = []): Promise<TestReport> => {
  await mkdir(join(reportDir, SCREENSHOTS_DIR), { recursive: true, mode: 0o700 });
  // The report itself is a regular file of the output dir (not a link).
  if (!(await lstat(join(outputDir, REPORT_FILE))).isFile()) throw new Error("report is not a file");
  await copyFile(join(outputDir, REPORT_FILE), join(reportDir, REPORT_FILE));
  let htmlKept = false;
  try {
    const html = join(outputDir, HTML_REPORT_FILE);
    if ((await lstat(html)).isFile()) {
      await copyFile(html, join(reportDir, HTML_REPORT_FILE));
      htmlKept = true;
    }
  } catch {
    // No HTML report.
  }
  // A failure the adapter saw at the base branch's head too is not this change's (its notes say so).
  const failing = doc.run.results.filter(
    (r) => r.selected !== false && FAILED_STATUSES.has(r.status) && r.preExistingOnMain !== true,
  );
  const failures: TestFailure[] = [];
  for (const [index, result] of failing.slice(0, TEST_FAILURES_KEPT_MAX).entries()) {
    const attempt = result.attempts?.at(-1);
    const shot = attempt?.artifacts?.find((a) => a.kind === "screenshot" && a.path !== undefined)?.path;
    const kept = shot === undefined ? null : await keepScreenshot(outputDir, shot, reportDir, index);
    failures.push({
      name: clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX),
      message: clip(attempt?.error?.message ?? result.status, MESSAGE_MAX),
      ...(kept === null ? {} : { screenshot: kept }),
    });
  }
  const omitted = failing.length - failures.length;
  const preExisting = reportPreExisting(doc);
  const skips = reportSkips(doc);
  const flaky = reportFlaky(doc);
  const quarantine = reportQuarantine(doc);
  const listed = reportResults(doc);
  return {
    ...(quarantine.length > 0 ? { quarantine } : {}),
    passed: doc.run.summary.passed + (doc.run.summary.flaky ?? 0),
    failed: Math.max(doc.run.summary.failed, failing.length),
    durationMs: Math.round(doc.run.durationMs ?? 0),
    ...(doc.run.mainCheckMs === undefined ? {} : { mainCheckMs: Math.round(doc.run.mainCheckMs) }),
    ...(doc.run.outsideChecksMs === undefined ? {} : { outsideChecksMs: Math.round(doc.run.outsideChecksMs) }),
    ...(doc.run.incomplete?.reason === TIME_BUDGET ? { incomplete: TIME_BUDGET } : {}),
    failures,
    ...(omitted > 0 ? { failuresOmitted: omitted } : {}),
    ...(flaky.flaky.length > 0 ? { flaky: flaky.flaky } : {}),
    ...(flaky.omitted > 0 ? { flakyOmitted: flaky.omitted } : {}),
    ...(repeatedNames.length > 0 ? { repeated: reportRepeated(doc, repeatedNames) } : {}),
    ...(preExisting.failures.length > 0 ? { preExisting: preExisting.failures } : {}),
    ...(preExisting.omitted > 0 ? { preExistingOmitted: preExisting.omitted } : {}),
    ...(doc.commit !== undefined && COMMIT_SHA.test(doc.commit) ? { commit: doc.commit.toLowerCase() } : {}),
    ...(skips.skipped.length > 0 ? { skipped: skips.skipped } : {}),
    ...(skips.omitted > 0 ? { skippedOmitted: skips.omitted } : {}),
    ...(listed.results.length > 0 ? { results: listed.results } : {}),
    ...(listed.omitted > 0 ? { resultsOmitted: listed.omitted } : {}),
    reportPath: join(reportDir, htmlKept ? HTML_REPORT_FILE : REPORT_FILE),
  };
};

/**
 * The suite's report: e2e's `report-1` (`report.json`), else the project's own (AFT-591: Playwright's
 * JSON reporter or JUnit XML, `readProjectReport`), written over `report.json` in `report-1`'s shape
 * so the rest (the kept report, the baseline) reads it the same. None: no readable report.
 * AFT-613: a `report.json` that is there but does not decode is `"unreadable"`: never replaced by
 * the project's report (the evidence stays) and never a pass by the exit code alone.
 */
const isE2eReportText = (text: string): boolean => {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return false;
    const schema = (value as { schemaVersion?: unknown }).schemaVersion;
    return typeof schema === "string" && schema.startsWith("report-");
  } catch {
    return false;
  }
};

const readReportOrUnreadable = async (outputDir: string): Promise<Option.Option<ReportDocument> | "unreadable"> => {
  let text: string | null = null;
  try {
    text = await readFile(join(outputDir, REPORT_FILE), "utf8");
  } catch {
    // No report.json: the project's own report, if any.
  }
  if (text !== null) {
    const own = decodeReport(text);
    if (Option.isSome(own)) return own;
    // e2e's own report (it names its schema) that no longer decodes; any other report.json (a
    // project's own reporter writing that name) is read as the project's report below.
    if (isE2eReportText(text)) return "unreadable";
  }
  try {
    const project = await readProjectReport(outputDir, [PLAN_FILE, GO_FILE]);
    if (project === null) return Option.none();
    const text = JSON.stringify(project);
    const doc = decodeReport(text);
    if (Option.isSome(doc)) await writeFile(join(outputDir, REPORT_FILE), text, { mode: 0o600 });
    return doc;
  } catch {
    return Option.none();
  }
};

/** The suite's report (`readReportOrUnreadable`), an unreadable one as none. */
const readReport = async (outputDir: string): Promise<Option.Option<ReportDocument>> => {
  const doc = await readReportOrUnreadable(outputDir);
  return doc === "unreadable" ? Option.none() : doc;
};

/**
 * Harness 2026-12-14: every test a kept run's report (`report.json` in `outputDir`) passed and
 * failed, by its report name, uncapped (the merge check's affected e2e run feeds main's baseline).
 * Null: no readable report.
 */
export const reportResultNames = async (
  outputDir: string,
): Promise<{ readonly passed: ReadonlyArray<string>; readonly failed: ReadonlyArray<string> } | null> => {
  const doc = await readReport(outputDir);
  if (Option.isNone(doc)) return null;
  const failed = doc.value.run.results
    .filter((r) => r.selected !== false && FAILED_STATUSES.has(r.status))
    .map((result) => clip([result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR), NAME_MAX));
  return { passed: reportPassedAll(doc.value), failed };
};


// ---------------------------------------------------------------- run

/**
 * Runs the suite: the owner's app first (when set: refused when its URL already answers, review
 * I2; waited for until it answers while the app child lives), then the e2e command. Interruptible:
 * an interrupted fiber kills every tree and returns once they are gone. The worktree's output dir
 * is deleted in every case once the trees are dead.
 */
export const runSuite = (spec: SuiteSpec): Effect.Effect<SuiteOutcome> =>
  Effect.callback<SuiteOutcome>((resume, abort) => {
    const trees: ProcessTree[] = [];
    let settled = false;
    let finished: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const outputDir = join(spec.cwd, spec.outputRel);
    const cleanUp = () =>
      Promise.all(trees.map((t) => t.kill()))
        .then(() => rm(outputDir, { recursive: true, force: true }))
        .catch(() => undefined);
    const settle = (outcome: SuiteOutcome | Promise<SuiteOutcome>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(planPoll);
      clearInterval(idlePoll);
      void Promise.resolve(outcome)
        .catch((): SuiteOutcome => ({ kind: "error", message: REPORT_UNSAVED_COPY }))
        .then(async (result) => {
          await cleanUp();
          finished();
          resume(Effect.succeed(result));
        });
    };
    /**
     * Harness 2026-12-13: the board stops the runner (its time limit passed, or it is hung): every
     * tree is killed first, so the report it may have written is final, then that report is kept
     * (marked with the stop) or, when there is none, the run errors with the stop. Never a pass or
     * a failure of the card's: the engine treats both as the harness's.
     */
    const stopRun = (stop: SuiteStop, message: string) =>
      settle(
        (async (): Promise<SuiteOutcome> => {
          await Promise.all(trees.map((t) => t.kill())).catch(() => undefined);
          const doc = await readReport(outputDir);
          if (Option.isNone(doc)) {
            const stepDetail = stop === "time-budget" || stop === "hung" ? await readStepDetail(outputDir) : null;
            return { kind: "error", message: stepDetail === null ? message : `${message} ${stepDetail}`, stop };
          }
          const runMs = Math.max(0, Date.now() - startedAt);
          const report = { ...(await keepReport(doc.value, outputDir, spec.reportDir, spec.repeatTests?.tests ?? [])), ...placement, runMs, incomplete: stop };
          return { kind: "incomplete", report, ...(await shotsOf(doc.value)), message, stop, flakyAll: reportFlakyAll(doc.value) };
        })(),
      );
    /** The run's time limit: the spec's, until a planned suite's go replaces it (queue time excluded). */
    const timeOut = (ms: number) => setTimeout(() => stopRun("time-budget", timedOutCopy(ms)), ms);
    /** Harness 2026-12-13: the no-progress watch on the suite runner (`SuiteSpec.idleMs`). */
    const idleMs = spec.idleMs ?? SUITE_IDLE_MS_DEFAULT;
    let suiteTree: ProcessTree | null = null;
    let lastProgressAt = Date.now();
    let progressMark: SuiteProgressMark = { at: lastProgressAt, cpuMs: 0 };
    /** The board put the suite in the whole-suite queue: neither its limit nor its silence counts. */
    let slotWait = false;
    const idlePoll: NodeJS.Timeout = setInterval(() => {
      if (settled || suiteTree === null) return;
      const now = Date.now();
      const cpuMs = suiteTree.cpuUsedMs();
      // Output (and the queue wait) move `lastProgressAt`; CPU use moves the mark in the check.
      if (slotWait || lastProgressAt > progressMark.at) {
        if (slotWait) lastProgressAt = now;
        progressMark = { at: lastProgressAt, cpuMs };
      }
      const check = suiteIdleCheck(progressMark, now, cpuMs, idleMs);
      progressMark = check.mark;
      if (check.hung) stopRun("hung", hungCopy(idleMs));
    }, Math.max(10, Math.min(IDLE_POLL_MS, Math.floor(idleMs / 4))));
    let deadline = Date.now() + spec.timeoutMs;
    let timer = timeOut(spec.timeoutMs);
    /** When the run's own time (the report's `runMs`) starts: now, or at a planned suite's go. */
    let startedAt = Date.now();
    let planPoll: NodeJS.Timeout | undefined;
    /** The slot, workers and queue wait the kept report records (owner 2026-12-08: the Metrics cards). */
    let placement: { slot: SuiteGrant["slot"]; workers?: number; queuedMs: number } = {
      slot: "test",
      ...(spec.workers === undefined ? {} : { workers: spec.workers }),
      queuedMs: 0,
    };
    const planned = spec.sandbox === null && spec.plan !== undefined ? spec.plan : null;
    const planFile = join(outputDir, PLAN_FILE);
    const goFile = join(outputDir, GO_FILE);
    // The board's share hint only for an unsandboxed suite: a sandboxed one gets the minimal env and
    // the project's declared one, nothing else (K-R13 hardening M2; `test-run-sandbox-minimal-env`).
    const shareEnv =
      spec.sandbox === null
        ? {
            ...spec.extraEnv,
            [E2E_DEADLINE_ENV]: String(deadline),
            ...(planned === null ? {} : { [E2E_PLAN_FILE_ENV]: planFile, [E2E_GO_FILE_ENV]: goFile }),
          }
        : undefined;

    /**
     * The plan handshake: once the suite's plan is there, its clock stops; the board's answer (a
     * slot, at once or after a wait) starts a fresh one with the grant's limit, and the go tells the
     * suite its workers and its deadline.
     */
    const watchPlan = (answer: (plan: SuitePlan, queued: () => void) => Promise<SuiteGrant>) => {
      let reading = false;
      planPoll = setInterval(() => {
        if (reading || settled) return;
        reading = true;
        void readPlan(planFile).then((plan) => {
          reading = false;
          if (plan === null || settled) return;
          clearInterval(planPoll);
          const askedAt = Date.now();
          // Harness 2026-12-13: the limit runs on until the board says the suite waits in a queue.
          const queued = () => {
            if (settled) return;
            clearTimeout(timer);
            slotWait = true;
            // Review of 2026-12-13: the wait itself is bounded too, so a go that never comes (a
            // slot never released) still ends the run as a time-budget stop.
            const queueMaxMs = spec.queueMaxMs ?? SUITE_QUEUE_MAX_MS_DEFAULT;
            timer = setTimeout(() => stopRun("time-budget", queueTimedOutCopy(queueMaxMs)), queueMaxMs);
          };
          void answer(plan, queued).then(
            async (grant) => {
              if (settled) return;
              clearTimeout(timer);
              slotWait = false;
              lastProgressAt = Date.now();
              const queuedMs = Date.now() - askedAt;
              placement = { slot: grant.slot, workers: grant.workers, queuedMs };
              // The run's own time (`runMs`) starts at the go too.
              startedAt = Date.now();
              deadline = Date.now() + grant.timeoutMs;
              timer = timeOut(grant.timeoutMs);
              try {
                await writeGo(goFile, { slot: grant.slot, workers: grant.workers, deadlineMs: deadline, queuedMs });
              } catch {
                settle({ kind: "error", message: COMMAND_FAILED_COPY });
              }
            },
            () => settle({ kind: "error", message: COMMAND_FAILED_COPY }),
          );
        });
      }, PLAN_POLL_MS);
    };
    const asked = suiteInstructions(spec.testInstructions ?? [], spec.repeatTests);
    const quarantineAuto = spec.extraEnv?.[E2E_QUARANTINE_AUTO_ENV];
    const appEnv: Record<string, string> = {
      // AFT-610: the project's vars and secrets, sandboxed or not; every board key below wins.
      ...spec.projectEnv,
      ...shareEnv,
      // AFT-599: this run's own id (the app and the suite share it), sandboxed or not: concurrent
      // runs of one project (a pre-review run, Test, the merge check) keep their state apart.
      [AFTERMATH_RUN_ID_ENV]: newRunId(),
      ...(spec.app === null ? {} : { APP_URL: spec.app.url }),
      ...(asked === null ? {} : { [E2E_TEST_INSTRUCTIONS_ENV]: JSON.stringify(asked) }),
      // The board's quarantine list (data, like the instructions): a sandboxed suite gets it too.
      ...(quarantineAuto === undefined ? {} : { [E2E_QUARANTINE_AUTO_ENV]: quarantineAuto }),
      ...(spec.keepScreenshots === undefined ? {} : { [E2E_KEEP_SCREENSHOTS_ENV]: spec.keepScreenshots }),
      // AFT-591: Playwright's JSON and JUnit reporters (when the project's config names them) write
      // into the output folder, where the board reads them.
      ...projectReportEnv(outputDir),
    };
    /** Every screenshot the report lists, kept beside it, when the spec asked (a pre-review run). */
    const shotsOf = async (doc: ReportDocument): Promise<{ readonly shots?: KeptScreenshots }> =>
      spec.keepScreenshots === undefined ? {} : { shots: await keepAllScreenshots(doc, outputDir, spec.reportDir) };
    // A sandboxed suite gets the minimal env and the project's declared one (K-R13 hardening M2).
    const env =
      spec.sandbox === null ? childEnv(appEnv) : sandboxedChildEnv(spec.cwd, { ...suiteTempEnv(spec.sandbox.policy), ...appEnv });
    const sandbox = spec.sandbox === null ? undefined : suiteSandboxFor(spec.sandbox.policy);
    const spawnOpts = { cwd: spec.cwd, env, ...(sandbox === undefined ? {} : { sandbox }) };
    let appExited = false;

    /** The outcome of a suite that exited with `code`, read (and kept) while the trees still stand. */
    const judge = async (code: number | null, tail: string): Promise<SuiteOutcome> => {
      if (code === EXIT_NOT_FOUND) return { kind: "error", message: COMMAND_MISSING_COPY };
      // The owner's app died under the suite: whatever it reported, it did not test this app.
      if (spec.app !== null && appExited) return { kind: "error", message: APP_STOPPED_COPY };
      const read = await readReportOrUnreadable(outputDir);
      // AFT-613: a report the board can no longer decode is surfaced, never judged by the exit code.
      if (read === "unreadable") return { kind: "error", message: REPORT_UNREADABLE_COPY, tail };
      const doc = read;
      const runMs = Math.max(0, Date.now() - startedAt);
      // Stopped near its time limit (the adapter exits 2 so an older board shows a harness-side
      // error): kept, and never the card's failure, whatever the tests that ran said.
      if (Option.isSome(doc) && doc.value.run.incomplete?.reason === TIME_BUDGET && code !== null && code <= EXIT_ERROR) {
        const report = { ...(await keepReport(doc.value, outputDir, spec.reportDir, spec.repeatTests?.tests ?? [])), ...placement, runMs };
        return {
          kind: "incomplete",
          report,
          ...(await shotsOf(doc.value)),
          message: incompleteTimeBudgetCopy(doc.value.run.incomplete.notRun ?? null, usedMostStepOf(doc.value.run.incomplete.steps)),
          flakyAll: reportFlakyAll(doc.value),
        };
      }
      if (Option.isSome(doc) && (code === EXIT_PASSED || code === EXIT_TESTS_FAILED)) {
        const failing = code === EXIT_TESTS_FAILED || doc.value.run.summary.failed > 0;
        // A run whose every selected test is quarantined (a "Flaky: …" fix card's own run, say) ran
        // tests all the same: reported apart, never counted, but not "no tests" (review 2026-12-13).
        const quarantinedRan = reportQuarantine(doc.value).some((q) => q.status !== "not-run");
        if (!failing && doc.value.run.summary.selected === 0 && !quarantinedRan) return { kind: "error", message: NO_TESTS_COPY };
        const report = { ...(await keepReport(doc.value, outputDir, spec.reportDir, spec.repeatTests?.tests ?? [])), ...placement, runMs };
        const flakyAll = reportFlakyAll(doc.value);
        const passedAll = reportPassedAll(doc.value);
        const mainCheck = reportMainCheck(doc.value);
        const shots = await shotsOf(doc.value);
        const checkedOnMain = mainCheck === null ? {} : { mainCheck };
        if (failing || report.failed > 0) return { kind: "failed", report, ...shots, flakyAll, passedAll, ...checkedOnMain };
        return { kind: "passed", report, ...shots, flakyAll, passedAll, ...checkedOnMain };
      }
      // AFT-591: a suite that exited 0 with no report the board reads (a project whose runner writes
      // none, Playwright's list and HTML reporters, say) passed by its runner's own word.
      if (Option.isNone(doc) && code === EXIT_PASSED) {
        const report: TestReport = { passed: runnerPassedCount(tail) ?? 0, failed: 0, durationMs: runMs, failures: [], ...placement, runMs };
        return { kind: "passed", report };
      }
      // The runner's own error, never a line the app under test logged.
      return { kind: "error", message: exitedCopy(code, runnerErrorLine(tail)), tail };
    };

    const startSuite = () => {
      if (settled) return;
      // Follow-ups G: a plan or go left by an earlier run whose clean-up never ran (a board crash,
      // a force quit) is neither this suite's plan nor its answer: the board would read the old
      // plan and the suite the old go, and a whole-suite run would start without its slot.
      if (planned !== null) {
        rmSync(planFile, { force: true });
        rmSync(goFile, { force: true });
      }
      const child = spawnGroup(spec.command, ["--output", spec.outputRel], spawnOpts);
      suiteTree = new ProcessTree(child, spec.cwd);
      trees.push(suiteTree);
      lastProgressAt = Date.now();
      if (planned !== null) watchPlan(planned);
      const tail = tailOf(child);
      // Any output is progress (`idlePoll`).
      const progressed = () => {
        lastProgressAt = Date.now();
      };
      child.stdout?.on("data", progressed);
      child.stderr?.on("data", progressed);
      child.on("error", () => settle({ kind: "error", message: COMMAND_FAILED_COPY }));
      child.on("close", (code) => {
        if (!settled) settle(judge(code, tail()));
      });
      // Harness 2026-12-14: the runner's own exit ends the run even when a process it left behind
      // still holds its output (no `close`); the leftover's tree is killed in the clean-up.
      child.on("exit", (code) => {
        setTimeout(() => {
          if (!settled) settle(judge(code, tail()));
        }, SUITE_EXIT_DRAIN_MS).unref();
      });
    };

    /**
     * Ruling K-R13: before a sandboxed run, `e2e doctor --json` (inside the same sandbox: it loads
     * the project's config, which is agent-written code) names the browsers of its web targets.
     * Any but WebKit ends the run with the copy; a doctor that says nothing readable ends it too.
     */
    const checkBrowsers = (next: () => void) => {
      if (spec.sandbox === null) return next();
      const doctor = spawnGroup(spec.sandbox.doctorCommand, [], spawnOpts);
      const doctorTree = new ProcessTree(doctor, spec.cwd);
      trees.push(doctorTree);
      let out = "";
      doctor.stdout?.on("data", (chunk: Buffer) => {
        if (out.length < DOCTOR_OUTPUT_MAX_BYTES) out += chunk.toString("utf8");
      });
      doctor.stderr?.resume();
      const timer = setTimeout(() => settle({ kind: "error", message: DOCTOR_FAILED_COPY }), DOCTOR_TIMEOUT_MS);
      doctor.on("error", () => {
        clearTimeout(timer);
        void doctorTree.kill();
        settle({ kind: "error", message: DOCTOR_FAILED_COPY });
      });
      doctor.on("close", () => {
        clearTimeout(timer);
        // Stop doctor's 1 Hz `ps` poller immediately once `e2e doctor` finishes instead of leaking it for the entire suite.
        void doctorTree.kill();
        if (settled) return;
        // Security review M3 / AFT-597: no browser named fails closed unless every target is
        // engine-less (`sandboxedDoctorVerdict`).
        const verdict = sandboxedDoctorVerdict(out, sandboxBrowsersFor(process.platform));
        if (verdict === "doctor-failed") return settle({ kind: "error", message: DOCTOR_FAILED_COPY });
        if (verdict === "browser") {
          return settle({
            kind: "error",
            message: process.platform === "linux" ? SANDBOXED_TESTS_NEED_CHROMIUM_OR_WEBKIT_COPY : SANDBOXED_TESTS_NEED_WEBKIT_COPY,
          });
        }
        next();
      });
    };

    const startApp = () => {
      if (spec.app === null) return startSuite();
      const app = spec.app;
      void (async () => {
        // Review I2: a URL that answers before our app starts is someone else's server; testing it
        // would judge the wrong code.
        if (await answers(app.url)) return settle({ kind: "error", message: APP_URL_BUSY_COPY });
        if (settled) return;
        const appChild = spawnGroup(app.command, [], spawnOpts);
        trees.push(new ProcessTree(appChild, spec.cwd));
        appChild.stdout?.resume();
        appChild.stderr?.resume();
        appChild.on("error", () => settle({ kind: "error", message: APP_FAILED_COPY }));
        appChild.on("close", () => {
          appExited = true;
        });
        while (!settled && Date.now() < deadline) {
          if (appExited) return settle({ kind: "error", message: APP_FAILED_COPY });
          if (await answers(app.url)) {
            // Answering, but from our app only while our app still runs.
            if (appExited) return settle({ kind: "error", message: APP_FAILED_COPY });
            return startSuite();
          }
          await sleep(APP_POLL_MS);
        }
      })();
    };
    checkBrowsers(startApp);

    // An interrupted run (a move out of Test, Stop, the app quitting): every tree is killed, and
    // the fiber ends only once they are gone.
    const onAbort = () => {
      clearTimeout(timer);
      clearInterval(planPoll);
      clearInterval(idlePoll);
      if (!settled) {
        settled = true;
        void cleanUp().then(finished);
      }
    };
    abort.addEventListener("abort", onAbort, { once: true });
    return Effect.promise(() => done).pipe(Effect.andThen(log("test suite stopped")));
  }).pipe(Effect.tap((outcome) => log(`test suite ${outcome.kind}`)));

/** Deletes the kept reports of these runs (a deleted card's). Best effort. */
export const deleteKeptReports = (reportsRoot: string, runIds: ReadonlyArray<string>) =>
  Effect.promise(() =>
    Promise.all(runIds.map((id) => rm(join(reportsRoot, id), { recursive: true, force: true }).catch(() => undefined))).then(
      () => undefined,
    ),
  );
