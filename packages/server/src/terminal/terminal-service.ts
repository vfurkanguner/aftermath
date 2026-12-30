import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, constants as osConstants } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type AccountContext,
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
  type TerminalHoldEvent,
  type TerminalInfo,
  TerminalInputTooLarge,
  type Actor,
  TerminalNotFound,
  TerminalUnavailable,
} from "@aftermath/contracts";
import { type Cause, Context, Effect, Layer, Queue, Schedule, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { type IDisposable, type IPty, spawn } from "node-pty";
import { remoteUsed } from "../remote/remote-stats.js";
import { workdirFor } from "../workdir.js";
import { shellEnv } from "./env.js";
import { openPidRecord } from "./pid-record.js";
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
 *   tty, so no hangup reaches it. Every PTY pid is recorded in `<dataDir>/terminal-pids` while it
 *   lives; the next server of the same data dir kills such leftovers (`openPidRecord`), and only
 *   recorded ones;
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
  /**
   * Open `HoldTerminal` streams (a view-less keep-alive each): while any is open the reaper
   * skips the entry. Each queue gets the `exit` and is ended when the shell ends or is dropped.
   */
  holds: Set<Queue.Queue<ExitInfo, Cause.Done>>;
  /** When the last attachment or hold went away (or the open, when none ever came). */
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
  /** The highest applied `WriteTerminal.seq`, across all attachments; 0 = none yet. */
  lastSeq: number;
  /** When someone last typed into it, or opened it. */
  typedAt: number;
}

/** Output this long after the last keystroke still counts as someone using this host (a build they watch). */
const WATCHED_MS = 3 * 60 * 60_000;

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
    /** A remote account opening it (remote-access Task 11): on its info and a `terminal_opens` row. */
    readonly actor?: Actor | undefined;
  }) => Effect.Effect<TerminalInfo, NotFound | TerminalUnavailable>;
  /**
   * A PTY running an account's agent CLI action (`auth login|logout`) in `homedir()`, with the
   * same lifecycle, TTL and scrollback as a project terminal. `command` is built by the account
   * CLI (`accounts/account-cli.ts`): the recipe's argv and the account's credential-free env.
   */
  readonly openAccountTerminal: (
    account: AccountContext,
    command: AccountCommand,
    size: { readonly cols: number; readonly rows: number },
  ) => Effect.Effect<TerminalInfo, TerminalUnavailable>;
  /** One `replay`, then live `data`, then `exit`. The last attach wins. */
  readonly attach: (terminalId: string) => Stream.Stream<TerminalEvent, TerminalNotFound>;
  /**
   * Keeps the PTY from the detached-TTL reaper while the stream is open, with no output: emits
   * `exit` once when the shell ends, then ends. Holds never touch the attachment.
   */
  readonly hold: (terminalId: string) => Stream.Stream<TerminalHoldEvent, TerminalNotFound>;
  /**
   * Fails `TerminalBusy` while the shell holds `TERMINAL_INPUT_QUEUE_MAX_BYTES` unread. A `seq` at
   * or below the terminal's last applied one is a duplicate: ignored, success.
   */
  readonly write: (
    terminalId: string,
    data: string,
    seq?: number,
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
  /**
   * AFT-657: whether the desktop's window is open. While it is closed (the app runs in the menu
   * bar) no terminal is reaped for having no viewer; once it opens again each has the whole TTL to
   * be shown.
   */
  readonly setWindowOpen: (open: boolean) => void;
}

/** An executable, its argv after the executable, and the complete env it runs with. */
export interface AccountCommand {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string>;
}

export class TerminalService extends Context.Service<TerminalService, TerminalServiceShape>()(
  "aftermath/TerminalService",
) {}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.trunc(value)));

/** node-pty's `spawn-helper` (macOS only: elsewhere it forks by itself), resolved from its own folder. */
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

/** The longest tail of `text` that fits in `maxBytes` of UTF-8, never splitting a character (O(N) without per-char slices). */
const tailWithinBytes = (text: string, maxBytes: number): string => {
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const code = text.charCodeAt(start);
    let size: number;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) {
        start -= 1;
        size = 4;
      } else {
        size = 3;
      }
    } else {
      size = 3;
    }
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

export const terminalServiceLayer = (
  dataDir: string,
): Layer.Layer<TerminalService, never, SqlClient.SqlClient> =>
  Layer.effect(
    TerminalService,
    Effect.gen(function* () {
      // Before any spawn: sweep this data dir's recorded leftovers, then record afresh.
      const { store: pidRecord, swept } = yield* Effect.promise(() => openPidRecord(dataDir, log));
      if (swept > 0) log(`terminal sweep killed ${swept} recorded leftover(s)`);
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
        if (Date.now() - entry.typedAt < WATCHED_MS) remoteUsed();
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
        pidRecord.remove(entry.info.pid);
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
        for (const hold of entry.holds) {
          Queue.offerUnsafe(hold, exit);
          Queue.endUnsafe(hold);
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
        for (const hold of entry.holds) Queue.endUnsafe(hold);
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

      /** Fails `helper-not-executable` when node-pty's helper lost its exec bit, `limit` when full. */
      const preflight = Effect.gen(function* () {
        if (liveCount() >= TERMINAL_MAX_OPEN) {
          return yield* new TerminalUnavailable({ reason: "limit" });
        }
        // Only node-pty's macOS build starts the shell through a helper.
        const helper = helperPath();
        const helperOk =
          process.platform !== "darwin" ||
          helper !== null &&
          (yield* Effect.promise(() =>
            access(helper, fsConstants.X_OK).then(
              () => true,
              () => false,
            ),
          ));
        // Never chmod at runtime: a packaging that lost the exec bit is reported, not patched.
        if (!helperOk) return yield* new TerminalUnavailable({ reason: "helper-not-executable" });
      });

      /**
       * Spawns the PTY and registers it: the one lifecycle (TTL, scrollback, pid record, close)
       * every terminal shares. `file`/`args` never reach a log line.
       */
      const spawnEntry = (spec: {
        readonly file: string;
        readonly args: ReadonlyArray<string>;
        readonly cwd: string;
        readonly env: Record<string, string>;
        readonly cols: number;
        readonly rows: number;
        readonly owner: Pick<TerminalInfo, "projectId" | "threadId" | "accountId" | "actor">;
      }) =>
        Effect.gen(function* () {
          // Checked again right before the spawn: another open may have run during the awaits.
          if (liveCount() >= TERMINAL_MAX_OPEN) {
            return yield* new TerminalUnavailable({ reason: "limit" });
          }
          let pty: IPty;
          try {
            pty = spawn(spec.file, [...spec.args], {
              name: TERMINAL_NAME,
              cols: clamp(spec.cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
              rows: clamp(spec.rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS),
              cwd: spec.cwd,
              env: spec.env,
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
              projectId: spec.owner.projectId,
              ...(spec.owner.accountId === undefined ? {} : { accountId: spec.owner.accountId }),
              threadId: spec.owner.threadId,
              pid: pty.pid,
              shell: basename(spec.file),
              ...(spec.owner.actor === undefined ? {} : { actor: spec.owner.actor }),
            },
            pty,
            subscriptions: [],
            ring: [],
            ringBytes: 0,
            truncated: false,
            attachment: null,
            holds: new Set(),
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
            lastSeq: 0,
            typedAt: Date.now(),
          };
          entry.subscriptions = [
            pty.onData((data) => onData(entry, data)),
            pty.onExit(({ exitCode, signal }) => onExit(entry, exitCode, signal)),
          ];
          entries.set(terminalId, entry);
          // Recorded before the open returns, so a server killed from here on leaves it sweepable.
          yield* Effect.promise(() => pidRecord.add(pty.pid));
          if (ptyWriteQueue(pty) === undefined) {
            log(`terminal ${terminalId} input backpressure unavailable (node-pty internals)`);
          }
          log(`terminal ${terminalId} opened (pid ${pty.pid})`);
          return entry.info;
        });

      /** Who opened a terminal, when a remote account did (0019 `terminal_opens`). */
      const recordOpen = (terminalId: string, projectId: string, actor: Actor) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO terminal_opens (terminal_id, project_id, opened_at, actor)
            VALUES (${terminalId}, ${projectId}, ${new Date().toISOString()}, ${JSON.stringify(actor)})`;
        }).pipe(Effect.provideContext(db), Effect.orDie);

      const open: TerminalServiceShape["open"] = ({ projectId, threadId, cols, rows, actor }) =>
        Effect.gen(function* () {
          const workdir = yield* workdirFor(projectId, threadId).pipe(Effect.provideContext(db));
          const isDirectory = yield* Effect.promise(() =>
            stat(workdir.path).then(
              (stats) => stats.isDirectory(),
              () => false,
            ),
          );
          // A removed (or being removed) card worktree is gone for a terminal too.
          const removed = workdir.kind === "worktree" && workdir.state !== "active";
          if (!isDirectory || removed)
            return yield* new TerminalUnavailable({ reason: "cwd-missing" });
          yield* preflight;
          const env = shellEnv(process.env);
          const shell = yield* Effect.promise(() => resolveShell(env));
          const info = yield* spawnEntry({
            file: shell.file,
            args: shell.args,
            cwd: workdir.path,
            env,
            cols,
            rows,
            owner: { projectId, threadId: threadId ?? null, ...(actor === undefined ? {} : { actor }) },
          });
          if (actor !== undefined) {
            // A record, never a reason for an open shell to be refused (its PTY already runs).
            yield* recordOpen(info.terminalId, projectId, actor).pipe(
              Effect.catchCause(() => Effect.sync(() => log(`terminal ${info.terminalId} attribution not recorded`))),
            );
          }
          return info;
        });

      // No project, no shell: the account's CLI action runs directly in the owner's home. The
      // command (file, argv, env) comes from the agent's account recipe, never from the account
      // name; its env already has every credential key removed and the account's own added.
      const openAccountTerminal: TerminalServiceShape["openAccountTerminal"] = (
        account,
        command,
        size,
      ) =>
        Effect.gen(function* () {
          yield* preflight;
          return yield* spawnEntry({
            file: command.file,
            args: command.args,
            cwd: homedir(),
            env: command.env,
            cols: size.cols,
            rows: size.rows,
            owner: { projectId: null, threadId: null, accountId: account.id },
          });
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
                  lastAppliedSeq: entry.lastSeq,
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

      const hold: TerminalServiceShape["hold"] = (terminalId) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<ExitInfo, Cause.Done>();
            yield* Effect.acquireRelease(
              Effect.suspend(() => {
                const entry = entries.get(terminalId);
                if (entry === undefined || entry.closeDone !== null) {
                  return Effect.fail(new TerminalNotFound({ terminalId }));
                }
                if (entry.exit !== null) {
                  // Ended already: report it and end; nothing is held.
                  Queue.offerUnsafe(queue, entry.exit);
                  Queue.endUnsafe(queue);
                  return Effect.succeed(null);
                }
                entry.holds.add(queue);
                return Effect.succeed(entry);
              }),
              (entry) =>
                Effect.sync(() => {
                  if (entry !== null && entry.holds.delete(queue)) {
                    // The TTL counts from the moment nothing holds or views the PTY any more.
                    if (entry.holds.size === 0 && entry.attachment === null) {
                      entry.detachedAt = Date.now();
                    }
                  }
                  Queue.shutdownUnsafe(queue);
                }),
            );
            return Stream.fromQueue(queue).pipe(
              Stream.map((exit): TerminalHoldEvent => ({ type: "exit", ...exit })),
            );
          }),
        );

      const write: TerminalServiceShape["write"] = (terminalId, data, seq) =>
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
            // A retry of a write already applied (its reply was lost with the socket).
            if (seq !== undefined && seq <= entry.lastSeq) return Effect.void;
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
            entry.typedAt = Date.now();
            entry.input.push(data);
            entry.inputBytes += bytes;
            if (seq !== undefined) entry.lastSeq = seq;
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
      let windowOpen = true;
      const setWindowOpen = (next: boolean): void => {
        if (next && !windowOpen) for (const entry of entries.values()) entry.detachedAt = Date.now();
        windowOpen = next;
      };
      const reap = Effect.suspend(() => {
        if (!windowOpen) return Effect.void;
        const now = Date.now();
        const stale: string[] = [];
        for (const [terminalId, entry] of entries) {
          if (
            entry.attachment === null &&
            entry.holds.size === 0 &&
            entry.closeDone === null &&
            now - Math.max(entry.detachedAt, entry.endedAt) >= TERMINAL_DETACHED_TTL_MS
          ) {
            stale.push(terminalId);
          }
        }
        return Effect.forEach(stale, close, { concurrency: "unbounded", discard: true });
      });
      yield* reap.pipe(Effect.repeat(Schedule.spaced(REAPER_EVERY)), Effect.forkScoped);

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
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("exit", killAllNow)),
        () => Effect.sync(() => process.off("exit", killAllNow)),
      );

      // Server shutdown: every PTY at once, including closes already in flight, then wait for
      // the grace kills.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...entries.keys()], close, {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.andThen(Effect.promise(() => pidRecord.flush()))),
      );

      return {
        open,
        openAccountTerminal,
        attach,
        hold,
        write,
        resize,
        close,
        list,
        count: liveCount,
        setWindowOpen,
      } satisfies TerminalServiceShape;
    }),
  );
