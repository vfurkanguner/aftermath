import { type AgentId, type DesignLiveState, type DesignPeer, type DesignPoint, LIVE_AGENT_MS, LIVE_SCREENS_MAX, type Viewer } from "@aftermath/contracts";
import { Effect, PubSub, Stream } from "effect";

/*
 * Who has a design open now. An open `WatchDesign` stream is what makes someone present: it ends,
 * they are gone. Where they point is told by the same connection (`PointInDesign`), and counts only
 * while that stream is open. Nothing is stored.
 */

/** A change as it was stored: by an agent's chat, or by a person (null). */
export interface DesignChangedBy {
  readonly id: string;
  readonly by: { readonly agent: AgentId; readonly threadId: string } | null;
  /** The screens it touched. */
  readonly screens: ReadonlyArray<string>;
}

interface Person {
  readonly key: string;
  readonly viewer: Viewer;
  open: number;
  at: DesignPoint | null;
  screens: ReadonlyArray<string>;
  /** The changes made in this window. */
  own: number;
}
interface Agent {
  readonly agent: AgentId;
  screens: ReadonlyArray<string>;
  until: number;
}
interface Room {
  changes: number;
  readonly people: Map<number, Person>;
  readonly agents: Map<string, Agent>;
}

export interface DesignLiveShape {
  readonly watch: (id: string, connection: number, viewer: Viewer) => Stream.Stream<DesignLiveState>;
  readonly point: (id: string, connection: number, at: DesignPoint | null, screens: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Runs a change made in a window: what it changes is not news to that window. */
  readonly own: <A, E>(id: string, connection: number, change: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly changed: (change: DesignChangedBy) => Effect.Effect<void>;
  /** Who is there, for an agent. */
  readonly peers: (id: string) => ReadonlyArray<DesignPeer>;
  /** Diagnostics: designs anyone has open. */
  readonly rooms: () => number;
}

export const makeDesignLive = (now: () => number = Date.now): DesignLiveShape => {
  const rooms = new Map<string, Room>();
  // A listener reads the state anew: one waiting word is enough.
  const hub = Effect.runSync(PubSub.sliding<string>(256));
  const tell = (id: string) => PubSub.publish(hub, id).pipe(Effect.asVoid);
  let windows = 0;

  const peersIn = (room: Room, but?: number): DesignPeer[] => [
    ...[...room.people].filter(([c]) => c !== but).map(([, p]): DesignPeer => ({ key: p.key, isOwner: p.viewer.isOwner, name: p.viewer.name, agent: null, at: p.at, screens: p.screens })),
    ...[...room.agents].filter(([, a]) => a.until > now()).map(([threadId, a]): DesignPeer => ({ key: `agent:${threadId}`, isOwner: false, name: null, agent: a.agent, at: null, screens: a.screens })),
  ];
  const stateOf = (id: string, connection: number): DesignLiveState => {
    const room = rooms.get(id);
    return room === undefined ? { peers: [], changes: 0, foreign: 0 } : { peers: peersIn(room, connection), changes: room.changes, foreign: room.changes - (room.people.get(connection)?.own ?? 0) };
  };

  const enter = (id: string, connection: number, viewer: Viewer): void => {
    let room = rooms.get(id);
    if (room === undefined) rooms.set(id, (room = { changes: 0, people: new Map(), agents: new Map() }));
    const there = room.people.get(connection);
    if (there !== undefined) there.open++;
    else room.people.set(connection, { key: `window:${++windows}`, viewer, open: 1, at: null, screens: [], own: 0 });
  };
  const leave = (id: string, connection: number): void => {
    const room = rooms.get(id);
    const person = room?.people.get(connection);
    if (room === undefined || person === undefined) return;
    if (--person.open === 0) room.people.delete(connection);
    if (room.people.size === 0) rooms.delete(id);
  };

  return {
    watch: (id, connection, viewer) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const words = yield* PubSub.subscribe(hub);
          yield* Effect.acquireRelease(
            Effect.sync(() => enter(id, connection, viewer)).pipe(Effect.andThen(tell(id))),
            () => Effect.sync(() => leave(id, connection)).pipe(Effect.andThen(tell(id))),
          );
          return Stream.make(id).pipe(
            Stream.concat(Stream.fromSubscription(words).pipe(Stream.filter((about) => about === id))),
            Stream.map(() => stateOf(id, connection)),
          );
        }),
      ),
    point: (id, connection, at, screens) =>
      Effect.suspend(() => {
        const person = rooms.get(id)?.people.get(connection);
        if (person === undefined) return Effect.void;
        person.at = at;
        person.screens = screens.slice(0, LIVE_SCREENS_MAX);
        return tell(id);
      }),
    own: (id, connection, change) =>
      Effect.suspend(() => {
        const person = rooms.get(id)?.people.get(connection);
        if (person === undefined) return change;
        // Counted first: the change is told while it runs.
        person.own++;
        return change.pipe(Effect.tapCause(() => Effect.sync(() => void person.own--)));
      }),
    changed: ({ id, by, screens }) =>
      Effect.suspend(() => {
        const room = rooms.get(id);
        if (room === undefined) return Effect.void;
        room.changes++;
        if (by === null || screens.length === 0) return tell(id);
        const mine: Agent = { agent: by.agent, screens: screens.slice(0, LIVE_SCREENS_MAX), until: now() + LIVE_AGENT_MS };
        room.agents.set(by.threadId, mine);
        const over = Effect.suspend(() => {
          if (room.agents.get(by.threadId) !== mine) return Effect.void;
          room.agents.delete(by.threadId);
          return tell(id);
        });
        return tell(id).pipe(Effect.andThen(Effect.forkDetach(Effect.delay(over, LIVE_AGENT_MS))), Effect.asVoid);
      }),
    peers: (id) => {
      const room = rooms.get(id);
      return room === undefined ? [] : peersIn(room);
    },
    rooms: () => rooms.size,
  };
};
