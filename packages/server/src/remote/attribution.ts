import type { Actor } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { currentActor } from "./caller.js";

/*
 * Attribution at the handler (remote-access Task 11): runs `action`; when a paired account called
 * it and it succeeded, runs `record` with that account's actor and the result. `record` is a
 * best-effort line (it never fails the action). This Mac's own window records nothing.
 */
export const attributed =
  (db: Context.Context<SqlClient.SqlClient>) =>
  <A, E, R>(
    action: Effect.Effect<A, E, R>,
    record: (actor: Actor, result: A) => Effect.Effect<void, never, SqlClient.SqlClient>,
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(currentActor, (actor) =>
      actor === undefined ? action : Effect.tap(action, (result) => record(actor, result).pipe(Effect.provideContext(db))),
    );
