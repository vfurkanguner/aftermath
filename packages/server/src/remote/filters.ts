import {
  type AccessClass,
  type AgentStart,
  type Bookmark,
  type FilterId,
  NotFound,
  REMOTE_ACCESS,
  type SearchResult,
  type TerminalInfo,
  type UsageSummary,
  type UsageTotals,
  type Workspace,
} from "@aftermath/contracts";
import { Context, Effect, Stream } from "effect";
import { type Rpc, type RpcGroup, RpcSchema } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { projectOfThread, projectsOfThreads } from "../db/remote-grants.js";
import { currentRemote } from "./access-guard.js";
import { RemoteAccessRegistry, type RemoteAccessRegistryShape } from "./registry.js";
import type { RemoteCaller } from "./signing.js";

/*
 * The `filtered` class (remote-access spec, "Access table"): the owner's Macs and this Mac's own
 * window see a filtered tag's answer unchanged; another account sees only its granted projects.
 * Applied by wrapping the served handlers (the guard cannot narrow a stream's values), so it runs
 * with the caller of the request. A state stream (the workspace, usage) is combined with the
 * account's grants and re-emits on every grant change; an event stream (agent starts) drops the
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

const workspace = (w: Workspace, g: Grants): Workspace => ({ projects: w.projects.filter((p) => g.has(p.project.id)) });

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
}

type Handler = (payload: unknown, options: unknown) => unknown;

const isStreamResult = (value: unknown): value is Stream.Stream<unknown, unknown, unknown> => Stream.isStream(value);

const makeFilters = (deps: FilterDeps) => {
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  const grants = (person: RemoteCaller) => deps.registry.grants(person.accountId, false);
  const threadGranted = (threadId: string, g: Grants) =>
    withSql(projectOfThread(threadId)).pipe(
      Effect.flatMap((p) => (p !== undefined && g.has(p) ? Effect.void : Effect.fail(new NotFound({ what: "thread", id: threadId })))),
    );

  /** A state stream combined with the person's grants: filtered, again on every grant change. */
  const stateStream = <A>(original: Stream.Stream<A, unknown, unknown>, person: RemoteCaller, f: (a: A, g: Grants) => A) =>
    Stream.zipLatest(original, deps.registry.watchGrants(person.accountId, false)).pipe(Stream.map(([a, g]) => f(a, g)));

  /** The wrapped handler for one filter, for a non-owner `person`. */
  const forPerson = (filter: FilterId, original: Handler, payload: Payload, options: unknown, person: RemoteCaller): unknown => {
    switch (filter) {
      case "workspace":
        return stateStream(original(payload, options) as Stream.Stream<Workspace, unknown, unknown>, person, workspace);
      case "usage": {
        const result = original(payload, options);
        return isStreamResult(result)
          ? stateStream(result as Stream.Stream<UsageSummary, unknown, unknown>, person, usage)
          : Effect.flatMap(result as Effect.Effect<UsageSummary, unknown, unknown>, (u) => Effect.map(grants(person), (g) => usage(u, g)));
      }
      case "agent-starts":
        return Stream.unwrap(
          Effect.map(grants(person), (g) => {
            const projectIds = (Array.isArray(payload.projectIds) ? (payload.projectIds as string[]) : []).filter((id) => g.has(id));
            return (original({ ...payload, projectIds }, options) as Stream.Stream<AgentStart, unknown, unknown>).pipe(
              // A project ungranted since: its events stop.
              Stream.filterEffect((start) => Effect.map(grants(person), (now) => now.has(start.projectId))),
            );
          }),
        );
      case "search":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          const projectId = payload.projectId;
          if (typeof projectId === "string" && !g.has(projectId)) return yield* new NotFound({ what: "project", id: projectId });
          if (typeof payload.worktreeThreadId === "string") yield* threadGranted(payload.worktreeThreadId, g);
          const result = (yield* (original(payload, options) as Effect.Effect<SearchResult, unknown, unknown>)) as SearchResult;
          return { ...result, hits: result.hits.filter((h) => g.has(h.projectId)) };
        });
      case "bookmarks":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          if (typeof payload.threadId === "string") yield* threadGranted(payload.threadId, g);
          const list = (yield* (original(payload, options) as Effect.Effect<ReadonlyArray<Bookmark>, unknown, unknown>)) as ReadonlyArray<Bookmark>;
          return list.filter((b) => g.has(b.projectId));
        });
      case "terminals":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          const list = (yield* (original(payload, options) as Effect.Effect<ReadonlyArray<TerminalInfo>, unknown, unknown>)) as ReadonlyArray<TerminalInfo>;
          return list.filter((t) => t.projectId !== null && g.has(t.projectId));
        });
      case "presence":
        return Effect.gen(function* () {
          const g = yield* grants(person);
          const ids = Array.isArray(payload.visibleThreadIds) ? (payload.visibleThreadIds as string[]) : [];
          const projects = yield* withSql(projectsOfThreads(ids));
          const visibleThreadIds = ids.filter((id) => {
            const p = projects.get(id);
            return p !== undefined && g.has(p);
          });
          return yield* (original({ ...payload, visibleThreadIds }, options) as Effect.Effect<unknown, unknown, unknown>);
        });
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
              : (forPerson(filter, original, payload as Payload, options, person) as Stream.Stream<unknown, unknown, unknown>),
          ),
        );
      }
      return Effect.flatMap(narrowed, (person) =>
        person === undefined
          ? (original(payload, options) as Effect.Effect<unknown, unknown, unknown>)
          : (forPerson(filter, original, payload as Payload, options, person) as Effect.Effect<unknown, unknown, unknown>),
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
): Effect.Effect<Context.Context<never>, never, RemoteAccessRegistry | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const wrap = makeFilters({ registry: yield* RemoteAccessRegistry, sql: yield* SqlClient.SqlClient });
    const map = new Map(handlers.mapUnsafe);
    for (const [tag, rpc] of group.requests) {
      const cls: AccessClass | undefined = (REMOTE_ACCESS as Readonly<Record<string, AccessClass>>)[tag];
      if (cls?.kind !== "filtered") continue;
      const entry = map.get(rpc.key) as HandlerEntry | undefined;
      if (entry === undefined) continue;
      const isStream = RpcSchema.isStreamSchema((rpc as unknown as Rpc.AnyWithProps).successSchema);
      map.set(rpc.key, { ...entry, handler: wrap(cls.filter, entry.handler, isStream) });
    }
    const out = Context.makeUnsafe<never>(map);
    return out;
  });
