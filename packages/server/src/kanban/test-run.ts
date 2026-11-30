import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { E2E_TELEMETRY_ENV, type TestFailure, type TestReport } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";

/*
 * The suite runner: Aftermath, not the agent, runs the project's e2e suite in the card's worktree
 * and judges it by the CLI's exit code and its machine-readable report (`<output>/report.json`).
 *
 * Process ownership (Review Focus 1 and 2): the suite (and the app Aftermath starts, when the
 * project's settings name one) runs in its own process group. e2e starts its own `app.command` in
 * ANOTHER group, so the group alone is not the whole tree: every descendant (pid and group) is
 * recorded while the suite runs (`ps`, every `SCAN_MS`), so a dev server whose parent died (and was
 * re-parented to launchd) is still known. On a timeout, a cancel (an interrupted fiber: a move out
 * of Test, Stop, the app quitting) and after a normal exit, every recorded group is sent SIGTERM
 * (e2e's own cleanup then stops its app servers), and after `KILL_GRACE_MS` SIGKILL; the runner
 * returns only once every one of them is gone. A pid is signalled only while it still belongs to
 * the group it was recorded with (no signal to a reused pid).
 *
 * Every child gets `E2E_TELEMETRY_DISABLED=1` and none of the server's `AFTERMATH_*` variables.
 * Logs carry exit codes and outcome tags only: never a path, a command or test output.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const SHELL = "/bin/sh";
const PS = "/bin/ps";
/** How often the suite's process tree is recorded. */
const SCAN_MS = 1_000;
/** SIGTERM first (e2e interrupts, stops its app servers, writes its report), SIGKILL after this. */
export const KILL_GRACE_MS = 5_000;
/** After SIGKILL, how long the runner waits for the kernel to reap. */
const KILL_WAIT_MS = 5_000;
const POLL_MS = 100;
/** The tail of the suite's output kept for an error line. */
const OUTPUT_TAIL_BYTES = 16 * 1024;
const MESSAGE_MAX = 2_000;
const ERROR_LINE_MAX = 300;
/** The shell's "command not found". */
const EXIT_NOT_FOUND = 127;
/** e2e's exit codes (`e2e run --help`): 0 pass, 1 a test failed. */
const EXIT_PASSED = 0;
const EXIT_TESTS_FAILED = 1;
const APP_POLL_MS = 250;
const REPORT_FILE = "report.json";
const HTML_REPORT_FILE = "report.html";
const RESULTS_DIR = "results";
const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "timed-out"]);
const SERVER_ENV_PREFIX = "AFTERMATH_";
const NAME_SEPARATOR = " › ";

export interface SuiteSpec {
  /** The card's worktree: the suite's cwd and e2e's project root. */
  readonly cwd: string;
  /** A shell command line; `--output <outputRel>` is appended as two arguments. */
  readonly command: string;
  /** Relative to `cwd` (e2e refuses an output outside the project root). */
  readonly outputRel: string;
  readonly timeoutMs: number;
  /** The owner's "App start command" and "App URL", when the e2e config does not start the app. */
  readonly app: { readonly command: string; readonly url: string } | null;
}

export type SuiteOutcome =
  | { readonly kind: "passed"; readonly report: TestReport }
  | { readonly kind: "failed"; readonly report: TestReport }
  | { readonly kind: "error"; readonly message: string };

/** The env of every child: the server's (its login PATH merged), no `AFTERMATH_*`, telemetry off. */
export const childEnv = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith(SERVER_ENV_PREFIX)) continue;
    env[key] = value;
  }
  return { ...env, ...extra, ...E2E_TELEMETRY_ENV };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `pid → pgid` of every process, or an empty map when `ps` fails. */
const processTable = (): Promise<Map<number, { readonly ppid: number; readonly pgid: number }>> =>
  new Promise((resolve) => {
    execFile(PS, ["-axo", "pid=,ppid=,pgid="], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      const table = new Map<number, { readonly ppid: number; readonly pgid: number }>();
      if (error === null) {
        for (const line of stdout.split("\n")) {
          const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
          if (pid !== undefined && ppid !== undefined && pgid !== undefined && Number.isInteger(pid) && pid > 0) {
            table.set(pid, { ppid, pgid });
          }
        }
      }
      resolve(table);
    });
  });

const signal = (target: number, sig: NodeJS.Signals) => {
  try {
    process.kill(target, sig);
  } catch {
    // Gone already.
  }
};

/**
 * A process group Aftermath started and every descendant recorded while it ran (pid → pgid). The
 * server's own group and launchd's are never recorded.
 */
class ProcessTree {
  private readonly seen = new Map<number, number>();
  private scanning: Promise<void> | null = null;
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly child: ChildProcess) {
    if (child.pid !== undefined) this.seen.set(child.pid, child.pid);
    this.timer = setInterval(() => void this.scan(), SCAN_MS);
  }

  /** Records every live descendant of the root and of every process seen before (orphans too). */
  scan(): Promise<void> {
    this.scanning ??= processTable()
      .then((table) => {
        const own = process.pid;
        const ownGroup = table.get(own)?.pgid;
        const roots = new Set(this.seen.keys());
        let grew = true;
        while (grew) {
          grew = false;
          for (const [pid, row] of table) {
            if (roots.has(pid) || !roots.has(row.ppid)) continue;
            roots.add(pid);
            grew = true;
          }
        }
        for (const pid of roots) {
          const row = table.get(pid);
          if (row === undefined || pid === own || row.pgid === ownGroup || row.pgid <= 1) continue;
          if (!this.seen.has(pid)) this.seen.set(pid, row.pgid);
        }
      })
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  /** The recorded pids still alive in the group they were recorded with. */
  private async living(): Promise<Array<readonly [number, number]>> {
    const table = await processTable();
    return [...this.seen].filter(([pid, pgid]) => table.get(pid)?.pgid === pgid);
  }

  private async signalAll(sig: NodeJS.Signals): Promise<number> {
    const live = await this.living();
    const groups = new Set(live.map(([, pgid]) => pgid));
    for (const pgid of groups) signal(-pgid, sig);
    for (const [pid] of live) signal(pid, sig);
    return live.length;
  }

  private async waitGone(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      if ((await this.living()).length === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(POLL_MS);
    }
  }

  /** SIGTERM every recorded group, SIGKILL after the grace; resolves once all are gone. */
  async kill(): Promise<void> {
    clearInterval(this.timer);
    await this.scan();
    if ((await this.signalAll("SIGTERM")) === 0) return;
    if (await this.waitGone(KILL_GRACE_MS)) return;
    await this.scan();
    await this.signalAll("SIGKILL");
    await this.waitGone(KILL_WAIT_MS);
  }

  /** Stops the periodic scan (the tree is being killed or is gone). */
  stop(): void {
    clearInterval(this.timer);
  }
}

/** Starts `command` in `cwd` under `/bin/sh`, in its own process group. */
const startGroup = (command: string, cwd: string, env: Record<string, string>, args: ReadonlyArray<string>) =>
  spawn(SHELL, ["-c", `${command} "$@"`, "sh", ...args], {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

/** Keeps the last `OUTPUT_TAIL_BYTES` of a child's stdout and stderr. */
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
    await fetch(url, { signal: AbortSignal.timeout(APP_POLL_MS * 4), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
};

const durationCopy = (ms: number) =>
  ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.max(1, Math.round(ms / 1_000))} s`;
export const timedOutCopy = (ms: number) => `The test run timed out after ${durationCopy(ms)}.`;
export const APP_FAILED_COPY = "The app did not start.";
export const COMMAND_MISSING_COPY = "The e2e command was not found.";
export const COMMAND_FAILED_COPY = "The e2e command could not start.";
export const NO_TESTS_COPY = "The suite selected no tests.";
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
  attempts: Schema.optionalKey(Schema.Array(ReportAttempt)),
});
const ReportDocument = Schema.Struct({
  schemaVersion: Schema.String,
  run: Schema.Struct({
    durationMs: Schema.optionalKey(Schema.Number),
    results: Schema.Array(ReportResult),
    summary: Schema.Struct({
      selected: Schema.Number,
      passed: Schema.Number,
      failed: Schema.Number,
      flaky: Schema.optionalKey(Schema.Number),
    }),
  }),
});
type ReportDocument = typeof ReportDocument.Type;
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ReportDocument));

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The report Aftermath keeps: counts, the failing tests (name, error, screenshot), the report's path. */
const toTestReport = async (doc: ReportDocument, outputDir: string): Promise<TestReport> => {
  const failures: TestFailure[] = [];
  for (const result of doc.run.results) {
    if (result.selected === false || !FAILED_STATUSES.has(result.status)) continue;
    const attempt = result.attempts?.at(-1);
    const shot = attempt?.artifacts?.find((a) => a.kind === "screenshot" && a.path !== undefined)?.path;
    failures.push({
      name: [result.file, ...result.titlePath].filter((p): p is string => p !== undefined && p !== "").join(NAME_SEPARATOR),
      message: clip(attempt?.error?.message ?? result.status, MESSAGE_MAX),
      ...(shot === undefined ? {} : { screenshot: join(outputDir, RESULTS_DIR, shot) }),
    });
  }
  const html = join(outputDir, HTML_REPORT_FILE);
  return {
    passed: doc.run.summary.passed + (doc.run.summary.flaky ?? 0),
    failed: doc.run.summary.failed,
    durationMs: Math.max(0, Math.round(doc.run.durationMs ?? 0)),
    failures,
    reportPath: (await exists(html)) ? html : join(outputDir, REPORT_FILE),
  };
};

const readReport = async (outputDir: string): Promise<Option.Option<ReportDocument>> => {
  try {
    return decodeReport(await readFile(join(outputDir, REPORT_FILE), "utf8"));
  } catch {
    return Option.none();
  }
};

/** The first line of the suite's output that names an e2e error code (`CODE: message`, `ERROR …`). */
const errorLine = (tail: string): string | null => {
  for (const raw of tail.split("\n")) {
    const line = raw.trim();
    if (/^(ERROR\b|[A-Z][A-Z_]{3,}:)/.test(line) || /\bERROR\b/.test(line)) return clip(line, ERROR_LINE_MAX);
  }
  return null;
};

// ---------------------------------------------------------------- run

/**
 * Runs the suite: the owner's app first (when set; waited for until its URL answers), then the
 * e2e command. Interruptible: an interrupted fiber kills every tree and returns once they are gone.
 */
export const runSuite = (spec: SuiteSpec): Effect.Effect<SuiteOutcome> =>
  Effect.callback<SuiteOutcome>((resume, abort) => {
    const trees: ProcessTree[] = [];
    let settled = false;
    let finished: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const killAll = () => Promise.all(trees.map((t) => t.kill())).then(() => undefined);
    const settle = (outcome: SuiteOutcome) => {
      if (settled) return;
      settled = true;
      void killAll().then(() => {
        finished();
        resume(Effect.succeed(outcome));
      });
    };
    const deadline = Date.now() + spec.timeoutMs;
    const timer = setTimeout(() => settle({ kind: "error", message: timedOutCopy(spec.timeoutMs) }), spec.timeoutMs);
    const outputDir = join(spec.cwd, spec.outputRel);
    const env = childEnv(spec.app === null ? {} : { APP_URL: spec.app.url });

    const startSuite = () => {
      if (settled) return;
      const child = startGroup(spec.command, spec.cwd, env, ["--output", spec.outputRel]);
      trees.push(new ProcessTree(child));
      const tail = tailOf(child);
      child.on("error", () => settle({ kind: "error", message: COMMAND_FAILED_COPY }));
      child.on("close", (code) => {
        clearTimeout(timer);
        if (settled) return;
        void (async (): Promise<SuiteOutcome> => {
          if (code === EXIT_NOT_FOUND) return { kind: "error", message: COMMAND_MISSING_COPY };
          const doc = await readReport(outputDir);
          if (Option.isSome(doc) && (code === EXIT_PASSED || code === EXIT_TESTS_FAILED)) {
            const report = await toTestReport(doc.value, outputDir);
            if (code === EXIT_TESTS_FAILED || report.failed > 0) return { kind: "failed", report };
            if (doc.value.run.summary.selected === 0) return { kind: "error", message: NO_TESTS_COPY };
            return { kind: "passed", report };
          }
          return { kind: "error", message: exitedCopy(code, errorLine(tail())) };
        })().then(settle, () => settle({ kind: "error", message: exitedCopy(code, null) }));
      });
    };

    if (spec.app === null) {
      startSuite();
    } else {
      const app = spec.app;
      const appChild = startGroup(app.command, spec.cwd, env, []);
      trees.push(new ProcessTree(appChild));
      appChild.stdout?.resume();
      appChild.stderr?.resume();
      let appExited = false;
      appChild.on("error", () => settle({ kind: "error", message: APP_FAILED_COPY }));
      appChild.on("close", () => {
        appExited = true;
      });
      void (async () => {
        while (!settled && Date.now() < deadline) {
          if (await answers(app.url)) return startSuite();
          if (appExited) return settle({ kind: "error", message: APP_FAILED_COPY });
          await sleep(APP_POLL_MS);
        }
      })();
    }

    // An interrupted run (a move out of Test, Stop, the app quitting): every tree is killed, and
    // the fiber ends only once they are gone.
    const onAbort = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        void killAll().then(finished);
      }
    };
    abort.addEventListener("abort", onAbort, { once: true });
    return Effect.promise(() => done).pipe(
      Effect.andThen(log(`test suite stopped`)),
    );
  }).pipe(Effect.tap((outcome) => log(`test suite ${outcome.kind}`)));
