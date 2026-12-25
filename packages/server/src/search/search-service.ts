import {
  FILE_QUERY_MIN_CHARS,
  SEARCH_KINDS,
  SearchFailed,
  type SearchHit,
  type SearchRequest,
  type SearchResult,
  type Timing,
} from "@aftermath/contracts";
import { Cause, Context, Duration, Effect, Exit, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { ChatService } from "../chat/chat-service.js";
import { currentProjectScope, currentRemote } from "../remote/caller.js";
import { makeTimingRing } from "../chat/hub.js";
import { makeFileIndex } from "./file-index.js";
import { indexChunk, queuePending, skipPoisonChunk } from "./indexer.js";
import { buildMatchQuery, cardKeyHit, cutQuery, fileHits, textHitsByKinds, type TextKind } from "./query.js";

/** Projects refreshed at once by an all-projects file search. */
const FILE_REFRESH_CONCURRENCY = 4;

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface SearchServiceOptions {
  /** E2E only: every `Search` reply waits this long first (`ServerConfig.testSearchDelayMs`). */
  readonly testSearchDelayMs: number | undefined;
}

export interface SearchServiceShape {
  readonly search: (req: SearchRequest) => Effect.Effect<SearchResult, SearchFailed>;
  /** Turns still queued for indexing. */
  readonly pending: () => Effect.Effect<number>;
  /** Runs the first drain of the queue (the migration's back-fill); called once after server-ready. */
  readonly start: Effect.Effect<void>;
  /** Diagnostics: timings only. */
  readonly stats: () => {
    readonly chunkMs: Timing;
    readonly queryMs: Timing;
    readonly fileRefreshMs: Timing;
  };
}

/** Spotlight search over the FTS5 index (threads, turns, cards) and the per-project file paths. */
export class SearchService extends Context.Service<SearchService, SearchServiceShape>()(
  "aftermath/SearchService",
) {}

const TEXT_KINDS: ReadonlyArray<TextKind> = ["thread", "turn", "card"];

export const searchServiceLayer = (options: SearchServiceOptions) =>
  Layer.effect(
    SearchService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);
      const chat = yield* ChatService;
      const scope = yield* Effect.scope;
      const chunkTiming = makeTimingRing();
      const queryTiming = makeTimingRing();
      const fileTiming = makeTimingRing();
      const files = makeFileIndex(scope, db, fileTiming);
      // Review P10-M7: worktree listings of an earlier run are not in this run's LRU.
      yield* files.sweepWorktrees().pipe(Effect.catch(() => log("search: worktree file listings not swept")));

      const pending = () =>
        queuePending().pipe(
          withDb,
          Effect.catchCause(() => Effect.succeed(0)),
        );

      /*
       * The indexer never polls: one drain fiber at a time runs chunks until the queue is empty,
       * yielding between them; it runs once after server-ready and again on each turn start and
       * end. A wake during a drain sets `again`, and the drain then runs once more.
       */
      let draining = false;
      let again = false;
      /** True while queue rows remain to try. A failed chunk is retried row by row, poison skipped. */
      const step = Effect.gen(function* () {
        const started = performance.now();
        const chunk = yield* Effect.exit(indexChunk().pipe(withDb));
        if (Exit.isSuccess(chunk)) {
          if (chunk.value > 0) chunkTiming.record(performance.now() - started);
          return chunk.value > 0;
        }
        if (Cause.hasInterruptsOnly(chunk.cause)) return yield* Effect.interrupt;
        const { skipped, cleared } = yield* skipPoisonChunk().pipe(withDb);
        if (skipped > 0) yield* log(`search index rows skipped (database): ${skipped}`);
        if (!cleared) {
          // Whatever is still queued is retried on the next wake or boot.
          yield* log("search index chunk failed (database)");
          return false;
        }
        return true;
      });
      const drainOnce = Effect.gen(function* () {
        let more = true;
        while (more) {
          more = yield* step;
          yield* Effect.yieldNow;
        }
      });
      /** The exit decision, atomic: a wake that set `again` is never lost between check and clear. */
      const runAgain = Effect.sync(() => {
        if (again) {
          again = false;
          return true;
        }
        draining = false;
        return false;
      });
      const drain: Effect.Effect<void> = Effect.gen(function* () {
        let loop = true;
        while (loop) {
          const exit = yield* Effect.exit(drainOnce);
          if (Exit.isFailure(exit)) {
            if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
            yield* log("search index chunk failed (database)");
          }
          loop = yield* runAgain;
        }
      }).pipe(
        // The normal exit clears `draining` inside `runAgain`; this covers interruption and defects.
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => (draining = false)))),
      );
      const wake = Effect.suspend(() => {
        if (draining) {
          again = true;
          return Effect.void;
        }
        draining = true;
        return drain.pipe(Effect.forkIn(scope), Effect.asVoid);
      });

      // A turn's user message is queued before `turn-started` (its prompt is findable while it
      // runs); its terminal event before `turn-ended` (the full turn is re-built).
      yield* Effect.forkScoped(
        Stream.runForEach(chat.activity, (activity) =>
          activity.type === "turn-started" || activity.type === "turn-ended" ? wake : Effect.void,
        ),
      );

      const filesFor = (
        raw: string,
        projectId: string | null,
        solo: boolean,
        worktreeThreadId: string | undefined,
        scope: ReadonlyArray<string> | undefined,
      ) =>
        Effect.gen(function* () {
          if (Array.from(cutQuery(raw)).length < FILE_QUERY_MIN_CHARS) return { hits: [] as ReadonlyArray<SearchHit>, truncated: false };
          // Review P10-M7: a focused worktree thread searches its own worktree's paths (a path
          // added in the root after the branch point, or untracked there, is not in it).
          if (worktreeThreadId !== undefined) {
            const listed = yield* Effect.exit(files.ensureFreshWorktree(worktreeThreadId));
            if (Exit.isSuccess(listed) && listed.value !== null) {
              const { key, projectId: owner, truncated } = listed.value;
              return { hits: yield* fileHits(raw, key, owner).pipe(withDb), truncated };
            }
            if (Exit.isFailure(listed)) {
              if (solo) return yield* Effect.fail(new SearchFailed({ reason: "git" }));
              return { hits: [] as ReadonlyArray<SearchHit>, truncated: false };
            }
            // No active worktree (removed meanwhile): the project's own list, as for a root thread.
          }
          const ids = projectId !== null ? [projectId] : scope !== undefined ? scope : yield* files.projectIds();
          const outcomes = yield* Effect.forEach(ids, (id) => Effect.exit(files.ensureFresh(id)), {
            concurrency: FILE_REFRESH_CONCURRENCY,
          });
          let truncated = false;
          let failures = 0;
          for (const outcome of outcomes) {
            if (Exit.isSuccess(outcome)) truncated ||= outcome.value.truncated;
            else failures += 1;
          }
          // Only when files were the sole kind asked and no project could be listed.
          if (solo && ids.length > 0 && failures === ids.length) {
            return yield* Effect.fail(new SearchFailed({ reason: "git" }));
          }
          const hits = yield* fileHits(raw, projectId, projectId, scope).pipe(withDb);
          return { hits, truncated };
        });

      const search: SearchServiceShape["search"] = (req) =>
        Effect.gen(function* () {
          const started = performance.now();
          const kinds = new Set(req.kinds);
          // Remote access: a person's search covers only its granted projects, before any limit.
          const scope = yield* currentProjectScope;
          const person = scope === undefined ? undefined : (yield* currentRemote)?.accountId;
          const match = buildMatchQuery(req.query);
          const hits: Array<SearchHit> = [];
          let filesTruncated = false;
          const wantedTextKinds = SEARCH_KINDS.filter((k): k is TextKind => kinds.has(k) && TEXT_KINDS.includes(k as TextKind));
          const textByKind =
            match !== null && wantedTextKinds.length > 0
              ? yield* textHitsByKinds(wantedTextKinds, match, req.projectId, scope, person).pipe(withDb)
              : new Map<TextKind, SearchHit[]>();
          // Hits are returned in `SEARCH_KINDS` order.
          for (const kind of SEARCH_KINDS) {
            if (!kinds.has(kind)) continue;
            if (kind === "file") {
              const found = yield* filesFor(req.query, req.projectId, kinds.size === 1, req.worktreeThreadId, scope);
              hits.push(...found.hits);
              filesTruncated = found.truncated;
            } else if (match !== null && TEXT_KINDS.includes(kind)) {
              const text = textByKind.get(kind) ?? [];
              // Card keys: "AFT-123" puts that card first (and once).
              const exact = kind === "card" ? yield* cardKeyHit(req.query, req.projectId, scope).pipe(withDb) : null;
              if (exact !== null) hits.push(exact);
              hits.push(...(exact === null ? text : text.filter((h) => h.id !== exact.id)));
            }
          }
          const tookMs = performance.now() - started;
          queryTiming.record(tookMs);
          const indexPending = yield* pending();
          if (options.testSearchDelayMs !== undefined && options.testSearchDelayMs > 0) {
            yield* Effect.sleep(Duration.millis(options.testSearchDelayMs));
          }
          const result: SearchResult = { hits, indexPending, filesTruncated, tookMs };
          return result;
        }).pipe(
          Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
          Effect.catchDefect(() => Effect.fail(new SearchFailed({ reason: "db" }))),
        );

      return SearchService.of({
        search,
        pending,
        start: wake,
        stats: () => ({
          chunkMs: chunkTiming.timing(),
          queryMs: queryTiming.timing(),
          fileRefreshMs: fileTiming.timing(),
        }),
      });
    }),
  );
