import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Project grants of remote accounts (remote-access spec, "Access table, project grants and
 * attribution"), on Task 4's `remote_grants` table, and the rows the access resolvers read: which
 * project a thread, card or worktree belongs to, and who uploaded an attachment. Every query is
 * the server's own row: a client-supplied project id is only ever checked against these.
 */

export interface RemoteAccountRow {
  readonly accountId: string;
  readonly name: string;
  readonly isOwner: boolean;
  readonly revoked: boolean;
}

export const findRemoteAccount = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; name: string; kind: string; revokedAt: string | null }>`
      SELECT id, name, kind, revoked_at AS revokedAt FROM remote_accounts WHERE id = ${accountId}`;
    const row = rows[0];
    return row === undefined
      ? undefined
      : ({ accountId: row.id, name: row.name, isOwner: row.kind === "owner", revoked: row.revokedAt !== null } satisfies RemoteAccountRow);
  }).pipe(Effect.orDie);

/** The projects `accountId` was granted, sorted. */
export const grantsOf = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ projectId: string }>`
      SELECT project_id AS projectId FROM remote_grants WHERE account_id = ${accountId} ORDER BY project_id`;
    return rows.map((r) => r.projectId);
  }).pipe(Effect.orDie);

/** Every project id, sorted (the owner's grants: all of them). */
export const allProjectIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string }>`SELECT id FROM projects ORDER BY id`;
  return rows.map((r) => r.id);
}).pipe(Effect.orDie);

/**
 * Replaces `accountId`'s grants with `projectIds` (ids that are not projects are ignored) in one
 * transaction; returns what was added and what was taken away, each sorted.
 */
export const replaceGrants = (accountId: string, projectIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = new Set((yield* sql<{ projectId: string }>`
          SELECT project_id AS projectId FROM remote_grants WHERE account_id = ${accountId}`).map((r) => r.projectId));
        const known = new Set((yield* sql<{ id: string }>`SELECT id FROM projects`).map((r) => r.id));
        const after = new Set(projectIds.filter((id) => known.has(id)));
        const granted = [...after].filter((id) => !before.has(id)).sort();
        const removed = [...before].filter((id) => !after.has(id)).sort();
        const now = new Date().toISOString();
        for (const id of removed) yield* sql`DELETE FROM remote_grants WHERE account_id = ${accountId} AND project_id = ${id}`;
        for (const id of granted) {
          yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at) VALUES (${accountId}, ${id}, ${now})`;
        }
        return { granted, removed };
      }),
    );
  }).pipe(Effect.orDie);

const one = (rows: ReadonlyArray<{ projectId: string }>): string | undefined => rows[0]?.projectId;

export const projectExists = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`SELECT id FROM projects WHERE id = ${projectId}`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

export const projectOfThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM threads WHERE id = ${threadId}`);
  }).pipe(Effect.orDie);

export const projectOfCard = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM cards WHERE id = ${cardId}`);
  }).pipe(Effect.orDie);

export const projectOfWorktree = (worktreeId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM worktrees WHERE id = ${worktreeId}`);
  }).pipe(Effect.orDie);

/** The projects of `threadIds` that exist, by thread id. */
export const projectsOfThreads = (threadIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (threadIds.length === 0) return new Map<string, string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = (yield* sql.unsafe(
      `SELECT id, project_id AS projectId FROM threads WHERE id IN (${threadIds.map(() => "?").join(", ")})`,
      [...threadIds],
    )) as ReadonlyArray<{ id: string; projectId: string }>;
    return new Map(rows.map((r) => [r.id, r.projectId]));
  }).pipe(Effect.orDie);

export interface AttachmentOwnerRow {
  /** The uploader's remote account; null for this Mac's own window. */
  readonly accountId: string | null;
  readonly threadId: string | null;
  /** A card the (pending) attachment is an image of. */
  readonly cardId: string | null;
}

export const attachmentOwner = (attachmentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ accountId: string | null; threadId: string | null; cardId: string | null }>`
      SELECT a.account_id AS accountId, a.thread_id AS threadId,
        (SELECT ca.card_id FROM card_attachments ca WHERE ca.attachment_id = a.id LIMIT 1) AS cardId
      FROM attachments a WHERE a.id = ${attachmentId}`;
    return rows[0] satisfies AttachmentOwnerRow | undefined;
  }).pipe(Effect.orDie);
