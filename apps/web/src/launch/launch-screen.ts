import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { LAUNCH_ID, launchScreenHtml } from "./launch-markup";

/*
 * The desktop launch screen's exit (the markup itself is in the first HTML, `launch-markup.ts`).
 * Its mark animates as the loading mark does for as long as the app loads; the moment the app is
 * ready it cross-fades out (≈ 200 ms, a fade only, so Reduce Motion keeps it) and leaves the DOM.
 * Nothing waits on the animation: a ready app is never held back.
 */

/** The cross-fade (styles.css `--motion-launch-fade`, 200 ms) plus slack: the removal's fallback. */
const FADE_FALLBACK_MS = 400;

/** What the launch screen did this run: diagnostics read it (`window.__aftermathLaunchRecord`). */
interface LaunchRecord {
  /** The launch screen was in the page when the app became ready. */
  shown: boolean;
  /** The mark's parts at that moment (the shared glyph has five). */
  markParts: number;
  /** It carried the loading mark's animation (`am-mark-animated`). */
  animated: boolean;
  /** The theme on `<html>` at that moment. */
  theme: string | null;
  readyAt: number | null;
  goneAt: number | null;
}
const record: LaunchRecord = { shown: false, markParts: 0, animated: false, theme: null, readyAt: null, goneAt: null };

let leaving = false;

/** The app is ready: the launch screen fades away and is removed. */
export const dismissLaunchScreen = (): void => {
  if (leaving) return;
  leaving = true;
  const el = document.getElementById(LAUNCH_ID);
  record.readyAt = performance.now();
  if (el === null) return;
  record.shown = true;
  record.markParts = el.querySelectorAll("svg path").length;
  record.animated = el.querySelector("svg.am-mark-animated") !== null;
  record.theme = document.documentElement.dataset.theme ?? null;
  let gone = false;
  const remove = (): void => {
    if (gone) return;
    gone = true;
    el.remove();
    record.goneAt = performance.now();
  };
  el.dataset.state = "leaving";
  el.addEventListener("transitionend", (e) => {
    if (e.target === el) remove();
  });
  // A window that never paints runs no transition.
  setTimeout(remove, FADE_FALLBACK_MS);
};

/**
 * Diagnostics runs only: `window.__aftermathLaunchScreen(true)` puts the launch screen back (the
 * UI audit's screens, one per theme; the E2E's motion checks); `false` takes it away.
 * `__aftermathLaunchRecord` is this run's record (the launch screen E2E).
 */
export const installLaunchDiagnostics = (): void => {
  if (!DIAGNOSTICS_ENABLED) return;
  Object.defineProperty(window, "__aftermathLaunchRecord", { get: () => ({ ...record }), configurable: true });
  Object.defineProperty(window, "__aftermathLaunchScreen", {
    configurable: true,
    value: (open: boolean): void => {
      document.getElementById(LAUNCH_ID)?.remove();
      if (!open) return;
      document.body.insertAdjacentHTML("beforeend", launchScreenHtml());
      // A re-opened screen leaves on the next dismissal, as at launch.
      leaving = false;
    },
  });
};
