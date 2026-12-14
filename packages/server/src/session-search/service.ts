import {
  type SearchSessionsRequest,
  type SearchSessionsResult,
  SearchFailed,
  type SessionIndexStatus,
} from "@aftermath/contracts";
import { Context, Duration, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { ChatService } from "../chat/chat-service.js";
import * as Projects from "../db/projects.js";
import { OutsideSessionsService } from "../outside-sessions/service.js";
import { currentProjectScope } from "../remote/caller.js";
import { buildMatchQuery } from "../search/query.js";
import { SettingsService } from "../settings/settings-service.js";
import {
  clearOutsideIndex,
  dropOutsideSessions,
  extractClaudeTurns,
  indexedSessions,
  OUTSIDE_SESSION_MESSAGES_MAX,
  outsideCounts,
  outsideKey,
  writeOutsideSession,
} from "./indexer.js";
import { sessionSearchTurnTools } from "./agent-tool.js";
import { sessionHits } from "./query.js";

/*
 * Agent session search (card 2026-12-14). Nothing outside Aftermath's own database is read until
 * the owner turns `sessionSearch.enabled` on; turning it off stops a running refresh and deletes
 * every outside row. A refresh is incremental (a session is re-read only when its transcript was
 * written since it was indexed), one session at a time with a pause between reads, in a fiber of
 * its own: a big history never blocks a request. It runs when the switch turns on, after boot,
 * on the panel's Refresh, and on a search when the last one is older than `STALE_AFTER_MS`. It
 * never polls on a timer.
 */

/** The pause between two sessions' reads (rate limit). */
export const REFRESH_PAUSE_MS = 150;
/** A search starts a refresh when the last one finished longer ago than this. */
export const STALE_AFTER_MS = 5 * 60 * 1000;

/** Codex has no session reader here yet: shown in the panel. */
export const CODEX_NOTE =
  "Codex sessions are not indexed yet: Codex has no session listing Aftermath can read without opening its private session files.";

export interface SessionSearchShape {
  readonly search: (req: SearchSessionsRequest) => Effect.Effect<SearchSessionsResult, SearchFailed>;
  /** Starts a refresh (no-op while off or running); returns the status at once. */
  readonly refresh: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  readonly status: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  /** Deletes every outside row (and stops a running refresh). */
  readonly clear: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  /** Boot: a refresh when the owner has it on. */
  readonly start: Effect.Effect<void>;
}

export class SessionSearchService extends Context.Service<SessionSearchService, SessionSearchShape>()(
  "aftermath/SessionSearchService",
) {}

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface SessionSearchOptions {
  readonly pauseMs?: number;
  readonly now?: () => number;
}

export const makeSessionSearch = (opts: SessionSearchOptions = {}) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const settings = yield* SettingsService;
    const outside = yield* OutsideSessionsService;
    const scope = yield* Effect.scope;
    const now = opts.now ?? Date.now;
    const pauseMs = opts.pauseMs ?? REFRESH_PAUSE_MS;

    const enabled = () => settings.get().sessionSearch.enabled;
    let running: Fiber.Fiber<void> | null = null;
    let lastRefreshMs: number | null = null;

    /** One project's Claude Code sessions: new and changed ones read, vanished ones dropped. */
    const refreshProject = (projectId: string) =>
      Effect.gen(function* () {
        const listed = yield* Effect.exit(outside.indexList(projectId));
        // Unreadable (or the project is gone): nothing is dropped on a guess.
        if (Exit.isFailure(listed)) return;
        const indexed = yield* indexedSessions(projectId, "claude-code").pipe(withDb);
        const live = new Set<string>();
        for (const session of listed.value) {
          if (!enabled()) return;
          const key = outsideKey("claude-code", session.sessionId);
          live.add(key);
          const at = indexed.get(key);
          if (at !== undefined && at >= session.lastModified) continue;
          const messages = yield* Effect.exit(
            outside.indexMessages(projectId, session.accountId, session.sessionId, OUTSIDE_SESSION_MESSAGES_MAX),
          );
          if (Exit.isSuccess(messages)) {
            yield* writeOutsideSession({
              source: "claude-code",
              sessionId: session.sessionId,
              projectId,
              accountId: session.accountId,
              title: session.title,
              lastModified: session.lastModified,
              extracted: extractClaudeTurns(messages.value),
            }).pipe(withDb);
          }
          yield* Effect.sleep(Duration.millis(pauseMs));
        }
        if (!enabled()) return;
        yield* dropOutsideSessions([...indexed.keys()].filter((key) => !live.has(key))).pipe(withDb);
      });

    const refreshAll = Effect.gen(function* () {
      const projects = yield* Projects.list().pipe(withDb);
      for (const project of projects) {
        if (!enabled()) return;
        const done = yield* Effect.exit(refreshProject(project.id));
        if (Exit.isFailure(done)) yield* log("session search: a project's sessions could not be indexed");
      }
      lastRefreshMs = now();
    });

    const startRefresh = Effect.suspend(() => {
      if (!enabled() || running !== null) return Effect.void;
      return refreshAll.pipe(
        Effect.ensuring(Effect.sync(() => (running = null))),
        Effect.forkIn(scope),
        Effect.tap((fiber) => Effect.sync(() => (running = fiber))),
        Effect.asVoid,
      );
    });

    const stopRefresh = Effect.suspend(() => {
      const fiber = running;
      running = null;
      return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid);
    });

    const clearAll = Effect.andThen(stopRefresh, clearOutsideIndex().pipe(withDb));

    const status = () =>
      Effect.gen(function* () {
        const counts = yield* outsideCounts().pipe(withDb);
        return {
          enabled: enabled(),
          claudeCodeSessions: counts.claudeCode,
          codexSessions: counts.codex,
          refreshing: running !== null,
          lastRefreshMs,
          codexNote: CODEX_NOTE,
        } satisfies SessionIndexStatus;
      }).pipe(Effect.catchCause(() => Effect.fail(new SearchFailed({ reason: "db" }))));

    // The switch: on starts a refresh; off stops it and deletes every outside row.
    let wasEnabled = enabled();
    yield* Effect.forkScoped(
      Stream.runForEach(settings.changes, (next) =>
        Effect.suspend(() => {
          const on = next.sessionSearch.enabled;
          if (on === wasEnabled) return Effect.void;
          wasEnabled = on;
          if (on) return startRefresh;
          lastRefreshMs = null;
          return clearAll.pipe(Effect.catchCause(() => log("session search: outside rows not cleared")));
        }),
      ),
    );

    const search: SessionSearchShape["search"] = (req) =>
      Effect.gen(function* () {
        const started = performance.now();
        const remote = yield* currentProjectScope;
        const match = buildMatchQuery(req.query);
        const on = enabled();
        if (on && (lastRefreshMs === null || now() - lastRefreshMs > STALE_AFTER_MS)) yield* startRefresh;
        if (match === null) return { hits: [], outsideEnabled: on, tookMs: performance.now() - started };
        // A remote person sees only its granted projects, before any limit.
        const projectIds =
          remote === undefined ? req.projectIds : req.projectIds === null ? remote : req.projectIds.filter((id) => remote.includes(id));
        const hits = yield* sessionHits({
          match,
          projectIds,
          includeOutside: on,
          agents: req.agents ?? [],
          ...(req.limit === undefined ? {} : { limit: req.limit }),
        }).pipe(withDb);
        return { hits, outsideEnabled: on, tookMs: performance.now() - started };
      }).pipe(
        Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
        Effect.catchDefect(() => Effect.fail(new SearchFailed({ reason: "db" }))),
      );

    // The owner's agents search it too (`search_sessions`, the owner's own chats only).
    const chat = yield* Effect.serviceOption(ChatService);
    if (chat._tag === "Some") chat.value.addTurnTools(sessionSearchTurnTools(search));

    return {
      search,
      refresh: () => Effect.andThen(startRefresh, status()),
      status,
      clear: () =>
        Effect.andThen(
          clearAll.pipe(Effect.catchCause(() => Effect.fail(new SearchFailed({ reason: "db" })))),
          status(),
        ),
      start: startRefresh,
    } satisfies SessionSearchShape;
  });

export const sessionSearchLayer = (opts: SessionSearchOptions = {}) => Layer.effect(SessionSearchService, makeSessionSearch(opts));
