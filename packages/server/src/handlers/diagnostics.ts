import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { DiagnosticsRpcs, NotFound, type ServerDiagnostics } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { ApprovalGate } from "../chat/approval-gate.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { BoardService } from "../kanban/board-service.js";
import { KanbanEngine } from "../kanban/engine.js";
import { MediaGrants } from "../media/grants.js";
import { Notifier } from "../notify/notifier.js";
import { mcpShareStats } from "../accounts/mcp-share.js";
import { SearchService } from "../search/search-service.js";
import { UsageService } from "../usage/usage-service.js";
import { WorktreeChatService } from "../worktree-chats/service.js";
import { worktreeEngineGitCalls } from "../git/worktree.js";
import { remoteStats } from "../remote/remote-stats.js";

/** Two passes: the first can leave finalizer-held objects for the second. */
const GC_PASSES = 2;
const UNKNOWN_JOURNAL_MODE = "unknown";
const UNKNOWN_SYNCHRONOUS = -1;

const EXPOSE_GC_FLAG = "--expose-gc";
const GC_GLOBAL = "gc";

/**
 * The process's `gc`, when one can be had. A utilityProcess fork does not turn `execArgv`'s
 * `--expose-gc` into a global, so on the diagnostics path (unpackaged and env-flagged only)
 * the flag is set at runtime and `gc` is taken from a fresh context, which gets it at creation.
 */
type GcOptions = { type: "major"; execution: "sync"; flavor: "last-resort" };
type Gc = (options?: GcOptions) => unknown;
/**
 * V8's last-resort collection (what a memory-pressure notification runs), not the regular one:
 * a regular full GC empties the young generation but keeps its committed semi-spaces, which grow
 * under allocation load up to their cap (about 55 MB here) and then stay. The soak read that
 * committed-but-empty capacity as server RSS growth; the last-resort pass releases it, so RSS
 * then measures memory the server actually holds.
 */
const LAST_RESORT_GC: GcOptions = { type: "major", execution: "sync", flavor: "last-resort" };
let cachedGc: Gc | undefined;
const exposedGc = (): Gc | undefined => {
  if (cachedGc !== undefined) return cachedGc;
  const global = (globalThis as { gc?: Gc }).gc;
  if (typeof global === "function") {
    cachedGc = global;
    return cachedGc;
  }
  try {
    setFlagsFromString(EXPOSE_GC_FLAG);
    const fromContext: unknown = runInNewContext(GC_GLOBAL);
    if (typeof fromContext === "function") cachedGc = fromContext as Gc;
  } catch {
    cachedGc = undefined;
  }
  return cachedGc;
};

/**
 * The test-only probe. Off (`NotFound`) unless the server was started with the diagnostics
 * flag. Token-guarded like every RPC; returns counts, timings and states only.
 */
export const makeDiagnosticsHandlers = (
  enabled: boolean,
  /** The account migration's boot time in this process (`http.ts`); null when it did not run. */
  migrationMs: number | null,
) =>
  DiagnosticsRpcs.toLayer(
    Effect.gen(function* () {
      const hub = yield* ThreadHub;
      const chat = yield* ChatService;
      const gate = yield* ApprovalGate;
      const grants = yield* MediaGrants;
      const store = yield* AttachmentStore;
      const usage = yield* UsageService;
      const board = yield* BoardService;
      const kanban = yield* KanbanEngine;
      const notifier = yield* Notifier;
      const search = yield* SearchService;
      const worktreeChats = yield* WorktreeChatService;
      const sql = yield* SqlClient.SqlClient;

      const pragmas = Effect.gen(function* () {
        const journal = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
        const sync = yield* sql<{ synchronous: number }>`PRAGMA synchronous`;
        const limit = yield* sql<{ journal_size_limit: number }>`PRAGMA journal_size_limit`;
        return {
          journalMode: String(journal[0]?.journal_mode ?? UNKNOWN_JOURNAL_MODE),
          synchronous: Number(sync[0]?.synchronous ?? UNKNOWN_SYNCHRONOUS),
          journalSizeLimit: Number(limit[0]?.journal_size_limit ?? UNKNOWN_SYNCHRONOUS),
        };
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed({
            journalMode: UNKNOWN_JOURNAL_MODE,
            synchronous: UNKNOWN_SYNCHRONOUS,
            journalSizeLimit: UNKNOWN_SYNCHRONOUS,
          }),
        ),
      );

      return {
        GetDiagnostics: ({ gc }: { gc: boolean }) =>
          Effect.gen(function* () {
            if (!enabled) {
              return yield* Effect.fail(new NotFound({ what: "diagnostics", id: "" }));
            }
            const collect = gc ? exposedGc() : undefined;
            const gcRan = collect !== undefined;
            if (gcRan) {
              yield* Effect.sync(() => {
                for (let pass = 0; pass < GC_PASSES; pass += 1) collect(LAST_RESORT_GC);
              });
            }
            const sqlite = yield* pragmas;
            const hubStats = hub.stats();
            const approvals = gate.stats();
            const chatStats = chat.stats();
            const notify = notifier.stats();
            const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
            const result: ServerDiagnostics = {
              hub: {
                entries: hubStats.entries,
                subscribers: hubStats.subscribers,
                writers: hubStats.writers,
                statuses: hubStats.statuses,
              },
              turns: chatStats.turns,
              approvals: { pending: approvals.pending, openTurns: approvals.openTurns },
              grants: grants.size(),
              uploads: store.uploadCount(),
              appends: hubStats.appends,
              replays: hubStats.replays,
              sqlite: { ...sqlite, walCheckpoints: hubStats.walCheckpoints },
              memory: { rss, heapUsed, heapTotal, external, arrayBuffers },
              gcRan,
              usage: { watchers: usage.stats().watchers },
              board: { ...kanban.stats(), ...board.stats() },
              notify: { timers: notify.timers, targets: notify.targets },
              turnSetupMs: chatStats.turnSetupMs,
              nestedRepoScanMs: chatStats.nestedRepoScanMs,
              migrationMs,
              agentCallsByAccount: { ...chatStats.agentCallsByAccount },
              search: { indexPending: yield* search.pending(), ...search.stats() },
              mcpShare: mcpShareStats(),
              worktreeChat: { ...worktreeChats.stats(), engineGitCalls: worktreeEngineGitCalls() },
              remote: remoteStats(),
            };
            return result;
          }),
      };
    }),
  );
