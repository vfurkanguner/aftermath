import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * C2 §4: the ref-move log (`git_ref_moves`, 0035). Every ref the harness moves in a project's
 * checkout is written here before the move: the sync's fast-forward (`sync`), its undo (`undo`),
 * the C3 merge queue's merge of a card (`merge:<cardId>`) and a card's branch updated from main
 * before a run (`card-sync:<cardId>`, on that card's branch). A failed write is a defect, so the
 * move does not happen.
 */

/**
 * `pull` / `uncommit` (git panel §5, §6): the owner's Pull from the Source Control panel and the
 * Undo of a commit made there. Neither is ever offered as "Undo last sync".
 */
export type GitRefMoveReason =
  | "sync"
  | "undo"
  | "pull"
  | "uncommit"
  | `merge:${string}`
  | `revert:${string}`
  | `card-sync:${string}`;

/** A merge move's reason (C3 §2 step 6). */
export const mergeReason = (cardId: string): `merge:${string}` => `merge:${cardId}`;

/** A revert move's reason (C3 §3). */
export const revertReason = (cardId: string): `revert:${string}` => `revert:${cardId}`;

/**
 * 2026-12-07: a card's branch updated from main before a run (`git/card-sync.ts`): the merge
 * commit Aftermath made on `aftermath/<slug>`. Offered as "Undo last sync" like a sync.
 */
export const cardSyncReason = (cardId: string): `card-sync:${string}` => `card-sync:${cardId}`;

/** The card a `card-sync:<cardId>` reason names, or null for every other reason. */
export const cardSyncCardOf = (reason: string): string | null =>
  reason.startsWith(CARD_SYNC_PREFIX) && reason.length > CARD_SYNC_PREFIX.length ? reason.slice(CARD_SYNC_PREFIX.length) : null;

export interface GitRefMove {
  readonly projectId: string;
  /** The full ref name (`refs/heads/main`). */
  readonly ref: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly reason: GitRefMoveReason;
}

/**
 * A logged move as read back: a reason this build does not know (a newer build's) reads as
 * `other`, which nothing treats as a sync (never offered for "Undo last sync").
 */
export interface GitRefMoveRow extends Omit<GitRefMove, "reason"> {
  readonly reason: GitRefMoveReason | "other";
  readonly id: number;
  /** Epoch ms. */
  readonly at: number;
}

const MERGE_PREFIX = "merge:";
const REVERT_PREFIX = "revert:";
const CARD_SYNC_PREFIX = "card-sync:";

const readReason = (raw: string): GitRefMoveRow["reason"] =>
  raw === "sync" || raw === "undo" || raw === "pull" || raw === "uncommit"
    ? raw
    : raw.startsWith(MERGE_PREFIX) && raw.length > MERGE_PREFIX.length
      ? (raw as `merge:${string}`)
      : raw.startsWith(REVERT_PREFIX) && raw.length > REVERT_PREFIX.length
        ? (raw as `revert:${string}`)
        : cardSyncCardOf(raw) !== null
          ? (raw as `card-sync:${string}`)
          : "other";

/** Writes the move (before it happens); its row id. */
export const record = (move: GitRefMove, at: number = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: number }>`INSERT INTO git_ref_moves (project_id, ref, old_sha, new_sha, reason, at)
      VALUES (${move.projectId}, ${move.ref}, ${move.oldSha}, ${move.newSha}, ${move.reason}, ${at}) RETURNING id`;
    const id = rows[0]?.id;
    if (id === undefined) return yield* Effect.die(new Error("git_ref_moves insert returned no id"));
    return id;
  }).pipe(Effect.orDie);

/** Drops a recorded move that git then refused (nothing moved), so it is not offered for undo. */
export const discard = (id: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM git_ref_moves WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** The project's newest move, or null. */
export const last = (projectId: string) => newest(projectId, null);

/**
 * The project's newest move of `ref`, or null. The "leave it alone after an undo" holds read
 * this, not `last`: a move of another ref (a card's update from main, `card-sync:<cardId>`) must
 * never end the hold of an undo on `main` or on another card's branch.
 */
export const lastOnRef = (projectId: string, ref: string) => newest(projectId, ref);

/**
 * Harness 2026-12-15: the newest commit of a card's main branch (`baseRef`: `main` or
 * `refs/heads/main`) the harness itself recorded, or null. The diff gates and the card's diff
 * counts take the merge base with it, never with the live `refs/heads/<main>`, which a card turn
 * can move.
 */
export const trustedMainOf = (projectId: string, baseRef: string | null) =>
  baseRef === null || baseRef === ""
    ? Effect.succeed<string | null>(null)
    : newest(projectId, baseRef.startsWith("refs/heads/") ? baseRef : `refs/heads/${baseRef}`).pipe(
        Effect.map((m) => m?.newSha ?? null),
      );

const newest = (projectId: string, ref: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    type Row = {
      readonly id: number;
      readonly ref: string;
      readonly old_sha: string;
      readonly new_sha: string;
      readonly reason: string;
      readonly at: number;
    };
    const rows =
      ref === null
        ? yield* sql<Row>`SELECT id, ref, old_sha, new_sha, reason, at FROM git_ref_moves
            WHERE project_id = ${projectId} ORDER BY id DESC LIMIT 1`
        : yield* sql<Row>`SELECT id, ref, old_sha, new_sha, reason, at FROM git_ref_moves
            WHERE project_id = ${projectId} AND ref = ${ref} ORDER BY id DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      projectId,
      ref: row.ref,
      oldSha: row.old_sha,
      newSha: row.new_sha,
      reason: readReason(row.reason),
      at: row.at,
    } satisfies GitRefMoveRow;
  }).pipe(Effect.orDie);

/**
 * C3 boot reconcile: the newest logged merge of the card in the project (`merge:<cardId>`) logged
 * at or after `since` (epoch ms: the card's `merge_queued_at`, so an earlier merge of the same
 * card is never taken for this one), or null.
 */
export const lastMergeOf = (projectId: string, cardId: string, since: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly id: number;
      readonly ref: string;
      readonly old_sha: string;
      readonly new_sha: string;
      readonly at: number;
    }>`SELECT id, ref, old_sha, new_sha, at FROM git_ref_moves
      WHERE project_id = ${projectId} AND reason = ${mergeReason(cardId)} AND at >= ${since} ORDER BY id DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      projectId,
      ref: row.ref,
      oldSha: row.old_sha,
      newSha: row.new_sha,
      reason: mergeReason(cardId),
      at: row.at,
    } satisfies GitRefMoveRow;
  }).pipe(Effect.orDie);
