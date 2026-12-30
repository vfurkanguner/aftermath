import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import type { AgentEvent, BackgroundJob, BackgroundShellSignal, EndedJob } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Jobs from "../db/background-jobs.js";
import { type FindJobPort, portsNamed, runsTests, SLACK_MS } from "../ports/job-port.js";

/*
 * AFT-571: what an agent left running in the background. A background `Bash` command or a
 * background subagent is a child of the agent's CLI: when that session ends (the app quits, the
 * chat is closed or moved, the card's run ends or is stopped, the session is closed idle) it dies
 * with it. Each one is recorded on its thread while it runs (the chat shows it); one still running
 * when its session ends is marked `cut` with the reason, a line goes in the chat (and the card's
 * activity), the owner gets one notice, and the thread's next turn is told (command, how long it
 * ran, the tail of its log) so the agent can run it again. `board` jobs (`board_run_job`) are the
 * server's own and outlive the session: a session's end never cuts them.
 */

/** Why a session ended, as a cut job's line says it ("… was cut when <reason>"). */
export const CUT_REASONS = {
  "app-quit": "the app quit",
  "chat-closed": "the thread was closed",
  "chat-moved": "the thread moved to another account",
  "card-ended": "the card's run ended",
  "card-stopped": "the card was stopped",
  "card-watchdog": "the board's watchdog stopped the card's run",
  "turn-stopped": "the turn was stopped",
  idle: "the idle session was closed",
  "session-ended": "the agent's session ended",
} as const;
export type CutReason = keyof typeof CUT_REASONS;

/** The longest command a line or notice quotes (characters). */
export const JOB_COMMAND_MAX = 80;
/** How much of a cut job's log the next turn is shown: its last lines, at most this many characters. */
export const LOG_TAIL_MAX_CHARS = 1_500;
export const LOG_TAIL_MAX_LINES = 20;

const BASH_TOOL = "Bash";

export const shortCommand = (raw: string): string => {
  const text = raw.trim().replace(/\s+/g, " ");
  if (text === "") return "background command";
  return text.length > JOB_COMMAND_MAX ? `${text.slice(0, JOB_COMMAND_MAX - 1)}…` : text;
};

/** The longest title and note a job is shown with (characters). */
const JOB_WORDS_MAX = 60;

/** An agent's few words for a job, one line, or undefined when it gave none. */
export const jobWords = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim().replace(/\s+/g, " ").replace(/\.$/, "");
  if (text === "") return undefined;
  return text.length > JOB_WORDS_MAX ? `${text.slice(0, JOB_WORDS_MAX - 1)}…` : text;
};

/**
 * How far a job is, when its output counts: the last "[6/13]", "6/13 tests" or "6 of 13" in it.
 * Only a count that can be one (from 1 to its total, a total of 2 or more), never a date or a path.
 */
export const progressOf = (output: string): string | undefined => {
  let found: string | undefined;
  for (const m of output.matchAll(/(?<![\w./-])\[?(\d{1,5})(?:\/| of )(\d{1,5})(?![\w/-]|\.\d)/g)) {
    const done = Number(m[1]);
    const total = Number(m[2]);
    if (total >= 2 && done >= 1 && done <= total) found = `${done} of ${total}`;
  }
  return found;
};

/** The ended job as its line in the chat carries it. */
export const endedJob = (row: Jobs.JobRow, end: Pick<EndedJob, "state" | "ranMs" | "reason">, output: string): EndedJob => ({
  id: row.id,
  kind: row.kind,
  command: row.command,
  ...(row.title === null ? {} : { title: row.title }),
  state: end.state,
  ranMs: Math.max(0, end.ranMs),
  ...(row.port === null ? {} : { port: row.port }),
  ...(end.reason === undefined ? {} : { reason: end.reason }),
  ...(output === "" ? {} : { output }),
  ...(row.output_file === null ? {} : { logFile: row.output_file }),
});

/** "Background job 'npm run build' was cut when the chat was closed." (one notice per session end). */
export const cutLine = (commands: ReadonlyArray<string>, reason: string): string => {
  const first = `'${shortCommand(commands[0] ?? "")}'`;
  if (commands.length <= 1) return `Background job ${first} was cut when ${reason}.`;
  return `Background jobs ${first} and ${commands.length - 1} more were cut when ${reason}.`;
};

export const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

/** The output file a background `Bash` result names ("Output is being written to: <path>"), if any. */
export const outputFileOf = (output: string): string | undefined => {
  const named = /(?:written to|output file|Output file)[:\s]+(\S+)/i.exec(output)?.[1];
  if (named !== undefined) return named.replace(/[.,;)'"`]+$/, "");
  return /(\/\S+\.output)\b/.exec(output)?.[1];
};

/** The last lines of a log file (empty when it cannot be read). Reads only its end. */
export const readLogTail = async (path: string): Promise<string> => {
  try {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, LOG_TAIL_MAX_CHARS * 4);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const lines = buffer.toString("utf8").split(/\r?\n/);
      while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
      const tail = lines.slice(-LOG_TAIL_MAX_LINES).join("\n");
      return tail.length > LOG_TAIL_MAX_CHARS ? tail.slice(-LOG_TAIL_MAX_CHARS) : tail;
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
};

const NO_PORTS: ReadonlyArray<number> = [];
/** A job that serves on no port this long after it began is looked at every tenth time only. */
const PORT_SOON_MS = 60_000;
const PORT_LATER_EVERY = 10;

export interface BackgroundJobsDeps {
  readonly withDb: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.Effect<A, E>;
  /** A line in the thread's chat (and its card's activity, for a card's chat). */
  readonly chatLine: (threadId: string, text: string, job?: EndedJob) => Effect.Effect<void>;
  /** One notice to the owner (board notice / macOS / iPhone). */
  readonly notify: (threadId: string, text: string) => Effect.Effect<void>;
  /** The threads' views changed (their running jobs). */
  readonly changed: Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly readTail?: (path: string) => Promise<string>;
  /** The port a job serves on, from those its command and output name; none is looked for without it. */
  readonly findPort?: FindJobPort;
  /** The turn of the thread that runs now. */
  readonly turnOf?: (threadId: string) => string | undefined;
  /** Stops a task of the thread's agent (a background shell or subagent), by the agent's own id. */
  readonly stopTask?: (threadId: string, taskId: string) => Effect.Effect<void>;
}

export interface BackgroundJobs {
  /** Follows a turn's stored event: a background `Bash` call and its result, a background subagent's signal. */
  readonly observe: (threadId: string, event: AgentEvent) => Effect.Effect<void>;
  /** A background shell started or ended (the adapter's task frames). */
  readonly shell: (threadId: string, signal: BackgroundShellSignal) => Effect.Effect<void>;
  /** The next end of `threadId`'s session is for `reason` (said before the server ends it). */
  readonly expectEnd: (threadId: string, reason: CutReason) => void;
  /** AFT-573: clears any unused expected-end reason when a turn finishes without closing its session. */
  readonly clearExpected: (threadId: string) => void;
  /** The agent's session of `threadId` ended: what it still ran is cut, for the reason expected. */
  readonly sessionEnded: (threadId: string) => Effect.Effect<void>;
  /** Cuts every shell or subagent job still running on `threadId`; how many. */
  readonly cut: (threadId: string, reason: CutReason) => Effect.Effect<number>;
  /** Boot: every shell or subagent job still recorded as running died with the app. */
  readonly recoverAtBoot: Effect.Effect<void>;
  /** The note the thread's next turn starts with (cut jobs it was not told about), once; null when none. */
  readonly turnNote: (threadId: string) => Effect.Effect<string | null>;
  /** The thread's running jobs (in memory), oldest first. */
  readonly running: (threadId: string) => ReadonlyArray<BackgroundJob>;
  /** AFT-657: how many jobs run now, over every thread. */
  readonly count: () => number;
  /** Adds a running board job (board_run_job) to the thread's view; `command`: the whole of it. */
  readonly track: (threadId: string, job: BackgroundJob, command?: string) => Effect.Effect<void>;
  /** Stops a running shell or subagent job; false when it is not one of the thread's. */
  readonly stop: (threadId: string, jobId: string) => Effect.Effect<boolean>;
  /** Reads how far each running job is from the end of its output, and the port a server serves on; the views change only when it moved. */
  readonly refreshProgress: Effect.Effect<void>;
  /** A job ended some other way (a board job finished or was stopped): out of the running view. */
  readonly untrack: (threadId: string, jobId: string) => Effect.Effect<void>;
  /** The thread is gone. */
  readonly forget: (threadId: string) => Effect.Effect<void>;
}

/** Ended tool calls remembered so a late `Bash` call event never records a finished shell as running. */
const ENDED_MEMORY = 500;

export const makeBackgroundJobs = (deps: BackgroundJobsDeps): BackgroundJobs => {
  const now = deps.now ?? Date.now;
  const readTail = deps.readTail ?? readLogTail;
  const live = new Map<string, BackgroundJob[]>();
  const expected = new Map<string, CutReason>();
  const ended = new Set<string>();
  const iso = () => new Date(now()).toISOString();
  /** The agent's own task id of a running shell or subagent job, by its tool call. */
  const tasks = new Map<string, string>();
  /** The ports each running job's whole command (its row keeps only the start of it) and its output name. */
  const named = new Map<string, ReadonlyArray<number>>();
  const nameOf = (id: string, command: string): void => void (runsTests(command) ? named.delete(id) : named.set(id, portsNamed(command)));
  /** Tool calls whose job the owner asked to stop. */
  const stopping = new Set<string>();

  const rememberEnded = (toolCallId: string) => {
    ended.add(toolCallId);
    if (ended.size > ENDED_MEMORY) {
      const first = ended.values().next().value;
      if (first !== undefined) ended.delete(first);
    }
  };
  const addLive = (threadId: string, job: BackgroundJob) => {
    const list = live.get(threadId) ?? [];
    if (list.some((j) => j.id === job.id)) return false;
    const turnId = deps.turnOf?.(threadId);
    live.set(threadId, [...list, turnId === undefined ? job : { ...job, turnId }]);
    return true;
  };
  const dropLive = (threadId: string, jobId: string) => {
    const list = live.get(threadId);
    if (list === undefined || !list.some((j) => j.id === jobId)) return false;
    named.delete(jobId);
    const next = list.filter((j) => j.id !== jobId);
    if (next.length === 0) live.delete(threadId);
    else live.set(threadId, next);
    return true;
  };

  /** Records a running shell or subagent job (once per tool call); its row's id. */
  const start = (threadId: string, kind: "shell" | "subagent", toolCallId: string, whole: string, title?: string) =>
    Effect.gen(function* () {
      if (ended.has(toolCallId)) return;
      const existing = yield* deps.withDb(Jobs.byToolCall(threadId, toolCallId));
      if (existing !== undefined && existing.state === "running") return;
      const id = randomUUID();
      const startedAt = iso();
      const command = shortCommand(whole);
      if (kind === "shell") nameOf(id, whole);
      yield* deps.withDb(Jobs.insert({ id, threadId, kind, toolCallId, command, title, startedAt }));
      addLive(threadId, { id, kind, command, ...(title === undefined ? {} : { title }), startedAt, state: "running" });
      yield* deps.changed;
    });

  const finish = (
    threadId: string,
    toolCallId: string,
    state: "done" | "failed",
    outputFile?: string,
  ) =>
    Effect.gen(function* () {
      rememberEnded(toolCallId);
      const row = yield* deps.withDb(Jobs.byToolCall(threadId, toolCallId));
      if (row === undefined || row.state !== "running") return;
      const stopped = stopping.delete(toolCallId);
      tasks.delete(toolCallId);
      const how = stopped ? "stopped" : state;
      yield* deps.withDb(Jobs.end(row.id, { state: how, at: iso(), outputFile: outputFile ?? null }));
      if (dropLive(threadId, row.id)) yield* deps.changed;
      // A subagent's end shows in its own line; a command's is said here, with what it printed.
      if (row.kind !== "shell") return;
      const file = outputFile ?? row.output_file;
      const output = file === null ? "" : yield* Effect.promise(() => readTail(file));
      const ranMs = now() - Date.parse(row.started_at);
      const text = `Background job '${row.command}' ${how === "stopped" ? "was stopped" : how === "failed" ? "failed" : "finished"} after ${formatDuration(ranMs)}.`;
      yield* deps
        .chatLine(threadId, text, endedJob({ ...row, output_file: file }, { state: how, ranMs }, output))
        .pipe(Effect.catchCause(() => deps.log(`thread ${threadId} job end line not written`)));
    });

  const observe: BackgroundJobs["observe"] = (threadId, event) =>
    Effect.gen(function* () {
      if (event.type === "tool-call") {
        if (event.name !== BASH_TOOL || event.parentToolCallId !== undefined) return;
        const input = event.input as Record<string, unknown> | null;
        if (typeof input !== "object" || input === null || input.run_in_background !== true) return;
        const command = typeof input.command === "string" ? input.command : "";
        const existing = yield* deps.withDb(Jobs.byToolCall(threadId, event.toolCallId));
        if (existing !== undefined) {
          // Its task frame came first: the command it lacked.
          if (existing.state === "running" && command.trim() !== "") {
            const short = shortCommand(command);
            nameOf(existing.id, command);
            const title = jobWords(input.description);
            yield* deps.withDb(Jobs.setCommand(existing.id, short, title));
            const list = live.get(threadId);
            if (list !== undefined) live.set(threadId, list.map((j) => (j.id === existing.id ? { ...j, command: short, ...(title === undefined ? {} : { title }) } : j)));
            yield* deps.changed;
          }
          return;
        }
        yield* start(threadId, "shell", event.toolCallId, command, jobWords(input.description));
        return;
      }
      if (event.type === "tool-result") {
        const row = yield* deps.withDb(Jobs.byToolCall(threadId, event.toolCallId));
        if (row === undefined || row.kind !== "shell" || row.state !== "running") return;
        // The launch failed (denied, a bad input): nothing runs.
        if (event.isError) {
          rememberEnded(event.toolCallId);
          yield* deps.withDb(Jobs.remove(row.id));
          if (dropLive(threadId, row.id)) yield* deps.changed;
          return;
        }
        const file = outputFileOf(event.output);
        if (file !== undefined) yield* deps.withDb(Jobs.setOutputFile(row.id, file));
        return;
      }
      if (event.type === "subagent") {
        if (!event.background) return;
        if (event.state === "running") {
          tasks.set(event.toolCallId, event.taskId);
          yield* start(threadId, "subagent", event.toolCallId, event.description || "Subagent");
          return;
        }
        yield* finish(threadId, event.toolCallId, event.state);
      }
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background job not recorded`)));

  const shell: BackgroundJobs["shell"] = (threadId, signal) =>
    (signal.state === "running"
      ? Effect.gen(function* () {
          // The task frame can come before the turn stored its `Bash` call: its command comes then.
          tasks.set(signal.toolCallId, signal.taskId);
          const existing = yield* deps.withDb(Jobs.byToolCall(threadId, signal.toolCallId));
          if (existing === undefined) yield* start(threadId, "shell", signal.toolCallId, "background command");
        })
      : finish(threadId, signal.toolCallId, signal.state, signal.outputFile)
    ).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background shell not recorded`)));

  const cut: BackgroundJobs["cut"] = (threadId, reason) =>
    Effect.gen(function* () {
      const rows = (yield* deps.withDb(Jobs.running(threadId))).filter((r) => r.kind !== "board");
      const words = CUT_REASONS[reason];
      const cutOnes: Jobs.JobRow[] = [];
      for (const row of rows) {
        const did = yield* deps.withDb(Jobs.end(row.id, { state: "cut", at: iso(), reason: words }));
        dropLive(threadId, row.id);
        if (row.tool_call_id !== null) {
          tasks.delete(row.tool_call_id);
          stopping.delete(row.tool_call_id);
        }
        if (did) cutOnes.push(row);
      }
      if (cutOnes.length === 0) return 0;
      yield* deps.changed;
      const line = cutLine(cutOnes.map((r) => r.command), words);
      yield* deps.log(`thread ${threadId} ${cutOnes.length} background job(s) cut (${reason})`);
      // One line per job, so each can show what it printed; the notice stays one.
      for (const row of cutOnes) {
        const file = row.output_file;
        const output = file === null ? "" : yield* Effect.promise(() => readTail(file));
        const job = endedJob(row, { state: "cut", ranMs: now() - Date.parse(row.started_at), reason: words }, output);
        yield* deps
          .chatLine(threadId, cutLine([row.command], words), job)
          .pipe(Effect.catchCause(() => deps.log(`thread ${threadId} cut line not written`)));
      }
      yield* deps.notify(threadId, line).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} cut notice not sent`)));
      return cutOnes.length;
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background jobs not cut`).pipe(Effect.as(0))));

  const sessionEnded: BackgroundJobs["sessionEnded"] = (threadId) =>
    Effect.suspend(() => {
      const reason = expected.get(threadId) ?? "session-ended";
      expected.delete(threadId);
      return cut(threadId, reason).pipe(Effect.asVoid);
    });

  const recoverAtBoot: BackgroundJobs["recoverAtBoot"] = Effect.gen(function* () {
    const rows = (yield* deps.withDb(Jobs.running())).filter((r) => r.kind !== "board");
    const threads = [...new Set(rows.map((r) => r.thread_id))];
    for (const threadId of threads) yield* cut(threadId, "app-quit");
  }).pipe(Effect.catchCause(() => deps.log("background jobs not recovered at boot")));

  const stop: BackgroundJobs["stop"] = (threadId, jobId) =>
    Effect.gen(function* () {
      if (!(live.get(threadId) ?? []).some((j) => j.id === jobId && j.kind !== "board")) return false;
      const toolCallId = (yield* deps.withDb(Jobs.get(jobId)))?.tool_call_id ?? null;
      const taskId = toolCallId === null ? undefined : tasks.get(toolCallId);
      if (toolCallId === null || taskId === undefined || deps.stopTask === undefined) return false;
      stopping.add(toolCallId);
      yield* deps.stopTask(threadId, taskId);
      return true;
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background job not stopped`).pipe(Effect.as(false))));

  /**
   * The port `job` serves on. One that began after a later job that names the port too is that job's:
   * this one only waits for it, or asks it.
   */
  const portOf = (job: BackgroundJob): Effect.Effect<number | null> => {
    const ports = named.get(job.id) ?? NO_PORTS;
    const { findPort } = deps;
    if (findPort === undefined || job.port !== undefined || ports.length === 0) return Effect.succeed(null);
    const startedAt = Date.parse(job.startedAt);
    // Most serve at once; one that has not yet is asked about now and then.
    if (now() - startedAt > PORT_SOON_MS && looks % PORT_LATER_EVERY !== 0) return Effect.succeed(null);
    return Effect.promise(async () => {
      const found = await findPort(ports, startedAt).catch(() => null);
      if (found === null) return null;
      const others = [...live.values()].flat().filter((j) => j.id !== job.id && named.get(j.id)?.includes(found.port) === true);
      return others.some((j) => Date.parse(j.startedAt) > startedAt && found.beganAt >= Date.parse(j.startedAt) - SLACK_MS) ? null : found.port;
    });
  };

  let looks = 0;
  let looking = false;
  const look = Effect.gen(function* () {
    looks += 1;
    const jobs = [...live].flatMap(([threadId, list]) => list.filter((j) => j.kind !== "subagent").map((job) => ({ threadId, job })));
    const notes = new Map<string, string>();
    for (const { job } of jobs) {
      const file = (yield* deps.withDb(Jobs.get(job.id)))?.output_file ?? null;
      if (file === null) continue;
      const output = yield* Effect.promise(() => readTail(file));
      const progress = progressOf(output);
      if (progress !== undefined && progress !== job.note) notes.set(job.id, progress);
      // Ended meanwhile, or no server: nothing to keep.
      const before = named.get(job.id);
      const more = before === undefined || job.port !== undefined ? [] : portsNamed(output).filter((p) => !before.includes(p));
      if (before !== undefined && more.length > 0) named.set(job.id, [...before, ...more]);
    }
    let moved = false;
    for (const { threadId, job } of jobs) {
      const port = yield* portOf(job);
      if (port !== null) yield* deps.withDb(Jobs.setPort(job.id, port));
      const note = notes.get(job.id);
      const list = live.get(threadId);
      if ((port === null && note === undefined) || list === undefined) continue;
      moved = true;
      live.set(threadId, list.map((j) => (j.id === job.id ? { ...j, ...(note === undefined ? {} : { note }), ...(port === null ? {} : { port }) } : j)));
    }
    if (moved) yield* deps.changed;
  }).pipe(Effect.catchCause(() => deps.log("background jobs' progress not read")));
  // One at a time: a slow look is not joined by the timer's next.
  const refreshProgress: BackgroundJobs["refreshProgress"] = Effect.suspend(() => {
    if (looking) return Effect.void;
    looking = true;
    return look.pipe(Effect.ensuring(Effect.sync(() => void (looking = false))));
  });

  const tailLines = (file: string | null) =>
    Effect.gen(function* () {
      if (file === null) return [] as string[];
      const tail = yield* Effect.promise(() => readTail(file));
      return tail === ""
        ? [`  Its log (${file}) is empty or gone.`]
        : [`  Last lines of its log (${file}):`, ...tail.split("\n").map((l) => `    ${l}`)];
    });

  const turnNote: BackgroundJobs["turnNote"] = (threadId) =>
    Effect.gen(function* () {
      const rows = yield* deps.withDb(Jobs.untold(threadId));
      if (rows.length === 0) return null;
      yield* deps.withDb(Jobs.markTold(rows.map((r) => r.id)));
      const cut = rows.filter((r) => r.state === "cut");
      const finished = rows.filter((r) => r.state !== "cut");
      const parts: string[] = [];
      if (cut.length > 0) {
        parts.push(
          "Aftermath note: background jobs from an earlier session of this chat were cut when that session ended. " +
            "They are not running now. Rerun or resume them if they are still needed; for builds and other work " +
            "longer than a few minutes, use the board_run_job tool, whose jobs outlive the session.",
        );
        for (const row of cut) {
          const endedAt = row.ended_at === null ? now() : Date.parse(row.ended_at);
          const ran = formatDuration(endedAt - Date.parse(row.started_at));
          const kind = row.kind === "subagent" ? "background subagent" : row.kind === "board" ? "board job" : "background command";
          parts.push(`- ${kind} \`${row.command}\`: ran ${ran}, cut when ${row.reason ?? CUT_REASONS["session-ended"]}.`);
          parts.push(...(yield* tailLines(row.output_file)));
        }
      }
      if (finished.length > 0) {
        parts.push("Aftermath note: board_run_job jobs of this chat ended since your last turn:");
        for (const row of finished) {
          const endedAt = row.ended_at === null ? now() : Date.parse(row.ended_at);
          const ran = formatDuration(endedAt - Date.parse(row.started_at));
          const how =
            row.state === "stopped"
              ? "stopped by the owner"
              : row.state === "died"
                ? `died: ${row.reason ?? "its process is gone"}`
                : `exit code ${row.exit_code ?? "none (killed)"}`;
          parts.push(`- \`${row.command}\`: ${how}, after ${ran}.`);
          parts.push(...(yield* tailLines(row.output_file)));
        }
      }
      return parts.join("\n");
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background jobs note not built`).pipe(Effect.as(null))));

  return {
    observe,
    shell,
    expectEnd: (threadId, reason) => {
      expected.set(threadId, reason);
    },
    clearExpected: (threadId) => {
      expected.delete(threadId);
    },
    sessionEnded,
    cut,
    recoverAtBoot,
    stop,
    refreshProgress,
    turnNote,
    running: (threadId) => live.get(threadId) ?? [],
    count: () => [...live.values()].reduce((n, jobs) => n + jobs.length, 0),
    track: (threadId, job, command) =>
      Effect.suspend(() => {
        nameOf(job.id, command ?? job.command);
        return addLive(threadId, job) ? deps.changed : Effect.void;
      }),
    untrack: (threadId, jobId) => Effect.suspend(() => (dropLive(threadId, jobId) ? deps.changed : Effect.void)),
    forget: (threadId) =>
      Effect.suspend(() => {
        for (const job of live.get(threadId) ?? []) named.delete(job.id);
        live.delete(threadId);
        expected.delete(threadId);
        return deps.withDb(Jobs.removeThread(threadId)).pipe(Effect.catchCause(() => Effect.void));
      }),
  };
};
