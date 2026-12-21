import {
  SEARCH_SNIPPET_TOKENS,
  SESSION_SEARCH_LIMIT_DEFAULT,
  type SessionAgent,
  type SessionHit,
  type SessionSource,
  SNIPPET_HIT_CLOSE,
  SNIPPET_HIT_OPEN,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { atMsSql, stripMarkers } from "../db/search-schema.js";
import { OUTSIDE_SESSION_KIND, OUTSIDE_TURN_KIND } from "../db/session-search-schema.js";
import { BODY_WEIGHT, TITLE_WEIGHT } from "../search/query.js";
import { toSegments } from "../search/snippet.js";
import { ASSISTANT_LABEL, USER_LABEL } from "./indexer.js";

/*
 * Agent session search's query: Aftermath chats (`thread` and `turn` entries) and, when the owner
 * enabled it, outside sessions (`outside-session` and `outside-turn`), ranked by BM25 (a title
 * hit outranks a body hit), grouped per session at its best-ranked row.
 */

/**
 * Sessions read (one row each: its best-ranked one, picked in SQL before the limit, so one long
 * session's many matching turns never crowd the others out).
 */
export const SESSION_ROWS_MAX = 400;
const SNIPPET_ELLIPSIS = "…";
const TITLE_COLUMN = 0;
const BODY_COLUMN = 1;

type Row = Readonly<Record<string, unknown>>;
const str = (v: unknown): string => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const AFTERMATH_KINDS = ["thread", "turn"] as const;
const OUTSIDE_KINDS = [OUTSIDE_SESSION_KIND, OUTSIDE_TURN_KIND] as const;

const kindList = (kinds: ReadonlyArray<string>) => kinds.map((k) => `'${k}'`).join(", ");

/**
 * Single-pass FTS5 query: ranks & picks each session's best row + applies indexed `NOT EXISTS`
 * dedup and `LIMIT` in a `MATERIALIZED` CTE before evaluating `snippet()` / `highlight()` via
 * direct `search_fts.rowid = top.rid` lookup, and omits `entry_body` for non-outside-turn rows.
 * Params: match (?1), 5 snippet/highlight markers (?2..?6), rowLimit (?7), [scope (?8)].
 */
export const sessionStatement = (kinds: ReadonlyArray<string>, scoped: boolean) => `WITH ranked AS (
    SELECT search_fts.rowid AS rid, b.thread_id AS tid, b.kind AS kind, b.at_ms AS at_ms,
      bm25(search_fts, ${TITLE_WEIGHT}, ${BODY_WEIGHT}) AS r
    FROM search_fts
    JOIN search_entries b ON b.rowid = search_fts.rowid
    WHERE search_fts MATCH ?1 AND b.kind IN (${kindList(kinds)})${scoped ? " AND b.project_id IN (SELECT value FROM json_each(?8))" : ""}
  ),
  best AS (
    SELECT rid, tid, kind, r, at_ms,
      ROW_NUMBER() OVER (PARTITION BY tid ORDER BY r, at_ms DESC) AS n
    FROM ranked
  ),
  top AS MATERIALIZED (
    SELECT b.rid, b.r AS rank, b.at_ms
    FROM best b
    LEFT JOIN threads t ON t.id = b.tid AND b.kind IN ('thread', 'turn')
    LEFT JOIN outside_session_index o ON o.key = b.tid AND b.kind IN ('${OUTSIDE_SESSION_KIND}', '${OUTSIDE_TURN_KIND}')
    WHERE b.n = 1
      AND (t.id IS NOT NULL OR o.key IS NOT NULL)
      AND (o.session_id IS NULL OR (
        NOT EXISTS (SELECT 1 FROM threads c WHERE c.origin_session_id = o.session_id)
        AND NOT EXISTS (SELECT 1 FROM threads c WHERE c.agent_session_id = o.session_id)
      ))
    ORDER BY b.r, b.at_ms DESC
    LIMIT ?7
  )
  SELECT e.kind, e.ref_id, e.project_id, e.thread_id,
    e.turn_id, e.at_ms, e.title AS entry_title,
    CASE WHEN e.kind = '${OUTSIDE_TURN_KIND}' THEN e.body ELSE NULL END AS entry_body,
    t.title AS thread_title, t.agent AS thread_agent, ${atMsSql("t.updated_at")} AS thread_at_ms,
    o.source, o.session_id, o.account_id, o.title AS outside_title, o.message_count, o.last_modified,
    snippet(search_fts, ${BODY_COLUMN}, ?2, ?3, ?4, ${SEARCH_SNIPPET_TOKENS}) AS snip,
    highlight(search_fts, ${TITLE_COLUMN}, ?5, ?6) AS title_marked,
    top.rank
  FROM top
  JOIN search_entries e ON e.rowid = top.rid
  JOIN search_fts ON search_fts.rowid = top.rid AND search_fts MATCH ?1
  LEFT JOIN threads t ON t.id = e.thread_id AND e.kind IN ('thread', 'turn')
  LEFT JOIN outside_session_index o ON o.key = e.thread_id AND e.kind IN ('${OUTSIDE_SESSION_KIND}', '${OUTSIDE_TURN_KIND}')
  ORDER BY top.rank, top.at_ms DESC`;

/** A thread's agent column as the panel's logo. */
export const agentOf = (agent: string): SessionAgent => (agent === "claude" ? "claude" : agent === "codex" ? "codex" : "other");

/**
 * Who said the snippet's text: the label ("User: " / "Assistant: ") last opened before it in the
 * turn's body. Null when the snippet's text cannot be placed.
 */
export const roleOf = (body: string, snippet: string): "user" | "assistant" | null => {
  const plain = stripMarkers(snippet).replaceAll(SNIPPET_ELLIPSIS, "").trim();
  const probe = plain.slice(0, 24);
  const at = probe === "" ? -1 : body.indexOf(probe);
  if (at === -1) return null;
  const head = body.slice(0, at + Math.min(probe.length, ASSISTANT_LABEL.length));
  const user = head.lastIndexOf(USER_LABEL);
  const assistant = head.lastIndexOf(ASSISTANT_LABEL);
  if (user === -1 && assistant === -1) return null;
  return assistant > user ? "assistant" : "user";
};

/** Drops a leading role label the snippet kept (the role is its own field). */
const unlabel = (snippet: string): string => {
  for (const label of [USER_LABEL, ASSISTANT_LABEL]) if (snippet.startsWith(label)) return snippet.slice(label.length);
  return snippet;
};

export interface SessionQuery {
  readonly match: string;
  /** Projects searched; null: every project. */
  readonly projectIds: ReadonlyArray<string> | null;
  readonly includeOutside: boolean;
  readonly agents: ReadonlyArray<SessionAgent>;
  readonly limit?: number;
}

/** Sessions matching `match`, best first, one hit each. */
export const sessionHits = (q: SessionQuery) =>
  Effect.gen(function* () {
    if (q.projectIds !== null && q.projectIds.length === 0) return [] as ReadonlyArray<SessionHit>;
    const sql = yield* SqlClient.SqlClient;
    const kinds = q.includeOutside ? [...AFTERMATH_KINDS, ...OUTSIDE_KINDS] : [...AFTERMATH_KINDS];
    const limit = q.limit ?? SESSION_SEARCH_LIMIT_DEFAULT;
    const rowLimit = q.agents.length === 0 ? Math.min(SESSION_ROWS_MAX, limit + 16) : SESSION_ROWS_MAX;
    const params: Array<string | number> = [
      q.match,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
      SNIPPET_ELLIPSIS,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
      rowLimit,
    ];
    if (q.projectIds !== null) params.push(JSON.stringify(q.projectIds));
    const rows = yield* sql.unsafe<Row>(sessionStatement(kinds, q.projectIds !== null), params);
    const seen = new Set<string>();
    const hits: Array<SessionHit & { readonly threadKey: string | null }> = [];
    for (const row of rows) {
      if (hits.length >= limit) break;
      const kind = str(row.kind);
      const key = str(row.thread_id);
      if (key === "" || seen.has(key)) continue;
      const outside = kind === OUTSIDE_SESSION_KIND || kind === OUTSIDE_TURN_KIND;
      if (outside) {
        if (row.source === null || row.source === undefined) continue;
        const source = str(row.source) as SessionSource;
        const agent: SessionAgent = source === "codex" ? "codex" : "claude";
        if (q.agents.length > 0 && !q.agents.includes(agent)) continue;
        seen.add(key);
        const snip = str(row.snip);
        const turnHit = kind === OUTSIDE_TURN_KIND;
        hits.push({
          id: key,
          source,
          agent,
          projectId: str(row.project_id),
          threadId: null,
          turnId: null,
          sessionId: strOrNull(row.session_id),
          accountId: strOrNull(row.account_id),
          title: stripMarkers(str(row.outside_title)) || "Terminal session",
          role: turnHit ? roleOf(str(row.entry_body), snip) : null,
          snippet: toSegments(turnHit ? unlabel(snip) : str(row.title_marked)),
          messageCount: Number(row.message_count ?? 0),
          atMs: numOrNull(row.last_modified),
          threadKey: null,
        });
        continue;
      }
      if (row.thread_title === null || row.thread_title === undefined) continue;
      const agent = agentOf(str(row.thread_agent));
      if (q.agents.length > 0 && !q.agents.includes(agent)) continue;
      seen.add(key);
      hits.push({
        id: key,
        source: "aftermath",
        agent,
        projectId: str(row.project_id),
        threadId: key,
        turnId: kind === "turn" ? strOrNull(row.turn_id) : null,
        sessionId: null,
        accountId: null,
        title: stripMarkers(str(row.thread_title)),
        role: null,
        snippet: toSegments(kind === "turn" ? str(row.snip) : str(row.title_marked)),
        messageCount: 0,
        atMs: numOrNull(row.thread_at_ms),
        threadKey: key,
      });
    }
    // Message counts of the Aftermath chats found: their prompts and finished replies.
    const threadIds = hits.flatMap((h) => (h.threadKey === null ? [] : [h.threadKey]));
    const counts = new Map<string, number>();
    if (threadIds.length > 0) {
      const counted = yield* sql.unsafe<Row>(
        `SELECT thread_id, COUNT(*) AS n FROM messages
          WHERE type IN ('user-message', 'turn-completed') AND thread_id IN (SELECT value FROM json_each(?))
          GROUP BY thread_id`,
        [JSON.stringify(threadIds)],
      );
      for (const r of counted) counts.set(str(r.thread_id), Number(r.n));
    }
    return hits.map(({ threadKey, ...hit }): SessionHit => (threadKey === null ? hit : { ...hit, messageCount: counts.get(threadKey) ?? 0 }));
  });
