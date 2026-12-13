// Phase 14's sign-in specs follow the app's auth URLs in the capture browser: Playwright's
// headless Chromium shell in `e2e/.browsers` (e2e/helpers/auth-browser.ts). That folder is
// git-ignored, so it exists only where it was installed: the main checkout. A card worktree never
// has it, so the selection skipped those specs in every precheck and Test stage ("needs the
// capture browser in e2e/.browsers"). The adapter copies it from the main checkout first, as it
// does the e2e-web fixture's WebKit (web-fixture.mjs).
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { copyTree, mainCheckoutOf } from "./web-fixture.mjs";

export const CAPTURE_BROWSERS = join("e2e", ".browsers");
/** Playwright's dir name for a headless shell build (`chromium_headless_shell-<rev>`). */
const HEADLESS_SHELL_PREFIX = "chromium_headless_shell-";

/** The headless shell builds in a browsers dir. */
export const headlessShellDirs = (browsersDir) =>
  existsSync(browsersDir)
    ? readdirSync(browsersDir).filter((n) => n.startsWith(HEADLESS_SHELL_PREFIX))
    : [];

/**
 * Makes the capture browser available in `root`'s `e2e/.browsers`, copying the main checkout's
 * builds when `root` has none. Returns whether one is there now (the specs needing it are skipped
 * otherwise, as before: no install here).
 * @param {object} o
 * @param {string} o.root the worktree root
 * @param {string|null} [o.mainCheckout] where to copy from (default: the repo's main checkout)
 * @param {(line: string) => void} [o.log]
 */
export function prepareCaptureBrowser({ root, mainCheckout = mainCheckoutOf(root), log = console.log }) {
  const browsers = join(root, CAPTURE_BROWSERS);
  if (headlessShellDirs(browsers).length > 0) return true;
  if (mainCheckout === null) return false;
  const from = join(mainCheckout, CAPTURE_BROWSERS);
  const theirs = headlessShellDirs(from);
  if (theirs.length === 0) return false;
  log(`board-e2e: copying the capture browser (${theirs.join(", ")}) from the main checkout's e2e/.browsers`);
  mkdirSync(browsers, { recursive: true });
  for (const name of theirs) {
    try {
      copyTree(join(from, name), join(browsers, name));
    } catch (e) {
      log(`board-e2e: could not copy ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return headlessShellDirs(browsers).length > 0;
}
