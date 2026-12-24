import { useSyncExternalStore } from "react";
import { getThreadView } from "@/data/use-thread";

/*
 * The message being edited in each thread. Kept outside the turn, so a virtualised turn that
 * scrolls away and back still has the owner's draft; the turns after it are dimmed meanwhile.
 */

export interface MessageEdit {
  readonly turnId: string;
  readonly text: string;
  readonly undo: boolean;
}

const edits = new Map<string, MessageEdit>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of [...listeners]) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const startEdit = (threadId: string, turnId: string, text: string): void => {
  edits.set(threadId, { turnId, text, undo: true });
  emit();
};
export const changeEdit = (threadId: string, change: Partial<Omit<MessageEdit, "turnId">>): void => {
  const edit = edits.get(threadId);
  if (edit === undefined) return;
  edits.set(threadId, { ...edit, ...change });
  emit();
};
export const endEdit = (threadId: string): void => {
  if (edits.delete(threadId)) emit();
};

/** The turn's own edit, or null: only the edited turn re-renders as the owner types. */
export const useEdit = (threadId: string, turnId: string): MessageEdit | null =>
  useSyncExternalStore(subscribe, () => {
    const edit = edits.get(threadId);
    return edit?.turnId === turnId ? edit : null;
  });

/** Whether the turn comes after the message being edited: sending it takes this turn back. */
export const useAfterEdit = (threadId: string, turnId: string): boolean =>
  useSyncExternalStore(subscribe, () => {
    const edit = edits.get(threadId);
    if (edit === undefined || edit.turnId === turnId) return false;
    const { turns } = getThreadView(threadId);
    return turns.findIndex((t) => t.turnId === turnId) > turns.findIndex((t) => t.turnId === edit.turnId);
  });
