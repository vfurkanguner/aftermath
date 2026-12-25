import {
  SEARCH_GROUP_LIMIT,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_SNIPPET_TOKENS,
  SEARCH_TOKENS_MAX,
  parseCardKey,
  type SearchHit,
  type SearchKind,
  SNIPPET_HIT_CLOSE,
  SNIPPET_HIT_OPEN,
  type SnippetSegment,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { NOT_FOR } from "../db/remote-grants.js";
import { foldSearchText, stripMarkers } from "../db/search-schema.js";
import { WORKTREE_INDEX_PREFIX } from "./file-index.js";
import { hasHit, plainSegments, toSegments } from "./snippet.js";

/** BM25 column weights: a title hit outranks a body hit. Turn entries carry no title (F6). */
export const TITLE_WEIGHT = 4;
export const BODY_WEIGHT = 1;

/** `snippet()`'s ellipsis where it cuts the column. */
const SNIPPET_ELLIPSIS = "…";
/** `search_fts` column indexes for `snippet()` / `highlight()`. */
const TITLE_COLUMN = 0;
const BODY_COLUMN = 1;
const QUOTE = '"';
const PREFIX = "*";
/** A token that holds no letter or digit tokenizes to nothing; it is dropped, never sent. */
const SEARCHABLE = /[\p{L}\p{N}]/u;
const WHITESPACE = /\s+/u;

type Row = Readonly<Record<string, unknown>>;

const str = (v: unknown): string => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The raw query trimmed and cut to `SEARCH_QUERY_MAX_CHARS` characters (code points). */
export const cutQuery = (raw: string): string =>
  Array.from(raw.trim()).slice(0, SEARCH_QUERY_MAX_CHARS).join("").trim();

const quote = (token: string): string => `${QUOTE}${token.replaceAll(QUOTE, QUOTE + QUOTE)}${QUOTE}`;

/**
 * An FTS5 MATCH string that is never FTS syntax: the query trimmed and cut, split on Unicode
 * whitespace, tokens without a letter or digit dropped, the first `SEARCH_TOKENS_MAX` kept, each
 * folded like the index (`foldSearchText`) and quoted with inner `"` doubled, the last one
 * prefix-matched. `null` when nothing searchable remains.
 */
export const buildMatchQuery = (raw: string): string | null => {
  const tokens = cutQuery(raw)
    .split(WHITESPACE)
    .filter((token) => token !== "" && SEARCHABLE.test(token))
    .slice(0, SEARCH_TOKENS_MAX)
    .map((token) => quote(foldSearchText(token)));
  if (tokens.length === 0) return null;
  tokens[tokens.length - 1] += PREFIX;
  return tokens.join(" ");
};

/** The trigram MATCH string for file paths: the whole cut query as one quoted literal. */
export const buildFileMatchQuery = (raw: string): string => quote(cutQuery(raw));

export type TextKind = Exclude<SearchKind, "file">;

/** A project filter over a JSON array of ids (one bound parameter). */
const IN_SCOPE = (column: string) => ` AND ${column} IN (SELECT value FROM json_each(?))`;

/** A person's search: never the threads not shared with them, before any limit. */
const NOT_THEIRS = (account: string) => ` AND NOT EXISTS (SELECT 1 FROM threads pt WHERE pt.id = e.thread_id AND ${NOT_FOR("pt", account)})`;

/**
 * One kind's statement; `scoped` adds the one-project filter, `inSet` a set of projects (a JSON
 * array: remote access's granted projects, applied before the LIMIT). Served by the FTS index
 * (EXPLAIN in T1's commit).
 */
const textStatement = (scoped: boolean, inSet = false, person = false) => `WITH top AS MATERIALIZED (
    SELECT search_fts.rowid AS rid, bm25(search_fts, ${TITLE_WEIGHT}, ${BODY_WEIGHT}) AS rank, e.at_ms
    FROM search_fts
    JOIN search_entries e ON e.rowid = search_fts.rowid
    WHERE search_fts MATCH ?1 AND e.kind = ?2${scoped ? " AND e.project_id = ?8" : ""}${inSet ? " AND e.project_id IN (SELECT value FROM json_each(?8))" : ""}${person ? NOT_THEIRS("?9") : ""}
    ORDER BY rank, e.at_ms DESC
    LIMIT ${SEARCH_GROUP_LIMIT}
  )
  SELECT e.kind, e.ref_id, e.project_id, e.thread_id, e.turn_id, e.card_id, e.at_ms,
    e.title AS entry_title, t.title AS thread_title, c.thread_id AS card_thread_id,
    snippet(search_fts, ${BODY_COLUMN}, ?3, ?4, ?5, ${SEARCH_SNIPPET_TOKENS}) AS snip,
    highlight(search_fts, ${TITLE_COLUMN}, ?6, ?7) AS title_marked,
    top.rank
  FROM top
  JOIN search_entries e ON e.rowid = top.rid
  JOIN search_fts ON search_fts.rowid = top.rid AND search_fts MATCH ?1
  LEFT JOIN threads t ON t.id = e.thread_id
  LEFT JOIN cards c ON c.id = e.card_id
  ORDER BY top.rank, top.at_ms DESC`;

export const TEXT_STATEMENT_ALL = textStatement(false);
export const TEXT_STATEMENT_PROJECT = textStatement(true);
/** Asked by a person (their account is the last parameter). */
const TEXT_STATEMENT_PROJECT_PERSON = textStatement(true, false, true);
const TEXT_STATEMENT_IN_SCOPE_PERSON = textStatement(false, true, true);
export const TEXT_STATEMENT_IN_SCOPE = textStatement(false, true);

const multiKindTextStatement = (kindsSql: string, scoped: boolean, inSet = false, person = false) => `WITH ranked AS (
    SELECT search_fts.rowid AS rid, e.kind AS kind, e.at_ms AS at_ms,
      bm25(search_fts, ${TITLE_WEIGHT}, ${BODY_WEIGHT}) AS rank
    FROM search_fts
    JOIN search_entries e ON e.rowid = search_fts.rowid
    WHERE search_fts MATCH ?1 AND e.kind IN (${kindsSql})${scoped ? " AND e.project_id = ?7" : ""}${inSet ? " AND e.project_id IN (SELECT value FROM json_each(?7))" : ""}${person ? NOT_THEIRS("?8") : ""}
  ),
  top AS MATERIALIZED (
    SELECT rid, kind, rank, at_ms FROM (
      SELECT rid, kind, rank, at_ms,
        ROW_NUMBER() OVER (PARTITION BY kind ORDER BY rank, at_ms DESC) AS rn
      FROM ranked
    ) WHERE rn <= ${SEARCH_GROUP_LIMIT}
  )
  SELECT e.kind, e.ref_id, e.project_id, e.thread_id, e.turn_id, e.card_id, e.at_ms,
    e.title AS entry_title, t.title AS thread_title, c.thread_id AS card_thread_id,
    snippet(search_fts, ${BODY_COLUMN}, ?2, ?3, ?4, ${SEARCH_SNIPPET_TOKENS}) AS snip,
    highlight(search_fts, ${TITLE_COLUMN}, ?5, ?6) AS title_marked,
    top.rank
  FROM top
  JOIN search_entries e ON e.rowid = top.rid
  JOIN search_fts ON search_fts.rowid = top.rid AND search_fts MATCH ?1
  LEFT JOIN threads t ON t.id = e.thread_id
  LEFT JOIN cards c ON c.id = e.card_id
  ORDER BY top.kind, top.rank, top.at_ms DESC`;

const textHit = (kind: TextKind, row: Row): SearchHit => {
  const threadId = strOrNull(row.thread_id);
  const base = {
    kind,
    id: str(row.ref_id),
    projectId: str(row.project_id),
    turnId: strOrNull(row.turn_id),
    cardId: strOrNull(row.card_id),
    path: null,
    atMs: numOrNull(row.at_ms),
  };
  switch (kind) {
    case "thread":
      // A thread hit's snippet is its title, hits marked.
      return { ...base, threadId, title: str(row.entry_title), snippet: toSegments(str(row.title_marked)) };
    case "turn":
      // The title is the thread's current one (joined; turn entries store none, F6).
      return { ...base, threadId, title: stripMarkers(str(row.thread_title)), snippet: toSegments(str(row.snip)) };
    case "card": {
      // The body snippet when the description matched; a title-only match shows the title with
      // its hit marked instead (the description snippet would carry no mark at all).
      const snip = str(row.snip);
      const titleMarked = str(row.title_marked);
      return {
        ...base,
        threadId: strOrNull(row.card_thread_id),
        title: str(row.entry_title),
        snippet: toSegments(!hasHit(snip) && hasHit(titleMarked) ? titleMarked : snip),
      };
    }
  }
};

/** One kind's hits for a built MATCH string, best first, at most `SEARCH_GROUP_LIMIT`. */
export const textHits = (kind: TextKind, match: string, projectId: string | null, scope?: ReadonlyArray<string>, person?: string) =>
  Effect.gen(function* () {
    if (scope !== undefined && scope.length === 0) return [];
    const sql = yield* SqlClient.SqlClient;
    const params: Array<string> = [
      match,
      kind,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
      SNIPPET_ELLIPSIS,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
    ];
    if (projectId !== null) params.push(projectId);
    else if (scope !== undefined) params.push(JSON.stringify(scope));
    if (person !== undefined) params.push(person);
    const theirs = person !== undefined;
    const statement = projectId !== null ? (theirs ? TEXT_STATEMENT_PROJECT_PERSON : TEXT_STATEMENT_PROJECT) : scope !== undefined ? (theirs ? TEXT_STATEMENT_IN_SCOPE_PERSON : TEXT_STATEMENT_IN_SCOPE) : TEXT_STATEMENT_ALL;
    const rows = yield* sql.unsafe<Row>(statement, params);
    return rows.map((row) => textHit(kind, row));
  });

/** Multiple text kinds in one FTS5 scan, grouped per kind with at most `SEARCH_GROUP_LIMIT` each. */
export const textHitsByKinds = (
  kinds: ReadonlyArray<TextKind>,
  match: string,
  projectId: string | null,
  scope?: ReadonlyArray<string>,
  /** The account asking, when it is not the owner. */
  person?: string,
) =>
  Effect.gen(function* () {
    const grouped = new Map<TextKind, SearchHit[]>();
    if (kinds.length === 0 || (scope !== undefined && scope.length === 0)) return grouped;
    if (kinds.length === 1) {
      const only = kinds[0]!;
      grouped.set(only, [...(yield* textHits(only, match, projectId, scope, person))]);
      return grouped;
    }
    const sql = yield* SqlClient.SqlClient;
    const kindsSql = kinds.map((k) => `'${k}'`).join(", ");
    const params: Array<string> = [
      match,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
      SNIPPET_ELLIPSIS,
      SNIPPET_HIT_OPEN,
      SNIPPET_HIT_CLOSE,
    ];
    if (projectId !== null) params.push(projectId);
    else if (scope !== undefined) params.push(JSON.stringify(scope));
    if (person !== undefined) params.push(person);
    const statement = multiKindTextStatement(kindsSql, projectId !== null, projectId === null && scope !== undefined, person !== undefined);
    const rows = yield* sql.unsafe<Row>(statement, params);
    for (const row of rows) {
      const kind = str(row.kind) as TextKind;
      let list = grouped.get(kind);
      if (list === undefined) {
        list = [];
        grouped.set(kind, list);
      }
      list.push(textHit(kind, row));
    }
    return grouped;
  });

const fileStatement = (scoped: boolean, inSet = false) => `SELECT p.project_id, p.path
  FROM file_paths_fts
  JOIN file_paths p ON p.rowid = file_paths_fts.rowid
  WHERE file_paths_fts MATCH ?${scoped ? " AND p.project_id = ?" : ` AND p.project_id NOT LIKE '${WORKTREE_INDEX_PREFIX}%'`}${inSet ? IN_SCOPE("p.project_id") : ""}
  ORDER BY length(p.path), p.path
  LIMIT ${SEARCH_GROUP_LIMIT}`;

export const FILE_STATEMENT_ALL = fileStatement(false);
export const FILE_STATEMENT_PROJECT = fileStatement(true);
export const FILE_STATEMENT_IN_SCOPE = fileStatement(false, true);

const SEPARATOR = "/";

/**
 * `text` as segments with every case-insensitive occurrence of `needle` marked. When lower-casing
 * changes either string's length (rare scripts) nothing is marked rather than mis-marked.
 */
const markOccurrences = (text: string, needle: string): ReadonlyArray<SnippetSegment> => {
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (needle === "" || lowerText.length !== text.length || lowerNeedle.length !== needle.length) {
    return plainSegments(text);
  }
  const segments: Array<SnippetSegment> = [];
  let from = 0;
  for (let at = lowerText.indexOf(lowerNeedle); at !== -1; at = lowerText.indexOf(lowerNeedle, from)) {
    if (at > from) segments.push({ text: text.slice(from, at), hit: false });
    segments.push({ text: text.slice(at, at + needle.length), hit: true });
    from = at + needle.length;
  }
  if (from < text.length) segments.push({ text: text.slice(from), hit: false });
  return segments;
};

const fileHit = (row: Row, needle: string): SearchHit => {
  const projectId = str(row.project_id);
  const path = str(row.path);
  const cut = path.lastIndexOf(SEPARATOR);
  const dir = cut === -1 ? "" : path.slice(0, cut);
  return {
    kind: "file",
    id: `${projectId}:${path}`,
    projectId,
    threadId: null,
    turnId: null,
    cardId: null,
    path,
    // The basename is the title; the directory (match marked) is the snippet.
    title: cut === -1 ? path : path.slice(cut + 1),
    snippet: markOccurrences(dir, needle),
    atMs: null,
  };
};

/** File-path hits: shortest paths first, at most `SEARCH_GROUP_LIMIT`. */
/**
 * File hits of one index key (a project id, or a worktree's key: review P10-M7) or of every
 * project (`null`). `projectId` names the project a worktree key's hits belong to.
 */
export const fileHits = (raw: string, key: string | null, projectId: string | null = key, scope?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (key === null && scope !== undefined && scope.length === 0) return [];
    const sql = yield* SqlClient.SqlClient;
    const needle = cutQuery(raw);
    const params: Array<string> = [buildFileMatchQuery(raw)];
    if (key !== null) params.push(key);
    else if (scope !== undefined) params.push(JSON.stringify(scope));
    const statement = key !== null ? FILE_STATEMENT_PROJECT : scope !== undefined ? FILE_STATEMENT_IN_SCOPE : FILE_STATEMENT_ALL;
    const rows = yield* sql.unsafe<Row>(statement, params);
    return rows.map((row) => fileHit(key === null || projectId === null ? row : { ...row, project_id: projectId }, needle));
  });

/**
 * Card keys (2026-12-15): a query that is a card's key ("AFT-123", any case) finds that card first,
 * as an exact hit, within the same project filters as every other hit. Null: no card holds it.
 */
export const cardKeyHit = (raw: string, projectId: string | null, scope?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const parsed = parseCardKey(raw);
    if (parsed === null) return null;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly projectId: string; readonly threadId: string | null; readonly title: string; readonly updatedAt: string }>`
      SELECT c.id, c.project_id AS projectId, c.thread_id AS threadId, c.title, c.updated_at AS updatedAt
      FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.card_key = ${parsed.projectKey} AND c.number = ${parsed.number}`;
    const row = rows[0];
    if (row === undefined) return null;
    if (projectId !== null && row.projectId !== projectId) return null;
    if (scope !== undefined && !scope.includes(row.projectId)) return null;
    const key = `${parsed.projectKey}-${parsed.number}`;
    const hit: SearchHit = {
      kind: "card",
      id: row.id,
      projectId: row.projectId,
      threadId: row.threadId,
      turnId: null,
      cardId: row.id,
      path: null,
      atMs: Date.parse(row.updatedAt) || null,
      title: row.title,
      snippet: toSegments(`${SNIPPET_HIT_OPEN}${key}${SNIPPET_HIT_CLOSE} ${row.title}`),
    };
    return hit;
  });
