// Phase 13's test-run specs drive a fixture web project (e2e/fixtures/e2e-web) whose suite runs
// WebKit from the fixture's own browsers dir. Its helper (`ensureE2eProjectInstalled`,
// e2e/helpers/phase13.ts) installs what is missing in every test, under a shared lock: with no
// WebKit there, every test waits on its own install and the run crawls. The adapter prepares the
// fixture once, before any spec runs: its dependencies and WebKit, copied from the main checkout
// when it has them (fast, offline), else installed, with a time limit. It never lets the specs
// start without them.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const WEB_FIXTURE = join("e2e", "fixtures", "e2e-web");
const BROWSERS = ".browsers";
const WEBKIT_PREFIX = "webkit-";
const E2E_BIN = join("node_modules", ".bin", "e2e");
/** A spec that runs the fixture project's suite (through phase 13's helpers). */
const USES_WEB_FIXTURE =
  /\b(makeE2eRepo|ensureE2eProjectInstalled|E2E_PROJECT_DIR|E2E_BROWSERS_DIR)\b/;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Whether any of these spec sources needs the fixture web project. */
export const needsWebFixture = (sources) => sources.some((s) => USES_WEB_FIXTURE.test(s));

/** The WebKit build dirs (`webkit-<rev>`) in a browsers dir. */
export const webkitDirs = (browsersDir) =>
  existsSync(browsersDir)
    ? readdirSync(browsersDir).filter((n) => n.startsWith(WEBKIT_PREFIX))
    : [];

/** The main checkout of the repo `root` is a worktree of, or null when `root` is it. */
export function mainCheckoutOf(root) {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) return null;
  const main = dirname(r.stdout.trim());
  return main === root ? null : main;
}

/** A copy that clones on APFS (`cp -Rc`), else a plain recursive copy keeping links as they are. */
export function copyTree(from, to) {
  if (process.platform === "darwin" && spawnSync("cp", ["-Rc", from, to]).status === 0) return;
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

/**
 * Makes the fixture ready: its dependencies, then WebKit. Returns null when ready, else why not.
 * @param {object} o
 * @param {string} o.root the worktree root
 * @param {string|null} [o.mainCheckout] where to copy from first (default: the repo's main checkout)
 * @param {(cmd: string, args: string[], opts: object) => {status: number|null}} [o.exec] tests only
 * @param {(line: string) => void} [o.log]
 */
export function prepareWebFixture({
  root,
  mainCheckout = mainCheckoutOf(root),
  exec = spawnSync,
  log = console.log,
}) {
  const dir = join(root, WEB_FIXTURE);
  const from = mainCheckout === null ? null : join(mainCheckout, WEB_FIXTURE);

  if (!existsSync(join(dir, E2E_BIN))) {
    if (
      from !== null &&
      existsSync(join(from, E2E_BIN)) &&
      !existsSync(join(dir, "node_modules"))
    ) {
      log("board-e2e: copying e2e/fixtures/e2e-web/node_modules from the main checkout");
      copyTree(join(from, "node_modules"), join(dir, "node_modules"));
    }
    if (!existsSync(join(dir, E2E_BIN))) {
      log("board-e2e: installing e2e/fixtures/e2e-web's dependencies");
      const r = exec("pnpm", ["install", "--ignore-workspace", "--frozen-lockfile"], {
        cwd: dir,
        stdio: "inherit",
        timeout: INSTALL_TIMEOUT_MS,
      });
      if (r.status !== 0 || !existsSync(join(dir, E2E_BIN)))
        return "its dependencies could not be installed (pnpm install in e2e/fixtures/e2e-web)";
    }
  }

  const browsers = join(dir, BROWSERS);
  if (webkitDirs(browsers).length > 0) return null;
  const theirs = from === null ? [] : webkitDirs(join(from, BROWSERS));
  if (theirs.length > 0) {
    log(
      `board-e2e: copying WebKit (${theirs.join(", ")}) from the main checkout's e2e/fixtures/e2e-web/.browsers`,
    );
    mkdirSync(browsers, { recursive: true });
    for (const name of theirs) copyTree(join(from, BROWSERS, name), join(browsers, name));
    if (webkitDirs(browsers).length > 0) return null;
  }
  const cli = playwrightCli(dir);
  if (cli === null)
    return "no playwright-core in e2e/fixtures/e2e-web/node_modules to install WebKit with";
  log("board-e2e: installing WebKit for e2e/fixtures/e2e-web (once, before the specs)");
  const r = exec(process.execPath, [cli, "install", "webkit"], {
    cwd: dir,
    stdio: "inherit",
    timeout: INSTALL_TIMEOUT_MS,
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
  });
  if (r.status !== 0 || webkitDirs(browsers).length === 0) {
    return `WebKit could not be installed into e2e/fixtures/e2e-web/.browsers (playwright install webkit ${r.status === null ? "timed out" : `exited ${r.status}`})`;
  }
  return null;
}

/** The fixture's own playwright-core CLI (the version its engine launches), or null. */
function playwrightCli(dir) {
  const pnpm = join(dir, "node_modules", ".pnpm");
  if (!existsSync(pnpm)) return null;
  const found = readdirSync(pnpm)
    .filter((n) => n.startsWith("playwright-core@"))
    .map((n) => join(pnpm, n, "node_modules", "playwright-core", "cli.js"))
    .filter((p) => existsSync(p));
  return found.length === 1 ? found[0] : null;
}
