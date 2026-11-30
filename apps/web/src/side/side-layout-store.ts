import { useSyncExternalStore } from "react";
import { SIDEBAR_ID } from "./ids";

/*
 * The side panels' layout: the left sidebar open or closed, the right column open or closed, its
 * width, and whether it is maximised. The first three persist in `localStorage` (a per-profile
 * store: the desktop points its profile at the data dir); maximised never does. Every storage
 * access is guarded: a blocked or full store leaves the defaults (left open, right closed, 420).
 */

export interface SideLayout {
  readonly leftOpen: boolean;
  readonly rightOpen: boolean;
  readonly rightWidth: number;
  readonly rightMaximised: boolean;
}

export const KEY_LEFT_OPEN = "aftermath.side.leftOpen";
export const KEY_RIGHT_OPEN = "aftermath.side.rightOpen";
export const KEY_RIGHT_WIDTH = "aftermath.side.rightWidth";

export const RIGHT_WIDTH_DEFAULT_PX = 420;
export const RIGHT_WIDTH_MIN_PX = 320;
/** The column is at most this share of the window's width. */
export const RIGHT_WIDTH_MAX_SHARE = 0.5;
/** The dock keeps at least this much; with less the column overlays it. */
export const DOCK_MIN_PX = 400;

const STORED_TRUE = "1";
const STORED_FALSE = "0";

/** The widest the column may be in the current window (never below the minimum). */
export const rightWidthMax = (): number =>
  Math.max(RIGHT_WIDTH_MIN_PX, Math.floor(window.innerWidth * RIGHT_WIDTH_MAX_SHARE));

/** `px` kept inside [min, 50% of the window]; a non-finite value is the default. */
export const clampRightWidth = (px: number): number =>
  Number.isFinite(px)
    ? Math.round(Math.min(rightWidthMax(), Math.max(RIGHT_WIDTH_MIN_PX, px)))
    : RIGHT_WIDTH_DEFAULT_PX;

const readStored = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeStored = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A blocked or full store: the layout still works for this session.
  }
};

const readFlag = (key: string, fallback: boolean): boolean => {
  const raw = readStored(key);
  if (raw === STORED_TRUE) return true;
  if (raw === STORED_FALSE) return false;
  return fallback;
};

/**
 * The stored width at load: a missing, empty or non-numeric value is the default; anything else is
 * kept above the minimum. The upper bound is NOT applied here: the window may be smaller right now
 * (restored bounds, a pre-resize moment) than when the width was chosen, so the column clamps what
 * it shows against the window at render time and the stored value survives.
 */
const readWidth = (): number => {
  const raw = readStored(KEY_RIGHT_WIDTH);
  if (raw === null || raw.trim() === "") return RIGHT_WIDTH_DEFAULT_PX;
  const px = Number(raw);
  return Number.isFinite(px)
    ? Math.max(RIGHT_WIDTH_MIN_PX, Math.round(px))
    : RIGHT_WIDTH_DEFAULT_PX;
};

let snapshot: SideLayout = {
  leftOpen: readFlag(KEY_LEFT_OPEN, true),
  rightOpen: readFlag(KEY_RIGHT_OPEN, false),
  rightWidth: readWidth(),
  rightMaximised: false,
};
const listeners = new Set<() => void>();

const set = (next: SideLayout): void => {
  snapshot = next;
  for (const l of listeners) l();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const getSideLayout = (): SideLayout => snapshot;
export const useSideLayout = (): SideLayout => useSyncExternalStore(subscribe, getSideLayout);

/** The sidebar's toggle: where focus goes when the sidebar collapses around it. */
const SIDEBAR_TOGGLE_SELECTOR = '[data-testid="toggle-sidebar"]';

export const toggleLeft = (): void => {
  const leftOpen = !snapshot.leftOpen;
  // Collapsing makes the sidebar inert: focus inside it would drop to the body, and the next ⌘T /
  // ⌘W would go wherever the dock decides (final review M2). The toggle takes it instead.
  if (!leftOpen && document.getElementById(SIDEBAR_ID)?.contains(document.activeElement) === true) {
    document.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR)?.focus();
  }
  writeStored(KEY_LEFT_OPEN, leftOpen ? STORED_TRUE : STORED_FALSE);
  set({ ...snapshot, leftOpen });
};

export const toggleRight = (): void => {
  const rightOpen = !snapshot.rightOpen;
  writeStored(KEY_RIGHT_OPEN, rightOpen ? STORED_TRUE : STORED_FALSE);
  // A closed column is never maximised: reopening starts at its width.
  set({ ...snapshot, rightOpen, rightMaximised: rightOpen ? snapshot.rightMaximised : false });
};

export const setRightWidth = (px: number): void => {
  const rightWidth = clampRightWidth(px);
  if (rightWidth === snapshot.rightWidth) return;
  writeStored(KEY_RIGHT_WIDTH, String(rightWidth));
  set({ ...snapshot, rightWidth });
};

export const toggleRightMaximised = (): void => {
  if (!snapshot.rightOpen) return;
  set({ ...snapshot, rightMaximised: !snapshot.rightMaximised });
};

/*
 * Focus follows a KEY or Spotlight toggle (not a click): opening moves it into the column, closing
 * hands it back to the active chat's composer. The request is read by `SidePanel` once the new
 * state has rendered.
 */
export type SideFocusRequest = "into-panel" | "to-composer";
let focusRequest: SideFocusRequest | null = null;

export const takeSideFocusRequest = (): SideFocusRequest | null => {
  const request = focusRequest;
  focusRequest = null;
  return request;
};

/** ⌘⌥J and the Spotlight command: toggle the column and ask for the matching focus move. */
export const toggleRightWithFocus = (): void => {
  const opening = !snapshot.rightOpen;
  focusRequest = opening ? "into-panel" : "to-composer";
  toggleRight();
};

/*
 * The overlaid column's inset of the dock (final review M3): while the column overlays, the dock
 * is laid out beside it, so nothing of the dock (a chat's scrollbar, its composer's send) is
 * under the column. Written as a CSS variable on the root, at most once a frame, never through
 * React state: a drag in overlay mode must not re-render the app (re-review minor 3). The main
 * area reads it as `var(--side-dock-inset)`; 0 when not overlaying.
 */
export const DOCK_INSET_VAR = "--side-dock-inset";
let dockInset = 0;
let insetFrame: number | null = null;

export const setDockInset = (px: number): void => {
  if (px === dockInset) return;
  dockInset = px;
  if (insetFrame !== null) return;
  insetFrame = requestAnimationFrame(() => {
    insetFrame = null;
    document.documentElement.style.setProperty(DOCK_INSET_VAR, `${dockInset}px`);
  });
};
