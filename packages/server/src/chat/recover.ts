import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";
import { ThreadHub } from "./hub.js";

/**
 * Ends every turn a previous process left open: each pending approval becomes
 * `cancelled`, then the turn gets `turn-interrupted { app-restart }`. Nothing is
 * restarted. Runs once at boot, before the listener opens.
 */
export const recoverInterruptedTurns: Effect.Effect<number, never, ThreadHub | SqlClient.SqlClient> =
  Effect.gen(function* () {
    const hub = yield* ThreadHub;
    const open = yield* Events.openTurns();
    for (const turn of open) {
      for (const requestId of turn.pendingRequestIds) {
        yield* hub.append(turn.threadId, turn.turnId, {
          type: "approval-resolved",
          requestId,
          decision: "cancelled",
        });
      }
      yield* hub.append(turn.threadId, turn.turnId, {
        type: "turn-interrupted",
        reason: "app-restart",
      });
    }
    // A view's own asks wait outside any turn: cancelled too (their view gets a refusal on reload).
    for (const pending of yield* Events.pendingAppRequests()) {
      yield* hub.append(pending.threadId, pending.turnId, { type: "approval-resolved", requestId: pending.requestId, decision: "cancelled" });
    }
    console.error(`[server] recovered ${open.length} interrupted turn(s)`);
    return open.length;
  });
