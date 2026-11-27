/*
 * `@pierre/diffs` logs what it could not parse or render to the console: patch lines, hunks,
 * parsed files. Patch text is project data and must never reach a log. This guard wraps the
 * console once, when the review code loads: a call made from this chunk (where the bundler puts
 * `@pierre/diffs`) or from `@pierre/diffs` itself (dev) prints only a tag. The app's own
 * `[aftermath] ...` lines, which carry tags and counts only, pass through.
 */

const OWN_PREFIX = "[aftermath]";
const REDACTED = `${OWN_PREFIX} diff renderer message withheld (may contain project data)`;
/** This module's URL: in a build, the chunk that also holds `@pierre/diffs`. */
const OWN_URL = import.meta.url.split(/[?#]/)[0] ?? import.meta.url;
const PIERRE_MARK = "@pierre";
const METHODS = ["error", "warn", "log", "info", "debug"] as const;

const fromDiffRenderer = (): boolean => {
  const stack = new Error().stack ?? "";
  // Skip the first lines: the Error itself, this function and the wrapper.
  const frames = stack.split("\n").slice(3);
  return frames.some((f) => f.includes(OWN_URL) || f.includes(PIERRE_MARK));
};

let installed = false;
let withheld = 0;

/** Diagnostics: console calls withheld so far (a count only). */
export const consoleGuardDiagnostics = (): number => withheld;

export const installConsoleGuard = (): void => {
  if (installed) return;
  installed = true;
  for (const method of METHODS) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const own = typeof args[0] === "string" && args[0].startsWith(OWN_PREFIX);
      if (!own && fromDiffRenderer()) {
        withheld += 1;
        original(REDACTED);
        return;
      }
      original(...args);
    };
  }
};
