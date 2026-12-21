import type { ComposerCommand } from "@aftermath/contracts";
import { useEffect, useState, useSyncExternalStore } from "react";
import { call } from "./connection";

const EMPTY_LIST: ReadonlyArray<ComposerCommand> = [];
const EMPTY_NAMES: ReadonlySet<string> = new Set();

interface CachedCatalog {
  readonly list: ReadonlyArray<ComposerCommand>;
  readonly names: ReadonlySet<string>;
}

const cache = new Map<string, CachedCatalog>();
const listeners = new Set<() => void>();

const sameNames = (a: ReadonlySet<string>, b: ReadonlyArray<ComposerCommand>): boolean =>
  a.size === b.length && b.every((c) => a.has(c.name));

const setCached = (threadId: string, list: ReadonlyArray<ComposerCommand>): void => {
  const prev = cache.get(threadId);
  const names = prev !== undefined && sameNames(prev.names, list) ? prev.names : new Set(list.map((c) => c.name));
  cache.set(threadId, { list, names });
  for (const fn of listeners) fn();
};

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/**
 * AFT-587: a chat's "/" menu catalog (`ListComposerCommands`), read when the menu opens: the
 * agent's session may have announced new commands since (a turn ran, a skill was added).
 */
export const useComposerCommands = (threadId: string | null, open: boolean): ReadonlyArray<ComposerCommand> => {
  const [commands, setCommands] = useState<{ readonly threadId: string | null; readonly list: ReadonlyArray<ComposerCommand> }>({
    threadId: null,
    list: EMPTY_LIST,
  });
  useEffect(() => {
    if (!open || threadId === null) return;
    let live = true;
    void call((c) => c.ListComposerCommands({ threadId })).then((r) => {
      if (!r.ok) return;
      setCached(threadId, r.value.commands);
      if (live) setCommands({ threadId, list: r.value.commands });
    });
    return () => {
      live = false;
    };
  }, [open, threadId]);
  return commands.threadId === threadId ? commands.list : (threadId === null ? EMPTY_LIST : (cache.get(threadId)?.list ?? EMPTY_LIST));
};

/**
 * AFT-620: the known command names for a thread (from the composer menu's cache or fetched once
 * when a visible user message starts with `/word`), so sent messages render a command chip only
 * for real commands and leave plain text like `/tmp is full` alone.
 */
export const useThreadCommandNames = (threadId: string, needed: boolean): ReadonlySet<string> => {
  const names = useSyncExternalStore(
    subscribe,
    () => cache.get(threadId)?.names ?? EMPTY_NAMES,
    () => EMPTY_NAMES,
  );
  useEffect(() => {
    if (!needed || cache.has(threadId)) return;
    let live = true;
    void call((c) => c.ListComposerCommands({ threadId })).then((r) => {
      if (live && r.ok) setCached(threadId, r.value.commands);
    });
    return () => {
      live = false;
    };
  }, [threadId, needed]);
  return names;
};
