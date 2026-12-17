import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { BackgroundJob, TurnToolResult, TurnToolServer } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Jobs from "../db/background-jobs.js";
import { AFTERMATH_DIR } from "../workdir.js";
import { sandboxedArgv, type SuiteSandbox } from "../sandbox/suite-sandbox.js";
import { openPidRecord, type PidRecordStore } from "../terminal/pid-record.js";
import { type BackgroundJobs, formatDuration, readLogTail, shortCommand } from "./background-jobs.js";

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
  readonly chatLine: (threadId: string, text: string) => Effect.Effect<void>;
  /** The job ended (not stopped): the server may start a short turn to report it. */
  readonly ended?: (threadId: string, text: string) => Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly now?: () => number;
}

export interface BoardJobs {
  /** Opens the pid record (sweeping a previous server's leftovers) and cuts board jobs it left. */
  readonly open: Effect.Effect<void>;
  readonly start: (p: {
    readonly threadId: string;
    readonly command: string;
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
    readonly env: Readonly<Record<string, string | undefined>>;
  }) => TurnToolServer;
  /** The server is closing: every job's group goes (the next boot sweeps what is left). */
  readonly closeAll: () => void;
}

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
  const running = new Map<string, { readonly child: ChildProcess; readonly threadId: string; stopping: boolean; silent: boolean }>();
  let record: PidRecordStore | undefined;

  const open: BoardJobs["open"] = Effect.gen(function* () {
    const opened = yield* Effect.promise(() =>
      openPidRecord(deps.dataDir, (line) => console.error(`[server] ${line}`), JOB_PIDS_FILE, { termGraceMs: JOB_KILL_GRACE_MS }),
    );
    record = opened.store;
    // What the last server ran died with it (or was just swept).
    const left = (yield* deps.withDb(Jobs.running())).filter((r) => r.kind === "board");
    for (const row of left) {
      yield* deps.withDb(Jobs.end(row.id, { state: "cut", at: new Date(now()).toISOString(), reason: "the app quit" }));
      yield* deps.chatLine(row.thread_id, `Background job '${row.command}' was cut when the app quit.`);
    }
  }).pipe(Effect.catchCause(() => deps.log("board jobs not recovered at boot")));

  const finished = (id: string, threadId: string, command: string, startedAt: number, logFile: string, code: number | null, signal: string | null) =>
    Effect.gen(function* () {
      const entry = running.get(id);
      running.delete(id);
      const stopped = entry?.stopping === true;
      if (entry?.silent === true) {
        yield* deps.withDb(Jobs.end(id, { state: "stopped", at: new Date(now()).toISOString(), exitCode: code }));
        yield* deps.jobs.untrack(threadId, id);
        return;
      }
      const state = stopped ? "stopped" : code === 0 ? "done" : "failed";
      yield* deps.withDb(Jobs.end(id, { state, at: new Date(now()).toISOString(), exitCode: code }));
      yield* deps.jobs.untrack(threadId, id);
      const ran = formatDuration(now() - startedAt);
      const how = stopped ? "was stopped" : code === null ? `ended on ${signal ?? "a signal"}` : `finished with exit code ${code}`;
      const tail = yield* Effect.promise(() => readLogTail(logFile));
      const line = `Background job '${command}' ${how} after ${ran}.${tail === "" ? "" : `\n\n\`\`\`\n${tail}\n\`\`\``}\nLog: ${logFile}`;
      yield* deps.chatLine(threadId, line);
      if (!stopped && deps.ended !== undefined) yield* deps.ended(threadId, line);
    }).pipe(Effect.catchCause(() => deps.log(`board job ${id} end not recorded`)));

  const start: BoardJobs["start"] = ({ threadId, command, cwd, sandbox, env, logDir }) =>
    Effect.gen(function* () {
      const id = randomUUID();
      mkdirSync(logDir, { recursive: true });
      const logFile = join(logDir, `${id}.log`);
      const fd = openSync(logFile, "a");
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
      running.set(id, { child, threadId, stopping: false, silent: false });
      yield* deps.withDb(Jobs.insert({ id, threadId, kind: "board", toolCallId: null, command: named, cwd, outputFile: logFile, pid, startedAt }));
      const job: BackgroundJob = { id, kind: "board", command: named, startedAt, state: "running" };
      yield* deps.jobs.track(threadId, job);
      child.once("error", () => {
        if (pid !== null) record?.remove(pid);
        Effect.runFork(finished(id, threadId, named, startedAtMs, logFile, null, "a spawn error"));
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
          "in the same sandbox.",
        params: [
          { name: "command", description: "The shell command (run with /bin/sh -c).", required: true },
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
              cwd,
              sandbox: turn.sandbox,
              env: turn.env,
              logDir: join(turn.cwd, AFTERMATH_DIR, JOBS_DIR),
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
      for (const entry of running.values()) {
        if (entry.child.pid !== undefined) killGroup(entry.child.pid, "SIGTERM");
      }
    },
  };
};
