import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/*
 * The browser a host without a screen draws with: `AFTERMATH_BROWSER_PATH`, else the newest
 * Chromium headless shell Playwright installed (`PLAYWRIGHT_BROWSERS_PATH`, in the host's image).
 * Never downloaded here.
 */

export const BROWSER_PATH_ENV = "AFTERMATH_BROWSER_PATH";
const SHELL_DIR = /^chromium_headless_shell-(\d+)$/;
/** Playwright's own builds, and its Linux arm64 one. */
const SHELL_NAMES = ["chrome-headless-shell", "headless_shell"];

const runnable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

export const findBrowser = (env: NodeJS.ProcessEnv): string | undefined => {
  const own = env[BROWSER_PATH_ENV] ?? "";
  // A path that does not work is no browser, never another one than the owner named.
  if (own !== "") return isAbsolute(own) && runnable(own) ? own : undefined;
  const root = env["PLAYWRIGHT_BROWSERS_PATH"] ?? "";
  if (!isAbsolute(root)) return undefined;
  const revisions = list(root)
    .flatMap((name) => {
      const m = SHELL_DIR.exec(name);
      return m === null ? [] : [{ dir: join(root, name), revision: Number(m[1]) }];
    })
    .sort((a, b) => b.revision - a.revision);
  for (const { dir } of revisions) {
    for (const folder of list(dir)) {
      for (const name of SHELL_NAMES) if (runnable(join(dir, folder, name))) return join(dir, folder, name);
    }
  }
  return undefined;
};
