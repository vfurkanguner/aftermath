import {
  type AccessClass,
  type AgentStart,
  type Bookmark,
  type FilterId,
  NotFound,
  REMOTE_ACCESS,
  type SearchResult,
  type TerminalInfo,
  type Thread,
  type UsageSummary,
  type UsageTotals,
  type Workspace,
} from "@aftermath/contracts";
import { Context, Deferred, Duration, Effect, Stream } from "effect";
import { type Rpc, type RpcGroup, RpcSchema } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { hiddenFrom, projectOfThreadFor, projectsOfCards, projectsOfThreads } from "../db/remote-grants.js";
import { ServerStartError } from "../config.js";
import { currentRemote, ProjectScope } from "./caller.js";
import { RemoteAccessRegistry, type RemoteAccessRegistryShape } from "./registry.js";
import type { RemoteCaller } from "./signing.js";

/*
 * The `filtered` class (remote-access spec, "Access table"): the owner's Macs and this Mac's own
 * window see a filtered tag's answer unchanged; another account sees only its granted projects.
 * Applied by wrapping the served handlers (the guard cannot narrow a stream's values), so it runs
 * with the caller of the request. A state stream (the workspace, usage) is re-run, scoped to the
 * account's grants, on every grant change; an event stream (agent starts) drops the
 * events of projects no longer granted. A scope outside the grants (a search in, or the bookmarks
 * of, an ungranted project or thread) is the `NotFound` a missing one gets.
 */

type Grants = ReadonlySet<string>;
type Payload = Readonly<Record<string, unknown>>;

const ZERO: UsageTotals = {
  turns: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheKnownInputTokens: 0,
  costUsd: 0,
  unknownCostTurns: 0,
  cacheHitRatio: null,
};

/** Granted projects, without the threads not shared with `accountId` (a card's chat under one stands on its own). */
export const workspaceFor = (w: Workspace, g: Grants, accountId: string): Workspace => ({
  projects: w.projects
    .filter((p) => g.has(p.project.id))
    .map((p) => {
      const hidden = new Set(p.threads.filter((t) => t.private === true && t.startedBy?.accountId !== accountId && t.people?.includes(accountId) !== true).map((t) => t.id));
      return {
        ...p,
        threads: p.threads
          .filter((t) => !hidden.has(t.id))
          // Who else a bot is shared with is its owner's to see.
          // What it asks waits for its owner, not for them.
          .map(({ people, waiting, ...t }): Thread => (people === undefined && waiting !== undefined ? { ...t, waiting } : t))
          .map((t) => (t.parentThreadId !== null && hidden.has(t.parentThreadId) ? { ...t, parentThreadId: null } : t)),
      };
    }),
});

/**
 * Per-project rows of granted projects; the cross-project totals (tiles, days, models, accounts,
 * rate limits) are the owner's (`owner-remote` in the spec's table) and read as zero.
 */
const usage = (u: UsageSummary, g: Grants): UsageSummary => ({
  ...u,
  tiles: { today: ZERO, last7: ZERO, last30: ZERO },
  daily: u.daily.map((d) => ({ day: d.day, totals: ZERO })),
  byProject: u.byProject.filter((p) => g.has(p.projectId)),
  byModel: [],
  topThreads: u.topThreads.filter((t) => g.has(t.projectId)),
  rateLimits: [],
  byAccount: [],
});

interface FilterDeps {
  readonly registry: RemoteAccessRegistryShape;
  readonly sql: SqlClient.SqlClient;
  readonly options: AccessFilterOptions;
}

export interface AccessFilterOptions {
  /**
   * E2E only (`AFTERMATH_TEST_SCOPED_GROW_HOLD_MS`; never set in a packaged build): a `scopedStream`
   * setup for grants that grew holds this long before it runs (after the line
   * `SCOPED_GROW_HELD_LOG`), so a later shrink's setup runs first: the ordering remote final wave I2
   * guards against, made deterministic.
   */
  readonly testGrowHoldMs?: number | undefined;
}

/** Printed when the test hold starts (the test waits for it before it shrinks the grants). */
export const SCOPED_GROW_HELD_LOG = "[remote] scoped-stream grow setup held";

type Handler = (payload: unknown, options: unknown) => unknown;


const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * The `presence` filter (a person's `ReportPresence`): threads and (Cloud 4b) card drawers and
 * boards of granted projects only, so a person's presence never lands on, nor reveals itself in, a
 * project it may not see. `threadProjects` / `cardProjects`: the host's own rows (an unknown id
 * belongs to no project and is dropped). An absent optional list stays absent.
 */
export const narrowPresence = (
  payload: Payload,
  g: Grants,
  threadProjects: ReadonlyMap<string, string>,
  cardProjects: ReadonlyMap<string, string>,
): Payload => {
  const granted = (projects: ReadonlyMap<string, string>) => (id: string) => {
    const p = projects.get(id);
    return p !== undefined && g.has(p);
  };
  return {
    ...payload,
    visibleThreadIds: stringList(payload.visibleThreadIds).filter(granted(threadProjects)),
    ...(Array.isArray(payload.visibleCardIds) ? { visibleCardIds: stringList(payload.visibleCardIds).filter(granted(cardProjects)) } : {}),
    ...(Array.isArray(payload.visibleBoardProjectIds)
      ? { visibleBoardProjectIds: stringList(payload.visibleBoardProjectIds).filter((id) => g.has(id)) }
      : {}),
  };
};

const makeFilters = (deps: FilterDeps) => {
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  const grants = (person: RemoteCaller) => deps.registry.grants(person.accountId, false);
  const threadGranted = (person: RemoteCaller, threadId: string, g: Grants) =>
    withSql(projectOfThreadFor(person.accountId, threadId)).pipe(
      Effect.flatMap((p) => (p !== undefined && g.has(p) ? Effect.void : Effect.fail(new NotFound({ what: "thread", id: threadId })))),
    );

  /** `rows` without those of threads not shared with `person` (the last fence, whatever the query did). */
  const shared = <A>(person: RemoteCaller, rows: ReadonlyArray<A>, threadOf: (row: A) => string | null) =>
    withSql(hiddenFrom(person.accountId, rows.flatMap((r) => threadOf(r) ?? []))).pipe(
      Effect.map((hidden) => (hidden.size === 0 ? rows : rows.filter((r) => !hidden.has(threadOf(r) ?? "")))),
    );
  const usageFor = (person: RemoteCaller) => (u: UsageSummary, g: Grants) => {
    const narrowed = usage(u, g);
    return Effect.map(shared(person, narrowed.topThreads, (t) => t.threadId), (topThreads): UsageSummary => ({ ...narrowed, topThreads }));
  };

  /**
   * The handler re-run on every grant change, its query scoped to the grants (so a limit inside it
   * never counts ungranted rows) and its values narrowed by `f`. Lossless across a change: when the
   * grants only grow, the old subscription keeps running until the new one has emitted (both
   * replay their current state first); when a project was taken away, the old one is dropped at
   * once, so nothing of that project is served after the ungrant.
   */
  const scopedStream = <A>(person: RemoteCaller, make: (g: Grants) => Stream.Stream<A, unknown, unknown>, f: (a: A, g: Grants) => Effect.Effect<A>) =>
    Stream.suspend(() => {
      /** Subscriptions still running, oldest first (more than one only while a newer one has not emitted). */
      const live: Array<{ readonly grants: Grants; readonly superseded: Deferred.Deferred<void> }> = [];
      const endOlderThan = (index: number) =>
        Effect.forEach(live.splice(0, index), (old) => Deferred.succeed(old.superseded, undefined), { discard: true });
      /**
       * Remote final wave I2: the number of the newest grant change already set up. The setups run
       * concurrently (`concurrency: "unbounded"`), so one may run after a newer one: a stale setup
       * (an older number) serves nothing. Without this, a grow set up after a later shrink would
       * see no shrink, push itself and, on its first emit, end the newer one, so a removed project
       * kept streaming. Correct whatever order the scheduler runs them in.
       */
      let newestSetUp = -1;
      /** The grants of the previous change, read in emission order (the test hold's "grew"). */
      let previous: Grants | undefined;
      const hold = deps.options.testGrowHoldMs;
      return deps.registry.watchGrants(person.accountId, false).pipe(
        Stream.zipWithIndex,
        Stream.map(([g, number]) => {
          const grew = previous !== undefined && [...g].some((id) => !previous!.has(id));
          previous = g;
          return { g, number, grew };
        }),
        Stream.flatMap(
          ({ g, number, grew }) =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (hold !== undefined && grew) {
                  yield* Effect.sync(() => console.error(`${SCOPED_GROW_HELD_LOG} ${hold}ms`));
                  yield* Effect.sleep(Duration.millis(hold));
                }
                if (number < newestSetUp) return Stream.empty;
                newestSetUp = number;
                const self = { grants: g, superseded: yield* Deferred.make<void>() };
                // A project taken away: every older subscription ends now (it may hold that project).
                const shrank = live.some((old) => [...old.grants].some((id) => !g.has(id)));
                if (shrank) yield* endOlderThan(live.length);
                live.push(self);
                let handedOver = live.length === 1;
                return make(g).pipe(
                  Stream.provideService(ProjectScope, [...g]),
                  Stream.mapEffect((a) => f(a, g)),
                  // The grants only grew: the older ones end once this one has emitted.
                  Stream.tap(() => {
                    if (handedOver) return Effect.void;
                    handedOver = true;
                    return Effect.suspend(() => endOlderThan(Math.max(0, live.indexOf(self))));
                  }),
                  Stream.interruptWhen(Deferred.await(self.superseded)),
                  Stream.ensuring(
                    Effect.sync(() => {
                      const at = live.indexOf(self);
                      if (at !== -1) live.splice(at, 1);
                    }),
                  ),
                );
              }),
            ),
          { concurrency: "unbounded" },
        ),
      );
    });

  /** The wrapped handler for one filter, for a non-owner `person`. */
  const forPerson = (filter: FilterId, original: Handler, payload: Payload, options: unknown, person: RemoteCaller, isStream: boolean): unknown => {
    switch (filter) {
      case "workspace":
        // Scoped like usage: the card chats' states are read for granted projects only, and a
        // board change elsewhere sends no frame; the filter below is a second fence.
        return scopedStream(person, () => original(payload, options) as Stream.Stream<Workspace, unknown, unknown>, (w, g) => Effect.succeed(workspaceFor(w, g, person.accountId)));
      case "usage":
        return isStream
          ? scopedStream(person, () => original(payload, options) as Stream.Stream<UsageSummary, unknown, unknown>, usageFor(person))
          : Effect.gen(function* () {
              const g = yield* grants(person);
              const u = (yield* (original(payload, options) as Effect.Effect<UsageSummary, unknown, unknown>).pipe(
                Effect.provideService(ProjectScope, [...g]),
              )) as UsageSummary;
              return yield* usageFor(person)(u, g);
            });
      case "agent-starts": {
        // Re-subscribed on every grant change: a newly granted project's starts appear, an
        // ungranted one's stop; no per-event lookup.
        const asked = Array.isArray(payload.projectIds) ? (payload.projectIds as string[]) : [];
        return scopedStream(
          person,
          (g) => original({ ...payload, projectIds: asked.filter((id) => g.has(id)) }, options) as Stream.Stream<AgentStart, unknown, unknown>,
          (start) => Effect.succeed(start),
        );
      }
      case "search":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          const projectId = payload.projectId;
          if (typeof projectId === "string" && !g.has(projectId)) return yield* new NotFound({ what: "project", id: projectId });
          if (typeof payload.worktreeThreadId === "string") yield* threadGranted(person, payload.worktreeThreadId, g);
          // The query itself is scoped (before its per-kind limit); the filter below is a second fence.
          const result = (yield* (original(payload, options) as Effect.Effect<SearchResult, unknown, unknown>).pipe(
            Effect.provideService(ProjectScope, [...g]),
          )) as SearchResult;
          // The indexing backlog is host-wide: not a person's to see.
          return { ...result, hits: yield* shared(person, result.hits.filter((h) => g.has(h.projectId)), (h) => h.threadId), indexPending: 0 };
        });
      case "bookmarks":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          if (typeof payload.threadId === "string") yield* threadGranted(person, payload.threadId, g);
          const list = (yield* (original(payload, options) as Effect.Effect<ReadonlyArray<Bookmark>, unknown, unknown>)) as ReadonlyArray<Bookmark>;
          return yield* shared(person, list.filter((b) => g.has(b.projectId)), (b) => b.threadId);
        });
      case "terminals":
        // Remote final wave I3 (owner ruling): every terminal is the owner's unsandboxed shell, and
        // a person reaches none of them (the handlers refuse each terminal RPC), so none is listed.
        return Effect.succeed<ReadonlyArray<TerminalInfo>>([]);
      case "presence":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          const threadProjects = yield* withSql(projectsOfThreads(stringList(payload.visibleThreadIds)));
          for (const id of yield* withSql(hiddenFrom(person.accountId, [...threadProjects.keys()]))) threadProjects.delete(id);
          const cardProjects = yield* withSql(projectsOfCards(stringList(payload.visibleCardIds)));
          const narrowed = narrowPresence(payload, g, threadProjects, cardProjects);
          return yield* (original(narrowed, options) as Effect.Effect<unknown, unknown, unknown>);
        });
      case "devices":
        // Task 12: the device handler narrows the list itself (it knows which chat holds each device,
        // `CapAccess.seesChat`); a person's answer never holds a device of an ungranted chat.
        return original(payload, options);
    }
  };

  /** Wraps `original`: unchanged for this Mac's window and the owner's Macs. */
  return (filter: FilterId, original: Handler, isStream: boolean): Handler =>
    (payload, options) => {
      const narrowed = Effect.map(currentRemote, (remote) => (remote === undefined || remote.isOwner ? undefined : remote));
      if (isStream) {
        return Stream.unwrap(
          Effect.map(narrowed, (person) =>
            person === undefined
              ? (original(payload, options) as Stream.Stream<unknown, unknown, unknown>)
              : (forPerson(filter, original, payload as Payload, options, person, isStream) as Stream.Stream<unknown, unknown, unknown>),
          ),
        );
      }
      return Effect.flatMap(narrowed, (person) =>
        person === undefined
          ? (original(payload, options) as Effect.Effect<unknown, unknown, unknown>)
          : (forPerson(filter, original, payload as Payload, options, person, isStream) as Effect.Effect<unknown, unknown, unknown>),
      );
    };
};

interface HandlerEntry {
  readonly tag: string;
  readonly handler: Handler;
  readonly context: Context.Context<never>;
}

/**
 * The served handlers with every `filtered` tag's handler wrapped. `handlers` is the context the
 * group's `toLayer`s built (one entry per tag, under the tag's `Rpc` key).
 */
export const applyAccessFilters = <R extends Rpc.Any>(
  group: RpcGroup.RpcGroup<R>,
  handlers: Context.Context<never>,
  options: AccessFilterOptions = {},
): Effect.Effect<Context.Context<never>, ServerStartError, RemoteAccessRegistry | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const wrap = makeFilters({ registry: yield* RemoteAccessRegistry, sql: yield* SqlClient.SqlClient, options });
    // The handler entries live under each tag's `Rpc` key, the way `RpcGroup.toHandlers` stores
    // them (`Context.makeUnsafe` over a map, read back by key).
    const map = new Map(handlers.mapUnsafe);
    const unwrapped: string[] = [];
    for (const [tag, rpc] of group.requests) {
      const cls: AccessClass | undefined = (REMOTE_ACCESS as Readonly<Record<string, AccessClass>>)[tag];
      if (cls?.kind !== "filtered") continue;
      const entry = map.get(rpc.key) as HandlerEntry | undefined;
      if (entry === undefined || typeof entry.handler !== "function") {
        unwrapped.push(tag);
        continue;
      }
      const isStream = RpcSchema.isStreamSchema((rpc as unknown as Rpc.AnyWithProps).successSchema);
      map.set(rpc.key, { ...entry, handler: wrap(cls.filter, entry.handler, isStream) });
    }
    const out = Context.makeUnsafe<never>(map);
    if (unwrapped.length > 0) {
      return yield* new ServerStartError({ message: `access-table: unfiltered ${unwrapped.sort().join(", ")}` });
    }
    return out;
  });

