import type { OnboardingPrefs } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { call } from "@/data/connection";

/*
 * The window's side of onboarding: whether it is paused (the owner stepped out to log an agent
 * account in, in a terminal behind it) and the progress this window last wrote, shown until the
 * settings snapshot catches up. The progress itself lives in the server's settings (`onboarding`).
 */

interface State {
  readonly paused: boolean;
  /** The progress just written, until the settings snapshot says the same. */
  readonly written: OnboardingPrefs | null;
  /** The one-time offer is up in this window (already stored `done`, so it is never offered again). */
  readonly offering: boolean;
  /** Setup was just finished in this window: its summary shows until closed (never after a relaunch). */
  readonly summary: boolean;
  /** Setup's own panel covers the window. */
  readonly framed: boolean;
}

let state: State = { paused: false, written: null, offering: false, summary: false, framed: false };
const listeners = new Set<() => void>();
const set = (next: Partial<State>): void => {
  state = { ...state, ...next };
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useOnboardingLocal = (): State => useSyncExternalStore(subscribe, () => state);

/** Steps aside (the steps close, a small card offers to resume); the stored progress stays `open`. */
export const pauseOnboarding = (): void => set({ paused: true });
export const resumeOnboarding = (): void => set({ paused: false });

/** The offer shows (`true`) or is answered (`false`). */
export const setOffering = (offering: boolean): void => set({ offering });

/** The summary after the last step shows (Finish), or closes. */
export const showSummary = (): void => set({ summary: true });
export const closeSummary = (): void => set({ summary: false });

/** Setup's panel is up until the returned call. */
export const holdFrame = (): (() => void) => {
  set({ framed: true });
  return () => set({ framed: false });
};

/** The snapshot caught up with (or overtook) the last write. */
export const forgetWritten = (): void => set({ written: null });

/** Stores `prefs`; resolves to whether the server took it (a failure puts the stored one back). */
export const saveOnboarding = async (prefs: OnboardingPrefs): Promise<boolean> => {
  // Progress leaving `done` (Settings → Run setup again with the offer up) answers the offer: it
  // must not come back once that setup is finished or skipped.
  set(prefs.status === "done" ? { written: prefs, paused: false } : { written: prefs, paused: false, offering: false });
  const r = await call((c) => c.UpdateSettings({ onboarding: prefs }));
  if (!r.ok) set({ written: null });
  return r.ok;
};
