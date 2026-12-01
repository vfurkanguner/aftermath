import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./domain.js";
import { NotFound } from "./errors.js";

/*
 * Test-only probes. Browser-safe: Schema and RPC definitions only. Diagnostics carry
 * counts, sizes, timings and states only: never an id, a path, a title, text or a payload.
 */

/** `"1"` turns the server's `GetDiagnostics` on; ignored (and stripped) in a packaged app. */
export const DIAGNOSTICS_ENV = "AFTERMATH_TEST_DIAGNOSTICS";
/** Samples kept per timing ring; older samples are overwritten in a circle. */
export const DIAGNOSTICS_RING = 1024;

/** Computed over the last `DIAGNOSTICS_RING` samples; all zero when there are none. */
export const Timing = Schema.Struct({
  count: NonNegativeInt,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
  maxMs: Schema.Number,
});
export type Timing = typeof Timing.Type;

export const ServerDiagnostics = Schema.Struct({
  hub: Schema.Struct({
    entries: NonNegativeInt,
    subscribers: NonNegativeInt,
    writers: NonNegativeInt,
    statuses: NonNegativeInt,
  }),
  turns: NonNegativeInt,
  approvals: Schema.Struct({ pending: NonNegativeInt, openTurns: NonNegativeInt }),
  grants: NonNegativeInt,
  uploads: NonNegativeInt,
  appends: Timing,
  replays: Schema.Struct({
    /** One sample per replay: the server's busy time over all of its pages. */
    timing: Timing,
    /** One sample per replay page: the longest the server is held by a replay at once. */
    pages: Timing,
    lastRows: NonNegativeInt,
    lastEvents: NonNegativeInt,
  }),
  sqlite: Schema.Struct({
    journalMode: Schema.String,
    synchronous: Schema.Int,
    /** `PRAGMA journal_size_limit`, bytes: the WAL is cut back to this after a checkpoint. */
    journalSizeLimit: Schema.Int,
    /** Idle `wal_checkpoint(TRUNCATE)`s run since start. */
    walCheckpoints: NonNegativeInt,
  }),
  /** Bytes, from `process.memoryUsage()`. */
  memory: Schema.Struct({
    rss: Schema.Number,
    heapUsed: Schema.Number,
    heapTotal: Schema.Number,
    external: Schema.Number,
    arrayBuffers: Schema.Number,
  }),
  gcRan: Schema.Boolean,
  /** Open `WatchUsage` streams. */
  usage: Schema.Struct({ watchers: NonNegativeInt }),
  /**
   * The board engine (phase 6): open `WatchBoard` streams, live undo/coalesce timers, runs in
   * their undo window, queued and running runs, and the snapshot build-and-encode time.
   */
  board: Schema.Struct({
    watchers: NonNegativeInt,
    timers: NonNegativeInt,
    pending: NonNegativeInt,
    queued: NonNegativeInt,
    running: NonNegativeInt,
    snapshot: Timing,
  }),
  /** The notifier (phase 9): live timer fibers and remembered click targets. */
  notify: Schema.Struct({ timers: NonNegativeInt, targets: NonNegativeInt }),
  /** Per turn: resolving the account and building the sandbox policy (phase 9). */
  turnSetupMs: Timing,
  /** R9-8d: each gitlink scan of a sandboxed turn's index (before the turn and at its end). */
  nestedRepoScanMs: Timing,
  /** The account migration's boot time; `null` when it did not run in this process. */
  migrationMs: Schema.NullOr(Schema.Number),
  /** Adapter `startTurn` calls per account id since start (phase 9). */
  agentCallsByAccount: Schema.Record(Schema.String, NonNegativeInt),
  /**
   * Spotlight search (phase 10): turns queued for indexing, each indexer chunk's transaction,
   * each `Search` query, and each per-project file-path refresh.
   */
  search: Schema.Struct({
    indexPending: NonNegativeInt,
    chunkMs: Timing,
    queryMs: Timing,
    fileRefreshMs: Timing,
  }),
  /**
   * Shared MCP servers (phase 10 T13): `~/.claude.json` opens (`readFile` calls, not stats; the
   * account's own file's key-name reads included) and each non-default turn's resolve time.
   */
  mcpShare: Schema.Struct({ fileReads: NonNegativeInt, resolveMs: Timing }),
  /**
   * Worktree chats (phase 10 T12): creates that made a worktree, rollbacks of a fresh worktree
   * whose thread insert failed, and each create's time (checks, git and the thread insert).
   * `engineGitCalls`: git invocations the worktree engine (`git/worktree.ts`, for chats and
   * cards) made since start; the per-turn gitlink scan and the diff base are not counted.
   */
  worktreeChat: Schema.Struct({
    creates: NonNegativeInt,
    rollbacks: NonNegativeInt,
    createMs: Timing,
    engineGitCalls: NonNegativeInt,
  }),
  /**
   * Remote access (Task 13): the replay guard's nonce set size; each signed LAN request's check
   * (device lookup, clock, nonce, Ed25519 verify) and each remote RPC's access/grant resolution
   * (guard entry to handler start).
   */
  remote: Schema.Struct({ nonces: NonNegativeInt, signatureCheckMs: Timing, accessCheckMs: Timing }),
});
export type ServerDiagnostics = typeof ServerDiagnostics.Type;

export const DiagnosticsRpcs = RpcGroup.make(
  /** `NotFound({ what: "diagnostics" })` unless the server was started with `DIAGNOSTICS_ENV`. */
  Rpc.make("GetDiagnostics", {
    payload: { gc: Schema.Boolean },
    success: ServerDiagnostics,
    error: NotFound,
  }),
);
