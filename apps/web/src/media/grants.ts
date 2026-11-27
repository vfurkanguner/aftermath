import type { MediaGrant, MediaSource } from "@aftermath/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";
import { Effect } from "effect";

export type GrantState =
  | { state: "loading" }
  | { state: "ready"; src: string; grant: MediaGrant }
  | { state: "unavailable"; reason: string };

const LOADING: GrantState = { state: "loading" };
const DISCONNECTED_TAG = "Disconnected";

/** Settled grants by `JSON.stringify(source)`; a respawned server has no caps, so it is cleared on connect. */
const cache = new Map<string, GrantState>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
/** Bumped on every cache change; the snapshot components re-render on. */
let version = 0;
/** Bumped by a clear, so a request answered by the previous server is dropped. */
let epoch = 0;

const changed = (): void => {
  version += 1;
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

onConnected(() =>
  Effect.sync(() => {
    cache.clear();
    inFlight.clear();
    epoch += 1;
    changed();
  }),
);

/** `window.aftermath.serverUrl` as an http(s) origin: ws: to http:, no path. */
const httpOrigin = (): string | null => {
  const config = window.aftermath;
  if (!config) return null;
  const url = new URL(config.serverUrl);
  url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  return url.origin;
};

const reasonOf = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error && typeof error.reason === "string") return error.reason;
    if ("_tag" in error) return String((error as { _tag: unknown })._tag);
  }
  return "error";
};

const request = (key: string, source: MediaSource): void => {
  if (cache.has(key) || inFlight.has(key)) return;
  inFlight.add(key);
  const started = epoch;
  void call((c) => c.GrantMedia({ source })).then((r) => {
    if (started !== epoch) return;
    inFlight.delete(key);
    if (r.ok) {
      const origin = httpOrigin();
      cache.set(
        key,
        origin === null
          ? { state: "unavailable", reason: "no-server" }
          : { state: "ready", src: new URL(r.value.url, origin).toString(), grant: r.value },
      );
      changed();
    } else if (reasonOf(r.error) !== DISCONNECTED_TAG) {
      cache.set(key, { state: "unavailable", reason: reasonOf(r.error) });
      changed();
    }
    // Disconnected is not cached: the next connect clears and notifies, and the hook asks again.
  });
};

/** `null` means do not resolve yet. Re-requests after a (re)connect cleared the cache. */
export const useMediaGrant = (source: MediaSource | null): GrantState => {
  const key = source === null ? null : JSON.stringify(source);
  const seen = useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (key !== null && source !== null) request(key, source);
    // `source` is fully described by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, seen]);
  return (key !== null ? cache.get(key) : undefined) ?? LOADING;
};
