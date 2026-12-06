import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Git panel §5: the Source Control panel's Undo stack (`scm_undo`, 0038). One row per commit or
 * discard the owner made from the panel, per target (`project`, or a card id). `data` is the kind's
 * own JSON, read back by `git/scm/scm-service.ts`.
 */

export type ScmUndoKind = "commit" | "discard";

export interface ScmUndoRow {
  readonly id: number;
  readonly projectId: string;
  readonly target: string;
  readonly kind: ScmUndoKind;
  readonly label: string;
  readonly data: string;
  readonly at: number;
  readonly undoneAt: number | null;
}

type Stored = {
  readonly id: number;
  readonly project_id: string;
  readonly target: string;
  readonly kind: string;
  readonly label: string;
  readonly data: string;
  readonly at: number;
  readonly undone_at: number | null;
};

const toRow = (r: Stored): ScmUndoRow | null =>
  r.kind === "commit" || r.kind === "discard"
    ? {
        id: r.id,
        projectId: r.project_id,
        target: r.target,
        kind: r.kind,
        label: r.label,
        data: r.data,
        at: r.at,
        undoneAt: r.undone_at,
      }
    : null;

export const add = (row: { projectId: string; target: string; kind: ScmUndoKind; label: string; data: string }, at = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: number }>`INSERT INTO scm_undo (project_id, target, kind, label, data, at)
      VALUES (${row.projectId}, ${row.target}, ${row.kind}, ${row.label}, ${row.data}, ${at}) RETURNING id`;
    const id = rows[0]?.id;
    if (id === undefined) return yield* Effect.die(new Error("scm_undo insert returned no id"));
    return id;
  }).pipe(Effect.orDie);

/** The target's newest entries, newest first. */
export const list = (projectId: string, target: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Stored>`SELECT id, project_id, target, kind, label, data, at, undone_at FROM scm_undo
      WHERE project_id = ${projectId} AND target = ${target} ORDER BY id DESC LIMIT ${limit}`;
    return rows.map(toRow).filter((r): r is ScmUndoRow => r !== null);
  }).pipe(Effect.orDie);

/** The target's newest entry not yet undone, or null. */
export const newestOpen = (projectId: string, target: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Stored>`SELECT id, project_id, target, kind, label, data, at, undone_at FROM scm_undo
      WHERE project_id = ${projectId} AND target = ${target} AND undone_at IS NULL ORDER BY id DESC LIMIT 1`;
    const row = rows[0];
    return row === undefined ? null : toRow(row);
  }).pipe(Effect.orDie);

/** Marks the entry undone; true when it was still open. */
export const markUndone = (id: number, at = Date.now()) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: number }>`UPDATE scm_undo SET undone_at = ${at}
      WHERE id = ${id} AND undone_at IS NULL RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);
