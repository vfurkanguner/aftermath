import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AgentId, PermissionMode, Thread } from "@aftermath/contracts";

/** A thread as stored: no derived `status`, plus the session and always-allow list. */
const { status: _status, ...threadFields } = Thread.fields;
export const ThreadRow = Schema.Struct({
  ...threadFields,
  agentSessionId: Schema.NullOr(Schema.String),
  alwaysAllowedTools: Schema.fromJsonString(Schema.Array(Schema.String)),
});
export type ThreadRow = Omit<Thread, "status"> & {
  readonly agentSessionId: string | null;
  readonly alwaysAllowedTools: ReadonlyArray<string>;
};

const COLUMNS = `id, project_id AS projectId, title, agent, model,
  permission_mode AS permissionMode, agent_session_id AS agentSessionId,
  always_allowed_tools AS alwaysAllowedTools, created_at AS createdAt, updated_at AS updatedAt`;

const query = (text: string, params: ReadonlyArray<string>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: ThreadRow,
  execute: (id) => query(`SELECT ${COLUMNS} FROM threads WHERE id = ?`, [id]),
});
const byProject = SqlSchema.findAll({
  Request: Schema.String,
  Result: ThreadRow,
  execute: (projectId) =>
    query(`SELECT ${COLUMNS} FROM threads WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC`, [projectId]),
});

export const get = (id: string) => byId(id).pipe(Effect.orDie);

export const listByProject = (projectId: string) => byProject(projectId).pipe(Effect.orDie);

export const insert = (t: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
      VALUES (${t.id}, ${t.projectId}, ${t.title}, ${t.agent}, ${t.model}, ${t.permissionMode}, ${now}, ${now})`;
    return yield* Effect.fromOption(yield* byId(t.id));
  }).pipe(Effect.orDie);

const update = (run: (sql: SqlClient.SqlClient, now: string) => Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* run(sql, new Date().toISOString());
  }).pipe(Effect.asVoid, Effect.orDie);

/*
 * Write functions below (rename, setPermissionMode, setSessionId, clearSessionId,
 * addAlwaysAllowed, touch):
 * writing to a missing id is a silent no-op, so callers must check with `get` first.
 */
/**
 * Does not bump `updated_at`: the sidebar orders threads by activity (creation, then
 * each turn's end via `touch`), never by a rename or a settings change.
 */
export const rename = (id: string, title: string) =>
  update((sql) => sql`UPDATE threads SET title = ${title} WHERE id = ${id}`);

/** Does not bump `updated_at`: a settings change must not reorder the sidebar. */
export const setPermissionMode = (id: string, mode: PermissionMode) =>
  update((sql) => sql`UPDATE threads SET permission_mode = ${mode} WHERE id = ${id}`);

/** Does not bump `updated_at`: a session id is bookkeeping, not thread activity. */
export const setSessionId = (id: string, sessionId: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = ${sessionId} WHERE id = ${id}`);

/** Forgets a session the agent no longer has; the next turn starts fresh. No `updated_at` bump. */
export const clearSessionId = (id: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = NULL WHERE id = ${id}`);

/** Idempotent: the tool name is added to the list at most once. */
export const addAlwaysAllowed = (id: string, toolName: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* byId(id);
        if (row._tag === "None" || row.value.alwaysAllowedTools.includes(toolName)) return;
        const next = JSON.stringify([...row.value.alwaysAllowedTools, toolName]);
        yield* sql`UPDATE threads SET always_allowed_tools = ${next} WHERE id = ${id}`;
      }),
    );
  }).pipe(Effect.orDie);

export const touch = (id: string) =>
  update((sql, now) => sql`UPDATE threads SET updated_at = ${now} WHERE id = ${id}`);
