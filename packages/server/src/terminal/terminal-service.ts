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
  TERMINAL_KILL_GRACE_MS,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_OPEN,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_PAUSE_BYTES,
  TERMINAL_RESUME_BYTES,
  TERMINAL_SCROLLBACK_BYTES,
  type TerminalEvent,
  type TerminalInfo,
  TerminalInputTooLarge,
  TerminalNotFound,
  TerminalUnavailable,
} from "@aftermath/contracts";
import { type Cause, Context, Effect, Layer, Option, Queue, Schedule, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { type IDisposable, type IPty, spawn } from "node-pty";
import { workdirFor } from "../workdir.js";
import { shellEnv } from "./env.js";
import { resolveShell } from "./shell.js";

/*
 * Integrated-terminal PTYs. A PTY is full shell access as the owner, so:
 * - terminal input and output go nowhere but the PTY and the attach stream: never a log line,
 *   an error, or any other store (logs carry only the id, pid, exit code and counts);
 * - the shell's env never holds an `AFTERMATH_*` variable (`shellEnv`);
 * - every PTY dies on close, on the reaper's TTL and on the layer's finalizer (server shutdown).
 *   A server that dies without its finalizer closes every PTY master with it, and the kernel's
 *   hangup reaches each shell.
 */

const REAPER_EVERY = "10 seconds";
const TERMINAL_NAME = "xterm-256color";
const SIGHUP = "SIGHUP";
const SIGKILL = "SIGKILL";
const SIGKILL_NUMBER = osConstants.signals.SIGKILL;
const ESC = "\x1b";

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
  closing: boolean;
  readonly exited: Promise<void>;
  readonly markExited: () => void;
}

export interface TerminalServiceShape {
  readonly open: (input: {
    readonly projectId: string;
    readonly threadId: string | undefined;
    readonly cols: number;
    readonly rows: number;
  }) => Effect.Effect<TerminalInfo, NotFound | TerminalUnavailable>;
  /** One `replay`, then live `data`, then `exit`. The last attach wins. */
  readonly attach: (terminalId: string) => Stream.Stream<TerminalEvent, TerminalNotFound>;
  readonly write: (
    terminalId: string,
    data: string,
  ) => Effect.Effect<void, TerminalNotFound | TerminalInputTooLarge>;
  readonly resize: (
    terminalId: string,
    cols: number,
    rows: number,
  ) => Effect.Effect<void, TerminalNotFound>;
  /** Idempotent: an unknown id is a no-op. Resolves once the shell is gone. */
  readonly close: (terminalId: string) => Effect.Effect<void>;
  /** Live PTYs only. */
  readonly list: Effect.Effect<ReadonlyArray<TerminalInfo>>;
  /** Live PTYs, for `GetServerStats`. */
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

export const terminalServiceLayer: Layer.Layer<TerminalService, never, SqlClient.SqlClient> =
  Layer.effect(
    TerminalService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      /** Live terminals and ended ones still inside their TTL; `closing` ones are already gone. */
      const entries = new Map<string, Entry>();

      const liveCount = (): number => {
        let n = 0;
        for (const entry of entries.values()) if (entry.exit === null) n += 1;
        return n;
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
        if (!entry.closing && entry.exit === null) end(entry, entry.reported);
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
          const shell = resolveShell(env);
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
            closing: false,
            exited,
            markExited,
          };
          entry.subscriptions = [
            pty.onData((data) => onData(entry, data)),
            pty.onExit(({ exitCode, signal }) => onExit(entry, exitCode, signal)),
          ];
          entries.set(terminalId, entry);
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
            const { entry, attachment, replay } = yield* Effect.acquireRelease(
              // One synchronous block: the snapshot and the live registration see the same
              // output boundary, so replay + live is gapless and has no duplicate.
              Effect.suspend(() => {
                const entry = entries.get(terminalId);
                if (entry === undefined) return Effect.fail(new TerminalNotFound({ terminalId }));
                const previous = entry.attachment;
                // Last attach wins: a moved or reloaded view may mount before the old one unmounts.
                if (previous !== null) Queue.endUnsafe(previous.queue);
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
                return Effect.succeed({ entry, attachment, replay });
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
            return Stream.make(replay).pipe(Stream.concat(live(entry, attachment)));
          }),
        );

      const write: TerminalServiceShape["write"] = (terminalId, data) =>
        Effect.suspend((): Effect.Effect<void, TerminalNotFound | TerminalInputTooLarge> => {
          const entry = entries.get(terminalId);
          if (entry === undefined) return Effect.fail(new TerminalNotFound({ terminalId }));
          const bytes = Buffer.byteLength(data);
          if (bytes > TERMINAL_INPUT_MAX_BYTES) {
            return Effect.fail(new TerminalInputTooLarge({ bytes, max: TERMINAL_INPUT_MAX_BYTES }));
          }
          // An ended shell still shown in its view: the keystroke has nowhere to go.
          if (entry.pty === null) return Effect.void;
          try {
            entry.pty.write(data);
          } catch {
            // The PTY closed under us; its exit arrives through `onExit`.
          }
          return Effect.void;
        });

      const resize: TerminalServiceShape["resize"] = (terminalId, cols, rows) =>
        Effect.suspend((): Effect.Effect<void, TerminalNotFound> => {
          const entry = entries.get(terminalId);
          if (entry === undefined) return Effect.fail(new TerminalNotFound({ terminalId }));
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

      const close: TerminalServiceShape["close"] = (terminalId) =>
        Effect.suspend(() => {
          const entry = entries.get(terminalId);
          if (entry === undefined) return Effect.void;
          entries.delete(terminalId);
          const pty = entry.pty;
          if (pty === null) {
            drop(entry);
            return Effect.void;
          }
          entry.closing = true;
          const pid = entry.info.pid;
          try {
            pty.kill(SIGHUP);
          } catch {
            // Already gone.
          }
          return Effect.promise(() => entry.exited).pipe(
            Effect.timeoutOption(TERMINAL_KILL_GRACE_MS),
            Effect.map((outcome) => {
              let exit = entry.reported;
              if (Option.isNone(outcome) && isAlive(pid)) {
                try {
                  process.kill(pid, SIGKILL);
                } catch {
                  // It exited between the check and the kill.
                }
                exit = { exitCode: null, signal: SIGKILL_NUMBER };
              }
              end(entry, exit ?? { exitCode: null, signal: null });
              drop(entry);
            }),
          );
        });

      const list: TerminalServiceShape["list"] = Effect.sync(() =>
        [...entries.values()].filter((entry) => entry.exit === null).map((entry) => entry.info),
      );

      // Closes a live PTY nobody attached to within the TTL (a reload with a stale layout, a
      // window closed without quitting), and forgets an ended one nobody came back to see.
      const reap = Effect.suspend(() => {
        const now = Date.now();
        const stale: string[] = [];
        for (const [terminalId, entry] of entries) {
          if (
            entry.attachment === null &&
            now - Math.max(entry.detachedAt, entry.endedAt) >= TERMINAL_DETACHED_TTL_MS
          ) {
            stale.push(terminalId);
          }
        }
        return Effect.forEach(stale, close, { concurrency: "unbounded", discard: true });
      });
      yield* reap.pipe(Effect.repeat(Schedule.spaced(REAPER_EVERY)), Effect.forkScoped);

      // Server shutdown: every PTY at once, then wait for the grace kills.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...entries.keys()], close, { concurrency: "unbounded", discard: true }),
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
