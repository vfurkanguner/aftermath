import type { McpTransport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

/*
 * MCP servers, per project (0051): the servers Aftermath manages. A pair's `value` is present for a
 * plain value only; a secret's value lives in the Keychain (`McpSecretStore`), never here.
 */

export interface StoredPair {
  readonly key: string;
  readonly secret: boolean;
  readonly value?: string;
}

export interface McpServerRow {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly transport: McpTransport;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly url: string;
  readonly env: ReadonlyArray<StoredPair>;
  readonly headers: ReadonlyArray<StoredPair>;
  readonly enabled: boolean;
}

interface Stored {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly transport: string;
  readonly command: string;
  readonly argsJson: string;
  readonly url: string;
  readonly envJson: string;
  readonly headersJson: string;
  readonly enabled: number;
}

const parseArray = (text: string): unknown[] => {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const pairsOf = (text: string): StoredPair[] =>
  parseArray(text).flatMap((p): StoredPair[] => {
    if (typeof p !== "object" || p === null) return [];
    const { key, secret, value } = p as Record<string, unknown>;
    if (typeof key !== "string") return [];
    // A secret's value is never read from a row, even one written by hand.
    if (secret === true) return [{ key, secret: true }];
    return [{ key, secret: false, value: typeof value === "string" ? value : "" }];
  });

/** Only plain values reach the row. */
const pairsJson = (pairs: ReadonlyArray<StoredPair>): string =>
  JSON.stringify(pairs.map((p) => (p.secret ? { key: p.key, secret: true } : { key: p.key, secret: false, value: p.value ?? "" })));

const transportOf = (t: string): McpTransport => (t === "http" || t === "sse" ? t : "stdio");

const toRow = (s: Stored): McpServerRow => ({
  id: s.id,
  projectId: s.projectId,
  name: s.name,
  transport: transportOf(s.transport),
  command: s.command,
  args: parseArray(s.argsJson).filter((a): a is string => typeof a === "string"),
  url: s.url,
  env: pairsOf(s.envJson),
  headers: pairsOf(s.headersJson),
  enabled: s.enabled !== 0,
});

const SELECT = `SELECT id, project_id AS projectId, name, transport, command, args_json AS argsJson, url,
  env_json AS envJson, headers_json AS headersJson, enabled FROM project_mcp_servers`;

export const list = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Stored>(`${SELECT} WHERE project_id = ? ORDER BY name`, [projectId]);
    return rows.map(toRow);
  });

export const get = (projectId: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Stored>(`${SELECT} WHERE project_id = ? AND id = ?`, [projectId, id]);
    return rows.length === 0 ? Option.none<McpServerRow>() : Option.some(toRow(rows[0]!));
  });

export const byName = (projectId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Stored>(`${SELECT} WHERE project_id = ? AND name = ?`, [projectId, name]);
    return rows.length === 0 ? Option.none<McpServerRow>() : Option.some(toRow(rows[0]!));
  });

/** Inserts or replaces the row of `row.id`. */
export const upsert = (row: McpServerRow) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`INSERT INTO project_mcp_servers (id, project_id, name, transport, command, args_json, url, env_json, headers_json,
      enabled, created_at, updated_at)
      VALUES (${row.id}, ${row.projectId}, ${row.name}, ${row.transport}, ${row.command}, ${JSON.stringify(row.args)}, ${row.url},
      ${pairsJson(row.env)}, ${pairsJson(row.headers)}, ${row.enabled ? 1 : 0}, ${now}, ${now})
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, transport = excluded.transport, command = excluded.command,
      args_json = excluded.args_json, url = excluded.url, env_json = excluded.env_json, headers_json = excluded.headers_json,
      enabled = excluded.enabled, updated_at = excluded.updated_at`;
  });

export const setEnabled = (projectId: string, id: string, enabled: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE project_mcp_servers SET enabled = ${enabled ? 1 : 0}, updated_at = ${new Date().toISOString()}
      WHERE project_id = ${projectId} AND id = ${id}`;
  });

export const remove = (projectId: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM project_mcp_servers WHERE project_id = ${projectId} AND id = ${id}`;
  });

/** Every row's id (the secret store drops values whose server is gone, a project removed with it). */
export const allIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ id: string }>`SELECT id FROM project_mcp_servers`;
  return rows.map((r) => r.id);
});

/** The tools of each server whose calls rendered a view in the project's chats. */
export const viewTools = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ server: string; tool: string }>`SELECT DISTINCT v.server AS server, v.tool AS tool
      FROM mcp_app_views v JOIN threads t ON t.id = v.thread_id WHERE t.project_id = ${projectId} ORDER BY v.tool`;
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.server, [...(out.get(r.server) ?? []), r.tool]);
    return out;
  });
