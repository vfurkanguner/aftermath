import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type NotFound,
  TERMINAL_DETACHED_TTL_MS,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_INPUT_QUEUE_MAX_BYTES,
  TERMINAL_KILL_GRACE_MS,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_OPEN,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_PAUSE_BYTES,
  TERMINAL_RESUME_BYTES,
  TERMINAL_SCROLLBACK_BYTES,
  TerminalBusy,
  type TerminalEvent,
  type TerminalInfo,
  TerminalInputTooLarge,
  TerminalNotFound,
  TerminalUnavailable,
} from "@aftermath/contracts";
import { type Cause, Context, Effect, Layer, Queue, Schedule, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { type IDisposable, type IPty, spawn } from "node-pty";
import { workdirFor } from "../workdir.js";
import { shellEnv } from "./env.js";
import { resolveShell } from "./shell.js";

/*
 * Integrated-terminal PTYs. A PTY is full shell access as the owner, so:
 * - terminal input and output go nowhere but the PTY and the attach stream: never a log line,
 *   an error, or any other store (logs carry only the id, pid, exit code and counts);
 * - the shell's env never holds an `AFTERMATH_*` or `ELECTRON_*` variable (`shellEnv`);
 * - every PTY dies on close, on the reaper's TTL and on the layer's finalizer (server shutdown).
 *   A server that dies without its finalizer closes every PTY master with it, and the kernel's
 *   hangup reaches each shell. Known gap (node-pty): a server SIGKILLed within milliseconds of an
 *   open can leave that PTY's `spawn-helper` blocked in `open(slave)` before it has a controlling
 *   tty, so no hangup reaches it; the next server's boot sweep (`sweepOrphanedHelpers`) kills it;
 * - memory is bounded both ways: output pauses the PTY past `TERMINAL_PAUSE_BYTES` unacked, input
 *   fails `TerminalBusy` past `TERMINAL_INPUT_QUEUE_MAX_BYTES` not yet taken by the PTY, and
 *   ended terminals kept for replay are capped in count and bytes.
 *
 * Scope of "no orphans" (ruled expected, as in Terminal.app): close and the reaper signal the
 * shell (SIGHUP, then SIGKILL after the grace). Plain `&` jobs die through the shell's HUP
 * forwarding. `nohup`, `disown`, `setsid` daemons and children of a shell that ignores HUP are the
 * owner's explicit choice to outlive the terminal and survive it.
 */

const REAPER_EVERY = "10 seconds";
const TERMINAL_NAME = "xterm-256color";
const SIGHUP = "SIGHUP";
const SIGKILL = "SIGKILL";
const SIGKILL_NUMBER = osConstants.signals.SIGKILL;
const ESC = "\x1b";
/** How often pending input is handed to node-pty once its own write queue has drained. */
const INPUT_DRAIN_POLL_MS = 5;
/** Ended terminals kept attachable for replay: the oldest are forgotten past either cap. */
const RETAINED_EXITED_MAX = 16;
const RETAINED_EXITED_BYTES = 2_097_152;
/** After a SIGKILL, how long `close` waits for node-pty to reap the shell. */
const KILL_REAP_WAIT_MS = 1_000;

interface ExitInfo {
  readonly exitCode: number | null;
  readonly signal: number | null;
}

type Item =
  | { readonly _tag: "data"; readonly data: string; readonly bytes: number }
  | { readonly _tag: "exit"; readonly exit: ExitInfo };

interface Attachment {
  readonly queue: Queue.Queue<Item, Cause.Done>;
  /** Bytes offered to `queue` and not yet taken by the stream (i.e. not yet sent and acked). */
  queuedBytes: number;
}

interface Chunk {
  data: string;
  bytes: number;
}

interface Entry {
  readonly info: TerminalInfo;
  /** `null` once the shell has ended (exited or closed). */
  pty: IPty | null;
  subscriptions: IDisposable[];
  ring: Chunk[];
  ringBytes: number;
  truncated: boolean;
  attachment: Attachment | null;
  /** When the last attachment went away (or the open, when none ever came). */
  detachedAt: number;
  /** When the shell ended; 0 while it runs. */
  endedAt: number;
  paused: boolean;
  /** Set once the shell ended: the entry stays attachable (replay + exit) until its TTL. */
  exit: ExitInfo | null;
  /** The shell's own exit report, even while `close` is waiting for it. */
  reported: ExitInfo | null;
  /** Set by the first `close`: later closes (and the finalizer) wait on the same promise. */
  closeDone: Promise<void> | null;
  readonly exited: Promise<void>;
  readonly markExited: () => void;
  /** Input not yet handed to node-pty. */
  input: string[];
  /** Input accepted and not yet taken by the PTY: `input` plus what node-pty still holds. */
  inputBytes: number;
  /** The part of `inputBytes` handed to node-pty and not yet drained by it. */
  handedBytes: number;
  drainTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * node-pty 1.1.0 queues every `write` without bound (`CustomWriteStream._writeQueue`, retried on
 * EAGAIN) and exposes no drain event. This narrow accessor is the only reach into its internals:
 * the service hands it the next input only once that queue is empty, and empties it before a kill.
 */
interface PtyWriteInternals {
  readonly _writeStream?: { readonly _writeQueue?: unknown[] };
}
const ptyWriteQueue = (pty: IPty): unknown[] | undefined =>
  (pty as unknown as PtyWriteInternals)._writeStream?._writeQueue;

export interface TerminalServiceShape {
  readonly open: (input: {
    readonly projectId: string;
    readonly threadId: string | undefined;
    readonly cols: number;
    readonly rows: number;
  }) => Effect.Effect<TerminalInfo, NotFound | TerminalUnavailable>;
  /** One `replay`, then live `data`, then `exit`. The last attach wins. */
  readonly attach: (terminalId: string) => Stream.Stream<TerminalEvent, TerminalNotFound>;
  /** Fails `TerminalBusy` while the shell holds `TERMINAL_INPUT_QUEUE_MAX_BYTES` unread. */
  readonly write: (
    terminalId: string,
    data: string,
  ) => Effect.Effect<void, TerminalNotFound | TerminalInputTooLarge | TerminalBusy>;
  readonly resize: (
    terminalId: string,
    cols: number,
    rows: number,
  ) => Effect.Effect<void, TerminalNotFound>;
  /** Idempotent: an unknown id is a no-op. Resolves once the shell is gone. */
  readonly close: (terminalId: string) => Effect.Effect<void>;
  /** Live PTYs only. */
  readonly list: Effect.Effect<ReadonlyArray<TerminalInfo>>;
  /** Live PTYs, including those still inside their close grace, for `GetServerStats`. */
  readonly count: () => number;
}

export class TerminalService extends Context.Service<TerminalService, TerminalServiceShape>()(
  "aftermath/TerminalService",
) {}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.trunc(value)));

/** node-pty's `spawn-helper` for this platform, resolved from node-pty's own folder. */
let helperPathCache: string | null | undefined;
const helperPath = (): string | null => {
  if (helperPathCache !== undefined) return helperPathCache;
  try {
    const entry = createRequire(import.meta.url).resolve("node-pty");
    const root = dirname(dirname(entry));
    // node-pty runs the helper from the unpacked copy when it sits in an asar; so do we.
    helperPathCache = join(
      root,
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper",
    ).replace("app.asar/", "app.asar.unpacked/");
  } catch {
    helperPathCache = null;
  }
  return helperPathCache;
};

/** The longest tail of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
const tailWithinBytes = (text: string, maxBytes: number): string => {
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) start -= 1;
    }
    const size = Buffer.byteLength(text.slice(start, i));
    if (bytes + size > maxBytes) break;
    bytes += size;
    i = start;
  }
  return text.slice(i);
};

/**
 * Where a replay may start: after the first newline, else at the first escape sequence, so a
 * replay rarely starts in the middle of one. Strings never split a character.
 */
const cutToBoundary = (text: string): string => {
  const newline = text.indexOf("\n");
  if (newline !== -1) return text.slice(newline + 1);
  const escape = text.indexOf(ESC);
  return escape > 0 ? text.slice(escape) : text;
};

const pushRing = (entry: Entry, data: string, bytes: number): void => {
  entry.ring.push({ data, bytes });
  entry.ringBytes += bytes;
  if (entry.ringBytes <= TERMINAL_SCROLLBACK_BYTES) return;
  entry.truncated = true;
  while (entry.ringBytes > TERMINAL_SCROLLBACK_BYTES && entry.ring.length > 1) {
    const dropped = entry.ring.shift();
    if (dropped !== undefined) entry.ringBytes -= dropped.bytes;
  }
  const first = entry.ring[0];
  if (first === undefined) return;
  let text = first.data;
  if (entry.ringBytes > TERMINAL_SCROLLBACK_BYTES) {
    // One chunk larger than the whole ring: keep its tail.
    text = tailWithinBytes(text, first.bytes - (entry.ringBytes - TERMINAL_SCROLLBACK_BYTES));
  }
  text = cutToBoundary(text);
  const bytesNow = Buffer.byteLength(text);
  entry.ringBytes -= first.bytes - bytesNow;
  first.data = text;
  first.bytes = bytesNow;
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const log = (line: string): void => console.error(`[server] ${line}`);

const LAUNCHD_PID = 1;
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_BUFFER = 8_388_608;

/**
 * At boot: kill this install's `spawn-helper`s orphaned to launchd. One is left only when a
 * previous server was SIGKILLed while that helper was still in `open(slave)` (before `exec` and
 * before it had a controlling tty), where no hangup can reach it and it blocks forever. A live
 * helper's parent is always its server, never launchd. Returns how many were killed.
 */
const sweepOrphanedHelpers = (): Promise<number> => {
  const helper = helperPath();
  if (helper === null) return Promise.resolve(0);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,comm="],
      { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER },
      (error, stdout) => {
        if (error !== null) return resolve(0);
        let killed = 0;
        for (const line of stdout.split("\n")) {
          const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (match === null || Number(match[2]) !== LAUNCHD_PID || match[3] !== helper) continue;
          try {
            process.kill(Number(match[1]), SIGKILL);
            killed += 1;
          } catch {
            // Gone already.
          }
        }
        resolve(killed);
      },
    );
  });
};

export const terminalServiceLayer: Layer.Layer<TerminalService, never, SqlClient.SqlClient> =
  Layer.effect(
    TerminalService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      /** Live terminals, closing ones (until their shell is gone) and ended ones within TTL. */
      const entries = new Map<string, Entry>();

      /** Every PTY that may still have a process: closing ones count toward the limit. */
      const liveCount = (): number => {
        let n = 0;
        for (const entry of entries.values()) if (entry.exit === null) n += 1;
        return n;
      };

      const scheduleDrain = (entry: Entry): void => {
        entry.drainTimer ??= setTimeout(() => drainInput(entry), INPUT_DRAIN_POLL_MS);
      };

      /** Hands all pending input to node-pty once node-pty has written everything it holds. */
      const drainInput = (entry: Entry): void => {
        entry.drainTimer = null;
        const pty = entry.pty;
        if (pty === null) return;
        const held = ptyWriteQueue(pty);
        if (held !== undefined && held.length > 0) return scheduleDrain(entry);
        entry.inputBytes -= entry.handedBytes;
        entry.handedBytes = 0;
        if (entry.input.length === 0) return;
        const data = entry.input.join("");
        entry.input = [];
        entry.handedBytes = entry.inputBytes;
        try {
          pty.write(data);
        } catch {
          // The PTY closed under us; its exit arrives through `onExit`.
        }
        scheduleDrain(entry);
      };

      /** Before a kill and at the end: nothing more is written, so node-pty never hits EBADF. */
      const stopInput = (entry: Entry): void => {
        if (entry.drainTimer !== null) clearTimeout(entry.drainTimer);
        entry.drainTimer = null;
        entry.input = [];
        entry.inputBytes = 0;
        entry.handedBytes = 0;
        const held = entry.pty === null ? undefined : ptyWriteQueue(entry.pty);
        if (held !== undefined) held.length = 0;
      };

      /** Forgets the oldest ended terminals past `RETAINED_EXITED_MAX` or `RETAINED_EXITED_BYTES`. */
      const enforceRetention = (): void => {
        const ended = [...entries.values()]
          .filter((entry) => entry.exit !== null && entry.closeDone === null)
          .sort((a, b) => a.endedAt - b.endedAt);
        let bytes = 0;
        for (const entry of ended) bytes += entry.ringBytes;
        while (ended.length > RETAINED_EXITED_MAX || bytes > RETAINED_EXITED_BYTES) {
          const oldest = ended.shift();
          if (oldest === undefined) break;
          bytes -= oldest.ringBytes;
          drop(oldest);
        }
      };

      const resumeIfPaused = (entry: Entry): void => {
        if (!entry.paused) return;
        entry.paused = false;
        entry.pty?.resume();
      };

      const onData = (entry: Entry, data: string): void => {
        const bytes = Buffer.byteLength(data);
        pushRing(entry, data, bytes);
        const attachment = entry.attachment;
        if (attachment === null) return;
        attachment.queuedBytes += bytes;
        Queue.offerUnsafe(attachment.queue, { _tag: "data", data, bytes });
        if (!entry.paused && entry.pty !== null && attachment.queuedBytes > TERMINAL_PAUSE_BYTES) {
          entry.paused = true;
          entry.pty.pause();
        }
      };

      /** The shell is over: release node-pty, tell the attachment, keep the ring for replay. */
      const end = (entry: Entry, exit: ExitInfo): void => {
        stopInput(entry);
        for (const subscription of entry.subscriptions) subscription.dispose();
        entry.subscriptions = [];
        entry.pty = null;
        entry.paused = false;
        entry.exit = exit;
        entry.endedAt = Date.now();
        const attachment = entry.attachment;
        if (attachment !== null) {
          Queue.offerUnsafe(attachment.queue, { _tag: "exit", exit });
          Queue.endUnsafe(attachment.queue);
        }
        log(`terminal ${entry.info.terminalId} exited (code ${exit.exitCode ?? "none"})`);
      };

      /** After `close`: nothing in the service references the entry any more. */
      const drop = (entry: Entry): void => {
        entries.delete(entry.info.terminalId);
        entry.ring = [];
        entry.ringBytes = 0;
        const attachment = entry.attachment;
        if (attachment !== null) Queue.endUnsafe(attachment.queue);
      };

      const onExit = (entry: Entry, exitCode: number, signal: number | undefined): void => {
        entry.reported = {
          exitCode,
          signal: signal === undefined || signal === 0 ? null : signal,
        };
        entry.markExited();
        // A closing terminal is finished by `close`, which is waiting for this.
        if (entry.closeDone === null && entry.exit === null) {
          end(entry, entry.reported);
          enforceRetention();
        }
      };

      const open: TerminalServiceShape["open"] = ({ projectId, threadId, cols, rows }) =>
        Effect.gen(function* () {
          const workdir = yield* workdirFor(projectId, threadId).pipe(Effect.provideContext(db));
          const isDirectory = yield* Effect.promise(() =>
            stat(workdir.path).then(
              (stats) => stats.isDirectory(),
              () => false,
            ),
          );
          if (!isDirectory) return yield* new TerminalUnavailable({ reason: "cwd-missing" });
          if (liveCount() >= TERMINAL_MAX_OPEN) {
            return yield* new TerminalUnavailable({ reason: "limit" });
          }
          const helper = helperPath();
          const helperOk =
            helper !== null &&
            (yield* Effect.promise(() =>
              access(helper, fsConstants.X_OK).then(
                () => true,
                () => false,
              ),
            ));
          // Never chmod at runtime: a packaging that lost the exec bit is reported, not patched.
          if (!helperOk) return yield* new TerminalUnavailable({ reason: "helper-not-executable" });
          // Checked again right before the spawn: another open may have run during the awaits.
          if (liveCount() >= TERMINAL_MAX_OPEN) {
            return yield* new TerminalUnavailable({ reason: "limit" });
          }

          const env = shellEnv(process.env);
          const shell = yield* Effect.promise(() => resolveShell(env));
          let pty: IPty;
          try {
            pty = spawn(shell.file, shell.args, {
              name: TERMINAL_NAME,
              cols: clamp(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
              rows: clamp(rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS),
              cwd: workdir.path,
              env,
              encoding: "utf8",
            });
          } catch (error) {
            log(`terminal spawn failed (${error instanceof Error ? error.name : typeof error})`);
            return yield* new TerminalUnavailable({ reason: "spawn-failed" });
          }

          const terminalId = `t-${randomUUID()}`;
          let markExited: () => void = () => {};
          const exited = new Promise<void>((resolve) => {
            markExited = resolve;
          });
          const entry: Entry = {
            info: {
              terminalId,
              projectId,
              threadId: threadId ?? null,
              pid: pty.pid,
              shell: basename(shell.file),
            },
            pty,
            subscriptions: [],
            ring: [],
            ringBytes: 0,
            truncated: false,
            attachment: null,
            detachedAt: Date.now(),
            endedAt: 0,
            paused: false,
            exit: null,
            reported: null,
            closeDone: null,
            exited,
            markExited,
            input: [],
            inputBytes: 0,
            handedBytes: 0,
            drainTimer: null,
          };
          entry.subscriptions = [
            pty.onData((data) => onData(entry, data)),
            pty.onExit(({ exitCode, signal }) => onExit(entry, exitCode, signal)),
          ];
          entries.set(terminalId, entry);
          if (ptyWriteQueue(pty) === undefined) {
            log(`terminal ${terminalId} input backpressure unavailable (node-pty internals)`);
          }
          log(`terminal ${terminalId} opened (pid ${pty.pid})`);
          return entry.info;
        });

      const live = (entry: Entry, attachment: Attachment): Stream.Stream<TerminalEvent> =>
        Stream.fromEffectRepeat(
          // Everything queued since the last pull, coalesced: the RPC server pulls again only
          // after the client acked the previous chunk, so a slow view slows the shell.
          Queue.takeAll(attachment.queue).pipe(
            Effect.map((items) => {
              const events: TerminalEvent[] = [];
              const data: string[] = [];
              for (const item of items) {
                if (item._tag === "data") {
                  data.push(item.data);
                  attachment.queuedBytes -= item.bytes;
                } else {
                  if (data.length > 0) events.push({ type: "data", data: data.splice(0).join("") });
                  events.push({ type: "exit", ...item.exit });
                }
              }
              if (data.length > 0) events.push({ type: "data", data: data.join("") });
              if (
                entry.attachment === attachment &&
                attachment.queuedBytes < TERMINAL_RESUME_BYTES
              ) {
                resumeIfPaused(entry);
              }
              return events;
            }),
          ),
        ).pipe(Stream.flattenIterable);

      const attach: TerminalServiceShape["attach"] = (terminalId) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<Item, Cause.Done>();
            const { entry, attachment, replay, previous } = yield* Effect.acquireRelease(
              // One synchronous block: the snapshot and the live registration see the same
              // output boundary, so replay + live is gapless and has no duplicate.
              Effect.suspend(() => {
                const entry = entries.get(terminalId);
                if (entry === undefined || entry.closeDone !== null) {
                  return Effect.fail(new TerminalNotFound({ terminalId }));
                }
                // Last attach wins: a moved or reloaded view may mount before the old one unmounts.
                const previous = entry.attachment;
                const attachment: Attachment = { queue, queuedBytes: 0 };
                entry.attachment = attachment;
                resumeIfPaused(entry);
                const replay: TerminalEvent = {
                  type: "replay",
                  data: entry.ring.map((chunk) => chunk.data).join(""),
                  truncated: entry.truncated,
                };
                if (entry.exit !== null) {
                  Queue.offerUnsafe(queue, { _tag: "exit", exit: entry.exit });
                  Queue.endUnsafe(queue);
                }
                return Effect.succeed({ entry, attachment, replay, previous });
              }),
              ({ entry, attachment }) =>
                Effect.sync(() => {
                  if (entry.attachment === attachment) {
                    entry.attachment = null;
                    entry.detachedAt = Date.now();
                    resumeIfPaused(entry);
                  }
                  Queue.shutdownUnsafe(attachment.queue);
                }),
            );
            if (previous !== null) {
              // The replaced view gets nothing more: its unsent output is dropped, then it ends.
              yield* Queue.clear(previous.queue).pipe(Effect.ignore);
              Queue.endUnsafe(previous.queue);
            }
            return Stream.make(replay).pipe(Stream.concat(live(entry, attachment)));
          }),
        );

      const write: TerminalServiceShape["write"] = (terminalId, data) =>
        Effect.suspend(
          (): Effect.Effect<void, TerminalNotFound | TerminalInputTooLarge | TerminalBusy> => {
            const entry = entries.get(terminalId);
            if (entry === undefined || entry.closeDone !== null) {
              return Effect.fail(new TerminalNotFound({ terminalId }));
            }
            const bytes = Buffer.byteLength(data);
            if (bytes > TERMINAL_INPUT_MAX_BYTES) {
              return Effect.fail(
                new TerminalInputTooLarge({ bytes, max: TERMINAL_INPUT_MAX_BYTES }),
              );
            }
            // An ended shell still shown in its view: the keystroke has nowhere to go.
            if (entry.pty === null || bytes === 0) return Effect.void;
            if (entry.inputBytes + bytes > TERMINAL_INPUT_QUEUE_MAX_BYTES) {
              return Effect.fail(
                new TerminalBusy({
                  queuedBytes: entry.inputBytes,
                  max: TERMINAL_INPUT_QUEUE_MAX_BYTES,
                }),
              );
            }
            entry.input.push(data);
            entry.inputBytes += bytes;
            if (entry.drainTimer === null) drainInput(entry);
            return Effect.void;
          },
        );

      const resize: TerminalServiceShape["resize"] = (terminalId, cols, rows) =>
        Effect.suspend((): Effect.Effect<void, TerminalNotFound> => {
          const entry = entries.get(terminalId);
          if (entry === undefined || entry.closeDone !== null) {
            return Effect.fail(new TerminalNotFound({ terminalId }));
          }
          if (entry.pty === null) return Effect.void;
          try {
            entry.pty.resize(
              clamp(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
              clamp(rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS),
            );
          } catch {
            // The PTY closed under us; its exit arrives through `onExit`.
          }
          return Effect.void;
        });

      /** Whether the shell's exit was reported within `ms`. */
      const exitedWithin = async (entry: Entry, ms: number): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exited = await Promise.race([
          entry.exited.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
        clearTimeout(timer);
        return exited;
      };

      /** SIGHUP, then SIGKILL after the grace. Plain promises: no fiber can cut the escalation. */
      const shutDown = async (entry: Entry, pty: IPty): Promise<void> => {
        const pid = entry.info.pid;
        stopInput(entry);
        try {
          pty.kill(SIGHUP);
        } catch {
          // Already gone.
        }
        let exit = entry.reported;
        if (!(await exitedWithin(entry, TERMINAL_KILL_GRACE_MS)) && isAlive(pid)) {
          try {
            process.kill(pid, SIGKILL);
          } catch {
            // It exited between the check and the kill.
          }
          // Until node-pty reaps it the killed shell is a zombie that `kill(pid, 0)` still sees;
          // wait for the reap (bounded) so "close resolved" means "the pid is gone".
          const reaped = await exitedWithin(entry, KILL_REAP_WAIT_MS);
          exit =
            reaped && entry.reported !== null
              ? entry.reported
              : { exitCode: null, signal: SIGKILL_NUMBER };
        }
        end(entry, exit ?? { exitCode: null, signal: null });
        drop(entry);
      };

      // The entry stays in `entries` (counted toward the limit, hidden from `list`) until its
      // shell is gone; a second close, the reaper and the finalizer all await the same promise.
      const close: TerminalServiceShape["close"] = (terminalId) =>
        Effect.suspend(() => {
          const entry = entries.get(terminalId);
          if (entry === undefined) return Effect.void;
          if (entry.closeDone === null) {
            const pty = entry.pty;
            if (pty === null) {
              drop(entry);
              return Effect.void;
            }
            entry.closeDone = shutDown(entry, pty);
          }
          const done = entry.closeDone;
          return Effect.promise(() => done);
        });

      const list: TerminalServiceShape["list"] = Effect.sync(() =>
        [...entries.values()]
          .filter((entry) => entry.exit === null && entry.closeDone === null)
          .map((entry) => entry.info),
      );

      // Closes a live PTY nobody attached to within the TTL (a reload with a stale layout, a
      // window closed without quitting), and forgets an ended one nobody came back to see.
      const reap = Effect.suspend(() => {
        const now = Date.now();
        const stale: string[] = [];
        for (const [terminalId, entry] of entries) {
          if (
            entry.attachment === null &&
            entry.closeDone === null &&
            now - Math.max(entry.detachedAt, entry.endedAt) >= TERMINAL_DETACHED_TTL_MS
          ) {
            stale.push(terminalId);
          }
        }
        return Effect.forEach(stale, close, { concurrency: "unbounded", discard: true });
      });
      yield* reap.pipe(Effect.repeat(Schedule.spaced(REAPER_EVERY)), Effect.forkScoped);
      yield* Effect.promise(sweepOrphanedHelpers).pipe(
        Effect.tap((killed) =>
          killed > 0
            ? Effect.sync(() => log(`terminal sweep killed ${killed} orphaned spawn-helper(s)`))
            : Effect.void,
        ),
        Effect.forkScoped,
      );

      // A process exit that skips the finalizer (an uncaught exception, a bare `process.exit`):
      // `exit` listeners run synchronously, so each PTY that may still have a process gets a
      // SIGKILL. A SIGKILL of the server itself runs nothing; the kernel's hangup on the PTY
      // master ends the shells then.
      const killAllNow = (): void => {
        for (const entry of entries.values()) {
          if (entry.exit === null) {
            try {
              process.kill(entry.info.pid, SIGKILL);
            } catch {
              // Already gone.
            }
          }
        }
      };
      process.on("exit", killAllNow);

      // Server shutdown: every PTY at once, including closes already in flight, then wait for
      // the grace kills.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...entries.keys()], close, {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.ensuring(Effect.sync(() => process.off("exit", killAllNow)))),
      );

      return {
        open,
        attach,
        write,
        resize,
        close,
        list,
        count: liveCount,
      } satisfies TerminalServiceShape;
    }),
  );
