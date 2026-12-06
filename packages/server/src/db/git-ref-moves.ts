import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * C2 §4: the ref-move log (`git_ref_moves`, 0035). Every ref the harness moves in a project's
 * checkout is written here before the move: the sync's fast-forward (`sync`) and its undo (`undo`).
 * A failed write is a defect, so the move does not happen.
 */

export type GitRefMoveReason = "sync" | "undo";

export interface GitRefMove {
  readonly projectId: string;
  /** The full ref name (`refs/heads/main`). */
  readonly ref: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly reason: GitRefMoveReason;
}

export interface GitRefMoveRow extends GitRefMove {
  readonly id: number;
  /** Epoch ms. */
  readonly at: number;
}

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
export const last = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly id: number;
      readonly ref: string;
      readonly old_sha: string;
      readonly new_sha: string;
      readonly reason: string;
      readonly at: number;
    }>`SELECT id, ref, old_sha, new_sha, reason, at FROM git_ref_moves
      WHERE project_id = ${projectId} ORDER BY id DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      projectId,
      ref: row.ref,
      oldSha: row.old_sha,
      newSha: row.new_sha,
      reason: row.reason === "undo" ? "undo" : "sync",
      at: row.at,
    } satisfies GitRefMoveRow;
  }).pipe(Effect.orDie);
