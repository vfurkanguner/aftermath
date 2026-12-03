import { randomUUID } from "node:crypto";
import { type Actor, actorActivityLine } from "@aftermath/contracts";
import { Cause, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { pruneActivity } from "../remote/audit.js";

/*
 * A remote account's actions that have no card line (0020, remote-access Task 11): a card deleted,
 * an orphan worktree removed, a project's test settings or column presets, a thread's title, mode or sandbox, a
 * worktree chat's worktree removed or made again. The line is `{line} by {name} (remote)`, the name
 * as this host stored it. Written after the action committed: a record, never a reason for it to
 * fail (a failed write is logged).
 */

/** The lines (before their `by …`). */
export const DELETED_LINE = "Deleted";
export const ORPHAN_REMOVED_LINE = "Orphan worktree removed";
export const TEST_SETTINGS_LINE = "Test settings changed";
export const PRESETS_LINE = "Column presets changed";
export const renamedLine = (title: string): string => `Renamed to “${title}”`;
export const modeLine = (mode: string): string => `Permission mode set to ${mode}`;
export const sandboxLine = (sandbox: string): string => `Sandbox set to ${sandbox}`;
/** A thread created remotely: the permission mode it starts in, and whether it made a worktree. */
export const createdThreadLine = (mode: string, worktree: boolean): string =>
  `Created (permission mode ${mode}${worktree ? ", worktree" : ""})`;
export const THREAD_WORKTREE_REMOVED_LINE = "Worktree removed";
export const THREAD_WORKTREE_RECREATED_LINE = "Worktree recreated";

export interface RemoteActivity {
  readonly projectId: string;
  readonly cardId?: string | undefined;
  readonly threadId?: string | undefined;
  /** The card's or thread's title at the time (a deleted card keeps its row). */
  readonly subject?: string | undefined;
  readonly line: string;
  readonly actor: Actor;
}

export const addAfter = (a: RemoteActivity) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO remote_activity (id, project_id, card_id, thread_id, subject, at, text, actor)
      VALUES (${randomUUID()}, ${a.projectId}, ${a.cardId ?? null}, ${a.threadId ?? null}, ${a.subject ?? null},
        ${new Date().toISOString()}, ${actorActivityLine(a.line, a.actor)}, ${JSON.stringify(a.actor)})`;
    // Retention (Task 10): the newest `REMOTE_AUDIT_ROWS_MAX` rows stay.
    yield* pruneActivity;
  }).pipe(
    Effect.orDie,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => console.error(`[server] project ${a.projectId} remote activity line not recorded`)),
    ),
  );

/** A thread's project and title, for a line about it; undefined when it is gone. */
export const threadSubject = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ projectId: string; title: string }>`SELECT project_id AS projectId, title FROM threads WHERE id = ${threadId}`;
    return rows[0];
  }).pipe(
    Effect.orDie,
    // A lookup for a best-effort line: a failure means no line, an interrupt stays an interrupt.
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined))),
  );

/** A worktree's project, for a line about it; undefined when it is gone. */
export const worktreeProject = (worktreeId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ projectId: string }>`SELECT project_id AS projectId FROM worktrees WHERE id = ${worktreeId}`;
    return rows[0]?.projectId;
  }).pipe(
    Effect.orDie,
    // A lookup for a best-effort line: a failure means no line, an interrupt stays an interrupt.
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined))),
  );
