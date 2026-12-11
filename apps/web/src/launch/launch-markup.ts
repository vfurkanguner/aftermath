import { MARK_ANIMATED_CLASS, MARK_CLASS, markSvgMarkup } from "../chat/aftermath-mark-glyph";

/*
 * The desktop launch screen's first-paint markup (spec: desktop launch screen, 2026-12-11): the
 * Aftermath mark, centred on the theme's background, animated exactly as the loading mark
 * (`AftermathMark animated`: the same classes, so the same `am-mark-*` keyframes and timing) while
 * the app loads. vite.config.ts writes it into index.html, so it paints before any of the app's JS
 * runs; the app fades it out once it is ready (`launch-screen.ts`). Its few layout rules are in
 * styles.css (`#am-launch`), theme tokens only.
 *
 * Relative imports only: the Vite config loads this file (no `@/` alias there).
 */

export const LAUNCH_ID = "am-launch";
export const LAUNCH_TEST_ID = "launch-screen";
/** The mark's width on the launch screen, in CSS px. */
export const LAUNCH_MARK_PX = 68;

/** The launch screen's element: the loading mark, and nothing else. */
export const launchScreenHtml = (): string => {
  const svg = markSvgMarkup({ className: `${MARK_CLASS} ${MARK_ANIMATED_CLASS}`, width: LAUNCH_MARK_PX });
  return `<div id="${LAUNCH_ID}" data-testid="${LAUNCH_TEST_ID}" aria-hidden="true">${svg}</div>`;
};

/**
 * A tiny synchronous script for `<head>`: puts the saved theme on `<html>` before the first paint,
 * so the launch screen (and the window behind it) are in the owner's theme from frame one. The
 * same attributes `settings/theme.ts` sets; an unknown or missing value leaves the default.
 */
export const themeBootScript = (storageKey: string, themes: readonly { id: string; scheme: string }[]): string => {
  const schemes = JSON.stringify(Object.fromEntries(themes.map((t) => [t.id, t.scheme])));
  return (
    `(function(){try{var s=${schemes},t=localStorage.getItem(${JSON.stringify(storageKey)});` +
    `if(t&&Object.prototype.hasOwnProperty.call(s,t)){var d=document.documentElement;d.dataset.theme=t;d.dataset.scheme=s[t];}}catch(e){}})();`
  );
};
