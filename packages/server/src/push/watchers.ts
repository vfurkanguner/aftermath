import { Context, Effect, Layer, Stream } from "effect";

/*
 * Which paired device is looking at which thread right now (iPhone spec §6.5): a remote
 * `SubscribeThread` stream registers its device and thread while it runs. A stream lives only as
 * long as its socket, so "no live socket subscribed to that thread" is "no entry here". The
 * notifier skips a finished turn's push for a device that is watching the thread.
 */

export interface ThreadWatchersShape {
  /** Wraps a stream: the device counts as watching the thread from its start to its end. */
  readonly track: <A, E, R>(deviceId: string, threadId: string, stream: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>;
  readonly isWatching: (deviceId: string, threadId: string) => boolean;
  readonly stats: () => number;
}

export class ThreadWatchers extends Context.Service<ThreadWatchers, ThreadWatchersShape>()("aftermath/ThreadWatchers") {}

export const makeThreadWatchers = (): ThreadWatchersShape => {
  /** `deviceId\0threadId` → open streams. */
  const open = new Map<string, number>();
  const keyOf = (deviceId: string, threadId: string) => `${deviceId}\u0000${threadId}`;
  const add = (key: string) => open.set(key, (open.get(key) ?? 0) + 1);
  const remove = (key: string) => {
    const left = (open.get(key) ?? 1) - 1;
    if (left <= 0) open.delete(key);
    else open.set(key, left);
  };
  return {
    track: (deviceId, threadId, stream) => {
      const key = keyOf(deviceId, threadId);
      return Stream.unwrap(Effect.sync(() => (add(key), stream.pipe(Stream.ensuring(Effect.sync(() => remove(key)))))));
    },
    isWatching: (deviceId, threadId) => (open.get(keyOf(deviceId, threadId)) ?? 0) > 0,
    stats: () => open.size,
  };
};

export const threadWatchersLayer = Layer.sync(ThreadWatchers, makeThreadWatchers);
