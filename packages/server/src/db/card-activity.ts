import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { CardActivity } from "@aftermath/contracts";

/*
 * A card's activity (0015): one line per action an agent took on the card with the board tools,
 * e.g. "Moved to Test (e2e) by Claude (card “Fix login”)". The text is built by the server from
 * fixed copy, the agent's label and card titles; it goes with the card (`ON DELETE CASCADE`).
 */

const listOf = SqlSchema.findAll({
  Request: Schema.Struct({ cardId: Schema.String, limit: Schema.Int }),
  Result: CardActivity,
  execute: ({ cardId, limit }) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        // Newest `limit` lines, then oldest first; `rowid` keeps lines written in one tick in order.
        `SELECT at, text FROM (
           SELECT at, text, rowid AS n FROM card_activity WHERE card_id = ? ORDER BY at DESC, rowid DESC LIMIT ?
         ) ORDER BY at, n`,
        [cardId, limit],
      ),
    ),
});

export const add = (cardId: string, text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO card_activity (id, card_id, at, text) VALUES (${randomUUID()}, ${cardId}, ${new Date().toISOString()}, ${text})`;
  }).pipe(Effect.orDie);

/** The card's newest `limit` lines, oldest first. */
export const list = (cardId: string, limit: number) => listOf({ cardId, limit }).pipe(Effect.orDie);
