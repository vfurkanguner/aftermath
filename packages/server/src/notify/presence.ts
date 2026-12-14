import { OWNER_VIEWER, PRESENCE_THREADS_MAX, type ProjectViewers, type Viewer, viewerKey } from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Stream } from "effect";

/*
 * Which thread panels are visible, per RPC connection (`ReportPresence`). A connection's report
 * replaces its previous one; a closed connection's report is dropped (`drop`, wired to the RPC
 * server's disconnect), so a dead renderer never keeps a thread "visible". Held state is one entry
 * per live connection that reports at least one thread, card or board; an empty report frees it.
 *
 * Cloud 4b (presence): each entry also holds who reported it (the host owner, or the paired
 * account the host verified), and the cards whose drawer and the projects whose board it shows.
 * `snapshot` lists them for `WatchViewers`, which narrows them to one project (`viewersOf`).
 * Notification suppression (`isVisible`) still reads threads only, whoever looks at them.
 */

/** What one connection shows. Absent lists: none. */
export interface PresenceReport {
  readonly threadIds: ReadonlyArray<string>;
  readonly cardIds?: ReadonlyArray<string> | undefined;
  readonly boardProjectIds?: ReadonlyArray<string> | undefined;
}

/** One live connection's held report. */
export interface PresenceEntry {
  readonly viewer: Viewer;
  readonly threadIds: ReadonlySet<string>;
  readonly cardIds: ReadonlySet<string>;
  readonly boardProjectIds: ReadonlySet<string>;
}

export interface PresenceShape {
  /** `viewer`: who reports (default: the host owner, this Mac's own window). */
  readonly report: (
    connectionId: number,
    threadIdsOrReport: ReadonlyArray<string> | PresenceReport,
    viewer?: Viewer,
  ) => Effect.Effect<void>;
  readonly drop: (connectionId: number) => Effect.Effect<void>;
  readonly isVisible: (threadId: string) => boolean;
  /** Every live connection's report (Cloud 4b). */
  readonly snapshot: () => ReadonlyArray<PresenceEntry>;
  /** Signals (no payload) every change of the held reports; never emits while nothing changes. */
  readonly changes: Stream.Stream<void>;
  /**
   * Cloud 4b: one tick now, then one per change, subscribed before the first tick, so a change
   * made while a listener reads the first state is never lost.
   */
  readonly ticks: Stream.Stream<void>;
  /** Diagnostics: connections holding a report. */
  readonly stats: () => { readonly connections: number };
}

export class Presence extends Context.Service<Presence, PresenceShape>()("aftermath/Presence") {}

/** One pending change is all a listener needs: it re-reads the state. */
const CHANGE_CAPACITY = 1;

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  if (a.size !== b.size) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
};

const sameEntry = (a: PresenceEntry | undefined, b: PresenceEntry) =>
  a === undefined
    ? b.threadIds.size === 0 && b.cardIds.size === 0 && b.boardProjectIds.size === 0
    : viewerKey(a.viewer) === viewerKey(b.viewer) &&
      a.viewer.name === b.viewer.name &&
      sameSet(a.threadIds, b.threadIds) &&
      sameSet(a.cardIds, b.cardIds) &&
      sameSet(a.boardProjectIds, b.boardProjectIds);

const capped = (ids: ReadonlyArray<string> | undefined): ReadonlySet<string> => new Set((ids ?? []).slice(0, PRESENCE_THREADS_MAX));

export const presenceLayer = Layer.effect(
  Presence,
  Effect.gen(function* () {
    const changesHub = yield* PubSub.sliding<void>(CHANGE_CAPACITY);
    yield* Effect.addFinalizer(() => PubSub.shutdown(changesHub));
    const byConnection = new Map<number, PresenceEntry>();
    const changed = PubSub.publish(changesHub, undefined).pipe(Effect.asVoid);

    const report: PresenceShape["report"] = (connectionId, threadIdsOrReport, viewer = OWNER_VIEWER) =>
      Effect.suspend(() => {
        const r: PresenceReport = Array.isArray(threadIdsOrReport)
          ? { threadIds: threadIdsOrReport as ReadonlyArray<string> }
          : (threadIdsOrReport as PresenceReport);
        const next: PresenceEntry = {
          viewer,
          threadIds: capped(r.threadIds),
          cardIds: capped(r.cardIds),
          boardProjectIds: capped(r.boardProjectIds),
        };
        if (sameEntry(byConnection.get(connectionId), next)) return Effect.void;
        if (next.threadIds.size === 0 && next.cardIds.size === 0 && next.boardProjectIds.size === 0) byConnection.delete(connectionId);
        else byConnection.set(connectionId, next);
        return changed;
      });

    const drop: PresenceShape["drop"] = (connectionId) =>
      Effect.suspend(() => (byConnection.delete(connectionId) ? changed : Effect.void));

    const isVisible: PresenceShape["isVisible"] = (threadId) => {
      for (const e of byConnection.values()) if (e.threadIds.has(threadId)) return true;
      return false;
    };

    return {
      report,
      drop,
      isVisible,
      snapshot: () => [...byConnection.values()],
      changes: Stream.fromPubSub(changesHub),
      ticks: Stream.unwrap(
        Effect.map(PubSub.subscribe(changesHub), (sub) => Stream.concat(Stream.make(undefined), Stream.fromSubscription(sub))),
      ),
      stats: () => ({ connections: byConnection.size }),
    };
  }),
);

/** Owner first, then by name, then by account id. */
const byViewer = (a: Viewer, b: Viewer) =>
  a.isOwner !== b.isOwner
    ? a.isOwner
      ? -1
      : 1
    : (a.name ?? "").localeCompare(b.name ?? "") || (a.accountId ?? "").localeCompare(b.accountId ?? "");

const collect = (into: Map<string, Map<string, Viewer>>, id: string, viewer: Viewer) => {
  let viewers = into.get(id);
  if (viewers === undefined) into.set(id, (viewers = new Map()));
  viewers.set(viewerKey(viewer), viewer);
};

const sortedViewers = (m: Map<string, Viewer>) => [...m.values()].sort(byViewer);

/**
 * Cloud 4b: one project's viewers from the held reports. `threadProject` / `cardProject` say which
 * project each named thread and card belongs to (from the host's own rows; an unknown id belongs to
 * none). Only that project's chats, cards and board count, so a viewer looking only at another
 * project never appears.
 */
export const viewersOf = (
  projectId: string,
  entries: ReadonlyArray<PresenceEntry>,
  threadProject: ReadonlyMap<string, string>,
  cardProject: ReadonlyMap<string, string>,
): ProjectViewers => {
  const people = new Map<string, Viewer>();
  const threads = new Map<string, Map<string, Viewer>>();
  const cards = new Map<string, Map<string, Viewer>>();
  for (const e of entries) {
    for (const id of e.threadIds) {
      if (threadProject.get(id) !== projectId) continue;
      collect(threads, id, e.viewer);
      people.set(viewerKey(e.viewer), e.viewer);
    }
    for (const id of e.cardIds) {
      if (cardProject.get(id) !== projectId) continue;
      collect(cards, id, e.viewer);
      people.set(viewerKey(e.viewer), e.viewer);
    }
    if (e.boardProjectIds.has(projectId)) people.set(viewerKey(e.viewer), e.viewer);
  }
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    projectId,
    people: sortedViewers(people),
    threads: [...threads.keys()].sort(byId).map((threadId) => ({ threadId, viewers: sortedViewers(threads.get(threadId)!) })),
    cards: [...cards.keys()].sort(byId).map((cardId) => ({ cardId, viewers: sortedViewers(cards.get(cardId)!) })),
  };
};

/** Structural equality of two `ProjectViewers` (the stream re-sends only a change). */
export const sameViewers = (a: ProjectViewers, b: ProjectViewers): boolean => JSON.stringify(a) === JSON.stringify(b);
