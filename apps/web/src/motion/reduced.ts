import { useSyncExternalStore } from "react";

/*
 * The owner's "Reduce motion" setting (macOS → `prefers-reduced-motion: reduce`). One shared
 * `MediaQueryList` and one `change` listener for the whole app, attached while anything
 * subscribes and removed when the last subscriber leaves.
 */

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

let query: MediaQueryList | null = null;
const listeners = new Set<() => void>();

const mediaQuery = (): MediaQueryList => {
  query ??= window.matchMedia(REDUCED_MOTION_QUERY);
  return query;
};

const notify = (): void => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) mediaQuery().addEventListener("change", notify);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) mediaQuery().removeEventListener("change", notify);
  };
};

/** True unless the owner asked for reduced motion. Read at call time. */
export const motionAllowed = (): boolean => !mediaQuery().matches;

/** Calls `listener` whenever the setting changes; returns the unsubscribe. For non-React owners (xterm). */
export const onMotionAllowedChange = (listener: () => void): (() => void) => subscribe(listener);

/** `motionAllowed()` as React state; re-renders when the setting changes. */
export const useMotionAllowed = (): boolean => useSyncExternalStore(subscribe, motionAllowed);
