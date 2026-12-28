import { type ApprovalRequest, type EventBody, type MoveAway } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * What a thread is doing, in one line, for the machine it was sent from: its open question, the
 * first line of its last answer, or how its last turn failed.
 */

const LINE_MAX = 160;
/** Requests longer than this together (a big file to write) are not sent along: they are answered on that machine. */
const ASKS_MAX = 128 * 1024;

/** The first line that says something, without its Markdown marks. */
export const firstLine = (text: string): string | null => {
  for (const raw of text.split("\n")) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|`)/g, "")
      .trim();
    if (line === "" || /^[-=_*`~|:\s]+$/.test(line)) continue;
    return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1).trimEnd()}…` : line;
  }
  return null;
};

/** What an approval asks: the agent's own question, else the tool it wants to use. */
export const askLine = (body: { readonly toolName: string; readonly input: unknown }): string => {
  const questions = (body.input as { questions?: unknown } | null)?.questions;
  const first = Array.isArray(questions) ? (questions[0] as { question?: unknown } | undefined)?.question : undefined;
  return (typeof first === "string" ? firstLine(first) : null) ?? `Wants to use ${body.toolName}`;
};

type Status = "idle" | "running" | "awaiting-approval";

export const awayState = (threadId: string, status: Status, waiting: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (status === "awaiting-approval") {
      const rows = yield* sql<{ body: string }>`SELECT r.body AS body FROM messages r
        WHERE r.thread_id = ${threadId} AND r.type = 'approval-request'
          AND NOT EXISTS (SELECT 1 FROM messages v WHERE v.thread_id = r.thread_id AND v.type = 'approval-resolved'
            AND json_extract(v.body, '$.requestId') = json_extract(r.body, '$.requestId'))
        ORDER BY r.seq`;
      // Read back as stored, through the event's own schema where the other machine reads it.
      const asks = rows.map((r) => JSON.parse(r.body) as typeof ApprovalRequest.Type);
      const last = asks.at(-1);
      const small = rows.reduce((n, r) => n + r.body.length, 0) <= ASKS_MAX;
      return { state: "asking", line: last === undefined ? null : askLine(last), ...(last !== undefined && small ? { asks } : {}) } satisfies MoveAway;
    }
    // The last answer: the text parts of the newest turn that wrote any, its last part.
    const texts = yield* sql<{ text: string }>`SELECT json_extract(body, '$.text') AS text FROM messages
      WHERE thread_id = ${threadId} AND type = 'text-delta' AND json_extract(body, '$.partId') = (
        SELECT json_extract(body, '$.partId') FROM messages
        WHERE thread_id = ${threadId} AND type = 'text-delta' AND json_extract(body, '$.parentToolCallId') IS NULL
        ORDER BY seq DESC LIMIT 1)
      ORDER BY seq LIMIT 200`;
    const line = firstLine(texts.map((t) => t.text).join(""));
    if (status === "running" || waiting) return { state: "working", line } satisfies MoveAway;
    const ends = yield* sql<{ type: EventBody["type"]; message: string | null }>`SELECT type, json_extract(body, '$.message') AS message FROM messages
      WHERE thread_id = ${threadId} AND type IN ('turn-completed', 'turn-failed', 'turn-interrupted') ORDER BY seq DESC LIMIT 1`;
    const end = ends[0];
    if (end?.type === "turn-failed") return { state: "failed", line: firstLine(end.message ?? "") ?? line } satisfies MoveAway;
    return { state: end?.type === "turn-interrupted" ? "failed" : "done", line } satisfies MoveAway;
  }).pipe(Effect.orDie);
