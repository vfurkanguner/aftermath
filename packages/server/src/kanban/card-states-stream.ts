import type { Workspace } from "@aftermath/contracts";
import { Cause, Duration, Effect, Option, PubSub, type Scope, Stream } from "effect";
import { applyCardStates, type CardChatState, cardStatesKey, projectsWithCardChats } from "./card-states.js";

/*
 * The workspace stream with each card chat's row carrying its card's state (`withCardStates`),
 * kept apart from the board service so its reads can be counted in a unit test. Per subscriber:
 * the rows of each project are read once and kept until a board signal names that project (or
 * every project); a thread change re-derives the states from the kept rows (the badge reads the
 * engine and the thread hub in memory) and reads only a project whose rows are stale or miss one
 * of its card chats. A person's grant scope is applied first, so an ungranted project is never
 * read and never decides whether a frame goes out.
 */

export interface CardStatesDeps<R> {
  /** A subscription to board signals (a project id, or `all`), taken before the first read. */
  readonly signals: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
  /** The marker a signal for every project carries (`ALL_PROJECTS`). */
  readonly all: string;
  /** The rows `states` needs for these card chats of one project. */
  readonly read: (projectId: string, cardIds: ReadonlyArray<string>) => Effect.Effect<R>;
  /** The card chats' states from a project's rows and the current in-memory run state. */
  readonly states: (rows: R) => ReadonlyMap<string, CardChatState>;
  /** The projects the caller may see; undefined: every project. */
  readonly scope: ReadonlyArray<string> | undefined;
  /** At most this long from a board signal to its re-check, however steady the signals. */
  readonly coalesceMs: number;
  readonly log: (line: string) => Effect.Effect<void>;
}

/** One pending wake-up is all the board ticks need: the re-check that follows reads current state. */
const WAKE_CAPACITY = 1;

const cardIdsOf = (workspace: Workspace, projectId: string): ReadonlyArray<string> => {
  const entry = workspace.projects.find((p) => p.project.id === projectId);
  return entry === undefined ? [] : entry.threads.flatMap((th) => (th.card === undefined ? [] : [th.card.id]));
};

export const decorateWithCardStates = <R, E>(source: Stream.Stream<Workspace, E>, deps: CardStatesDeps<R>): Stream.Stream<Workspace, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const granted = deps.scope === undefined ? undefined : new Set(deps.scope);
      const inScope = (w: Workspace): Workspace =>
        granted === undefined ? w : { projects: w.projects.filter((p) => granted.has(p.project.id)) };

      /*
       * A signal bumps its project's version (`all`: every project's); kept rows are good while
       * their version is current. A read that raced a signal keeps the version it started with,
       * so the signal's own tick reads again.
       */
      let allVersion = 0;
      const versions = new Map<string, number>();
      const versionOf = (projectId: string) => `${allVersion}:${versions.get(projectId) ?? 0}`;
      const kept = new Map<string, { readonly version: string; readonly ids: ReadonlySet<string>; readonly rows: R }>();
      const invalidate = (projectId: string) => {
        if (projectId === deps.all) allVersion += 1;
        else versions.set(projectId, (versions.get(projectId) ?? 0) + 1);
      };

      const rowsOf = (workspace: Workspace, projectId: string) =>
        Effect.gen(function* () {
          const ids = cardIdsOf(workspace, projectId);
          const version = versionOf(projectId);
          const have = kept.get(projectId);
          if (have !== undefined && have.version === version && ids.every((id) => have.ids.has(id))) return have.rows;
          const rows = yield* deps.read(projectId, ids);
          kept.set(projectId, { version, ids: new Set(ids), rows });
          return rows;
        });

      const decorate = (workspace: Workspace) =>
        Effect.gen(function* () {
          const projects = projectsWithCardChats(workspace);
          for (const projectId of kept.keys()) if (!projects.includes(projectId)) kept.delete(projectId);
          const states = new Map<string, CardChatState>();
          for (const projectId of projects) {
            const rows = yield* rowsOf(workspace, projectId);
            for (const [cardId, state] of deps.states(rows)) states.set(cardId, state);
          }
          return applyCardStates(workspace, (_projectId, cardId) => states.get(cardId));
        });

      // Subscribed before the first read: a change during it is never lost.
      const signals = yield* deps.signals;
      const wake = yield* PubSub.sliding<void>(WAKE_CAPACITY);
      yield* Effect.addFinalizer(() => PubSub.shutdown(wake));
      const woken = yield* PubSub.subscribe(wake);
      // Invalidated at once (a thread change in the meantime reads fresh rows); re-checked below.
      yield* Effect.forkScoped(
        signals.pipe(
          Stream.runForEach((projectId) =>
            Effect.sync(() => invalidate(projectId)).pipe(Effect.andThen(PubSub.publish(wake, undefined))),
          ),
        ),
      );
      // Throttled, not debounced: the first signal of a burst starts the clock, so a steady
      // stream of signals still yields a re-check every `coalesceMs`.
      const boardTick = PubSub.take(woken).pipe(
        Effect.andThen(Effect.sleep(Duration.millis(deps.coalesceMs))),
        Effect.andThen(PubSub.takeUpTo(woken, WAKE_CAPACITY)),
      );

      let latest: Workspace | undefined;
      let lastKey = "";
      type Tick = { readonly workspace: Workspace } | { readonly board: true };
      const ticks: Stream.Stream<Tick, E> = Stream.merge(
        source.pipe(Stream.map((workspace): Tick => ({ workspace: inScope(workspace) }))),
        Stream.fromEffectRepeat(boardTick).pipe(Stream.map((): Tick => ({ board: true }))),
        // The workspace stream ends this one: board signals alone never do.
        { haltStrategy: "left" },
      );
      return ticks.pipe(
        Stream.mapEffect((tick) =>
          Effect.gen(function* () {
            if ("workspace" in tick) latest = tick.workspace;
            else if (latest === undefined) return Option.none<Workspace>();
            const base = latest as Workspace;
            // A failed read leaves the rows as the workspace had them (no badge), never the stream
            // down; an interruption (the client went away) is not a failed read.
            const decorated = yield* decorate(base).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause as Cause.Cause<never>)
                  : deps.log("card states not read (database)").pipe(Effect.as(base)),
              ),
            );
            const key = cardStatesKey(decorated);
            // A thread change always goes out (as before); a board change only when it shows.
            if ("board" in tick && key === lastKey) return Option.none<Workspace>();
            lastKey = key;
            return Option.some(decorated);
          }),
        ),
        Stream.filter(Option.isSome),
        Stream.map((o) => o.value),
      );
    }),
  );
