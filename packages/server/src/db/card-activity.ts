import { randomUUID } from "node:crypto";
import { Cause, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Actor, BOARD_COLUMN_LABELS, type BoardColumn, CardActivity } from "@aftermath/contracts";

/*
 * A card's activity (0015): one line per action an agent took on the card with the board tools,
 * e.g. "Moved to Test (e2e) by Claude (card “Fix login”)". The text is built by the server from
 * fixed copy, the agent's label and card titles; it goes with the card (`ON DELETE CASCADE`). A
 * remote account's move or edit (remote-access Task 11, 0019) also stores its actor (JSON).
 */

/** The line of an edit, before its `by …` (the board tools' copy: "Edited by Claude …"). */
export const EDITED_LINE = "Edited";
/** The line of a move into `column`, before its `by …`, e.g. "Moved to In progress". */
export const movedLine = (column: BoardColumn): string => `Moved to ${BOARD_COLUMN_LABELS[column]}`;
/** The line of a create in `column` (the board tools' copy: "Created in To do by Claude …"). */
export const createdLine = (column: BoardColumn): string => `Created in ${BOARD_COLUMN_LABELS[column]}`;
/** The line of a stop of the card's run (a Stop, or a move that interrupted it). */
export const STOPPED_LINE = "Stopped";
/** The line of a start undone in its window ("Undone by the owner" is the local copy). */
export const UNDONE_LINE = "Undone";
/** 2026-12-07: the card archived (the Backlog's "Archived" group), or restored to Backlog from it. */
export const ARCHIVED_LINE = "Archived";
export const RESTORED_LINE = "Restored to Backlog";
/** "Resume" (In progress) or "Run tests again" (Test (e2e)). */
export const RESUMED_LINE = "Resumed";
/** 2026-12-07 "Resume now": a paused run (retry backoff, rate limit) let go before its time. */
export const RESUMED_NOW_LINE = "Resumed now";
/** The local owner's "Resume now" (a remote account's line names that account instead). */
export const RESUMED_NOW_BY_OWNER_LINE = "Resumed now by the owner";
/** "Set up e2e for this project": a setup run started on the card. */
export const SET_UP_E2E_LINE = "E2e setup started";
/** The card's worktree removed (discarded), or made again. */
export const WORKTREE_REMOVED_LINE = "Worktree removed";
export const WORKTREE_RECREATED_LINE = "Worktree recreated";
/** The lines of a card image added or removed. */
export const IMAGE_ADDED_LINE = "Image added";
export const IMAGE_REMOVED_LINE = "Image removed";
/** C1 dispatcher: it moved the card from Todo to In progress and requested its run. */
export const DISPATCHER_STARTED_LINE = "Started by the dispatcher";
/** Kanban agent pipeline: a review run started on the card. */
export const REVIEW_STARTED_LINE = "Review started";
/** The reviewer's `board_submit_review` verdict. */
export const reviewSubmittedLine = (verdict: "approve" | "changes"): string =>
  verdict === "approve" ? "Review approved" : "Review asked for changes";

/** Longest plan an activity line keeps, in characters (the rest is cut with "…"). */
const PLAN_LINE_MAX = 500;
/** C1 §6: a card turn's plan (`ExitPlanMode`) approved with nobody asked, whitespace folded. */
export const planAutoApprovedLine = (plan: string): string => {
  const flat = plan.replace(/\s+/g, " ").trim();
  if (flat === "") return "Plan approved automatically";
  const cut = flat.length > PLAN_LINE_MAX ? `${flat.slice(0, PLAN_LINE_MAX - 1)}…` : flat;
  return `Plan approved automatically: ${cut}`;
};

/** A row as read: `actor` is the stored JSON, or null. */
const ActivityRow = Schema.Struct({
  at: Schema.String,
  text: Schema.String,
  actor: Schema.NullOr(Schema.String),
});
const decodeActor = Schema.decodeUnknownSync(Schema.fromJsonString(Actor));

const listOf = SqlSchema.findAll({
  Request: Schema.Struct({ cardId: Schema.String, limit: Schema.Int }),
  Result: ActivityRow,
  execute: ({ cardId, limit }) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        // Newest `limit` lines, then oldest first; `rowid` keeps lines written in one tick in order.
        `SELECT at, text, actor FROM (
           SELECT at, text, actor, rowid AS n FROM card_activity WHERE card_id = ? ORDER BY at DESC, rowid DESC LIMIT ?
         ) ORDER BY at, n`,
        [cardId, limit],
      ),
    ),
});

export const add = (cardId: string, text: string, actor?: Actor) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const actorJson = actor === undefined ? null : JSON.stringify(actor);
    yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor)
      VALUES (${randomUUID()}, ${cardId}, ${new Date().toISOString()}, ${text}, ${actorJson})`;
  }).pipe(Effect.orDie);

/**
 * `add` after the action itself is committed: a record, never a reason for that action to fail
 * (the client would get a `DbError` for a move or edit that happened). A failed write is logged.
 */
export const addAfter = (cardId: string, text: string, actor?: Actor) =>
  add(cardId, text, actor).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => console.error(`[server] card ${cardId} activity line not recorded`)),
    ),
  );

/** Whether the card has a line with exactly this text (a marker the harness wrote, never edited). */
export const hasLine = (cardId: string, text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly one: number }>`SELECT 1 AS one FROM card_activity WHERE card_id = ${cardId} AND text = ${text} LIMIT 1`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** The card's newest `limit` lines, oldest first. */
export const list = (cardId: string, limit: number) =>
  listOf({ cardId, limit }).pipe(
    Effect.map((rows) =>
      rows.map((row): CardActivity => (row.actor === null ? { at: row.at, text: row.text } : { at: row.at, text: row.text, actor: decodeActor(row.actor) })),
    ),
    Effect.orDie,
  );
