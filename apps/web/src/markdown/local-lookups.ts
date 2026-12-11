import { CHAT_PATHS_MAX, type ChatPathInfo, type PathScope } from "@aftermath/contracts";
import { createContext, useEffect, useSyncExternalStore } from "react";
import { call } from "@/data/connection";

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

let version = 0;
const listeners = new Set<() => void>();
const bump = (): void => {
  version += 1;
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const getVersion = (): number => version;

const fresh = <V>(e: Entry<V> | undefined): e is Entry<V> => e !== undefined && Date.now() - e.at < KEEP_MS;

/** A batcher: keys queued per group, flushed together, at most `CHAT_PATHS_MAX` per call. */
const batcher = <V>(ask: (group: string, keys: string[]) => Promise<Map<string, V> | null>) => {
  const cache = new Map<string, Entry<V>>();
  const inFlight = new Set<string>();
  const queued = new Map<string, Set<string>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const id = (group: string, key: string) => `${group}\u0000${key}`;
  const flush = (): void => {
    timer = null;
    const groups = [...queued];
    queued.clear();
    for (const [group, keys] of groups) {
      const all = [...keys];
      for (let i = 0; i < all.length; i += CHAT_PATHS_MAX) {
        const chunk = all.slice(i, i + CHAT_PATHS_MAX);
        void ask(group, chunk).then((answers) => {
          const at = Date.now();
          for (const key of chunk) {
            inFlight.delete(id(group, key));
            // Not answered (disconnected, refused): nothing kept, asked again on the next render.
            if (answers !== null && answers.has(key)) cache.set(id(group, key), { value: answers.get(key)!, at });
          }
          bump();
        });
      }
    }
  };
  return {
    /** The last answer, even one kept too long (`want` asks again meanwhile). */
    get: (group: string, key: string): V | undefined => cache.get(id(group, key))?.value,
    /** Queues `keys` not known (or kept too long) and not already asked. */
    want: (group: string, keys: readonly string[]): void => {
      for (const key of keys) {
        const k = id(group, key);
        if (fresh(cache.get(k)) || inFlight.has(k)) continue;
        inFlight.add(k);
        const set = queued.get(group) ?? new Set<string>();
        set.add(key);
        queued.set(group, set);
      }
      if (queued.size > 0 && timer === null) timer = setTimeout(flush, BATCH_MS);
    },
    /** TEST ONLY. */
    reset: (): void => {
      cache.clear();
      inFlight.clear();
      queued.clear();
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

/** What the server says is at `path` in `scope`; undefined until it answers (or when not asked). */
export const useChatPath = (scope: PathScope | null, path: string | null): ChatPathInfo | undefined => {
  useSyncExternalStore(subscribe, getVersion);
  const group = scope === null ? null : scopeKey(scope);
  useEffect(() => {
    if (group !== null && path !== null) paths.want(group, [path]);
  });
  return group === null || path === null ? undefined : paths.get(group, path);
};

/**
 * Whether every one of `names` is an executable on the owner's PATH: undefined until known (or
 * when `names` is null).
 */
export const useCommandsKnown = (names: readonly string[] | null): boolean | undefined => {
  useSyncExternalStore(subscribe, getVersion);
  useEffect(() => {
    if (names !== null) commands.want("", names);
  });
  if (names === null) return undefined;
  let all = true;
  for (const name of names) {
    const known = commands.get("", name);
    if (known === undefined) return undefined;
    all &&= known;
  }
  return all;
};

/** Opens or reveals a chat path (checked again on the server). */
export const openChatPath = (scope: PathScope, path: string, how: "open" | "reveal") =>
  call((c) => c.EditorOpenPath({ ...scope, path, how }));

/** TEST ONLY: forget every answer. */
export const resetLocalLookups = (): void => {
  paths.reset();
  commands.reset();
  bump();
};
