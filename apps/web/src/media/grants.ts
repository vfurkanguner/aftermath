import { FILES_PATH, type MediaGrant, type MediaSource } from "@aftermath/contracts";
import { Effect } from "effect";
import { useEffect, useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";

export type GrantState =
  | { state: "loading" }
  | { state: "ready"; src: string; grant: MediaGrant }
  | { state: "unavailable"; reason: string };

const LOADING: GrantState = { state: "loading" };
const DISCONNECTED_TAG = "Disconnected";
/** Settled grants kept at most; the least recently requested is dropped first. */
const CACHE_LIMIT = 256;

interface Entry {
  state: GrantState;
  /** The server it came from is gone: still shown, until a fresh grant replaces it. */
  stale: boolean;
  /** The src already failed to load once and was re-granted. */
  retried: boolean;
}

/** Settled grants by `JSON.stringify(source)`, in LRU order (oldest first). */
const cache = new Map<string, Entry>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
/** Bumped on every cache change; the snapshot components re-render on. */
let version = 0;
/** Bumped by a reconnect, so a request answered by the previous server is dropped. */
let epoch = 0;

const changed = (): void => {
  version += 1;
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

const put = (key: string, entry: Entry): void => {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
};

// A respawned server has no caps. Keep the last ready src on screen (no layout jump) but
// mark it stale so it is granted again; anything else is forgotten.
onConnected(() =>
  Effect.sync(() => {
    inFlight.clear();
    epoch += 1;
    for (const [key, entry] of [...cache]) {
      if (entry.state.state === "ready") cache.set(key, { ...entry, stale: true, retried: false });
      else cache.delete(key);
    }
    changed();
  }),
);

/** `window.aftermath.serverUrl` as an http(s) origin: ws: to http:, no path; null when unusable. */
const httpOrigin = (): string | null => {
  try {
    const config = window.aftermath;
    if (!config) return null;
    const url = new URL(config.serverUrl);
    url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
    return url.origin;
  } catch {
    return null;
  }
};

const reasonOf = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    if ("reason" in error && typeof error.reason === "string") return error.reason;
    if ("_tag" in error) return String((error as { _tag: unknown })._tag);
  }
  return "error";
};

/** Only a URL on the server's own origin with path `/files` is ever handed to the DOM. */
const grantSrc = (grant: MediaGrant): string | null => {
  const origin = httpOrigin();
  if (origin === null) return null;
  try {
    const url = new URL(grant.url, origin);
    return url.origin === origin && url.pathname === FILES_PATH ? url.toString() : null;
  } catch {
    return null;
  }
};

const request = (key: string, source: MediaSource): void => {
  if (inFlight.has(key)) return;
  const previous = cache.get(key);
  if (previous !== undefined && !previous.stale) return;
  inFlight.add(key);
  const started = epoch;
  void call((c) => c.GrantMedia({ source })).then((r) => {
    if (started !== epoch) return;
    inFlight.delete(key);
    const retried = previous?.retried ?? false;
    if (r.ok) {
      const src = grantSrc(r.value);
      put(
        key,
        src === null
          ? { state: { state: "unavailable", reason: "bad-grant" }, stale: false, retried }
          : { state: { state: "ready", src, grant: r.value }, stale: false, retried },
      );
      changed();
    } else if (reasonOf(r.error) !== DISCONNECTED_TAG) {
      put(key, {
        state: { state: "unavailable", reason: reasonOf(r.error) },
        stale: false,
        retried,
      });
      changed();
    }
    // Disconnected is not cached: the next connect marks it stale and notifies, and the hook asks again.
  });
};

/**
 * The element showing `src` failed to load. A fresh grant is requested once; a second
 * failure settles the source as unavailable, so the chat falls back to text.
 */
export const mediaLoadFailed = (source: MediaSource, src: string): void => {
  const key = JSON.stringify(source);
  const entry = cache.get(key);
  if (entry === undefined || entry.stale || entry.state.state !== "ready") return;
  if (entry.state.src !== src) return;
  if (entry.retried) {
    put(key, { state: { state: "unavailable", reason: "load-failed" }, stale: false, retried: true });
  } else {
    put(key, { ...entry, stale: true, retried: true });
  }
  changed();
};

/** `null` means do not resolve yet. Re-requests after a (re)connect made the cache stale. */
export const useMediaGrant = (source: MediaSource | null): GrantState => {
  const key = source === null ? null : JSON.stringify(source);
  const seen = useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (key === null || source === null) return;
    const entry = cache.get(key);
    if (entry !== undefined) put(key, entry);
    request(key, source);
    // `source` is fully described by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, seen]);
  return (key !== null ? cache.get(key)?.state : undefined) ?? LOADING;
};
