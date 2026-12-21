import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

/*
 * Agent import (spec §3): the SDK's session readers resolve the config dir only from
 * `process.env.CLAUDE_CONFIG_DIR` (verified in sdk.mjs @ 0.3.332; there is no `configDir` option).
 * The server's own env is never touched: every call runs in a short-lived worker thread created
 * with its OWN env object, holding only that account's `CLAUDE_CONFIG_DIR` (none for the default
 * account, whose transcripts are under the user's `~/.claude`). The worker imports the SDK, makes
 * one call, posts the JSON result and is terminated.
 *
 * Transcripts are user content, read only through the SDK's session functions (`listSessions`,
 * `getSessionMessages`, `forkSession`): nothing here opens a file of the config dir.
 */

/** The fields of the SDK's `SDKSessionInfo` this feature reads. */
export interface SessionInfo {
  readonly sessionId: string;
  readonly summary: string;
  readonly lastModified: number;
  readonly customTitle?: string | undefined;
  readonly firstPrompt?: string | undefined;
  readonly gitBranch?: string | undefined;
  readonly cwd?: string | undefined;
}

/** The SDK's `SessionMessage`, plus the `timestamp` the readers add. */
export interface SessionMessage {
  readonly type: "user" | "assistant" | "system";
  readonly uuid: string;
  readonly session_id: string;
  readonly message: unknown;
  readonly parent_tool_use_id: string | null;
  readonly timestamp?: string | undefined;
}

/** Which config dir to read: an account's own, or `null` for the default account's `~/.claude`. */
export interface ReaderAccount {
  readonly configDir: string | null;
}

/** The seam: the real one is `workerSessionReader`; tests hand in their own. */
export interface SessionReader {
  /** Every session for `dir` and its git worktrees, programmatic (SDK) sessions left out. */
  readonly list: (account: ReaderAccount, dir: string) => Promise<ReadonlyArray<SessionInfo>>;
  /** One session's info, or null when it is gone. */
  readonly info: (account: ReaderAccount, dir: string, sessionId: string) => Promise<SessionInfo | null>;
  /** One session's messages, oldest first, at most `limit` (0: all). */
  readonly messages: (account: ReaderAccount, dir: string, sessionId: string, limit: number) => Promise<ReadonlyArray<SessionMessage>>;
  /**
   * The newest `max` messages, oldest first, and how many the session holds. The slice is taken in
   * the worker: only what is kept crosses back (a long session never reaches the server whole).
   */
  readonly tail: (account: ReaderAccount, dir: string, sessionId: string, max: number) => Promise<SessionTail>;
  /** A resumable copy of the session; its new id. */
  readonly fork: (account: ReaderAccount, dir: string, sessionId: string) => Promise<string>;
}

export interface SessionTail {
  readonly messages: ReadonlyArray<SessionMessage>;
  readonly total: number;
}

/** A worker call that has not answered within this many ms fails. */
export const READER_TIMEOUT_MS = 15_000;
/** An import's read of a whole session (`tail`) may take this long: a long transcript is parsed whole. */
export const READER_TAIL_TIMEOUT_MS = 60_000;

type Op =
  | { readonly op: "list"; readonly dir: string }
  | { readonly op: "info"; readonly dir: string; readonly sessionId: string }
  | { readonly op: "messages"; readonly dir: string; readonly sessionId: string; readonly limit: number }
  | { readonly op: "tail"; readonly dir: string; readonly sessionId: string; readonly max: number }
  | { readonly op: "fork"; readonly dir: string; readonly sessionId: string };

/**
 * The worker's whole program (CommonJS, `eval: true`): the SDK module is loaded by URL with a
 * dynamic import. Only data crosses back: plain JSON, or an error's message.
 */
/** Idle time before a pooled Claude SDK worker is terminated to free memory. */
const WORKER_IDLE_MS = 30_000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const sdkPromise = import(workerData.sdkUrl);
sdkPromise.catch(() => {});
parentPort.on("message", async (msg) => {
  const { id, call } = msg;
  try {
    const sdk = await sdkPromise;
    let value;
    switch (call.op) {
      case "list":
        value = await sdk.listSessions({ dir: call.dir, includeProgrammatic: false, includeWorktrees: true });
        break;
      case "info":
        value = (await sdk.getSessionInfo(call.sessionId, { dir: call.dir })) ?? null;
        break;
      case "messages":
        value = await sdk.getSessionMessages(call.sessionId, call.limit > 0 ? { dir: call.dir, limit: call.limit } : { dir: call.dir });
        break;
      case "tail": {
        const all = await sdk.getSessionMessages(call.sessionId, { dir: call.dir });
        value = { messages: all.length > call.max ? all.slice(-call.max) : all, total: all.length };
        break;
      }
      case "fork":
        value = (await sdk.forkSession(call.sessionId, { dir: call.dir })).sessionId;
        break;
      default:
        throw new Error("unknown op");
    }
    try {
      parentPort.postMessage({ id, ok: true, value: value ?? null });
    } catch {
      parentPort.postMessage({ id, ok: true, value: JSON.parse(JSON.stringify(value ?? null)) });
    }
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: String((error && error.message) || error) });
  }
});
`;

let sdkUrlCache: string | undefined;
/** The SDK's entry as a file URL, resolved as the adapter resolves it (a runtime external). */
const sdkUrl = (): string => {
  sdkUrlCache ??= pathToFileURL(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")).href;
  return sdkUrlCache;
};

/** The worker's env: only the account's config dir. Never the server's env (its own CLAUDE_CONFIG_DIR included). */
export const readerEnv = (account: ReaderAccount): Record<string, string> =>
  account.configDir === null ? {} : { CLAUDE_CONFIG_DIR: account.configDir };

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PooledWorker {
  readonly key: string;
  readonly worker: Worker;
  readonly pending: Map<number, PendingCall>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  dead: boolean;
}

const pool = new Map<string, PooledWorker>();
let nextCallId = 1;

const disposePooled = (entry: PooledWorker, reason?: Error): void => {
  if (entry.dead) return;
  entry.dead = true;
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (pool.get(entry.key) === entry) pool.delete(entry.key);
  const err = reason ?? new Error("session reader worker closed");
  for (const [, p] of entry.pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  entry.pending.clear();
  void entry.worker.terminate();
};

const armIdle = (entry: PooledWorker): void => {
  if (entry.dead || entry.pending.size > 0) return;
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => disposePooled(entry), WORKER_IDLE_MS);
  entry.idleTimer.unref();
};

const pooledWorkerFor = (account: ReaderAccount, lane: "fast" | "tail"): PooledWorker => {
  const key = `${account.configDir ?? ""}\u0000${lane}`;
  const existing = pool.get(key);
  if (existing !== undefined && !existing.dead) {
    if (existing.idleTimer !== null) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    env: readerEnv(account),
    workerData: { sdkUrl: sdkUrl() },
    // A transcript store can be large; the pooled worker serves one account's reads sequentially/concurrently.
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
  worker.unref();
  const entry: PooledWorker = { key, worker, pending: new Map(), idleTimer: null, dead: false };
  worker.on("message", (msg: { id: number; ok: true; value: unknown } | { id: number; ok: false; message: string }) => {
    const req = entry.pending.get(msg.id);
    if (req === undefined) return;
    entry.pending.delete(msg.id);
    clearTimeout(req.timer);
    if (msg.ok) req.resolve(msg.value);
    else req.reject(new Error(msg.message));
    armIdle(entry);
  });
  worker.on("error", (error) => disposePooled(entry, error instanceof Error ? error : new Error(String(error))));
  worker.on("exit", (code) => disposePooled(entry, new Error(`session reader exited (${code})`)));
  pool.set(key, entry);
  return entry;
};

const runInWorker = <A>(account: ReaderAccount, call: Op, timeoutMs: number): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    const entry = pooledWorkerFor(account, call.op === "tail" ? "tail" : "fast");
    const id = nextCallId++;
    const timer = setTimeout(() => {
      if (!entry.pending.delete(id)) return;
      // A timed-out call may have wedged the worker; evict and terminate so future calls get a clean isolate.
      disposePooled(entry, new Error("session reader timed out"));
      reject(new Error("session reader timed out"));
    }, timeoutMs);
    entry.pending.set(id, {
      resolve: (v) => resolve(v as A),
      reject,
      timer,
    });
    entry.worker.postMessage({ id, call });
  });

export const workerSessionReader = (timeoutMs: number = READER_TIMEOUT_MS, tailTimeoutMs: number = READER_TAIL_TIMEOUT_MS): SessionReader => ({
  list: (account, dir) => runInWorker(account, { op: "list", dir }, timeoutMs),
  info: (account, dir, sessionId) => runInWorker(account, { op: "info", dir, sessionId }, timeoutMs),
  messages: (account, dir, sessionId, limit) => runInWorker(account, { op: "messages", dir, sessionId, limit }, timeoutMs),
  tail: (account, dir, sessionId, max) => runInWorker(account, { op: "tail", dir, sessionId, max }, tailTimeoutMs),
  fork: (account, dir, sessionId) => runInWorker(account, { op: "fork", dir, sessionId }, timeoutMs),
});
