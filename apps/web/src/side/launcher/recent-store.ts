import { useSyncExternalStore } from "react";
import type { SideKindId } from "../side-kinds";

/*
 * The "Open" page's "Recently opened" list: what the owner opened from it, per chat, newest first,
 * in renderer memory (like the chat's tab sets). A row reopens what it names: a tool, a file of the
 * chat's checkout or a URL. The same thing opened again moves to the top instead of repeating.
 */

export type ToolKind = Exclude<SideKindId, "new" | "thread">;

/** Every tool, in the registry's order (`SIDE_KINDS`), kept here so this module loads no view. */
export const TOOL_KIND_IDS: readonly ToolKind[] = ["terminal", "device", "tasks", "browser", "editor", "changes", "notes", "metrics", "artifacts"];

export type RecentTarget =
  | { readonly type: "tool"; readonly kind: ToolKind }
  | { readonly type: "file"; readonly path: string }
  | { readonly type: "url"; readonly url: string };

export interface RecentEntry {
  readonly target: RecentTarget;
  readonly title: string;
  /** The monospace second line: a path, a file count with +/−, a URL. */
  readonly detail: string;
  readonly at: number;
}

/** Rows the list keeps per chat. */
export const RECENT_MAX = 5;

const EMPTY: readonly RecentEntry[] = [];
const lists = new Map<string, readonly RecentEntry[]>();
const listeners = new Set<() => void>();

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const sameTarget = (a: RecentTarget, b: RecentTarget): boolean =>
  a.type === b.type &&
  (a.type === "tool" ? a.kind === (b as typeof a).kind : a.type === "file" ? a.path === (b as typeof a).path : a.url === (b as typeof a).url);

/** `entry` on top of `list`, an older row for the same target dropped, at most `RECENT_MAX`. */
export const withRecent = (list: readonly RecentEntry[], entry: RecentEntry): readonly RecentEntry[] =>
  [entry, ...list.filter((e) => !sameTarget(e.target, entry.target))].slice(0, RECENT_MAX);

export const recordRecent = (chatKey: string, entry: RecentEntry): void => {
  lists.set(chatKey, withRecent(lists.get(chatKey) ?? EMPTY, entry));
  for (const l of listeners) l();
};

/** A draft became a thread: its list moves along with its tabs. */
export const rekeyRecents = (from: string, to: string): void => {
  const moved = lists.get(from);
  if (moved === undefined || from === to) return;
  lists.delete(from);
  lists.set(to, moved);
  for (const l of listeners) l();
};

export const useRecents = (chatKey: string): readonly RecentEntry[] =>
  useSyncExternalStore(subscribe, () => lists.get(chatKey) ?? EMPTY);
