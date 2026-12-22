import type { CodexHistoryTurn } from "@aftermath/agent-codex";
import type { SessionSource } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { stripMarkers } from "../db/search-schema.js";
import { OUTSIDE_SESSION_KIND, OUTSIDE_TURN_KIND } from "../db/session-search-schema.js";
import { maskSecrets } from "../kanban/diff-gates.js";
import type { SessionMessage } from "../outside-sessions/worker.js";

/*
 * Agent session search (card 2026-12-14): an outside session's transcript as index rows. Only
 * user and assistant TEXT is kept: tool calls, tool output, thinking and subagent messages are
 * left out. Every string is secret-masked (`maskSecrets`) and stripped of the snippet markers
 * before it is stored; the FTS triggers fold it (Turkish ı/İ) like every other entry.
 */

/** A turn's body is cut to this many characters (the Spotlight turn's cap). */
export const OUTSIDE_TURN_BODY_MAX_CHARS = 32_768;
/** Most messages read of one session (the newest). */
export const OUTSIDE_SESSION_MESSAGES_MAX = 5_000;

export const USER_LABEL = "User: ";
export const ASSISTANT_LABEL = "Assistant: ";
const PART_SEPARATOR = "\n\n";

export interface OutsideTurn {
  readonly user: string;
  readonly assistant: string;
}

export interface ExtractedSession {
  readonly turns: ReadonlyArray<OutsideTurn>;
  /** User prompts plus assistant messages with text. */
  readonly messageCount: number;
  /** How many secrets were masked. */
  readonly masked: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A Claude Code transcript's turns: each user prompt opens one; assistant text joins it. */
export const extractClaudeTurns = (messages: ReadonlyArray<SessionMessage>): ExtractedSession => {
  let masked = 0;
  const clean = (text: string): string => {
    const r = maskSecrets(stripMarkers(text));
    masked += r.count;
    return r.text.trim();
  };
  const turns: Array<{ user: string; assistant: Array<string> }> = [];
  let messageCount = 0;
  for (const msg of messages) {
    if (typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id !== "") continue;
    const content: unknown = isRecord(msg.message) ? msg.message["content"] : undefined;
    if (msg.type === "user") {
      let text: string | null = null;
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        const blocks = content.filter(isRecord);
        // A tool result is the agent's own plumbing, not a prompt.
        if (blocks.some((b) => b["type"] === "tool_result")) continue;
        text = blocks.flatMap((b) => (b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : [])).join("\n");
      }
      if (text === null) continue;
      const user = clean(text);
      if (user === "") continue;
      turns.push({ user, assistant: [] });
      messageCount += 1;
      continue;
    }
    if (msg.type === "assistant" && Array.isArray(content)) {
      const text = content
        .filter(isRecord)
        .flatMap((b) => (b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : []))
        .join(PART_SEPARATOR);
      const reply = clean(text);
      if (reply === "") continue;
      if (turns.length === 0) turns.push({ user: "", assistant: [] });
      (turns[turns.length - 1] as { assistant: Array<string> }).assistant.push(reply);
      messageCount += 1;
    }
  }
  return { turns: turns.map((t) => ({ user: t.user, assistant: t.assistant.join(PART_SEPARATOR) })), messageCount, masked };
};

/** A Codex thread's turns (`thread/read`: user text and agent messages only, already). */
export const extractCodexTurns = (history: ReadonlyArray<CodexHistoryTurn>): ExtractedSession => {
  let masked = 0;
  const clean = (text: string): string => {
    const r = maskSecrets(stripMarkers(text));
    masked += r.count;
    return r.text.trim();
  };
  const turns: Array<OutsideTurn> = [];
  let messageCount = 0;
  for (const turn of history) {
    const user = clean(turn.user);
    const replies = turn.assistant.map(clean).filter((t) => t !== "");
    if (user === "" && replies.length === 0) continue;
    messageCount += (user === "" ? 0 : 1) + replies.length;
    turns.push({ user, assistant: replies.join(PART_SEPARATOR) });
  }
  return { turns, messageCount, masked };
};

/** Truncates `text` to at most `max` Unicode code points without splitting surrogate pairs or allocating `Array.from`. */
const sliceCodePoints = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let cp = 0;
  let i = 0;
  while (i < text.length && cp < max) {
    const code = text.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff && i + 1 < text.length ? 2 : 1;
    cp += 1;
  }
  return i >= text.length ? text : text.slice(0, i);
};

/** "User: …", blank line, "Assistant: …"; cut to `OUTSIDE_TURN_BODY_MAX_CHARS`. */
export const outsideTurnBody = (turn: OutsideTurn): string => {
  const parts: Array<string> = [];
  if (turn.user !== "") parts.push(USER_LABEL + turn.user);
  if (turn.assistant !== "") parts.push(ASSISTANT_LABEL + turn.assistant);
  return sliceCodePoints(parts.join(PART_SEPARATOR), OUTSIDE_TURN_BODY_MAX_CHARS);
};

/** The key of an outside session in the index. */
export const outsideKey = (source: SessionSource, sessionId: string): string => `${source}:${sessionId}`;

export interface OutsideSessionRecord {
  readonly source: Exclude<SessionSource, "aftermath">;
  readonly sessionId: string;
  readonly projectId: string;
  readonly accountId: string;
  readonly title: string;
  readonly lastModified: number;
  readonly extracted: ExtractedSession;
}

type Row = Readonly<Record<string, unknown>>;

const DROP_ENTRIES = `DELETE FROM search_entries WHERE thread_id = ? AND kind IN ('${OUTSIDE_SESSION_KIND}', '${OUTSIDE_TURN_KIND}')`;
const INSERT_ENTRY = `INSERT INTO search_entries (kind, ref_id, project_id, thread_id, turn_id, at_ms, title, body)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const UPSERT_STATE = `INSERT INTO outside_session_index (key, source, session_id, project_id, account_id, title, message_count, last_modified)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET project_id = excluded.project_id, account_id = excluded.account_id, title = excluded.title,
    message_count = excluded.message_count, last_modified = excluded.last_modified`;

const OUTSIDE_WRITE_CHUNK = 32;

/** Replaces one session's rows (its entry, its turns, its state) in chunked transactions to avoid event-loop stalls. */
export const writeOutsideSession = (record: OutsideSessionRecord) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const key = outsideKey(record.source, record.sessionId);
    const title = maskSecrets(stripMarkers(record.title)).text;
    const bodies: Array<{ readonly seq: number; readonly body: string }> = [];
    let n = 0;
    for (const turn of record.extracted.turns) {
      const body = outsideTurnBody(turn);
      if (body === "") continue;
      n += 1;
      bodies.push({ seq: n, body });
    }
    // Small sessions fit in one transaction; large transcripts chunk FTS5 tokenization across turns.
    if (bodies.length <= OUTSIDE_WRITE_CHUNK) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(DROP_ENTRIES, [key]);
          yield* sql.unsafe(INSERT_ENTRY, [OUTSIDE_SESSION_KIND, key, record.projectId, key, null, record.lastModified, title, ""]);
          for (const item of bodies) {
            yield* sql.unsafe(INSERT_ENTRY, [OUTSIDE_TURN_KIND, `${key}#${item.seq}`, record.projectId, key, String(item.seq), record.lastModified, "", item.body]);
          }
          yield* sql.unsafe(UPSERT_STATE, [
            key,
            record.source,
            record.sessionId,
            record.projectId,
            record.accountId,
            title,
            record.extracted.messageCount,
            record.lastModified,
          ]);
        }),
      );
      return;
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(DROP_ENTRIES, [key]);
        yield* sql.unsafe(INSERT_ENTRY, [OUTSIDE_SESSION_KIND, key, record.projectId, key, null, record.lastModified, title, ""]);
        // Track the in-progress session immediately with sentinel `last_modified = -1` so an
        // interruption mid-chunk always re-indexes on next pass or gets cleaned up if deleted.
        yield* sql.unsafe(UPSERT_STATE, [
          key,
          record.source,
          record.sessionId,
          record.projectId,
          record.accountId,
          title,
          record.extracted.messageCount,
          -1,
        ]);
      }),
    );
    for (let i = 0; i < bodies.length; i += OUTSIDE_WRITE_CHUNK) {
      const slice = bodies.slice(i, i + OUTSIDE_WRITE_CHUNK);
      const isLast = i + OUTSIDE_WRITE_CHUNK >= bodies.length;
      yield* Effect.yieldNow;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const item of slice) {
            yield* sql.unsafe(INSERT_ENTRY, [OUTSIDE_TURN_KIND, `${key}#${item.seq}`, record.projectId, key, String(item.seq), record.lastModified, "", item.body]);
          }
          if (isLast) {
            yield* sql.unsafe(UPSERT_STATE, [
              key,
              record.source,
              record.sessionId,
              record.projectId,
              record.accountId,
              title,
              record.extracted.messageCount,
              record.lastModified,
            ]);
          }
        }),
      );
    }
  });

/** The project's indexed outside sessions of one source: key → last write indexed. */
export const indexedSessions = (projectId: string, source: Exclude<SessionSource, "aftermath">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`SELECT key, last_modified FROM outside_session_index WHERE project_id = ? AND source = ?`, [projectId, source]);
    return new Map(rows.map((r) => [String(r.key), Number(r.last_modified)]));
  });

/** Removes sessions (their transcript is gone, or a chat now holds them). */
export const dropOutsideSessions = (keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (keys.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(keys, (key) =>
        Effect.andThen(sql.unsafe(DROP_ENTRIES, [key]), sql.unsafe(`DELETE FROM outside_session_index WHERE key = ?`, [key])),
      ),
    );
  });

/** Opt-out: every outside-session row, gone. Aftermath's own chats are untouched. */
export const clearOutsideIndex = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.andThen(
        sql.unsafe(`DELETE FROM search_entries WHERE kind IN ('${OUTSIDE_SESSION_KIND}', '${OUTSIDE_TURN_KIND}')`),
        sql.unsafe(`DELETE FROM outside_session_index`),
      ),
    );
  });

/** Indexed outside sessions per source. */
export const outsideCounts = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`SELECT source, COUNT(*) AS n FROM outside_session_index GROUP BY source`);
    const count = (source: string) => Number(rows.find((r) => r.source === source)?.n ?? 0);
    return { claudeCode: count("claude-code"), codex: count("codex") };
  });
