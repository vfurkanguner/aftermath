import { useEffect, useSyncExternalStore } from "react";
import type { OutsideSession, ScheduledTask } from "@aftermath/contracts";
import type { ProjectList, ProjectLists } from "./global-list-words";

export type { ProjectList, ProjectLists };
import { Cause, Effect, Exit, Stream } from "effect";
import { call, onConnected } from "@/data/connection";

/*
 * UI 1: the data behind the sidebar's Scheduled and From terminal entries and their dock panels.
 * Both are every project's, so each keeps one source per project, shared by whoever reads it (the
 * sidebar's count and the panel): the first reader starts it, the last one stops it.
 *  - Scheduled: the project's `WatchScheduledTasks` stream.
 *  - From terminal: the project's `ListOutsideSessions`, again every 30 s and on `reload`.
 */


interface Hold {
  refs: number;
  stop: () => void;
  reload: () => void;
}

const keyedSource = <T>(
  start: (projectId: string, put: (list: ProjectList<T>) => void) => { stop: () => void; reload?: () => void },
) => {
  let snapshot: ProjectLists<T> = new Map();
  const listeners = new Set<() => void>();
  const holds = new Map<string, Hold>();
  const emit = () => {
    for (const l of listeners) l();
  };
  const put = (projectId: string, list: ProjectList<T>) => {
    // A late answer for a project nobody reads any more is dropped.
    if (!holds.has(projectId)) return;
    snapshot = new Map(snapshot).set(projectId, list);
    emit();
  };
  const acquire = (projectId: string) => {
    const held = holds.get(projectId);
    if (held !== undefined) {
      held.refs += 1;
      return;
    }
    const hold: Hold = { refs: 1, stop: () => undefined, reload: () => undefined };
    holds.set(projectId, hold);
    const started = start(projectId, (list) => put(projectId, list));
    hold.stop = started.stop;
    hold.reload = started.reload ?? (() => undefined);
  };
  const release = (projectId: string) => {
    const hold = holds.get(projectId);
    if (hold === undefined) return;
    hold.refs -= 1;
    if (hold.refs > 0) return;
    holds.delete(projectId);
    hold.stop();
    const next = new Map(snapshot);
    next.delete(projectId);
    snapshot = next;
    emit();
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  };
  const getSnapshot = () => snapshot;
  /** The lists of `projectIds` while `enabled` (a project absent from the map: not loaded yet). */
  const use = (projectIds: ReadonlyArray<string>, enabled: boolean): ProjectLists<T> => {
    const key = projectIds.join("\n");
    useEffect(() => {
      if (!enabled || key === "") return;
      const ids = key.split("\n");
      for (const id of ids) acquire(id);
      return () => {
        for (const id of ids) release(id);
      };
    }, [key, enabled]);
    return useSyncExternalStore(subscribe, getSnapshot);
  };
  const reload = (projectId: string) => holds.get(projectId)?.reload();
  return { use, reload };
};

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : "Error";

export const SCHEDULED_LOAD_FAILED = "Could not load scheduled tasks.";

const scheduled = keyedSource<ScheduledTask>((projectId, put) => {
  let live = true;
  let last: ReadonlyArray<ScheduledTask> | null = null;
  const stop = onConnected((client) =>
    Stream.runForEach(client.WatchScheduledTasks({ projectId }), (list) =>
      Effect.sync(() => {
        if (!live) return;
        last = list;
        put({ items: list, error: null });
      }),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (live && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) put({ items: last, error: SCHEDULED_LOAD_FAILED });
        }),
      ),
    ),
  );
  return {
    stop: () => {
      live = false;
      stop();
    },
  };
});

/** Every given project's scheduled tasks, live, while `enabled`. */
export const useScheduledLists = scheduled.use;

/** How often the From terminal lists are read again while someone shows them. */
export const OUTSIDE_REFRESH_MS = 30_000;

const outside = keyedSource<OutsideSession>((projectId, put) => {
  let live = true;
  let last: ReadonlyArray<OutsideSession> | null = null;
  const load = async () => {
    const r = await call((c) => c.ListOutsideSessions({ projectId }));
    if (!live) return;
    if (r.ok) {
      last = r.value;
      put({ items: r.value, error: null });
    } else {
      put({
        items: last,
        error: tagOf(r.error) === "OutsideSessionsUnavailable" ? "Claude Code's sessions could not be read." : "Could not list terminal sessions.",
      });
    }
  };
  void load();
  const timer = setInterval(() => void load(), OUTSIDE_REFRESH_MS);
  return {
    stop: () => {
      live = false;
      clearInterval(timer);
    },
    reload: () => void load(),
  };
});

/** Every given project's Claude Code sessions from the terminal, while `enabled`. */
export const useOutsideLists = outside.use;
/** Reads a project's terminal sessions again now (after an import took one). */
export const reloadOutsideSessions = outside.reload;
