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
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const run = async () => {
  const sdk = await import(workerData.sdkUrl);
  const call = workerData.call;
  switch (call.op) {
    case "list":
      return sdk.listSessions({ dir: call.dir, includeProgrammatic: false, includeWorktrees: true });
    case "info":
      return (await sdk.getSessionInfo(call.sessionId, { dir: call.dir })) ?? null;
    case "messages":
      return sdk.getSessionMessages(call.sessionId, call.limit > 0 ? { dir: call.dir, limit: call.limit } : { dir: call.dir });
    case "tail": {
      const all = await sdk.getSessionMessages(call.sessionId, { dir: call.dir });
      return { messages: all.length > call.max ? all.slice(-call.max) : all, total: all.length };
    }
    case "fork":
      return (await sdk.forkSession(call.sessionId, { dir: call.dir })).sessionId;
    default:
      throw new Error("unknown op");
  }
};
run().then(
  (value) => parentPort.postMessage({ ok: true, value: JSON.parse(JSON.stringify(value ?? null)) }),
  (error) => parentPort.postMessage({ ok: false, message: String((error && error.message) || error) }),
);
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

const runInWorker = <A>(account: ReaderAccount, call: Op, timeoutMs: number): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      env: readerEnv(account),
      workerData: { sdkUrl: sdkUrl(), call },
      // A transcript store can be large; the reader holds one session at a time.
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("session reader timed out"))), timeoutMs);
    worker.once("message", (msg: { ok: true; value: A } | { ok: false; message: string }) =>
      finish(() => (msg.ok ? resolve(msg.value) : reject(new Error(msg.message)))),
    );
    worker.once("error", (error) => finish(() => reject(error)));
    worker.once("exit", (code) => finish(() => reject(new Error(`session reader exited (${code})`))));
  });

export const workerSessionReader = (timeoutMs: number = READER_TIMEOUT_MS, tailTimeoutMs: number = READER_TAIL_TIMEOUT_MS): SessionReader => ({
  list: (account, dir) => runInWorker(account, { op: "list", dir }, timeoutMs),
  info: (account, dir, sessionId) => runInWorker(account, { op: "info", dir, sessionId }, timeoutMs),
  messages: (account, dir, sessionId, limit) => runInWorker(account, { op: "messages", dir, sessionId, limit }, timeoutMs),
  tail: (account, dir, sessionId, max) => runInWorker(account, { op: "tail", dir, sessionId, max }, tailTimeoutMs),
  fork: (account, dir, sessionId) => runInWorker(account, { op: "fork", dir, sessionId }, timeoutMs),
});
