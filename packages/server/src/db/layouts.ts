import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const StoredLayout = Schema.Struct({ version: Schema.Number, body: Schema.String });

const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: StoredLayout,
  execute: (id) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe("SELECT version, body FROM layouts WHERE id = ?", [id]),
    ),
});

export const getLayout = (
  id: string,
): Effect.Effect<Option.Option<{ version: number; body: string }>, never, SqlClient.SqlClient> =>
  byId(id).pipe(Effect.orDie);

export const putLayout = (
  id: string,
  version: number,
  body: string,
): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO layouts (id, version, body, updated_at)
      VALUES (${id}, ${version}, ${body}, ${new Date().toISOString()})
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        body = excluded.body,
        updated_at = excluded.updated_at`;
  }).pipe(Effect.orDie);
