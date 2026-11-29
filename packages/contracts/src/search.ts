import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/*
 * Spotlight search (phase 10): one `Search` RPC over the server's SQLite FTS5 index of thread
 * titles, turns (user text and assistant text only), cards and a per-project file-path index.
 * Browser-safe: Schema and RPC definitions only. Text reaches the renderer only as
 * `SnippetSegment` text, never as HTML.
 */

/** The server's result kinds, in the order hits are returned. */
export const SEARCH_KINDS = ["thread", "turn", "card", "file"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

/** Longest accepted query, in characters. */
export const SEARCH_QUERY_MAX_CHARS = 200;
/** Literal tokens kept from a query; the rest are dropped. */
export const SEARCH_TOKENS_MAX = 8;
/** Most hits returned per kind. */
export const SEARCH_GROUP_LIMIT = 8;
/** Tokens of context in a snippet. */
export const SEARCH_SNIPPET_TOKENS = 12;
/** A query shorter than this searches no file paths. */
export const FILE_QUERY_MIN_CHARS = 3;

/** Server-internal snippet markers (private-use code points U+E000 / U+E001); never sent. */
export const SNIPPET_HIT_OPEN = "";
export const SNIPPET_HIT_CLOSE = "";

/** Why a search failed: the database, or listing a project's files with git. */
export const SEARCH_FAILED_REASONS = ["db", "git"] as const;
export type SearchFailedReason = (typeof SEARCH_FAILED_REASONS)[number];

export const SearchRequest = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(SEARCH_QUERY_MAX_CHARS)),
  kinds: Schema.Array(Schema.Literals(SEARCH_KINDS)).check(Schema.isMinLength(1)),
  /** Limits every kind to one project; `null` searches all projects. */
  projectId: Schema.NullOr(Schema.String),
  /**
   * Review P10-M7: the focused panel is this worktree thread's (a worktree chat or a card's), so
   * file hits come from that worktree's own file list (a picked path goes into its composer).
   */
  worktreeThreadId: Schema.optionalKey(Schema.String),
});
export type SearchRequest = typeof SearchRequest.Type;

/** One run of snippet text; `hit` marks the runs that matched a query token. */
export const SnippetSegment = Schema.Struct({ text: Schema.String, hit: Schema.Boolean });
export type SnippetSegment = typeof SnippetSegment.Type;

export const SearchHit = Schema.Struct({
  kind: Schema.Literals(SEARCH_KINDS),
  /** Stable per kind: thread id, `<threadId>:<turnId>`, card id, `<projectId>:<path>`. */
  id: Schema.String,
  projectId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  title: Schema.String,
  snippet: Schema.Array(SnippetSegment),
  atMs: Schema.NullOr(Schema.Number),
});
export type SearchHit = typeof SearchHit.Type;

export const SearchResult = Schema.Struct({
  /** Ordered by `SEARCH_KINDS`, then rank; at most `SEARCH_GROUP_LIMIT` per kind. */
  hits: Schema.Array(SearchHit),
  /** Turns still queued for indexing. */
  indexPending: Schema.Int,
  /** The project's file list was cut at the server's path cap. */
  filesTruncated: Schema.Boolean,
  tookMs: Schema.Number,
});
export type SearchResult = typeof SearchResult.Type;

export class SearchFailed extends Schema.TaggedError<SearchFailed>()("SearchFailed", {
  reason: Schema.Literals(SEARCH_FAILED_REASONS),
}) {}

export const SearchRpcs = RpcGroup.make(
  Rpc.make("Search", { payload: SearchRequest, success: SearchResult, error: SearchFailed }),
);
