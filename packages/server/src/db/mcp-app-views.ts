import { McpUiCsp } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

/*
 * MCP Apps (0040): one row per tool call that has a view. The chat engine is the only writer; the
 * `McpApps` service reads. The HTML is third-party and only ever served on `/frame` with its CSP.
 */

export interface McpAppViewRow {
  readonly threadId: string;
  readonly toolCallId: string;
  readonly turnId: string;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly html: string;
  readonly csp: McpUiCsp;
  readonly prefersBorder: boolean;
  readonly toolDescription: string;
  readonly toolInput: Schema.Json;
  readonly result: Schema.Json | null;
}

interface Stored {
  readonly threadId: string;
  readonly toolCallId: string;
  readonly turnId: string;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly html: string;
  readonly cspJson: string;
  readonly prefersBorder: number;
  readonly toolDescription: string;
  readonly toolInputJson: string;
  readonly resultJson: string | null;
}

const decodeCsp = Schema.decodeUnknownOption(Schema.fromJsonString(McpUiCsp));

const parse = (text: string | null): Schema.Json | null => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as Schema.Json;
  } catch {
    return null;
  }
};

const toRow = (s: Stored): McpAppViewRow => ({
  threadId: s.threadId,
  toolCallId: s.toolCallId,
  turnId: s.turnId,
  server: s.server,
  tool: s.tool,
  resourceUri: s.resourceUri,
  html: s.html,
  csp: Option.getOrElse(decodeCsp(s.cspJson), () => ({})),
  prefersBorder: s.prefersBorder !== 0,
  toolDescription: s.toolDescription,
  toolInput: parse(s.toolInputJson),
  result: parse(s.resultJson),
});

export const insert = (row: Omit<McpAppViewRow, "result">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO mcp_app_views (thread_id, tool_call_id, turn_id, server, tool, resource_uri, html,
      csp_json, prefers_border, tool_description, tool_input_json, result_json, created_at)
      VALUES (${row.threadId}, ${row.toolCallId}, ${row.turnId}, ${row.server}, ${row.tool}, ${row.resourceUri}, ${row.html},
      ${JSON.stringify(row.csp)}, ${row.prefersBorder ? 1 : 0}, ${row.toolDescription}, ${JSON.stringify(row.toolInput)},
      NULL, ${new Date().toISOString()})`;
  });

export const setResult = (threadId: string, toolCallId: string, result: Schema.Json) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE mcp_app_views SET result_json = ${JSON.stringify(result)}
      WHERE thread_id = ${threadId} AND tool_call_id = ${toolCallId}`;
  });

export const get = (threadId: string, toolCallId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Stored>`SELECT thread_id AS threadId, tool_call_id AS toolCallId, turn_id AS turnId, server, tool,
      resource_uri AS resourceUri, html, csp_json AS cspJson, prefers_border AS prefersBorder,
      tool_description AS toolDescription, tool_input_json AS toolInputJson, result_json AS resultJson
      FROM mcp_app_views WHERE thread_id = ${threadId} AND tool_call_id = ${toolCallId}`;
    return rows.length === 0 ? Option.none<McpAppViewRow>() : Option.some(toRow(rows[0]!));
  });
