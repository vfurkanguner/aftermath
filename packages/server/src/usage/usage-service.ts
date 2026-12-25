import {
  type AgentId,
  type DayString,
  type ExtraUsage,
  type InvalidTimeZone,
  type PlanLimits,
  type PlanUsageReport,
  type RateLimitSignal,
  USAGE_NOTIFY_COALESCE_MS,
  USAGE_TOP_THREADS,
  type UsageRange,
  type UsageSnapshot,
  type UsageSummary,
} from "@aftermath/contracts";
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Usage from "../db/usage.js";
import { currentProjectScope, currentRemote } from "../remote/caller.js";
import { assertTimeZone, windows } from "./zoned-days.js";

/** A summary slower than this is logged (counts and timings only). */
const SLOW_SUMMARY_MS = 50;
/** One pending change is all a watcher needs: the recompute reads the current state. */
const CHANGE_CAPACITY = 1;
/** Between back-fill chunks: lets appends and socket I/O run (the driver is synchronous). */
const BACKFILL_PAUSE_MS = 5;
/** Tries per back-fill chunk before it is skipped as poison (its turns then read cost-unknown). */
const BACKFILL_ATTEMPTS = 3;
/** Backoff before retry n is n times this. */
const BACKFILL_RETRY_MS = 50;

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface UsageServiceShape {
  readonly summary: (
    tz: string,
    endDay: DayString,
    range: UsageRange,
    accountId?: string,
  ) => Effect.Effect<UsageSummary, InvalidTimeZone>;
  /** Signals every watcher that usage or a rate limit changed. */
  readonly changed: Effect.Effect<void>;
  /**
   * Emits a summary at once, then samples changes: a change waits `USAGE_NOTIFY_COALESCE_MS`
   * for more, then one summary covers them all. At most one summary per window while changes
   * keep coming (never starves); the last change of a burst is always included. Never polls.
   */
  readonly watch: (
    tz: string,
    endDay: DayString,
    range: UsageRange,
    accountId?: string,
  ) => Stream.Stream<UsageSummary, InvalidTimeZone>;
  /**
   * Stores the observation under the account of `threadId` (the default account without one);
   * watchers recompute only when it changed what is stored.
   */
  readonly recordRateLimit: (
    agent: AgentId,
    signal: RateLimitSignal,
    threadId?: string,
    forAccount?: string,
  ) => Effect.Effect<void>;
  /**
   * UI 3: stores a usage check's windows under `accountId` (status `rejected` at 100 % used,
   * else `allowed`) and keeps its extra usage in memory; watchers then recompute.
   */
  readonly recordPlanUsage: (
    agent: AgentId,
    accountId: string,
    report: PlanUsageReport,
  ) => Effect.Effect<void>;
  /** Clears stored plan rate limits and extra-usage state for `accountId` (on re-login/logout/remove). */
  readonly clearAccountLimits: (accountId: string) => Effect.Effect<void>;
  /** UI 3: every account's plan windows and extra usage. */
  readonly planLimits: Effect.Effect<PlanLimits>;
  /** UI 3: `planLimits` at once, then after changes, coalesced as `watch`. */
  readonly watchPlan: Stream.Stream<PlanLimits>;
  /** True while usage stored before migration 0005 is still being back-filled. */
  readonly computing: () => boolean;
  /** True once a back-fill stopped on a database error (until the next start retries it). */
  readonly partial: () => boolean;
  /** Completes when the back-fill is done (at once when there was none). */
  readonly ready: Effect.Effect<void>;
  /** The snapshot the next turn of `sessionId` differences against; null when none. */
  readonly baselineFor: (
    threadId: string,
    sessionId: string,
  ) => Effect.Effect<UsageSnapshot | null>;
  /** Diagnostics: open `watch` streams, a count only. */
  readonly stats: () => { readonly watchers: number; readonly planWatchers: number };
}

/** The usage RPCs' engine. DB failures surface as defects; the RPC layer maps them. */
export class UsageService extends Context.Service<UsageService, UsageServiceShape>()(
  "aftermath/UsageService",
) {}

export const usageServiceLayer = Layer.effect(
  UsageService,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const changes = yield* PubSub.sliding<void>(CHANGE_CAPACITY);
    // Ends every open watch stream when the server closes.
    yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
    let watchers = 0;
    let planWatchers = 0;
    /** Bumped only when turn usage changes (not on rate-limit-only ticks), invalidating cached heavy aggregations. */
    let usageVersion = 0;
    type CoreRows = Effect.Success<ReturnType<typeof Usage.summaryCoreRows>>;
    const coreCache = new Map<string, { readonly stamp: string; readonly value: CoreRows }>();
    const CORE_CACHE_MAX = 16;

    const notifyWatchers = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
    const changed = Effect.suspend(() => {
      usageVersion += 1;
      return notifyWatchers;
    });

    // Usage stored before migration 0005 is projected in the background, in short chunks, so
    // boot never waits for it; summaries say `computing` until it is done. An interrupted
    // back-fill (shutdown) resumes from its persisted queue on the next boot.
    const ready = yield* Deferred.make<void>();
    let computing = yield* Usage.backfillPending().pipe(withDb);
    let partial = false;
    if (computing) {
      let skipped = 0;
      const finish = (line: string, stopped = false) =>
        Effect.suspend(() => {
          computing = false;
          partial = stopped;
          return log(line).pipe(
            Effect.andThen(changed),
            Effect.andThen(Deferred.succeed(ready, undefined)),
          );
        });
      /** One chunk, retried; a chunk that keeps failing is skipped. True while rows remain. */
      const step = Effect.gen(function* () {
        for (let attempt = 1; attempt <= BACKFILL_ATTEMPTS; attempt += 1) {
          const exit = yield* Effect.exit(Usage.backfillStep().pipe(withDb));
          if (Exit.isSuccess(exit)) return exit.value;
          if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
          if (attempt < BACKFILL_ATTEMPTS)
            yield* Effect.sleep(Duration.millis(BACKFILL_RETRY_MS * attempt));
        }
        skipped += yield* Usage.backfillSkipChunk().pipe(withDb);
        return yield* Usage.backfillPending().pipe(withDb);
      });
      const backfill = Effect.gen(function* () {
        const started = performance.now();
        let more = true;
        while (more) {
          more = yield* step;
          // Always yield to the event loop between chunks (appends, socket I/O).
          if (more) yield* Effect.sleep(Duration.millis(BACKFILL_PAUSE_MS));
        }
        yield* Usage.backfillCleanup().pipe(
          withDb,
          Effect.catchCause(() => Effect.void),
        );
        const elapsed = Math.round(performance.now() - started);
        yield* finish(
          skipped === 0
            ? `usage back-fill done in ${elapsed} ms`
            : `usage back-fill done in ${elapsed} ms; ${skipped} rows skipped (database)`,
        );
      }).pipe(
        Effect.catchCause((cause) =>
          // Shutdown: end quietly; the next boot resumes from the saved queue.
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : // `computing` always ends; whatever is still queued is retried on the next boot.
              // The summary then says `partial`: what is still queued is missing from every total.
              finish("usage back-fill stopped (database); it resumes on the next start", true),
        ),
      );
      yield* Effect.forkScoped(backfill);
    } else {
      yield* Deferred.succeed(ready, undefined);
    }

    const summaryWithCache = (
      tz: string,
      endDay: DayString,
      range: UsageRange,
      accountId: string | undefined,
      allowCoreCache: boolean,
    ): Effect.Effect<UsageSummary, InvalidTimeZone> =>
      Effect.gen(function* () {
        const zone = yield* assertTimeZone(tz);
        const started = performance.now();
        const w = windows(zone, endDay);
        // Remote access: a person's top threads come from its granted projects only.
        const scope = yield* currentProjectScope;
        const person = scope === undefined ? undefined : (yield* currentRemote)?.accountId;
        const cacheKey = `${zone}\u0000${endDay}\u0000${range}\u0000${accountId ?? ""}\u0000${scope === undefined ? "*" : `${person ?? ""}:${scope.join(",")}`}`;
        const stamp = `${usageVersion}:${yield* Usage.usageWatermark().pipe(withDb)}`;
        const cached = allowCoreCache ? coreCache.get(cacheKey) : undefined;
        const core =
          cached !== undefined && cached.stamp === stamp
            ? cached.value
            : yield* Usage.summaryCoreRows(w, range, USAGE_TOP_THREADS, accountId, scope, person).pipe(
                withDb,
                Effect.tap((value) =>
                  Effect.sync(() => {
                    if (coreCache.size >= CORE_CACHE_MAX) coreCache.clear();
                    coreCache.set(cacheKey, { stamp, value });
                  }),
                ),
              );
        const rateLimits = yield* Usage.rateLimits(accountId).pipe(withDb);
        const rows = { ...core, rateLimits };
        const queryMs = performance.now() - started;
        if (queryMs > SLOW_SUMMARY_MS) {
          const count =
            rows.daily.length +
            rows.byProject.length +
            rows.byModel.length +
            rows.topThreads.length +
            rows.byAccount.length +
            rows.rateLimits.length;
          yield* log(`usage summary ${Math.round(queryMs)} ms (${count} rows)`);
        }
        const result: UsageSummary = {
          timeZone: zone,
          endDay,
          range,
          ...rows,
          extraUsage: extrasFor(accountId),
          queryMs,
          ...(computing ? { computing: true } : {}),
          ...(partial ? { partial: true } : {}),
        };
        return result;
      });

    // Direct RPC `summary()` always reads fresh metadata (renames/deletes); `watch` reuses `coreCache` across rate-limit-only ticks.
    const summary: UsageServiceShape["summary"] = (tz, endDay, range, accountId) =>
      summaryWithCache(tz, endDay, range, accountId, false);

    /** Extra usage per account from the last usage check: memory only, never stored. */
    const extras = new Map<string, ExtraUsage>();
    const extrasFor = (accountId?: string): ExtraUsage[] =>
      [...extras.values()].filter((e) => accountId === undefined || e.accountId === accountId);

    const watch: UsageServiceShape["watch"] = (tz, endDay, range, accountId) =>
      sampled(
        "usage",
        assertTimeZone(tz).pipe(Effect.andThen(summaryWithCache(tz, endDay, range, accountId, false))),
        () => summaryWithCache(tz, endDay, range, accountId, true),
      );

    /**
     * `first` at once, then `read` after each change, coalesced: wait for a change, let the window
     * collect more, drop what it collected (the read that follows covers it), then read. Subscribed
     * before the first read, so a change during it is never lost. `kind` picks the open-stream count.
     */
    function sampled<A, E>(
      kind: "usage" | "plan",
      first: Effect.Effect<A, E>,
      read: () => Effect.Effect<A, E>,
    ): Stream.Stream<A, E> {
      const count = (n: number) => () => {
        if (kind === "usage") watchers += n;
        else planWatchers += n;
      };
      return Stream.unwrap(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.sync(count(1)), () => Effect.sync(count(-1)));
          const subscription = yield* PubSub.subscribe(changes);
          const sample = PubSub.take(subscription).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(USAGE_NOTIFY_COALESCE_MS))),
            Effect.andThen(PubSub.takeUpTo(subscription, CHANGE_CAPACITY)),
            Effect.andThen(Effect.suspend(read)),
          );
          return Stream.concat(Stream.fromEffect(first), Stream.fromEffectRepeat(sample));
        }),
      );
    }

    const planLimits: UsageServiceShape["planLimits"] = Effect.suspend(() =>
      Usage.rateLimits().pipe(
        withDb,
        Effect.map((rateLimits): PlanLimits => ({ rateLimits, extraUsage: extrasFor() })),
      ),
    );

    const recordPlanUsage: UsageServiceShape["recordPlanUsage"] = (agent, accountId, report) =>
      Effect.gen(function* () {
        // Guard against transient empty responses wiping valid stored plan windows/extras.
        if (report.windows.length === 0 && report.extraUsage === null) return;
        const observedAt = new Date().toISOString();
        for (const w of report.windows) {
          const signal: RateLimitSignal = {
            type: "rate-limit",
            window: w.window,
            status: w.usedPct !== null && w.usedPct >= 100 ? "rejected" : "allowed",
            usedPct: w.usedPct,
            resetsAt: w.resetsAt,
          };
          yield* Usage.upsertRateLimit(agent, signal, observedAt, undefined, accountId, true).pipe(withDb);
        }
        // Only drop model-scoped windows when the SDK explicitly reported `model_scoped` (not a cache hit).
        if (report.windows.length > 0) {
          yield* Usage.dropUnreportedPlanWindows(
            accountId,
            report.windows.map((w) => w.window),
            { includeModelScoped: report.modelScopedKnown !== false },
          ).pipe(withDb);
        }
        if (report.extraUsage === null) extras.delete(accountId);
        else extras.set(accountId, { accountId, ...report.extraUsage, observedAt });
        // Always: the panel's "as of" moves even when every value is the same (rate-limit-only notify keeps usage aggregate cache warm).
        yield* notifyWatchers;
      });

    const clearAccountLimits: UsageServiceShape["clearAccountLimits"] = (accountId) =>
      Usage.clearAccountRateLimits(accountId).pipe(
        withDb,
        Effect.andThen(Effect.sync(() => extras.delete(accountId))),
        Effect.andThen(notifyWatchers),
      );

    const recordRateLimit: UsageServiceShape["recordRateLimit"] = (agent, signal, threadId, forAccount) =>
      Usage.upsertRateLimit(agent, signal, new Date().toISOString(), threadId, forAccount).pipe(
        withDb,
        Effect.flatMap((didChange) => (didChange ? notifyWatchers : Effect.void)),
      );

    return UsageService.of({
      summary,
      changed,
      watch,
      recordRateLimit,
      recordPlanUsage,
      clearAccountLimits,
      planLimits,
      watchPlan: sampled("plan", planLimits, () => planLimits),
      baselineFor: (threadId, sessionId) => Usage.baselineFor(threadId, sessionId).pipe(withDb),
      computing: () => computing,
      partial: () => partial,
      ready: Deferred.await(ready),
      stats: () => ({ watchers, planWatchers }),
    });
  }),
);
