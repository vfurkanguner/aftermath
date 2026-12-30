import { homedir } from "node:os";
import { join } from "node:path";
import { launchChromium } from "./chromium.js";
import { findBrowser } from "./find-browser.js";

/** A Chromium already on this machine that starts here, for the tests; never downloaded. */
export const testBrowser = async (): Promise<string | undefined> => {
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
  const path = findBrowser({ PLAYWRIGHT_BROWSERS_PATH: cache, ...process.env });
  if (path === undefined) return undefined;
  try {
    // The proxy's port is never dialled: nothing is loaded.
    (await launchChromium(path, 9)).kill();
    return path;
  } catch (error) {
    console.warn(`headless-shell tests skipped: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};
