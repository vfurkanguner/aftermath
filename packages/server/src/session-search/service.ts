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
  extractCodexTurns,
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

/** Shown when Codex's history could not be read on the last refresh. */
export const CODEX_NOTE =
  "Codex sessions could not be read: the Codex CLI is missing or did not answer. They are indexed on the next refresh once it does.";

export interface SessionSearchShape {
  readonly search: (req: SearchSessionsRequest) => Effect.Effect<SearchSessionsResult, SearchFailed>;
  /** Starts a refresh (no-op while off or running); returns the status at once. */
  readonly refresh: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  readonly status: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  /** Deletes every outside row (and stops a running refresh). */
  readonly clear: () => Effect.Effect<SessionIndexStatus, SearchFailed>;
  /** Boot: a refresh when the owner has it on; when off, any outside rows left over are deleted. */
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
    /** Bumped by every start and stop: a refresh's finalizer clears `running` only while it is still its own. */
    let generation = 0;
    /** True while a Clear or an opt-out deletes the rows: no refresh starts meanwhile. */
    let clearing = false;
    let lastRefreshMs: number | null = null;

    /** Codex's history could not be read on the last refresh (Codex missing or not answering). */
    let codexUnreadable = false;

    /** One project's sessions of one source: new and changed ones read, vanished ones dropped. */
    const refreshProject = (projectId: string, source: "claude-code" | "codex") =>
      Effect.gen(function* () {
        const listed = yield* Effect.exit(source === "codex" ? outside.codexIndexList(projectId) : outside.indexList(projectId));
        if (source === "codex") codexUnreadable = Exit.isFailure(listed);
        // Unreadable (or the project is gone): nothing is dropped on a guess.
        if (Exit.isFailure(listed)) return;
        const indexed = yield* indexedSessions(projectId, source).pipe(withDb);
        const live = new Set<string>();
        for (const session of listed.value) {
          if (!enabled()) return;
          const key = outsideKey(source, session.sessionId);
          live.add(key);
          const at = indexed.get(key);
          if (at !== undefined && at >= session.lastModified) continue;
          const extracted =
            source === "codex"
              ? yield* Effect.exit(Effect.map(outside.codexIndexTurns(projectId, session.accountId, session.sessionId), extractCodexTurns))
              : yield* Effect.exit(
                  Effect.map(outside.indexMessages(projectId, session.accountId, session.sessionId, OUTSIDE_SESSION_MESSAGES_MAX), extractClaudeTurns),
                );
          if (Exit.isSuccess(extracted)) {
            yield* writeOutsideSession({
              source,
              sessionId: session.sessionId,
              projectId,
              accountId: session.accountId,
              title: session.title,
              lastModified: session.lastModified,
              extracted: extracted.value,
            }).pipe(withDb);
          }
          yield* Effect.sleep(Duration.millis(pauseMs));
        }
        if (!enabled()) return;
        yield* dropOutsideSessions([...indexed.keys()].filter((key) => !live.has(key))).pipe(withDb);
      });

    /** Claude Code's sessions, then Codex's: a failure of one never stops the other. */
    const refreshProjectAll = (projectId: string) =>
      Effect.gen(function* () {
        const claude = yield* Effect.exit(refreshProject(projectId, "claude-code"));
        if (!enabled()) return;
        const codex = yield* Effect.exit(refreshProject(projectId, "codex"));
        if (Exit.isFailure(claude)) return yield* Effect.failCause(claude.cause);
        if (Exit.isFailure(codex)) return yield* Effect.failCause(codex.cause);
      });

    /** Every project's sessions; the time is recorded only for a pass that ran to its end. */
    const refreshAll = Effect.gen(function* () {
      const projects = yield* Projects.list().pipe(withDb);
      for (const project of projects) {
        if (!enabled()) return;
        const done = yield* Effect.exit(refreshProjectAll(project.id));
        if (Exit.isFailure(done)) yield* log("session search: a project's sessions could not be indexed");
      }
      if (enabled()) lastRefreshMs = now();
    });

    const startRefresh = Effect.suspend(() => {
      if (!enabled() || clearing || running !== null) return Effect.void;
      generation += 1;
      const mine = generation;
      let finished = false;
      return refreshAll.pipe(
        // Only this refresh's own slot: a newer one started after a stop keeps its tracking.
        Effect.ensuring(Effect.sync(() => {
          finished = true;
          if (generation === mine) running = null;
        })),
        Effect.forkIn(scope),
        Effect.tap((fiber) => Effect.sync(() => {
          if (generation === mine && !finished) running = fiber;
        })),
        Effect.asVoid,
      );
    });

    const stopRefresh = Effect.suspend(() => {
      const fiber = running;
      running = null;
      generation += 1;
      return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid);
    });

    /** Stops the refresh (and waits for it), then deletes every outside row; no refresh starts in between. */
    const clearAll = Effect.suspend(() => {
      clearing = true;
      return Effect.andThen(stopRefresh, clearOutsideIndex().pipe(withDb)).pipe(Effect.ensuring(Effect.sync(() => (clearing = false))));
    });

    const status = () =>
      Effect.gen(function* () {
        const counts = yield* outsideCounts().pipe(withDb);
        return {
          enabled: enabled(),
          claudeCodeSessions: counts.claudeCode,
          codexSessions: counts.codex,
          refreshing: running !== null,
          lastRefreshMs,
          codexNote: codexUnreadable ? CODEX_NOTE : null,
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
      // Off at boot with outside rows left (the app quit before an opt-out's delete, or it
      // failed): they are deleted now, so off always means no outside text in the database.
      start: Effect.suspend(() =>
        enabled()
          ? startRefresh
          : outsideCounts().pipe(
              withDb,
              Effect.flatMap((c) => (c.claudeCode + c.codex > 0 ? clearAll : Effect.void)),
              Effect.catchCause(() => log("session search: leftover outside rows not cleared")),
            ),
      ),
    } satisfies SessionSearchShape;
  });

export const sessionSearchLayer = (opts: SessionSearchOptions = {}) => Layer.effect(SessionSearchService, makeSessionSearch(opts));
