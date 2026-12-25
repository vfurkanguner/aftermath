import { useSyncExternalStore } from "react";
import { TOOL_KIND_IDS, type ToolKind } from "./recent-store";

/*
 * Pinned tools (the "Open" page's footer: "Pin a tool to keep it in the tab bar"). A pinned tool
 * keeps a tab in the side tab strip: the column adds it, in the background, when it opens with a
 * chat in front that can open it (`ensurePinnedTabs`). Kept in `localStorage`, per profile.
 */

export const PINNED_STORE_KEY = "aftermath.side.pinnedTools";

const KNOWN = new Set<string>(TOOL_KIND_IDS);

/** The pinned tools a stored value names (unknown or repeated ones dropped). */
export const parsePinned = (raw: string | null): readonly ToolKind[] => {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((v): v is ToolKind => typeof v === "string" && KNOWN.has(v)))];
  } catch {
    return [];
  }
};

const read = (): readonly ToolKind[] => {
  try {
    return parsePinned(window.localStorage.getItem(PINNED_STORE_KEY));
  } catch {
    return [];
  }
};

let pinned: readonly ToolKind[] | null = null;
const listeners = new Set<() => void>();

const current = (): readonly ToolKind[] => (pinned ??= read());

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const pinnedTools = current;

export const usePinnedTools = (): readonly ToolKind[] => useSyncExternalStore(subscribe, current);

export const togglePinned = (kind: ToolKind): void => {
  const cur = current();
  pinned = cur.includes(kind) ? cur.filter((k) => k !== kind) : [...cur, kind];
  try {
    window.localStorage.setItem(PINNED_STORE_KEY, JSON.stringify(pinned));
  } catch {
    // Storage full or off: the pin still holds for this session.
  }
  for (const l of listeners) l();
};
