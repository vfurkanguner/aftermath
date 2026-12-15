import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt } from "./events.js";
import { SEARCH_QUERY_MAX_CHARS, SearchFailed, SnippetSegment } from "./search.js";

/*
 * Agent session search (card 2026-12-14, owner ref `owner-refs/2026-12-14-session-search.png`):
 * every past agent conversation, found by what was said in it. Aftermath's own chats are always
 * searchable (the Spotlight index); sessions started outside Aftermath (terminal Claude Code,
 * Codex) are indexed only once the owner enables it, and turning it off deletes their rows.
 * Browser-safe: Schema and RPC definitions only. Text reaches the renderer only as
 * `SnippetSegment` text, never as HTML. Indexed text never leaves this Mac.
 */

/** Where a session was held: an Aftermath chat, or one started outside Aftermath. */
export const SESSION_SOURCES = ["aftermath", "claude-code", "codex"] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

/** The agents a result can name (its logo in the panel). */
export const SESSION_AGENTS = ["claude", "codex", "other"] as const;
export type SessionAgent = (typeof SESSION_AGENTS)[number];

/** The panel's scopes: the focused chat's workspace, its project, or every project. */
export const SESSION_SCOPES = ["workspace", "project", "all"] as const;
export type SessionScope = (typeof SESSION_SCOPES)[number];

/** Most sessions one search returns. */
export const SESSION_SEARCH_LIMIT_MAX = 50;
export const SESSION_SEARCH_LIMIT_DEFAULT = 20;

/** Where the opt-in is kept in the settings table. */
export const SESSION_SEARCH_SETTINGS_KEY = "sessionSearch";

export const SessionSearchPrefs = Schema.Struct({
  /** Index sessions started outside Aftermath (off until the owner enables it). */
  enabled: Schema.Boolean,
  /** The one-time opt-in dialog was answered (either way): it is not shown again. */
  asked: Schema.Boolean,
});
export type SessionSearchPrefs = typeof SessionSearchPrefs.Type;
export const SESSION_SEARCH_DEFAULTS: SessionSearchPrefs = { enabled: false, asked: false };

export const SearchSessionsRequest = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(SEARCH_QUERY_MAX_CHARS)),
  /** The projects searched; `null` is every project the caller may see. */
  projectIds: Schema.NullOr(Schema.Array(Schema.String)),
  /** Only these agents; absent or empty: every agent. */
  agents: Schema.optionalKey(Schema.Array(Schema.Literals(SESSION_AGENTS))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(SESSION_SEARCH_LIMIT_MAX))),
});
export type SearchSessionsRequest = typeof SearchSessionsRequest.Type;

/** One session, at its best-matching turn. */
export const SessionHit = Schema.Struct({
  /** Stable: the thread id (Aftermath), else `<source>:<sessionId>`. */
  id: Schema.String,
  source: Schema.Literals(SESSION_SOURCES),
  agent: Schema.Literals(SESSION_AGENTS),
  projectId: Schema.String,
  /** The Aftermath chat (source `aftermath`); null for an outside session. */
  threadId: Schema.NullOr(Schema.String),
  /** The matching turn of that chat, when the hit is a turn (open it there). */
  turnId: Schema.NullOr(Schema.String),
  /** The outside session's id and the account whose transcript holds it (preview, continue). */
  sessionId: Schema.NullOr(Schema.String),
  accountId: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** Who said the matching text, when known ("Assistant: …", "User: …"). */
  role: Schema.NullOr(Schema.Literals(["user", "assistant"])),
  snippet: Schema.Array(SnippetSegment),
  messageCount: NonNegativeInt,
  /** Epoch ms of the session's last activity. */
  atMs: Schema.NullOr(Schema.Number),
});
export type SessionHit = typeof SessionHit.Type;

export const SearchSessionsResult = Schema.Struct({
  hits: Schema.Array(SessionHit),
  /** Outside sessions are indexed (the owner enabled it). */
  outsideEnabled: Schema.Boolean,
  tookMs: Schema.Number,
});
export type SearchSessionsResult = typeof SearchSessionsResult.Type;

/** What the panel shows of the index ("what is indexed"). */
export const SessionIndexStatus = Schema.Struct({
  enabled: Schema.Boolean,
  /** Outside sessions indexed, per source. */
  claudeCodeSessions: NonNegativeInt,
  codexSessions: NonNegativeInt,
  /** A refresh is running. */
  refreshing: Schema.Boolean,
  /** Epoch ms of the last finished refresh; null before the first. */
  lastRefreshMs: Schema.NullOr(Schema.Number),
  /** Why Codex sessions are not indexed, when they are not (shown in the panel). */
  codexNote: Schema.NullOr(Schema.String),
});
export type SessionIndexStatus = typeof SessionIndexStatus.Type;

export const SessionSearchRpcs = RpcGroup.make(
  Rpc.make("SearchSessions", { payload: SearchSessionsRequest, success: SearchSessionsResult, error: SearchFailed }),
  /** Starts an incremental refresh of the outside-session index (no-op while off); returns at once. */
  Rpc.make("RefreshSessionIndex", { payload: {}, success: SessionIndexStatus, error: SearchFailed }),
  Rpc.make("GetSessionIndexStatus", { payload: {}, success: SessionIndexStatus, error: SearchFailed }),
  /** Deletes every outside-session row (the switch stays as it is; a later refresh re-indexes when on). */
  Rpc.make("ClearSessionIndex", { payload: {}, success: SessionIndexStatus, error: SearchFailed }),
);
