import {
  type AgentId,
  type DayString,
  type InvalidTimeZone,
  type RateLimitSignal,
  USAGE_NOTIFY_COALESCE_MS,
  USAGE_TOP_THREADS,
  type UsageRange,
  type UsageSnapshot,
  type UsageSummary,
} from "@aftermath/contracts";
import { Context, Duration, Effect, Layer, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Usage from "../db/usage.js";
import { assertTimeZone, windows } from "./zoned-days.js";

/** A summary slower than this is logged (counts and timings only). */
const SLOW_SUMMARY_MS = 50;
/** One pending change is all a watcher needs: the recompute reads the current state. */
const CHANGE_CAPACITY = 1;

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface UsageServiceShape {
  readonly summary: (
    tz: string,
    endDay: DayString,
    range: UsageRange,
  ) => Effect.Effect<UsageSummary, InvalidTimeZone>;
  /** Signals every watcher that usage or a rate limit changed. */
  readonly changed: Effect.Effect<void>;
  /** Emits a summary at once, then one per burst of changes (trailing edge). Never polls. */
  readonly watch: (
    tz: string,
    endDay: DayString,
    range: UsageRange,
  ) => Stream.Stream<UsageSummary, InvalidTimeZone>;
  readonly recordRateLimit: (agent: AgentId, signal: RateLimitSignal) => Effect.Effect<void>;
  /** The snapshot the next turn of `sessionId` differences against; null when none. */
  readonly baselineFor: (threadId: string, sessionId: string) => Effect.Effect<UsageSnapshot | null>;
  /** Diagnostics: open `watch` streams, a count only. */
  readonly stats: () => { readonly watchers: number };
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

    const summary: UsageServiceShape["summary"] = (tz, endDay, range) =>
      Effect.gen(function* () {
        const zone = yield* assertTimeZone(tz);
        const started = performance.now();
        const w = windows(zone, endDay);
        const rows = yield* Usage.summaryRows(w, range, USAGE_TOP_THREADS).pipe(withDb);
        const queryMs = performance.now() - started;
        if (queryMs > SLOW_SUMMARY_MS) {
          const count =
            rows.daily.length +
            rows.byProject.length +
            rows.byModel.length +
            rows.topThreads.length +
            rows.rateLimits.length;
          yield* log(`usage summary ${Math.round(queryMs)} ms (${count} rows)`);
        }
        const result: UsageSummary = { timeZone: zone, endDay, range, ...rows, queryMs };
        return result;
      });

    const changed = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

    const watch: UsageServiceShape["watch"] = (tz, endDay, range) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* assertTimeZone(tz);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              watchers += 1;
            }),
            () =>
              Effect.sync(() => {
                watchers -= 1;
              }),
          );
          // Subscribed before the first read: a change during it is never lost.
          const subscription = yield* PubSub.subscribe(changes);
          const later = Stream.fromSubscription(subscription).pipe(
            Stream.debounce(Duration.millis(USAGE_NOTIFY_COALESCE_MS)),
          );
          return Stream.concat(Stream.make(undefined), later).pipe(
            Stream.mapEffect(() => summary(tz, endDay, range)),
          );
        }),
      );

    const recordRateLimit: UsageServiceShape["recordRateLimit"] = (agent, signal) =>
      Usage.upsertRateLimit(agent, signal, new Date().toISOString()).pipe(
        withDb,
        Effect.andThen(changed),
      );

    return UsageService.of({
      summary,
      changed,
      watch,
      recordRateLimit,
      baselineFor: (threadId, sessionId) => Usage.baselineFor(threadId, sessionId).pipe(withDb),
      stats: () => ({ watchers }),
    });
  }),
);
