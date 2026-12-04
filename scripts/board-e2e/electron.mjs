// The Electron binary the dev specs launch (`apps/desktop`'s `electron`, as e2e/helpers/target.ts
// resolves it). Electron fetches its binary on first use (its `index.js` runs `install.js` when
// `dist/` lacks it): left to the suite, every parallel lane of a fresh worktree downloads it at
// once and most fail ("Electron failed to install correctly"). The adapter makes it ready once,
// before any spec runs: copied from the main checkout when that has the same version (fast,
// offline: a card's sandbox may block the download), else Electron's own `install.js`.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { copyTree, mainCheckoutOf } from "./web-fixture.mjs";

const DESKTOP_PACKAGE = join("apps", "desktop", "package.json");
/** Written by Electron's installer: the executable's path inside `dist/`. */
const PATH_FILE = "path.txt";
const DIST = "dist";
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** The `electron` package dir `apps/desktop` resolves in the checkout `root`, or null. */
export function electronPackageDir(root) {
  try {
    return dirname(createRequire(join(root, DESKTOP_PACKAGE)).resolve("electron/package.json"));
  } catch {
    return null;
  }
}

const versionOf = (pkgDir) => {
  try {
    return JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
};

/** The executable an Electron package dir points at, when its installer has run and it is there. */
export function electronBinary(pkgDir) {
  const pathFile = join(pkgDir, PATH_FILE);
  if (!existsSync(pathFile)) return null;
  const relative = readFileSync(pathFile, "utf8").trim();
  if (relative === "") return null;
  const binary = join(pkgDir, DIST, relative);
  return existsSync(binary) ? binary : null;
}

/**
 * Makes the Electron binary ready. Returns null when it is, else why not.
 * @param {object} o
 * @param {string} o.root the worktree root
 * @param {string|null} [o.mainCheckout] where to copy from first (default: the repo's main checkout)
 * @param {(cmd: string, args: string[], opts: object) => {status: number|null}} [o.exec] tests only
 * @param {(line: string) => void} [o.log]
 */
export function ensureElectron({
  root,
  mainCheckout = mainCheckoutOf(root),
  exec = spawnSync,
  log = console.log,
}) {
  const pkg = electronPackageDir(root);
  if (pkg === null) return "apps/desktop resolves no electron package (pnpm install)";
  if (electronBinary(pkg) !== null) return null;

  const theirs = mainCheckout === null ? null : electronPackageDir(mainCheckout);
  if (theirs !== null && theirs !== pkg && electronBinary(theirs) !== null) {
    const version = versionOf(pkg);
    if (version !== null && versionOf(theirs) === version) {
      log(`board-e2e: copying Electron ${version} from the main checkout`);
      rmSync(join(pkg, DIST), { recursive: true, force: true });
      copyTree(join(theirs, DIST), join(pkg, DIST));
      copyTree(join(theirs, PATH_FILE), join(pkg, PATH_FILE));
      if (electronBinary(pkg) !== null) return null;
      log("board-e2e: the copied Electron is incomplete; downloading it");
    }
  }

  log("board-e2e: downloading the Electron binary");
  const r = exec(process.execPath, [join(pkg, "install.js")], {
    cwd: pkg,
    stdio: "inherit",
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (r.status !== 0 || electronBinary(pkg) === null) {
    return `the Electron binary is not ready (its install.js ${r.status === null ? "timed out" : `exited ${r.status}`}; no same-version copy in the main checkout)`;
  }
  return null;
}
