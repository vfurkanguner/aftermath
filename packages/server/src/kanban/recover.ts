import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as CardRuns from "../db/card-runs.js";

/**
 * Boot only, after `recoverInterruptedTurns` and before the listener opens: no card run
 * survives a restart. Every `pending`, `queued` and `running` run becomes `interrupted` and its
 * card shows Resume. Nobody started those runs in this process, so nothing is restarted,
 * queued, forked or scheduled here (no paid work the owner did not start).
 */
export const recoverCardRuns: Effect.Effect<number, never, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const n = yield* CardRuns.interruptAllLive(new Date().toISOString());
    yield* Effect.sync(() => console.error(`[server] recovered ${n} card run(s)`));
    return n;
  },
);
