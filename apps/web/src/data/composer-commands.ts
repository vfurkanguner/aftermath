import type { AgentId, CommandSource, ComposerCommand } from "@aftermath/contracts";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { call } from "./connection";

const EMPTY_LIST: ReadonlyArray<ComposerCommand> = [];
const EMPTY_NAMES: ReadonlyMap<string, CommandSource> = new Map();

interface CachedCatalog {
  readonly list: ReadonlyArray<ComposerCommand>;
  /** Each command's name, and where it comes from. */
  readonly names: ReadonlyMap<string, CommandSource>;
}

/** By `scopeKey`: a thread's id, or a draft's choices. */
const cache = new Map<string, CachedCatalog>();
const listeners = new Set<() => void>();

const sameNames = (a: ReadonlyMap<string, CommandSource>, b: ReadonlyArray<ComposerCommand>): boolean =>
  a.size === b.length && b.every((c) => a.get(c.name) === c.source);

const setCached = (key: string, list: ReadonlyArray<ComposerCommand>): void => {
  const prev = cache.get(key);
  const names = prev !== undefined && sameNames(prev.names, list) ? prev.names : new Map(list.map((c) => [c.name, c.source]));
  cache.set(key, { list, names });
  for (const fn of listeners) fn();
};

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** Whose "/" menu: a thread's, or that of a chat not started yet (its picked project, agent and account). */
export type CommandScope =
  | { readonly threadId: string }
  | { readonly projectId: string | null; readonly agent: AgentId; readonly accountId: string | null };

const scopeKey = (s: CommandScope): string =>
  "threadId" in s ? s.threadId : `draft:${s.agent}:${s.accountId ?? ""}:${s.projectId ?? ""}`;

const fetchCommands = (s: CommandScope) =>
  call((c) =>
    "threadId" in s
      ? c.ListComposerCommands({ threadId: s.threadId })
      : c.ListDraftCommands({ projectId: s.projectId, agent: s.agent, ...(s.accountId === null ? {} : { accountId: s.accountId }) }),
  );

/**
 * AFT-587: a chat's "/" menu catalog (`ListComposerCommands`, a draft's `ListDraftCommands`), read
 * each time the menu opens: the agent's session may have announced new commands since (a turn ran,
 * a skill was added). The last list read shows meanwhile.
 */
export const useComposerCommands = (scope: CommandScope, open: boolean): ReadonlyArray<ComposerCommand> => {
  const key = scopeKey(scope);
  const list = useSyncExternalStore(
    subscribe,
    () => cache.get(key)?.list ?? EMPTY_LIST,
    () => EMPTY_LIST,
  );
  const latest = useRef(scope);
  latest.current = scope;
  useEffect(() => {
    if (!open) return;
    void fetchCommands(latest.current).then((r) => {
      if (r.ok) setCached(key, r.value.commands);
    });
  }, [open, key]);
  return list;
};

/**
 * AFT-620: the known command names for a thread (from the composer menu's cache or fetched once
 * when a visible user message starts with `/word`), so sent messages render a command chip only
 * for real commands and leave plain text like `/tmp is full` alone.
 */
export const useThreadCommandNames = (threadId: string, needed: boolean): ReadonlyMap<string, CommandSource> => {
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
