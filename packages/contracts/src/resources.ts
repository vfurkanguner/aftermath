import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt, PositiveInt } from "./domain.js";
import { DbError, NotFound, OwnerOnlySetting } from "./errors.js";

/*
 * The status bar's Resources (2026-12-15). The server samples `ps` (pid, ppid, rss, %cpu, start time, name; no
 * shell) on request and attributes every process tree to an owner Aftermath already tracks: the
 * app itself, an agent run (card run or chat, `agent-pids`), a terminal (PTY), a test run the board
 * started (`ProcessTree`), or none ("orphan": an orphaned process naming a card worktree or an e2e
 * dir, with no live owner). Browser-safe: Schema and RPC definitions only. Never a command line,
 * only an executable's basename.
 */

/** What owns a group of processes. */
export const ResourceOwnerKind = Schema.Literals(["app", "agent", "terminal", "test", "orphan"]);
export type ResourceOwnerKind = typeof ResourceOwnerKind.Type;

/** One process as `ps` showed it. `cpu`: percent of one core (may pass 100). */
export const ResourceProcess = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  /** The executable's basename only. */
  name: Schema.String,
  cpu: Schema.Number,
  rssBytes: NonNegativeInt,
  /** Epoch ms of its start (`ps lstart`, one-second resolution). */
  startedAt: Schema.Number,
});
export type ResourceProcess = typeof ResourceProcess.Type;

/** One owner and every process of its tree. `cpu` and `rssBytes` are the tree's sums. */
export const ResourceGroup = Schema.Struct({
  /** Stable across samples: `app`, `agent:<threadId>`, `terminal:<id>`, `test:<rootPid>`, `orphan:<pid>:<startedAt>`. */
  id: Schema.String,
  kind: ResourceOwnerKind,
  /** The row's name: the card's or chat's title, "Terminal 1", the test's card, the process name. */
  label: Schema.String,
  /** The workspace (project) it belongs to; null for the app and for what no project owns. */
  projectId: Schema.NullOr(Schema.String),
  projectName: Schema.NullOr(Schema.String),
  /** Where it runs (the worktree or the project folder), when known. */
  cwd: Schema.NullOr(Schema.String),
  /** The card a card run, sub-chat or test belongs to (Reveal opens it; Stop is the board's StopCard). */
  cardId: Schema.NullOr(Schema.String),
  /**
   * The row is the card's live run (its run thread, or a test run while the card's run is live):
   * Stop is the board's StopCard. False: an agent row stops through the chat's InterruptTurn on
   * `threadId` (an owner turn in a card's thread, a sub-chat), even when `cardId` is set.
   */
  stopsCardRun: Schema.Boolean,
  /** The chat (thread) of an agent run (Reveal opens it; Stop is the chat's InterruptTurn). */
  threadId: Schema.NullOr(Schema.String),
  terminalId: Schema.NullOr(Schema.String),
  /** The agent of an agent row (`claude`, `codex`, `antigravity`, ...), for its logo. */
  agent: Schema.NullOr(Schema.String),
  /** The tree's root (its first process). */
  rootPid: PositiveInt,
  /** When the root started (epoch ms). */
  startedAt: Schema.Number,
  cpu: Schema.Number,
  rssBytes: NonNegativeInt,
  processes: Schema.Array(ResourceProcess),
});
export type ResourceGroup = typeof ResourceGroup.Type;

export const ResourceTotals = Schema.Struct({
  app: NonNegativeInt,
  agents: NonNegativeInt,
  terminals: NonNegativeInt,
  tests: NonNegativeInt,
  orphans: NonNegativeInt,
});
export type ResourceTotals = typeof ResourceTotals.Type;

/** A card (`cardId`) or a chat (`threadId`) whose agent and test runs slow the machine down. */
export const SlowingWork = Schema.Struct({
  threadId: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
});
export type SlowingWork = typeof SlowingWork.Type;

export const ResourceSnapshot = Schema.Struct({
  sampledAt: Schema.Number,
  /** The machine's RAM (`os.totalmem()`). */
  totalMemBytes: NonNegativeInt,
  /** RSS bytes per owner kind. */
  totals: ResourceTotals,
  groups: Schema.Array(ResourceGroup),
  /** False when `ps` could not run (a sandbox): the groups are then empty. */
  sampled: Schema.Boolean,
  /** The work that slows this machine down now; absent or empty: it is not slow, or not because of agents. */
  slowing: Schema.optionalKey(Schema.Array(SlowingWork)),
  /** The board's agent runs now, reviews included: what its limit (`maxRunning`) counts. */
  boardRuns: Schema.optionalKey(Schema.Int),
});
export type ResourceSnapshot = typeof ResourceSnapshot.Type;

/** One measured folder of a workspace. */
export const SpaceItem = Schema.Struct({
  projectId: Schema.String,
  projectName: Schema.String,
  kind: Schema.Literals(["worktrees", "e2e", "cache"]),
  /** What it is, in words: "Card worktrees", "E2e artifacts", "Test reports". */
  label: Schema.String,
  path: Schema.String,
  bytes: NonNegativeInt,
});
export type SpaceItem = typeof SpaceItem.Type;

export const SpaceScan = Schema.Struct({
  scannedAt: Schema.Number,
  totalBytes: NonNegativeInt,
  items: Schema.Array(SpaceItem),
});
export type SpaceScan = typeof SpaceScan.Type;

export const ResourceRpcs = RpcGroup.make(
  /** One sample (cached for about a second). A remote non-owner gets an empty, unsampled snapshot. */
  Rpc.make("SampleResources", { payload: {}, success: ResourceSnapshot }),
  /**
   * Stops an orphan tree: only while a fresh sample still shows `pid` as an orphan root with the
   * same start time (a reused pid is never hit). SIGTERM to the tree, SIGKILL to what is left after
   * a grace. `NotFound` when it is no longer that orphan.
   */
  Rpc.make("StopOrphanProcess", {
    payload: { pid: PositiveInt, startedAt: Schema.Number },
    error: Schema.Union([NotFound, OwnerOnlySetting]),
  }),
  /** Sizes of every workspace's `.aftermath/worktrees`, e2e artifacts and test reports, on demand. */
  Rpc.make("ScanWorkspaceSpace", { payload: {}, success: SpaceScan, error: Schema.Union([OwnerOnlySetting, DbError]) }),
);
