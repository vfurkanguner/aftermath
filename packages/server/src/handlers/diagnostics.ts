import { DiagnosticsRpcs, NotFound, type ServerDiagnostics } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { ApprovalGate } from "../chat/approval-gate.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { MediaGrants } from "../media/grants.js";

/** Two passes: the first can leave finalizer-held objects for the second. */
const GC_PASSES = 2;
const UNKNOWN_JOURNAL_MODE = "unknown";
const UNKNOWN_SYNCHRONOUS = -1;

/** Present only when the process runs with `--expose-gc`. */
const exposedGc = (): (() => void) | undefined =>
  (globalThis as { gc?: () => void }).gc;

/**
 * The test-only probe. Off (`NotFound`) unless the server was started with the diagnostics
 * flag. Token-guarded like every RPC; returns counts, timings and states only.
 */
export const makeDiagnosticsHandlers = (enabled: boolean) =>
  DiagnosticsRpcs.toLayer(
    Effect.gen(function* () {
      const hub = yield* ThreadHub;
      const chat = yield* ChatService;
      const gate = yield* ApprovalGate;
      const grants = yield* MediaGrants;
      const store = yield* AttachmentStore;
      const sql = yield* SqlClient.SqlClient;

      const pragmas = Effect.gen(function* () {
        const journal = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
        const sync = yield* sql<{ synchronous: number }>`PRAGMA synchronous`;
        return {
          journalMode: String(journal[0]?.journal_mode ?? UNKNOWN_JOURNAL_MODE),
          synchronous: Number(sync[0]?.synchronous ?? UNKNOWN_SYNCHRONOUS),
        };
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ journalMode: UNKNOWN_JOURNAL_MODE, synchronous: UNKNOWN_SYNCHRONOUS }),
        ),
      );

      return {
        GetDiagnostics: ({ gc }: { gc: boolean }) =>
          Effect.gen(function* () {
            if (!enabled) {
              return yield* Effect.fail(new NotFound({ what: "diagnostics", id: "" }));
            }
            const collect = exposedGc();
            const gcRan = gc && collect !== undefined;
            if (gcRan) {
              yield* Effect.sync(() => {
                for (let pass = 0; pass < GC_PASSES; pass += 1) collect();
              });
            }
            const sqlite = yield* pragmas;
            const hubStats = hub.stats();
            const approvals = gate.stats();
            const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
            const result: ServerDiagnostics = {
              hub: {
                entries: hubStats.entries,
                subscribers: hubStats.subscribers,
                writers: hubStats.writers,
                statuses: hubStats.statuses,
              },
              turns: chat.stats().turns,
              approvals: { pending: approvals.pending, openTurns: approvals.openTurns },
              grants: grants.size(),
              uploads: store.uploadCount(),
              appends: hubStats.appends,
              replays: hubStats.replays,
              sqlite,
              memory: { rss, heapUsed, heapTotal, external, arrayBuffers },
              gcRan,
            };
            return result;
          }),
      };
    }),
  );
