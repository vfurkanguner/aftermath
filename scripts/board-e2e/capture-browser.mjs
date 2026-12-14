// Phase 14's sign-in specs follow the app's auth URLs in the capture browser: Playwright's
// headless Chromium shell in `e2e/.browsers` (e2e/helpers/auth-browser.ts). That folder is
// git-ignored, so it exists only where it was installed: the main checkout. A card worktree never
// has it, so the selection skipped those specs in every precheck and Test stage ("needs the
// capture browser in e2e/.browsers"). The adapter copies it from the main checkout first, as it
// does the e2e-web fixture's WebKit (web-fixture.mjs).
//
// "Installed" means the very executable auth-browser.ts launches exists: the revision the
// worktree's own playwright-core names, for this arch. Any other `chromium_headless_shell-*` (an
// older revision after a Playwright bump, a copy cut short) does not count, and a partial copy of
// the right revision is replaced on the next run.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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
 * The playwright-core installed in `root` (its version, and the headless shell revision its
 * browsers.json names, as auth-browser.ts reads it), or null when Playwright does not resolve there.
 */
export function installedPlaywrightCore(root) {
  try {
    const playwrightTest = createRequire(join(root, "package.json")).resolve("@playwright/test");
    const pkg = createRequire(playwrightTest).resolve("playwright-core/package.json");
    const { version } = JSON.parse(readFileSync(pkg, "utf8"));
    const { browsers } = JSON.parse(readFileSync(join(dirname(pkg), "browsers.json"), "utf8"));
    const revision = browsers.find((b) => b.name === "chromium-headless-shell")?.revision;
    return typeof version === "string" && typeof revision === "string" ? { version, revision } : null;
  } catch {
    return null;
  }
}

/** The playwright-core version `root`'s pnpm-lock.yaml pins, or null (no lockfile, or none/several pinned). */
export function lockedPlaywrightCoreVersion(root) {
  let lock;
  try {
    lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  } catch {
    return null;
  }
  const versions = new Set([...lock.matchAll(/^ {2}'?playwright-core@([^':(\s]+)'?:/gm)].map((m) => m[1]));
  return versions.size === 1 ? [...versions][0] : null;
}

/**
 * The headless shell revision `root`'s Playwright launches. A fresh card worktree has no
 * node_modules yet when the adapter selects specs (its `pnpm install` comes later): then the
 * main checkout's installed playwright-core answers, if it is the version `root`'s lockfile pins.
 * Null when neither tells.
 */
export function headlessShellRevision(root, mainCheckout = null) {
  const own = installedPlaywrightCore(root);
  if (own !== null) return own.revision;
  if (mainCheckout === null) return null;
  const locked = lockedPlaywrightCoreVersion(root);
  const main = installedPlaywrightCore(mainCheckout);
  return locked !== null && main !== null && main.version === locked ? main.revision : null;
}

/** The build dir and the executable in it, relative to a browsers dir (auth-browser.ts's path). */
export function headlessShellPath(revision, arch = process.arch) {
  const dir = `${HEADLESS_SHELL_PREFIX}${revision}`;
  const a = arch === "arm64" ? "arm64" : "x64";
  return { dir, executable: join(dir, `chrome-headless-shell-mac-${a}`, "chrome-headless-shell") };
}

/**
 * Makes the capture browser available in `root`'s `e2e/.browsers`, copying the main checkout's
 * build of the revision `root`'s Playwright launches when `root` lacks its executable. Returns
 * whether that executable is there now (the specs needing it are skipped otherwise, as before: no
 * install here).
 * @param {object} o
 * @param {string} o.root the worktree root
 * @param {string|null} [o.mainCheckout] where to copy from (default: the repo's main checkout)
 * @param {string|null} [o.revision] the headless shell revision (default: headlessShellRevision)
 * @param {string} [o.arch] default: process.arch
 * @param {(line: string) => void} [o.log]
 */
export function prepareCaptureBrowser({
  root,
  mainCheckout = mainCheckoutOf(root),
  revision = headlessShellRevision(root, mainCheckout),
  arch = process.arch,
  log = console.log,
}) {
  if (revision === null) {
    log(
      "board-e2e: no capture browser revision (Playwright does not resolve in this worktree, and the main checkout's is not the version its lockfile pins)",
    );
    return false;
  }
  const browsers = join(root, CAPTURE_BROWSERS);
  const { dir, executable } = headlessShellPath(revision, arch);
  if (existsSync(join(browsers, executable))) return true;
  if (mainCheckout === null) return false;
  const from = join(mainCheckout, CAPTURE_BROWSERS);
  if (!existsSync(join(from, executable))) {
    const theirs = headlessShellDirs(from);
    if (theirs.length > 0) {
      log(`board-e2e: the main checkout's capture browser (${theirs.join(", ")}) is not ${dir}, which this worktree's Playwright launches`);
    }
    return false;
  }
  log(`board-e2e: copying the capture browser (${dir}) from the main checkout's e2e/.browsers`);
  mkdirSync(browsers, { recursive: true });
  try {
    // A copy cut short earlier left a partial dir: start it over.
    rmSync(join(browsers, dir), { recursive: true, force: true });
    copyTree(join(from, dir), join(browsers, dir));
  } catch (e) {
    log(`board-e2e: could not copy ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return existsSync(join(browsers, executable));
}
