import type { Thread } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { call } from "@/data/connection";
import type { Night } from "./night";

/*
 * The night: which threads went to the cloud together, and whether this Mac was closed since. Kept
 * on this Mac, since the threads are this Mac's; how far each is comes from the moves themselves.
 */

type NightWindow = "closed" | "choose" | "progress";
interface NightState {
  readonly night: Night | null;
  readonly window: NightWindow;
  /** Moves refused before they began, by thread. */
  readonly refused: Readonly<Record<string, string>>;
  /** When a thread that stayed was sent again (its earlier move no longer counts), by thread. */
  readonly again: Readonly<Record<string, number>>;
  /** The card is put away until then (epoch ms). */
  readonly quietUntil: number;
}

const KEY = "aftermath.night";
const QUIET_KEY = "aftermath.night.quiet";
const SEEN_AT_KEY = "aftermath.night.open-at";
/** "Not now" on the card holds for this long. */
const QUIET_MS = 7 * 24 * 60 * 60_000;
/** A night is told about for this long after it began. */
const KEEP_MS = 3 * 24 * 60 * 60_000;
const TICK_MS = 30_000;
/** This Mac was closed (or asleep, or the app was): nothing ticked for this long. */
const CLOSED_MS = 5 * 60_000;

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Known in this window only then.
  }
};

const stored = (): Night | null => {
  try {
    const v = JSON.parse(read(KEY) ?? "null") as Partial<Night> | null;
    return v !== null && typeof v.at === "number" && typeof v.hostId === "string" && Array.isArray(v.threads) && Array.isArray(v.seen) && Date.now() - v.at < KEEP_MS ? (v as Night) : null;
  } catch {
    return null;
  }
};

let state: NightState = { night: stored(), window: "closed", refused: {}, again: {}, quietUntil: Number(read(QUIET_KEY) ?? 0) || 0 };
const listeners = new Set<() => void>();
const set = (next: Partial<NightState>): void => {
  state = { ...state, ...next };
  if ("night" in next) write(KEY, state.night === null ? null : JSON.stringify(state.night));
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useNight = (): NightState => useSyncExternalStore(subscribe, () => state, () => state);
export const openNightChoice = (): void => set({ window: "choose" });
export const openNightProgress = (): void => set({ window: "progress" });
export const closeNightWindow = (): void => set({ window: "closed" });
export const quietNightCard = (): void => {
  const until = Date.now() + QUIET_MS;
  write(QUIET_KEY, String(until));
  set({ quietUntil: until });
};
export const markMorningSeen = (threadId: string): void => {
  if (state.night !== null && !state.night.seen.includes(threadId)) set({ night: { ...state.night, seen: [...state.night.seen, threadId] } });
};

const move = (threadId: string, hostId: string, home: boolean): void =>
  void call((c) => c.MoveThreadTo({ threadId, hostId, running: true, home })).then((r) => {
    if (r.ok) return;
    const e = r.error as { _tag?: unknown; reason?: unknown } | undefined;
    set({ refused: { ...state.refused, [threadId]: typeof e?.reason === "string" ? e.reason : "failed" } });
  });

export const startNight = (of: { readonly threads: ReadonlyArray<Thread>; readonly hostId: string; readonly home: boolean; readonly hoursLeft: number | null }): void => {
  const threads = of.threads.map(({ id, projectId, title, agent }) => ({ threadId: id, projectId, title, agent }));
  set({ night: { at: Date.now(), hostId: of.hostId, home: of.home, hoursLeft: of.hoursLeft, threads, closed: false, seen: [] }, refused: {}, again: {}, window: "progress" });
  for (const t of threads) move(t.threadId, of.hostId, of.home);
};

/** A thread that stayed is sent again. */
export const sendAgain = (threadId: string): void => {
  const { night } = state;
  if (night === null) return;
  const { [threadId]: _gone, ...refused } = state.refused;
  set({ refused, again: { ...state.again, [threadId]: Date.now() } });
  move(threadId, night.hostId, night.home);
};

/** Notices that this Mac was closed: called once by the app, for as long as it runs. */
export const watchMacClosed = (): (() => void) => {
  const tick = () => {
    const last = Number(read(SEEN_AT_KEY) ?? 0) || 0;
    const now = Date.now();
    write(SEEN_AT_KEY, String(now));
    if (state.night !== null && !state.night.closed && last > 0 && now - last > CLOSED_MS) set({ night: { ...state.night, closed: true } });
  };
  tick();
  const timer = setInterval(tick, TICK_MS);
  return () => clearInterval(timer);
};
