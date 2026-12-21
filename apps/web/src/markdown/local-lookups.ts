import { CHAT_PATHS_MAX, type ChatPathInfo, type PathScope } from "@aftermath/contracts";
import { createContext, useCallback, useEffect, useSyncExternalStore } from "react";
import { Effect } from "effect";
import { call, onConnected } from "@/data/connection";

/*
 * What the server says about chat paths (`EditorInspectPaths`) and command words
 * (`EditorKnownCommands`), asked in batches (every inline code of a message in one call) and kept
 * for a while. Only a hint for what to draw: every click is checked again on the server.
 */

/**
 * Where a message's paths are read from (a chat's thread, or a card's project): not provided
 * (reasoning, notes), inline code is never looked up.
 */
export const PathScopeContext = createContext<PathScope | null>(null);

/** How long an answer is kept: a path may appear (or go) after the message was read. */
const KEEP_MS = 30_000;
/** Requests made within this window share one call. */
const BATCH_MS = 16;

interface Entry<V> {
  value: V;
  at: number;
}

const fresh = <V>(e: Entry<V> | undefined): e is Entry<V> => e !== undefined && Date.now() - e.at < KEEP_MS;

/** After a failed call (disconnected, refused), its keys wait this long before they are asked again; doubled per failure. */
export const RETRY_FIRST_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

/**
 * A batcher: keys queued per group, flushed together, at most `CHAT_PATHS_MAX` per call. A key
 * whose call failed is not asked again before its backoff ends (`RETRY_FIRST_MS`, doubling up to
 * `RETRY_MAX_MS`): a disconnected client or a lasting refusal (a grantee's session, a deleted
 * thread) must not turn every re-render into a new request.
 */
const NOOP_UNSUB = (): void => {};

export const batcher = <V>(
  ask: (group: string, keys: string[]) => Promise<Map<string, V> | null>,
  onAnswer?: () => void,
) => {
  const cache = new Map<string, Entry<V>>();
  const inFlight = new Set<string>();
  const failed = new Map<string, { readonly group: string; readonly key: string; until: number; wait: number }>();
  const queued = new Map<string, Set<string>>();
  const keyListeners = new Map<string, Set<() => void>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const id = (group: string, key: string) => `${group}\u0000${key}`;
  const notifyKey = (k: string): void => {
    const set = keyListeners.get(k);
    if (set === undefined) return;
    for (const l of Array.from(set)) l();
  };
  const notifyAllKeys = (): void => {
    for (const set of Array.from(keyListeners.values())) for (const l of Array.from(set)) l();
  };
  const flush = (): void => {
    timer = null;
    const groups = [...queued];
    queued.clear();
    for (const [group, keys] of groups) {
      const all = [...keys];
      for (let i = 0; i < all.length; i += CHAT_PATHS_MAX) {
        const chunk = all.slice(i, i + CHAT_PATHS_MAX);
        void ask(group, chunk)
          .catch(() => null)
          .then((answers) => {
            const at = Date.now();
            const updated: string[] = [];
            for (const key of chunk) {
              const k = id(group, key);
              inFlight.delete(k);
              if (answers !== null && answers.has(key)) {
                cache.set(k, { value: answers.get(key)!, at });
                failed.delete(k);
                updated.push(k);
              } else {
                // Not answered: nothing kept, and not asked again before the backoff ends.
                const wait = Math.min(RETRY_MAX_MS, (failed.get(k)?.wait ?? RETRY_FIRST_MS / 2) * 2);
                failed.set(k, { group, key, until: at + wait, wait });
              }
            }
            // Notify only the keys whose answer arrived (no app-wide broadcast storm).
            if (updated.length > 0) {
              for (const k of updated) notifyKey(k);
              onAnswer?.();
            }
          });
      }
    }
  };
  const want = (group: string, keys: readonly string[]): void => {
    for (const key of keys) {
      const k = id(group, key);
      if (fresh(cache.get(k)) || inFlight.has(k)) continue;
      const backoff = failed.get(k);
      if (backoff !== undefined && Date.now() < backoff.until) continue;
      inFlight.add(k);
      const set = queued.get(group) ?? new Set<string>();
      set.add(key);
      queued.set(group, set);
    }
    if (queued.size > 0 && timer === null) timer = setTimeout(flush, BATCH_MS);
  };
  return {
    /** The last answer, even one kept too long (`want` asks again meanwhile). */
    get: (group: string, key: string): V | undefined => cache.get(id(group, key))?.value,
    /** Subscribes to updates for one `(group, key)` only. */
    subscribeKey: (group: string, key: string, cb: () => void): (() => void) => {
      const k = id(group, key);
      let set = keyListeners.get(k);
      if (set === undefined) {
        set = new Set();
        keyListeners.set(k, set);
      }
      set.add(cb);
      return () => {
        const cur = keyListeners.get(k);
        if (cur === undefined) return;
        cur.delete(cb);
        if (cur.size === 0) keyListeners.delete(k);
      };
    },
    /** Queues `keys` not known (or kept too long) and not already asked. */
    want,
    /** Forgets every backoff (the connection came back) and directly re-queues any subscribed keys. */
    clearFailures: (): void => {
      if (failed.size === 0) return;
      const retry = [...failed.entries()];
      failed.clear();
      for (const [k, entry] of retry) {
        if (keyListeners.has(k)) want(entry.group, [entry.key]);
      }
    },
    /** TEST ONLY. */
    reset: (): void => {
      cache.clear();
      inFlight.clear();
      queued.clear();
      failed.clear();
      notifyAllKeys();
    },
  };
};

const scopeKey = (scope: PathScope): string => JSON.stringify([scope.projectId, scope.threadId]);

const paths = batcher<ChatPathInfo>(async (group, keys) => {
  const [projectId, threadId] = JSON.parse(group) as [string | null, string | null];
  const r = await call((c) => c.EditorInspectPaths({ projectId, threadId, paths: keys }));
  return r.ok ? new Map(r.value.map((info) => [info.path, info])) : null;
});

const commands = batcher<boolean>(async (_group, keys) => {
  const r = await call((c) => c.EditorKnownCommands({ names: keys }));
  if (!r.ok) return null;
  const known = new Set(r.value);
  return new Map(keys.map((k) => [k, known.has(k)]));
});

// A (re)connection: what failed while offline is asked again at once.
onConnected(() =>
  Effect.sync(() => {
    paths.clearFailures();
    commands.clearFailures();
  }),
);

/** What the server says is at `path` in `scope`; undefined until it answers (or when not asked). */
export const useChatPath = (scope: PathScope | null, path: string | null): ChatPathInfo | undefined => {
  const group = scope === null ? null : scopeKey(scope);
  const sub = useCallback(
    (cb: () => void) => (group === null || path === null ? NOOP_UNSUB : paths.subscribeKey(group, path, cb)),
    [group, path],
  );
  const info = useSyncExternalStore(sub, () => (group === null || path === null ? undefined : paths.get(group, path)));
  useEffect(() => {
    if (group !== null && path !== null) paths.want(group, [path]);
  }, [group, path, info]);
  return info;
};

/**
 * Whether every one of `names` is an executable on the owner's PATH: undefined until known (or
 * when `names` is null).
 */
export const useCommandsKnown = (names: readonly string[] | null): boolean | undefined => {
  const namesKey = names === null ? null : names.join("\u0000");
  const sub = useCallback(
    (cb: () => void) => {
      if (namesKey === null || namesKey === "") return NOOP_UNSUB;
      const unsubs = namesKey.split("\u0000").map((name) => commands.subscribeKey("", name, cb));
      return () => {
        for (const u of unsubs) u();
      };
    },
    [namesKey],
  );
  const result = useSyncExternalStore(sub, () => {
    if (namesKey === null) return undefined;
    if (namesKey === "") return true;
    let all = true;
    for (const name of namesKey.split("\u0000")) {
      const known = commands.get("", name);
      if (known === undefined) return undefined;
      all &&= known;
    }
    return all;
  });
  useEffect(() => {
    if (namesKey !== null && namesKey !== "") commands.want("", namesKey.split("\u0000"));
  }, [namesKey, result]);
  return result;
};

/** Opens or reveals a chat path (checked again on the server). */
export const openChatPath = (scope: PathScope, path: string, how: "open" | "reveal") =>
  call((c) => c.EditorOpenPath({ ...scope, path, how }));

/** TEST ONLY: forget every answer. */
export const resetLocalLookups = (): void => {
  paths.reset();
  commands.reset();
};
