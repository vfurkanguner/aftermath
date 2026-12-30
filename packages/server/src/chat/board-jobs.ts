import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { BackgroundJob, EndedJob, TurnToolResult, TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Jobs from "../db/background-jobs.js";
import { AFTERMATH_DIR } from "../workdir.js";
import { sandboxedArgv, type SuiteSandbox } from "../sandbox/suite-sandbox.js";
import { openPidRecord, type PidRecordStore } from "../terminal/pid-record.js";
import { type BackgroundJobs, endedJob, formatDuration, jobWords, readLogTail, shortCommand } from "./background-jobs.js";

/*
 * AFT-571: `board_run_job`. A long job (a build, a suite, a release) the server runs itself, not
 * as a child of the agent's CLI: its own process group (detached), its output in a log file under
 * the chat's folder (`.aftermath/jobs/<id>.log`, where the agent may read it, sandboxed or not),
 * its pid in a record the next boot sweeps (`job-pids`, as the agent and terminal records). Its
 * env is the turn's agent env (C0 trust §2), never the server's. Ending the agent's session (a turn's end, the chat's idle close, a card run's sweep)
 * never ends it. A sandboxed thread's job runs in the thread's sandbox. When it ends, its result
 * (exit code, how long, its log's tail) is written in its thread, and the thread's next turn is
 * told. The chat lists it while it runs and can stop it (its whole process group).
 */

export const RUN_JOB_TOOL_NAME = "board_run_job";
/** AFT-571: the message of the short turn that reports a finished job (before its result line). */
export const JOB_REPORT_PREFIX =
  "[Aftermath] A board_run_job job of this chat ended while no turn was running. Report its result to the owner in a few lines " +
  "(and what to do next if it failed); do not rerun it unless the owner asked for that.";
/** AFT-571: what every turn's system prompt says about long work. */
export const RUN_JOB_GUIDANCE =
  "Long-running work: for builds, test suites and anything else that may take more than a few minutes, use the " +
  `${RUN_JOB_TOOL_NAME} tool (mcp__aftermath-jobs__${RUN_JOB_TOOL_NAME}) rather than a background Bash command. ` +
  "A background Bash command or subagent dies when this session ends (the chat is closed or goes idle, the card's run " +
  "ends or is stopped, the app quits); a board_run_job job does not, and its result is posted to this chat when it ends.";
/** The in-process tool server the agent sees it under (`mcp__aftermath-jobs__board_run_job`). */
export const JOBS_SERVER_NAME = "aftermath-jobs";
export const JOB_PIDS_FILE = "job-pids";
export const JOBS_DIR = "jobs";
/** A stopped job's process group gets SIGTERM, then SIGKILL after this long. */
export const JOB_KILL_GRACE_MS = 3_000;
const SHELL = "/bin/sh";

export interface BoardJobsDeps {
  readonly dataDir: string;
  readonly jobs: BackgroundJobs;
  readonly withDb: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.Effect<A, E>;
  /** A line in the thread's chat (and its card's activity). */
  readonly chatLine: (threadId: string, text: string, job?: EndedJob) => Effect.Effect<void>;
  /** The job ended (not stopped): the server may start a short turn to report it. */
  readonly ended?: (threadId: string, text: string) => Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly now?: () => number;
  /** AFT-602: whether a pid still exists (tests stub it); default `process.kill(pid, 0)`. */
  readonly alive?: (pid: number) => boolean;
  /** AFT-602: how often running jobs are checked for a process that vanished; default `JOB_LIVENESS_MS`. */
  readonly livenessMs?: number;
}

/** AFT-602: running jobs are checked this often for a process that is gone with no exit seen. */
export const JOB_LIVENESS_MS = 60_000;
/** Running jobs' output is read this often for how far they are. */
export const JOB_PROGRESS_MS = 3_000;
/** AFT-602: the ids of the jobs the last server stopped as it closed (written as it quits, read at boot). */
export const JOBS_CLOSED_FILE = "jobs-closed";

/** AFT-602: why a job died, in words (the job's `reason`, after "died: "). */
export const DIED_REASONS = {
  appQuit: "the app quit or restarted while it ran, and its jobs end with it",
  sweptAtBoot: "it was still running when the app started again, which can no longer follow it, so it was stopped",
  vanishedWhileAway:
    "its process was gone when the app started again: the app stopped without closing (a crash or a force quit), or the Mac restarted",
  vanished: "its process vanished without an exit status (killed from outside the app, or lost across a sleep)",
  spawnError: "it could not be started",
} as const;

/** Why a job that ended on `signal` (no exit code) died. */
export const signalReason = (signal: string | null): string =>
  signal === "SIGKILL"
    ? "it was killed (SIGKILL: out of memory, or killed from outside the app)"
    : signal === "SIGTERM" || signal === "SIGHUP" || signal === "SIGINT"
      ? `it was terminated (${signal}) from outside the app`
      : `it ended on ${signal ?? "a signal"}`;

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, but is not ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readClosed = (dataDir: string): ReadonlySet<string> => {
  const file = join(dataDir, JOBS_CLOSED_FILE);
  try {
    const ids = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  } finally {
    rmSync(file, { force: true });
  }
};

export interface BoardJobs {
  /** Opens the pid record (sweeping a previous server's leftovers) and cuts board jobs it left. */
  readonly open: Effect.Effect<void>;
  readonly start: (p: {
    readonly threadId: string;
    readonly command: string;
    /** What the job is and what it is for, in the agent's few words. */
    readonly title?: string | undefined;
    readonly note?: string | undefined;
    readonly cwd: string;
    readonly sandbox?: SuiteSandbox | undefined;
    /**
     * The job's whole env, built as the turn's agent env is (C0 trust §2: an allowlist for a
     * sandboxed card or non-owner turn, the denylist for an owner chat, plus the project's env).
     * Never the server's own env.
     */
    readonly env: Readonly<Record<string, string | undefined>>;
    /** Where its log goes: a folder the thread's agent can read (`<cwd>/.aftermath/jobs`). */
    readonly logDir: string;
    /** AFT-573: root folder `logDir` must resolve within (defaults to `cwd`). */
    readonly logRoot?: string;
  }) => Effect.Effect<BackgroundJob, unknown>;
  /** Stops a running board job of the thread (its whole process group); false when none runs. */
  readonly stop: (threadId: string, jobId: string) => Effect.Effect<boolean>;
  /** Stops every board job of the thread, silently (the chat is closed, or its card is done). */
  readonly stopThread: (threadId: string) => Effect.Effect<number>;
  /**
   * The tool a turn gets: `cwd` is the turn's, `sandbox` the thread's (undefined: unsandboxed),
   * `env` what its jobs run with (see `start`).
   */
  readonly toolServer: (turn: {
    readonly threadId: string;
    readonly cwd: string;
    readonly sandbox: SuiteSandbox | undefined;
    /** The sandbox reaches only this computer (the project's allowed hosts are on): said to the agent. */
    readonly localOnly?: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
  }) => TurnToolServer;
  /** The server is closing: every job's group goes (the next boot sweeps what is left). */
  readonly closeAll: () => void;
}

const withinRealDir = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/**
 * AFT-573: ensures `logDir` does not traverse any symlink escaping `logRoot` before creating it,
 * then re-checks after `mkdirSync`. Prevents a sandboxed agent from replacing `.aftermath/jobs`
 * with a symlink outside its write root.
 */
const ensureContainedLogDir = (logDir: string, logRoot: string): string => {
  const realRoot = realpathSync(logRoot);
  // Walk up to the nearest existing ancestor before creating any directory.
  let probe = logDir;
  while (probe !== dirname(probe) && lstatSync(probe, { throwIfNoEntry: false }) === undefined) {
    probe = dirname(probe);
  }
  const existingReal = realpathSync(probe);
  if (!withinRealDir(existingReal, realRoot)) {
    throw new Error("board job logDir escapes the turn's folder");
  }
  mkdirSync(logDir, { recursive: true });
  const finalReal = realpathSync(logDir);
  if (!withinRealDir(finalReal, realRoot)) {
    throw new Error("board job logDir escapes the turn's folder");
  }
  return finalReal;
};

const killGroup = (pid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
};

export const makeBoardJobs = (deps: BoardJobsDeps): BoardJobs => {
  const now = deps.now ?? Date.now;
  /** `silent`: stopped with its thread (closed chat, done card): nothing is posted to it. */
  const running = new Map<
    string,
    {
      readonly child: ChildProcess;
      readonly threadId: string;
      readonly command: string;
      readonly startedAt: number;
      readonly logFile: string;
      stopping: boolean;
      silent: boolean;
    }
  >();
  let record: PidRecordStore | undefined;
  let closing = false;

  const alive = deps.alive ?? defaultAlive;

  /** The job's log tail as the chat shows it; an empty or missing log says so (AFT-602). */
  const logPart = (logFile: string | null) =>
    Effect.gen(function* () {
      if (logFile === null) return "";
      const tail = yield* Effect.promise(() => readLogTail(logFile));
      return `${tail === "" ? "\nIts log is empty." : `\n\n\`\`\`\n${tail}\n\`\`\``}\nLog: ${logFile}`;
    });

  /** The ended job for its chat line, from its row; undefined when the row is gone. */
  const ended = (id: string, end: { readonly state: EndedJob["state"]; readonly ranMs: number; readonly reason?: string | null }) =>
    Effect.gen(function* () {
      const row = yield* deps.withDb(Jobs.get(id));
      if (row === undefined) return undefined;
      const file = row.output_file;
      const output = file === null ? "" : yield* Effect.promise(() => readLogTail(file));
      const { state, ranMs, reason } = end;
      return endedJob(row, { state, ranMs, ...(reason === undefined || reason === null ? {} : { reason }) }, output);
    });

  const open: BoardJobs["open"] = Effect.gen(function* () {
    // AFT-602: why each job the last server ran is no longer running, known before the sweep.
    const closed = readClosed(deps.dataDir);
    const left = (yield* deps.withDb(Jobs.running())).filter((r) => r.kind === "board");
    const wasAlive = new Map(left.map((r) => [r.id, r.pid !== null && alive(r.pid)] as const));
    const opened = yield* Effect.promise(() =>
      openPidRecord(deps.dataDir, (line) => console.error(`[server] ${line}`), JOB_PIDS_FILE, { termGraceMs: JOB_KILL_GRACE_MS }),
    );
    record = opened.store;
    for (const row of left) {
      const reason = wasAlive.get(row.id) === true ? DIED_REASONS.sweptAtBoot : closed.has(row.id) ? DIED_REASONS.appQuit : DIED_REASONS.vanishedWhileAway;
      const did = yield* deps.withDb(Jobs.end(row.id, { state: "died", at: new Date(now()).toISOString(), reason }));
      if (!did) continue;
      const line = `Background job '${row.command}' died: ${reason}. It was started at ${row.started_at}.${yield* logPart(row.output_file)}`;
      yield* deps.chatLine(row.thread_id, line, yield* ended(row.id, { state: "died", ranMs: now() - Date.parse(row.started_at), reason }));
      if (deps.ended !== undefined) yield* deps.ended(row.thread_id, line);
    }
  }).pipe(Effect.catchCause(() => deps.log("board jobs not recovered at boot")));

  /** `died`: the reason it ended with no exit code (a signal, a spawn error, a vanished process). */
  const finished = (
    id: string,
    threadId: string,
    command: string,
    startedAt: number,
    logFile: string,
    code: number | null,
    signal: string | null,
    died?: string,
  ) =>
    Effect.gen(function* () {
      // The app is quitting: the row stays running, and the next boot tells it as died with the quit.
      if (closing) return;
      const entry = running.get(id);
      // Told once: an `error` and an `exit` (or the liveness check and a late `exit`) both end it.
      if (entry === undefined) return;
      running.delete(id);
      const stopped = entry.stopping;
      if (entry.silent) {
        yield* deps.withDb(Jobs.end(id, { state: "stopped", at: new Date(now()).toISOString(), exitCode: code }));
        yield* deps.jobs.untrack(threadId, id);
        return;
      }
      const diedOf = stopped ? null : (died ?? (code === null ? signalReason(signal) : null));
      const state = stopped ? "stopped" : diedOf !== null ? "died" : code === 0 ? "done" : "failed";
      yield* deps.withDb(Jobs.end(id, { state, at: new Date(now()).toISOString(), exitCode: code, reason: diedOf }));
      yield* deps.jobs.untrack(threadId, id);
      const ran = formatDuration(now() - startedAt);
      const how = stopped ? `was stopped after ${ran}` : diedOf !== null ? `died after ${ran}: ${diedOf}` : `finished with exit code ${code} after ${ran}`;
      const line = `Background job '${command}' ${how}.${yield* logPart(logFile)}`;
      yield* deps.chatLine(threadId, line, yield* ended(id, { state, ranMs: now() - startedAt, reason: diedOf }));
      if (!stopped && deps.ended !== undefined) yield* deps.ended(threadId, line);
    }).pipe(Effect.catchCause(() => deps.log(`board job ${id} end not recorded`)));

  // AFT-602: a job whose process is gone with no exit seen (it should not happen; a sleep or an
  // outside kill of the reaper might) is ended as died instead of running forever.
  const livenessTimer = setInterval(() => {
    for (const [id, entry] of running) {
      const pid = entry.child.pid;
      if (pid === undefined || entry.stopping || alive(pid)) continue;
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue;
      record?.remove(pid);
      Effect.runFork(finished(id, entry.threadId, entry.command, entry.startedAt, entry.logFile, null, null, DIED_REASONS.vanished));
    }
  }, deps.livenessMs ?? JOB_LIVENESS_MS);
  livenessTimer.unref();
  // How far the running jobs are ("6 of 13"), read from what they print.
  const progressTimer = setInterval(() => void Effect.runFork(deps.jobs.refreshProgress), JOB_PROGRESS_MS);
  progressTimer.unref();

  const start: BoardJobs["start"] = ({ threadId, command, title, note, cwd, sandbox, env, logDir, logRoot }) =>
    Effect.gen(function* () {
      const id = randomUUID();
      const safeLogDir = ensureContainedLogDir(logDir, logRoot ?? cwd);
      const logFile = join(safeLogDir, `${id}.log`);
      const fd = openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      const startedAtMs = now();
      const startedAt = new Date(startedAtMs).toISOString();
      const named = shortCommand(command);
      const [file, argv] = sandboxedArgv(sandbox, SHELL, ["-c", command]);
      let child: ChildProcess;
      try {
        child = spawn(file, argv, { cwd, env: { ...env }, detached: true, stdio: ["ignore", fd, fd] });
      } finally {
        closeSync(fd);
      }
      const pid = child.pid ?? null;
      if (pid !== null) void record?.add(pid);
      running.set(id, { child, threadId, command: named, startedAt: startedAtMs, logFile, stopping: false, silent: false });
      yield* deps.withDb(Jobs.insert({ id, threadId, kind: "board", toolCallId: null, command: named, title, note, cwd, outputFile: logFile, pid, startedAt }));
      const job: BackgroundJob = {
        id,
        kind: "board",
        command: named,
        ...(title === undefined ? {} : { title }),
        ...(note === undefined ? {} : { note }),
        startedAt,
        state: "running",
      };
      yield* deps.jobs.track(threadId, job, command);
      child.once("error", (error) => {
        if (pid !== null) record?.remove(pid);
        Effect.runFork(finished(id, threadId, named, startedAtMs, logFile, null, null, `${DIED_REASONS.spawnError} (${error.message})`));
      });
      child.once("exit", (code, signal) => {
        if (pid !== null) record?.remove(pid);
        Effect.runFork(finished(id, threadId, named, startedAtMs, logFile, code, signal));
      });
      // The server never waits for it.
      child.unref();
      yield* deps.log(`thread ${threadId} board job ${id} started`);
      return job;
    });

  const stop: BoardJobs["stop"] = (threadId, jobId) =>
    Effect.sync(() => {
      const entry = running.get(jobId);
      if (entry === undefined || entry.threadId !== threadId || entry.child.pid === undefined) return false;
      entry.stopping = true;
      const pid = entry.child.pid;
      killGroup(pid, "SIGTERM");
      const timer = setTimeout(() => {
        if (running.has(jobId)) killGroup(pid, "SIGKILL");
      }, JOB_KILL_GRACE_MS);
      timer.unref();
      return true;
    });

  const stopThread: BoardJobs["stopThread"] = (threadId) =>
    Effect.gen(function* () {
      let n = 0;
      for (const [id, entry] of running) {
        if (entry.threadId !== threadId) continue;
        entry.silent = true;
        if (yield* stop(threadId, id)) n += 1;
      }
      return n;
    });

  const result = (text: string, isError = false): TurnToolResult => ({ text, isError });

  const toolServer: BoardJobs["toolServer"] = (turn) => ({
    name: JOBS_SERVER_NAME,
    tools: [
      {
        name: RUN_JOB_TOOL_NAME,
        description:
          "Runs a long shell command (a build, a test suite, a release, anything over a few minutes) as a job Aftermath runs itself, " +
          "not as a child of this session: ending this turn or session (the chat closed or idle, the card's run ended, the app's chat " +
          "restarted) does not end it. Use it instead of a background Bash command for such work. It returns at once with the job's " +
          "id and its log file (under this chat's folder, in .aftermath/jobs: Read it to follow the output). When the job ends, its exit code and the tail of its log are posted to " +
          "this chat, and your next turn is told. The owner sees it running in the chat and can stop it. A sandboxed chat's job runs " +
          "in the same sandbox." +
          (turn.localOnly === true
            ? " This project allows only listed internet hosts, so here a job reaches this computer alone: download or install with Bash first."
            : ""),
        params: [
          { name: "command", description: "The shell command (run with /bin/sh -c).", required: true },
          { name: "title", description: "What the job is, for the owner, in two to four plain words: \"Checkout test\", \"Web app\". No command, no path.", required: false },
          { name: "note", description: "What it is for, a few plain words: \"Kept open for the test\".", required: false },
          { name: "cwd", description: "The folder to run it in (absolute); default: this chat's folder.", required: false },
        ],
        call: (input) =>
          Effect.gen(function* () {
            const command = typeof input.command === "string" ? input.command.trim() : "";
            if (command === "") return result("A command is required.", true);
            const rawCwd = typeof input.cwd === "string" && input.cwd.trim() !== "" ? input.cwd.trim() : turn.cwd;
            const cwd = isAbsolute(rawCwd) ? rawCwd : join(turn.cwd, rawCwd);
            const job = yield* start({
              threadId: turn.threadId,
              command,
              title: jobWords(input.title),
              note: jobWords(input.note),
              cwd,
              sandbox: turn.sandbox,
              env: turn.env,
              logDir: join(turn.cwd, AFTERMATH_DIR, JOBS_DIR),
              logRoot: turn.cwd,
            });
            const row = yield* deps.withDb(Jobs.get(job.id));
            return result(
              `Started job ${job.id}: ${job.command}\nLog: ${row?.output_file ?? "(none)"}\nIt runs on its own; its result is posted to this chat when it ends.`,
            );
          }).pipe(Effect.catchCause(() => Effect.succeed(result("The job could not be started.", true)))),
      },
    ],
  });

  return {
    open,
    start,
    stop,
    stopThread,
    toolServer,
    closeAll: () => {
      closing = true;
      clearInterval(livenessTimer);
      clearInterval(progressTimer);
      // AFT-602: the next boot tells these jobs' chats they died with the app's quit.
      const ids = [...running.entries()].filter(([, e]) => !e.silent).map(([id]) => id);
      if (ids.length > 0) {
        try {
          writeFileSync(join(deps.dataDir, JOBS_CLOSED_FILE), JSON.stringify(ids), { mode: 0o600 });
        } catch {
          // Unwritten: the next boot says the process was gone, without naming the quit.
        }
      }
      for (const entry of running.values()) {
        if (entry.child.pid !== undefined) killGroup(entry.child.pid, "SIGTERM");
      }
    },
  };
};
