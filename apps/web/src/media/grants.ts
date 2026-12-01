import { FILES_PATH, type MediaGrant, type MediaSource, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";
import { remoteBase } from "@/rpc/client";

export type GrantState =
  | { state: "loading" }
  | { state: "ready"; src: string; grant: MediaGrant }
  | { state: "unavailable"; reason: string };

const LOADING: GrantState = { state: "loading" };
const DISCONNECTED_TAG = "Disconnected";
/** Settled grants kept at most; the least recently requested unmounted one is dropped first. */
const CACHE_LIMIT = 256;
/** A cache-buster on a re-granted src: the server reuses the cap for the same inode. */
const RETRY_PARAM = "r";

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
/** How many mounted components show each key; a mounted key is never evicted. */
const mounts = new Map<string, number>();
/** Cached keys that are also mounted (kept in step with both maps): never evictable. */
let mountedCached = 0;
let retryCounter = 0;
/** Listeners per key: a cache change notifies only the components showing that key. */
const listeners = new Map<string, Set<() => void>>();
/**
 * A serial stamped on each cache entry object when it is first stored. The snapshot is built
 * from it, not from a listener-scoped counter: a change that lands while a key has no listener
 * (between a render and its subscribe) still shows as a new snapshot once it subscribes.
 */
const serials = new WeakMap<Entry, number>();
let serialCounter = 0;
const stamp = (entry: Entry): void => {
  if (!serials.has(entry)) serials.set(entry, ++serialCounter);
};
/** Bumped by every reconnect: it changes the snapshot of every key at once. */
let reconnects = 0;
/** Bumped by a reconnect, so a request answered by the previous server is dropped. */
let epoch = 0;

const notify = (set: Set<() => void>): void => {
  for (const l of [...set]) l();
};
/** The key's cache entry changed: only its listeners are told. */
const changed = (key: string): void => {
  const set = listeners.get(key);
  if (set === undefined) return;
  notify(set);
};
/** A reconnect: every listener is told. */
const changedAll = (): void => {
  reconnects += 1;
  for (const set of [...listeners.values()]) notify(set);
};
const subscribe = (key: string, cb: () => void): (() => void) => {
  let set = listeners.get(key);
  if (set === undefined) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(cb);
  return () => {
    const current = listeners.get(key);
    if (current === undefined) return;
    current.delete(cb);
    if (current.size === 0) listeners.delete(key);
  };
};
/** What a component re-renders on: a new cache entry for its key, and every reconnect. */
const snapshotOf = (key: string): string => {
  const entry = cache.get(key);
  return `${reconnects}:${entry === undefined ? 0 : (serials.get(entry) ?? 0)}`;
};

/**
 * Evicting a mounted key would make its component ask again, evict another mounted key,
 * and so on forever; with more than `CACHE_LIMIT` keys mounted the cache grows instead.
 */
const put = (key: string, entry: Entry): void => {
  const wasCached = cache.delete(key);
  stamp(entry);
  cache.set(key, entry);
  if (!wasCached && mounts.has(key)) mountedCached += 1;
  if (cache.size <= CACHE_LIMIT) return;
  // Nothing evictable when every cached key is mounted: no scan, so no O(n) per answer.
  if (mountedCached >= cache.size) return;
  // Deleting the current key while iterating a Map is safe: no copy needed.
  for (const candidate of cache.keys()) {
    if (cache.size <= CACHE_LIMIT) break;
    if ((mounts.get(candidate) ?? 0) === 0) cache.delete(candidate);
  }
};

const mount = (key: string): (() => void) => {
  const count = mounts.get(key) ?? 0;
  if (count === 0 && cache.has(key)) mountedCached += 1;
  mounts.set(key, count + 1);
  return () => {
    const left = (mounts.get(key) ?? 1) - 1;
    if (left > 0) {
      mounts.set(key, left);
      return;
    }
    mounts.delete(key);
    if (cache.has(key)) mountedCached -= 1;
  };
};

/** Diagnostics, counts only. */
export const grantsDiagnostics = (): {
  cached: number;
  mounted: number;
  inFlight: number;
  listeners: number;
} => {
  let count = 0;
  for (const set of listeners.values()) count += set.size;
  return { cached: cache.size, mounted: mounts.size, inFlight: inFlight.size, listeners: count };
};

/** The same src with a fresh `r=`: React only reloads an element whose src changed. */
const withRetry = (src: string): string => {
  const url = new URL(src);
  retryCounter += 1;
  url.searchParams.set(RETRY_PARAM, String(retryCounter));
  return url.toString();
};

// A respawned server has no caps. Keep the last ready src on screen (no layout jump) but
// mark it stale so it is granted again; anything else is forgotten.
onConnected(() =>
  Effect.sync(() => {
    inFlight.clear();
    epoch += 1;
    for (const [key, entry] of [...cache]) {
      if (entry.state.state === "ready") {
        const marked = { ...entry, stale: true, retried: false };
        stamp(marked);
        cache.set(key, marked);
      }
      else {
        cache.delete(key);
        if (mounts.has(key)) mountedCached -= 1;
      }
    }
    changedAll();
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

/**
 * Only a URL on the server's own origin with path `/files` is ever handed to the DOM. In a paired
 * host's window the host's cap URL resolves against `/remote/<hostId>` (this Mac's proxy, which signs
 * it toward the host): `/remote/<hostId>/files?cap=…`.
 */
const grantSrc = (grant: MediaGrant): string | null => {
  const origin = httpOrigin();
  if (origin === null) return null;
  const base = remoteBase();
  try {
    const own = new URL(grant.url, origin);
    if (own.origin !== origin || own.pathname !== FILES_PATH) return null;
    const url = new URL(`${base}${own.pathname}${own.search}`, origin);
    // A host's window: this Mac's proxy wants the window's own (host-scoped) token; it never reaches the host.
    const token = window.aftermath?.token;
    if (base !== "" && token !== undefined) url.searchParams.set(TOKEN_QUERY_PARAM, token);
    return url.origin === origin && url.pathname === `${base}${FILES_PATH}` ? url.toString() : null;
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
      const granted = grantSrc(r.value);
      const src = granted !== null && retried ? withRetry(granted) : granted;
      put(
        key,
        src === null
          ? { state: { state: "unavailable", reason: "bad-grant" }, stale: false, retried }
          : { state: { state: "ready", src, grant: r.value }, stale: false, retried },
      );
      changed(key);
    } else if (reasonOf(r.error) !== DISCONNECTED_TAG) {
      put(key, {
        state: { state: "unavailable", reason: reasonOf(r.error) },
        stale: false,
        retried,
      });
      changed(key);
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
  changed(key);
};

/** `null` means do not resolve yet. Re-requests after a (re)connect made the cache stale. */
export const useMediaGrant = (source: MediaSource | null): GrantState => {
  const key = source === null ? null : JSON.stringify(source);
  const subscribeKey = useCallback(
    (cb: () => void) => (key === null ? () => undefined : subscribe(key, cb)),
    [key],
  );
  const seen = useSyncExternalStore(subscribeKey, () => (key === null ? "" : snapshotOf(key)));
  useEffect(() => (key === null ? undefined : mount(key)), [key]);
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
