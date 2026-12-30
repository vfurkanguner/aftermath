import { ThreadPull, type ThreadPulls } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

/** One pull request as stored: what the window sees, and what is needed to go on with it. */
export const StoredPull = Schema.Struct({
  ...ThreadPull.fields,
  branch: Schema.String,
  base: Schema.String,
  /** The commit the thread last pushed to it. */
  sha: Schema.String,
  /** The commit it is at on GitHub: the checks and the merge are of this one. */
  head: Schema.String,
  /** Epoch ms of that push: checks may take a moment to show up. */
  pushedAt: Schema.Number,
  /** The Actions run of the check that failed. */
  run: Schema.NullOr(Schema.Struct({ id: Schema.String, job: Schema.NullOr(Schema.String) })),
  /** The commit and the number of checks the last look found passed: a second look that finds the same says so too. */
  look: Schema.optionalKey(Schema.String),
  /** Epoch ms the pull request that takes it back was opened. */
  backAt: Schema.optionalKey(Schema.Number),
});
export type StoredPull = typeof StoredPull.Type;

export const StoredPulls = Schema.Struct({
  title: Schema.String,
  together: Schema.Boolean,
  asks: Schema.Boolean,
  /** The owner said that they merge even so (`asks`). */
  agreed: Schema.Boolean,
  pulls: Schema.Array(StoredPull),
  /** As `ThreadPulls.more`. */
  more: Schema.optionalKey(Schema.Array(Schema.String)),
  /** repository id → the commit of it that a pull request of this thread last brought in, sets before this one too. */
  done: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type StoredPulls = typeof StoredPulls.Type;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPulls));

/** Null: written by another version, and not readable here. */
export const readPulls = (body: string): StoredPulls | null => Option.getOrNull(decode(body));

/** What the window sees. */
export const shownPulls = (s: StoredPulls): ThreadPulls => ({
  together: s.together,
  asks: s.asks,
  ...(s.more === undefined || s.more.length === 0 ? {} : { more: s.more }),
  pulls: s.pulls.map(({ branch: _b, base: _base, sha: _s, head: _h, pushedAt: _p, run: _r, look: _l, backAt: _a, ...shown }) => shown),
});

export const isSettled = (p: Pick<StoredPull, "state" | "back">): boolean => (p.state === "merged" || p.state === "closed") && (p.back === null || p.back.merged);

export const get = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ body: string }>`SELECT body FROM thread_pulls WHERE thread_id = ${threadId}`).pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : readPulls(rows[0].body))),
    Effect.orDie,
  );

export const set = (threadId: string, value: StoredPulls) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const [open, body] = [value.pulls.every(isSettled) ? 0 : 1, JSON.stringify(value)];
    return sql`INSERT INTO thread_pulls (thread_id, open, body) VALUES (${threadId}, ${open}, ${body})
      ON CONFLICT (thread_id) DO UPDATE SET open = excluded.open, body = excluded.body`;
  }).pipe(Effect.orDie, Effect.asVoid);

/** The threads whose pull requests are not all settled. */
export const listOpen = () =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT thread_id AS id FROM thread_pulls WHERE open = 1`).pipe(
    Effect.map((rows) => rows.map((r) => r.id)),
    Effect.orDie,
  );
