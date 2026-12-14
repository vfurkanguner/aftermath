import { type ProjectViewers, type Viewer, viewerKey } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { onConnected } from "./connection";

/*
 * Cloud 4b (presence): who is viewing a project's chats, cards and board right now
 * (`WatchViewers`, the host narrows it to the projects the caller may see). One subscription per
 * project, shared by every component that asks and ended when the last one lets go. The UI v2
 * cards (board header, card owner, chat header, card drawer) render it; this module only holds it.
 */

interface Entry {
  value: ProjectViewers | null;
  users: number;
  stop: (() => void) | null;
  readonly listeners: Set<() => void>;
}

const entries = new Map<string, Entry>();

const entryOf = (projectId: string): Entry => {
  let e = entries.get(projectId);
  if (e === undefined) {
    e = { value: null, users: 0, stop: null, listeners: new Set() };
    entries.set(projectId, e);
  }
  return e;
};

const notify = (e: Entry): void => {
  for (const l of e.listeners) l();
};

/** Holds the project's subscription until the returned release is called. */
export const retainViewers = (projectId: string): (() => void) => {
  const e = entryOf(projectId);
  e.users += 1;
  if (e.stop === null) {
    e.stop = onConnected((client) =>
      Stream.runForEach(client.WatchViewers({ projectId }), (value) =>
        Effect.sync(() => {
          e.value = value;
          notify(e);
        }),
      ),
    );
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    e.users -= 1;
    if (e.users > 0) return;
    e.stop?.();
    e.stop = null;
    e.value = null;
    entries.delete(projectId);
    notify(e);
  };
};

/** Diagnostics: projects with a live viewers subscription. */
export const viewersDiagnostics = (): { projects: number } => ({ projects: entries.size });

const NONE: readonly Viewer[] = [];

/** The project's viewers (null until the host has answered). */
export const useProjectViewers = (projectId: string): ProjectViewers | null => {
  useEffect(() => retainViewers(projectId), [projectId]);
  return useSyncExternalStore(
    (listener) => {
      const e = entryOf(projectId);
      e.listeners.add(listener);
      return () => e.listeners.delete(listener);
    },
    () => entries.get(projectId)?.value ?? null,
  );
};

/** Who views a card now: its drawer or its chat (each person once, owner first). */
export const cardViewersOf = (v: ProjectViewers | null, cardId: string, threadId: string | null): readonly Viewer[] => {
  if (v === null) return NONE;
  const byKey = new Map<string, Viewer>();
  const add = (list: readonly Viewer[] | undefined) => {
    for (const x of list ?? []) byKey.set(viewerKey(x), x);
  };
  add(v.cards.find((c) => c.cardId === cardId)?.viewers);
  if (threadId !== null) add(v.threads.find((t) => t.threadId === threadId)?.viewers);
  if (byKey.size === 0) return NONE;
  return [...byKey.values()].sort((a, b) => (a.isOwner === b.isOwner ? 0 : a.isOwner ? -1 : 1));
};

/** Who views a chat now. */
export const threadViewersOf = (v: ProjectViewers | null, threadId: string): readonly Viewer[] =>
  v?.threads.find((t) => t.threadId === threadId)?.viewers ?? NONE;

/**
 * Who views a card now (`cardViewersOf`), re-rendering only when that list changes (a board holds
 * many cards: one card's viewers changing leaves the others alone).
 */
export const useCardViewers = (projectId: string, cardId: string, threadId: string | null): readonly Viewer[] => {
  useEffect(() => retainViewers(projectId), [projectId]);
  const key = useSyncExternalStore(
    (listener) => {
      const e = entryOf(projectId);
      e.listeners.add(listener);
      return () => e.listeners.delete(listener);
    },
    () => {
      const list = cardViewersOf(entries.get(projectId)?.value ?? null, cardId, threadId);
      return list.length === 0 ? "" : JSON.stringify(list);
    },
  );
  return useMemo(() => (key === "" ? NONE : (JSON.parse(key) as Viewer[])), [key]);
};
