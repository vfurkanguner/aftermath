import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import type { AgentEvent, BackgroundJob, BackgroundShellSignal } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Jobs from "../db/background-jobs.js";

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

export interface BackgroundJobsDeps {
  readonly withDb: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.Effect<A, E>;
  /** A line in the thread's chat (and its card's activity, for a card's chat). */
  readonly chatLine: (threadId: string, text: string) => Effect.Effect<void>;
  /** One notice to the owner (board notice / macOS / iPhone). */
  readonly notify: (threadId: string, text: string) => Effect.Effect<void>;
  /** The threads' views changed (their running jobs). */
  readonly changed: Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly readTail?: (path: string) => Promise<string>;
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
  /** Adds a running board job (board_run_job) to the thread's view. */
  readonly track: (threadId: string, job: BackgroundJob) => Effect.Effect<void>;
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
    live.set(threadId, [...list, job]);
    return true;
  };
  const dropLive = (threadId: string, jobId: string) => {
    const list = live.get(threadId);
    if (list === undefined || !list.some((j) => j.id === jobId)) return false;
    const next = list.filter((j) => j.id !== jobId);
    if (next.length === 0) live.delete(threadId);
    else live.set(threadId, next);
    return true;
  };

  /** Records a running shell or subagent job (once per tool call); its row's id. */
  const start = (threadId: string, kind: "shell" | "subagent", toolCallId: string, command: string) =>
    Effect.gen(function* () {
      if (ended.has(toolCallId)) return;
      const existing = yield* deps.withDb(Jobs.byToolCall(threadId, toolCallId));
      if (existing !== undefined && existing.state === "running") return;
      const id = randomUUID();
      const startedAt = iso();
      yield* deps.withDb(Jobs.insert({ id, threadId, kind, toolCallId, command, startedAt }));
      addLive(threadId, { id, kind, command, startedAt, state: "running" });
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
      yield* deps.withDb(Jobs.end(row.id, { state, at: iso(), outputFile: outputFile ?? null }));
      if (dropLive(threadId, row.id)) yield* deps.changed;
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
            const named = shortCommand(command);
            yield* deps.withDb(Jobs.setCommand(existing.id, named));
            const list = live.get(threadId);
            if (list !== undefined) live.set(threadId, list.map((j) => (j.id === existing.id ? { ...j, command: named } : j)));
            yield* deps.changed;
          }
          return;
        }
        yield* start(threadId, "shell", event.toolCallId, shortCommand(command));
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
          yield* start(threadId, "subagent", event.toolCallId, shortCommand(event.description || "Subagent"));
          return;
        }
        yield* finish(threadId, event.toolCallId, event.state);
      }
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background job not recorded`)));

  const shell: BackgroundJobs["shell"] = (threadId, signal) =>
    (signal.state === "running"
      ? Effect.gen(function* () {
          // The task frame can come before the turn stored its `Bash` call: its command comes then.
          const existing = yield* deps.withDb(Jobs.byToolCall(threadId, signal.toolCallId));
          if (existing === undefined) yield* start(threadId, "shell", signal.toolCallId, "background command");
        })
      : finish(threadId, signal.toolCallId, signal.state, signal.outputFile)
    ).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} background shell not recorded`)));

  const cut: BackgroundJobs["cut"] = (threadId, reason) =>
    Effect.gen(function* () {
      const rows = (yield* deps.withDb(Jobs.running(threadId))).filter((r) => r.kind !== "board");
      const words = CUT_REASONS[reason];
      const cutOnes: string[] = [];
      for (const row of rows) {
        const did = yield* deps.withDb(Jobs.end(row.id, { state: "cut", at: iso(), reason: words }));
        dropLive(threadId, row.id);
        if (did) cutOnes.push(row.command);
      }
      if (cutOnes.length === 0) return 0;
      yield* deps.changed;
      const line = cutLine(cutOnes, words);
      yield* deps.log(`thread ${threadId} ${cutOnes.length} background job(s) cut (${reason})`);
      yield* deps.chatLine(threadId, line).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} cut line not written`)));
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
    turnNote,
    running: (threadId) => live.get(threadId) ?? [],
    count: () => [...live.values()].reduce((n, jobs) => n + jobs.length, 0),
    track: (threadId, job) => Effect.suspend(() => (addLive(threadId, job) ? deps.changed : Effect.void)),
    untrack: (threadId, jobId) => Effect.suspend(() => (dropLive(threadId, jobId) ? deps.changed : Effect.void)),
    forget: (threadId) =>
      Effect.suspend(() => {
        live.delete(threadId);
        expected.delete(threadId);
        return deps.withDb(Jobs.removeThread(threadId)).pipe(Effect.catchCause(() => Effect.void));
      }),
  };
};
