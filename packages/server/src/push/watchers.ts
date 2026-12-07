import { Context, Effect, Layer, Stream } from "effect";

/*
 * Which paired device is looking at which thread right now (iPhone spec §6.5): a remote
 * `SubscribeThread` stream registers its device and thread while it runs, and the device must also
 * have been heard from lately. A stream alone is not enough: when iOS suspends the app, its socket
 * stays open (the kernel still ACKs the host's writes) but goes silent, while a live app pings every
 * `PING_MS`. So a device counts as watching only while its socket carried bytes within
 * `WATCH_SILENCE_MS`; a locked phone gets its "Turn finished" push.
 */

/** The phone's RPC client pings every 5 s; three missed pings mean it is not looking. */
export const WATCH_SILENCE_MS = 15_000;

export interface ThreadWatchersShape {
  /** Wraps a stream: the device counts as watching the thread from its start to its end. */
  readonly track: <A, E, R>(deviceId: string, threadId: string, stream: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>;
  /** The device's socket carried bytes (the LAN listener calls this). */
  readonly heard: (deviceId: string) => void;
  readonly isWatching: (deviceId: string, threadId: string) => boolean;
  readonly stats: () => number;
}

export class ThreadWatchers extends Context.Service<ThreadWatchers, ThreadWatchersShape>()("aftermath/ThreadWatchers") {}

export const makeThreadWatchers = (now: () => number = Date.now): ThreadWatchersShape => {
  /** `deviceId\0threadId` → open streams. */
  const open = new Map<string, number>();
  /** deviceId → when its socket last carried bytes; only devices with an open stream are kept. */
  const lastHeard = new Map<string, number>();
  const keyOf = (deviceId: string, threadId: string) => `${deviceId}\u0000${threadId}`;
  const watching = (deviceId: string) => {
    for (const key of open.keys()) if (key.startsWith(`${deviceId}\u0000`)) return true;
    return false;
  };
  const add = (deviceId: string, key: string) => {
    open.set(key, (open.get(key) ?? 0) + 1);
    // Subscribing is itself a request on the socket.
    lastHeard.set(deviceId, now());
  };
  const remove = (deviceId: string, key: string) => {
    const left = (open.get(key) ?? 1) - 1;
    if (left <= 0) open.delete(key);
    else open.set(key, left);
    if (!watching(deviceId)) lastHeard.delete(deviceId);
  };
  return {
    track: (deviceId, threadId, stream) => {
      const key = keyOf(deviceId, threadId);
      return Stream.unwrap(Effect.sync(() => (add(deviceId, key), stream.pipe(Stream.ensuring(Effect.sync(() => remove(deviceId, key)))))));
    },
    heard: (deviceId) => {
      if (lastHeard.has(deviceId)) lastHeard.set(deviceId, now());
    },
    isWatching: (deviceId, threadId) =>
      (open.get(keyOf(deviceId, threadId)) ?? 0) > 0 && now() - (lastHeard.get(deviceId) ?? Number.NEGATIVE_INFINITY) <= WATCH_SILENCE_MS,
    stats: () => open.size,
  };
};

export const threadWatchersLayer = Layer.sync(ThreadWatchers, () => makeThreadWatchers());
