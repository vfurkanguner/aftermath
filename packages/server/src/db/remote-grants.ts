import { type BotCan, decodePermissions, encodePermissions, LEGACY_GRANT_PERMISSIONS, type ProjectPermission, projectPart } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Project grants of remote accounts (remote-access spec, "Access table, project grants and
 * attribution"), on Task 4's `remote_grants` table, and the rows the access resolvers read: which
 * project a thread, card or worktree belongs to, and who uploaded an attachment. Every query is
 * the server's own row: a client-supplied project id is only ever checked against these.
 */

/**
 * Migration `0073_grant_permissions` (Cloud 4, teams): what each project grant allows, as stored
 * permissions (`team-permissions.ts`, space-separated), never a role. A grant made before stays as
 * it was: everything a project grant allowed then (`LEGACY_GRANT_PERMISSIONS`). And which accounts
 * a team's host admitted as team members (`remote_accounts.team_member`). Idempotent.
 */
export const grantPermissionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(remote_grants)`;
  if (!columns.some((c) => c.name === "permissions")) {
    yield* sql.unsafe(`ALTER TABLE remote_grants ADD COLUMN permissions TEXT NOT NULL DEFAULT '${encodePermissions(LEGACY_GRANT_PERMISSIONS)}'`);
  }
  // An account a team's cloud host admitted as one of the team's members (its `google_sub` is the
  // member's Aftermath account id): the control plane's roster decides its access from then on.
  const accountColumns = yield* sql<{ name: string }>`PRAGMA table_info(remote_accounts)`;
  if (!accountColumns.some((c) => c.name === "team_member")) {
    yield* sql.unsafe(`ALTER TABLE remote_accounts ADD COLUMN team_member INTEGER NOT NULL DEFAULT 0`);
  }
});

/** What `accountId` may do in `projectId` (nothing when it has no grant there). */
export const grantPermissionsOf = (accountId: string, projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ permissions: string }>`
      SELECT permissions FROM remote_grants WHERE account_id = ${accountId} AND project_id = ${projectId}`;
    return rows[0] === undefined ? [] : decodePermissions(rows[0].permissions);
  }).pipe(Effect.orDie);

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
  const rows = yield* sql<{ id: string }>`SELECT id FROM projects WHERE kind != 'general' ORDER BY id`;
  return rows.map((r) => r.id);
}).pipe(Effect.orDie);

/**
 * Replaces `accountId`'s grants with `projectIds` (ids that are not projects are ignored) in one
 * transaction; returns what was added, what was taken away and which kept grants now allow
 * something else (`changed`), each sorted. `permissions` (its
 * project part, Cloud 4) is what every listed project's grant allows from now on; omitted, a kept
 * grant keeps its own and a new one allows what grants always did (`LEGACY_GRANT_PERMISSIONS`).
 * A set without `project.read` grants nothing (every project permission implies it).
 */
export const replaceGrants = (accountId: string, projectIds: ReadonlyArray<string>, permissions?: ReadonlyArray<ProjectPermission>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ projectId: string; permissions: string }>`
          SELECT project_id AS projectId, permissions FROM remote_grants WHERE account_id = ${accountId}`;
        const before = new Set(rows.map((r) => r.projectId));
        const storedBefore = new Map(rows.map((r) => [r.projectId, r.permissions]));
        const known = new Set((yield* sql<{ id: string }>`SELECT id FROM projects WHERE kind != 'general'`).map((r) => r.id));
        const set = permissions === undefined ? undefined : projectPart(permissions);
        const after = new Set(set !== undefined && set.length === 0 ? [] : projectIds.filter((id) => known.has(id)));
        const granted = [...after].filter((id) => !before.has(id)).sort();
        const removed = [...before].filter((id) => !after.has(id)).sort();
        const now = new Date().toISOString();
        const stored = encodePermissions(set ?? LEGACY_GRANT_PERMISSIONS);
        for (const id of removed) yield* sql`DELETE FROM remote_grants WHERE account_id = ${accountId} AND project_id = ${id}`;
        for (const id of granted) {
          yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at, permissions) VALUES (${accountId}, ${id}, ${now}, ${stored})`;
        }
        // Kept grants whose permissions change (a member lowered from Member to Viewer, say).
        const changed = set === undefined ? [] : [...after].filter((id) => before.has(id) && storedBefore.get(id) !== stored).sort();
        for (const id of changed) yield* sql`UPDATE remote_grants SET permissions = ${stored} WHERE account_id = ${accountId} AND project_id = ${id}`;
        return { granted, removed, changed };
      }),
    );
  }).pipe(Effect.orDie);

const one = (rows: ReadonlyArray<{ projectId: string }>): string | undefined => rows[0]?.projectId;

export const projectExists = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`SELECT id FROM projects WHERE id = ${projectId} AND kind != 'general'`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

export const projectOfThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM threads WHERE id = ${threadId}`);
  }).pipe(Effect.orDie);

/*
 * Which threads of a granted project another account reads (0097): the shared ones and the ones it
 * started; of a bot's conversation, those the bot is shared with (0117). Any other reads as one that
 * does not exist. Every check of another account goes through these.
 */

/** SQL: thread row `t` is not for the account bound at `account` (a `?` or `?n`). */
export const NOT_FOR = (t: string, account: string) =>
  `${t}.shared_at IS NULL AND ${account} NOT IN (SELECT COALESCE(${t}.created_by, '') UNION ALL SELECT bp.account_id FROM bots nb JOIN bot_people bp ON bp.bot_id = nb.id WHERE nb.thread_id = ${t}.id)`;

/** What `accountId` may have the bot of `threadId` do; null: it is not shared with them; undefined: no bot's thread. */
export const botAccess = (accountId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ can: BotCan | null }>`
      SELECT bp.can AS can FROM bots b LEFT JOIN bot_people bp ON bp.bot_id = b.id AND bp.account_id = ${accountId} WHERE b.thread_id = ${threadId}`;
    return rows[0]?.can;
  }).pipe(Effect.orDie);

/** Those of `threadIds` that exist and are not for `accountId`. */
export const hiddenFrom = (accountId: string, threadIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (threadIds.length === 0) return new Set<string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ id: string }>(
      `SELECT t.id FROM threads t WHERE t.id IN (SELECT value FROM json_each(?)) AND ${NOT_FOR("t", "?")}`,
      [JSON.stringify(threadIds), accountId],
    );
    return new Set(rows.map((r) => r.id));
  }).pipe(Effect.orDie);

export const isHiddenFrom = (accountId: string, threadId: string) => Effect.map(hiddenFrom(accountId, [threadId]), (ids) => ids.size > 0);

/** The thread's project; undefined for a missing thread and for one not for `accountId`. */
export const projectOfThreadFor = (accountId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql.unsafe<{ projectId: string }>(`SELECT t.project_id AS projectId FROM threads t WHERE t.id = ? AND NOT (${NOT_FOR("t", "?")})`, [threadId, accountId]));
  }).pipe(Effect.orDie);

/** The project of a design another person may see: one made in a chat they read. Any other artifact is undefined. */
export const projectOfDesignFor = (accountId: string, artifactId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ projectId: string; threadId: string }>(
      `SELECT a.project_id AS projectId, a.thread_id AS threadId FROM artifacts a JOIN threads t ON t.id = a.thread_id WHERE a.id = ? AND a.kind = 'design' AND NOT (${NOT_FOR("t", "?")})`,
      [artifactId, accountId],
    );
    return rows[0];
  }).pipe(Effect.orDie);

export const projectOfCard = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM cards WHERE id = ${cardId}`);
  }).pipe(Effect.orDie);

/** The worktree's project; undefined for a missing one and for that of a thread not for `accountId`. */
export const projectOfWorktreeFor = (accountId: string, worktreeId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return one(
      yield* sql.unsafe<{ projectId: string }>(
        `SELECT w.project_id AS projectId FROM worktrees w WHERE w.id = ? AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = w.thread_id AND ${NOT_FOR("t", "?")})`,
        [worktreeId, accountId],
      ),
    );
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

/** The projects of `cardIds` that exist, by card id. */
export const projectsOfCards = (cardIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (cardIds.length === 0) return new Map<string, string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = (yield* sql.unsafe(
      `SELECT id, project_id AS projectId FROM cards WHERE id IN (${cardIds.map(() => "?").join(", ")})`,
      [...cardIds],
    )) as ReadonlyArray<{ id: string; projectId: string }>;
    return new Map(rows.map((r) => [r.id, r.projectId]));
  }).pipe(Effect.orDie);

/**
 * Cloud 4b (attribution): the names this host stores for `accountIds` (`remote_accounts.name`), by
 * account id; an unknown id is left out.
 */
export const accountNames = (accountIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map<string, string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = (yield* sql.unsafe(
      `SELECT id, name FROM remote_accounts WHERE id IN (${ids.map(() => "?").join(", ")})`,
      ids,
    )) as ReadonlyArray<{ id: string; name: string }>;
    return new Map(rows.map((r) => [r.id, r.name]));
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
