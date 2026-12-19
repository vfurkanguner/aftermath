// AFT-623 (harness): the iPhone app's simulator build never needs the network.
//
// Each e2e build of the app used a fresh DerivedData, so xcodebuild fetched the Swift packages
// again every time. The Test stage's sandbox has no DNS: the Phosphor package came from SwiftPM's
// repository cache ("no connectivity … using previously cached repository state"), but its git
// submodule `core` had to be cloned and failed ("Could not resolve host: github.com", exit 74),
// failing an approved card (AFT-587, AFT-551) for an environment reason.
//
// So there is one shared, pre-resolved copy of the packages (checkouts with their submodules), keyed
// by the project's Package.resolved, under the user's caches (`defaultCacheRoot`). It is filled once
// per Package.resolved, where there is network (the first run that needs it, or by hand:
// `node scripts/board-e2e/swiftpm-cache.mjs`). Every e2e build gets its own copy of it (an APFS
// clone, cheap) and builds with `packagesArgs`, which never resolve beyond Package.resolved or fetch.
// A cache that is missing and cannot be filled is a harness error naming the packages, never a
// failure of the card.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The env var that moves the shared cache (default: `defaultCacheRoot`). */
export const SWIFTPM_CACHE_ENV = "AFTERMATH_E2E_SWIFTPM_CACHE";
export const IOS_PROJECT = "apps/ios/Aftermath.xcodeproj";
export const IOS_SCHEME = "Aftermath";
/** The pins xcodebuild resolves the app's packages to. */
export const RESOLVED_FILE = `${IOS_PROJECT}/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`;
/** Written into a filled cache (and each copy of it) last: without it, the cache is not there. */
export const MARKER = "aftermath-swiftpm-cache.json";
const MIN = 60_000;
/** How long one fill (`xcodebuild -resolvePackageDependencies`) may take. */
const FILL_MS = 10 * MIN;
/** How long a run waits for another run's fill of the same cache. */
const WAIT_MS = FILL_MS + MIN;
const TAIL_LINES = 15;

/** Where the shared caches live: `$AFTERMATH_E2E_SWIFTPM_CACHE`, else the user's caches. */
export const defaultCacheRoot = (env = process.env) =>
  env[SWIFTPM_CACHE_ENV] || join(homedir(), "Library", "Caches", "Aftermath", "e2e-swiftpm");

/** The remote packages Package.resolved pins (`location`, `version` or `revision`). */
export function packagePins(root) {
  const resolved = JSON.parse(readFileSync(join(root, RESOLVED_FILE), "utf8"));
  return (resolved.pins ?? resolved.object?.pins ?? []).map((p) => ({
    identity: p.identity ?? p.package,
    location: p.location ?? p.repositoryURL,
    version: p.state?.version ?? null,
    revision: p.state?.revision ?? null,
  }));
}

/** The cache's key: Package.resolved's pins (a change to them is a new cache). */
export function cacheKey(root) {
  const pins = packagePins(root).map((p) => `${p.location}@${p.revision ?? p.version}`).sort();
  return createHash("sha256").update(pins.join("\n")).digest("hex").slice(0, 16);
}

/** The shared cache's SourcePackages for this Package.resolved. */
export const cacheDirFor = (root, cacheRoot = defaultCacheRoot()) => join(cacheRoot, cacheKey(root), "SourcePackages");

/** The packages as the harness error names them: `https://github.com/x/y 2.1.0, …`. */
export const pinsText = (pins) =>
  pins.map((p) => `${p.location} ${p.version ?? p.revision?.slice(0, 10) ?? ""}`.trim()).join(", ");

/**
 * The xcodebuild arguments that build from `dir` (a copy of the cache) and never fetch: the
 * packages stay at Package.resolved's pins, and no remote is asked for updates.
 */
export const packagesArgs = (dir) => [
  "-clonedSourcePackagesDirPath",
  dir,
  "-disableAutomaticPackageResolution",
  "-onlyUsePackageVersionsFromResolvedFile",
  "-skipPackageUpdates",
];

/** The fill: resolves the pinned packages (and clones their submodules) into `dir`. */
export const fillCommand = (root, dir) => [
  "xcodebuild",
  [
    "-resolvePackageDependencies",
    "-project",
    join(root, IOS_PROJECT),
    "-scheme",
    IOS_SCHEME,
    "-clonedSourcePackagesDirPath",
    dir,
    "-onlyUsePackageVersionsFromResolvedFile",
  ],
];

const readMarker = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, MARKER), "utf8"));
  } catch {
    return null;
  }
};

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Takes `lock` (a directory): false while a live run holds it; a dead run's lock is taken over. */
function tryLock(lock) {
  try {
    mkdirSync(lock, { recursive: false });
    writeFileSync(join(lock, "pid"), String(process.pid));
    return true;
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    let pid = NaN;
    try {
      pid = Number(readFileSync(join(lock, "pid"), "utf8"));
    } catch {
      // Just made, its pid not written yet: give it time (a lock older than a minute is stale).
      try {
        if (Date.now() - statSync(lock).mtimeMs < MIN) return false;
      } catch {
        return false;
      }
    }
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
    rmSync(lock, { recursive: true, force: true });
    try {
      mkdirSync(lock, { recursive: false });
      writeFileSync(join(lock, "pid"), String(process.pid));
      return true;
    } catch {
      return false;
    }
  }
}

/** Whether every checkout's git submodules are there (`git submodule status` marks a missing one `-`). */
function missingSubmodules(dir, run) {
  const checkouts = join(dir, "checkouts");
  const missing = [];
  for (const name of existsSync(checkouts) ? readdirSync(checkouts) : []) {
    const r = run("git", ["-C", join(checkouts, name), "submodule", "status", "--recursive"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status !== 0) missing.push(`${name} (git submodule status failed)`);
    else for (const line of String(r.stdout).split("\n")) if (line.startsWith("-")) missing.push(`${name}/${line.trim().split(/\s+/)[1]}`);
  }
  return missing;
}

const tailOf = (text) => String(text ?? "").trimEnd().split("\n").slice(-TAIL_LINES).join("\n");

/**
 * The shared cache for `root`'s Package.resolved, filled first if it is not there (with network;
 * one run fills, the others wait for it). Resolves `{ dir }`; `{ error }` when it is missing and
 * could not be filled (a harness error: it names the packages); `{ output }` carries the fill's.
 */
export function ensureSwiftPackages({
  root,
  cacheRoot = defaultCacheRoot(),
  run = spawnSync,
  fillMs = FILL_MS,
  waitMs = WAIT_MS,
  log = (line) => console.log(line),
} = {}) {
  const pins = packagePins(root);
  const key = cacheKey(root);
  const dir = join(cacheRoot, key, "SourcePackages");
  if (readMarker(dir)?.key === key) return { dir };
  mkdirSync(join(cacheRoot, key), { recursive: true });
  const lock = join(cacheRoot, key, "fill.lock");
  const until = Date.now() + waitMs;
  while (!tryLock(lock)) {
    if (readMarker(dir)?.key === key) return { dir };
    if (Date.now() > until)
      return { error: `the shared Swift package cache ${dir} was being filled by another run for over ${Math.round(waitMs / MIN)} min (${pinsText(pins)})` };
    sleep(1000);
  }
  try {
    if (readMarker(dir)?.key === key) return { dir };
    rmSync(dir, { recursive: true, force: true });
    const [command, args] = fillCommand(root, dir);
    log(`board-e2e: filling the shared Swift package cache ${dir} (${pinsText(pins)})\n$ ${command} ${args.join(" ")}`);
    const r = run(command, args, { cwd: root, encoding: "utf8", timeout: fillMs, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`;
    const missing = r.status === 0 ? missingSubmodules(dir, run) : [];
    if (r.status !== 0 || missing.length > 0) {
      rmSync(dir, { recursive: true, force: true });
      const why = r.status !== 0 ? `xcodebuild -resolvePackageDependencies ${r.error ? "did not finish" : `exited ${r.status}`}` : `submodules missing: ${missing.join(", ")}`;
      return {
        error: `the iPhone app's Swift packages are not in the shared cache and could not be fetched (no network here?): ${pinsText(pins)}, with their git submodules (${why}). Fill it where there is network: node scripts/board-e2e/swiftpm-cache.mjs\n${tailOf(output)}`,
        output,
      };
    }
    writeFileSync(join(dir, MARKER), `${JSON.stringify({ key, root, pins, filledAt: new Date().toISOString() }, null, 2)}\n`);
    return { dir, output };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * The files of a SourcePackages that name its own path or the checkout that filled it: the
 * workspace state (local packages by absolute path), each checkout's git config (its origin is the
 * bare mirror under `repositories/`) and object alternates (that mirror's objects).
 */
function pathFiles(dir) {
  const out = [join(dir, "workspace-state.json")];
  const walkGit = (gitDir) => {
    out.push(join(gitDir, "config"), join(gitDir, "objects", "info", "alternates"));
    const modules = join(gitDir, "modules");
    if (!existsSync(modules)) return;
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === "objects" || e.name === "refs" || e.name === "logs") continue;
        const sub = join(d, e.name);
        if (existsSync(join(sub, "HEAD"))) walkGit(sub);
        else walk(sub);
      }
    };
    walk(modules);
  };
  const checkouts = join(dir, "checkouts");
  for (const name of existsSync(checkouts) ? readdirSync(checkouts) : []) walkGit(join(checkouts, name, ".git"));
  return out.filter((f) => existsSync(f));
}

/**
 * Copies the shared cache `from` into `dest` (an APFS clone where it can), rewritten to stand on
 * its own: its paths name `dest` and this checkout (`root`), not the cache and the checkout that
 * filled it. A `dest` already copied from the same cache is kept (a rerun builds incrementally).
 */
export function copySwiftPackages(from, dest, { root }) {
  const marker = readMarker(from);
  if (marker === null) throw new Error(`${from} is no filled Swift package cache`);
  const copied = readMarker(dest);
  if (copied?.key === marker.key && copied.copiedTo === dest && copied.root === resolve(root)) return dest;
  rmSync(dest, { recursive: true, force: true });
  cpSync(from, dest, { recursive: true, mode: constants.COPYFILE_FICLONE, preserveTimestamps: true, verbatimSymlinks: true });
  for (const file of pathFiles(dest)) {
    const text = readFileSync(file, "utf8");
    // The checkout first: `dest` may lie inside the checkout that filled the cache.
    const next = text.split(marker.root).join(resolve(root)).split(from).join(dest);
    if (next === text) continue;
    // SwiftPM leaves a checkout's files read-only: writable for the rewrite, then as they were.
    const { mode } = statSync(file);
    chmodSync(file, mode | 0o200);
    writeFileSync(file, next);
    chmodSync(file, mode);
  }
  writeFileSync(join(dest, MARKER), `${JSON.stringify({ ...marker, root: resolve(root), copiedTo: dest }, null, 2)}\n`);
  return dest;
}

/**
 * The packages one build uses: the shared cache (filled if need be), copied into `dest`. Resolves
 * `{ dir }` (build with `packagesArgs(dir)`), or `{ error }` when the cache is missing and could
 * not be filled (a harness error), with the fill's `output`.
 */
export function prepareSwiftPackages({ root, dest, ...opts }) {
  const cache = ensureSwiftPackages({ root, ...opts });
  if (cache.error !== undefined) return cache;
  return { dir: copySwiftPackages(cache.dir, dest, { root }), output: cache.output ?? "" };
}

// `node scripts/board-e2e/swiftpm-cache.mjs [root]`: fills the shared cache (where there is network).
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "..", "..", ".."));
  const r = ensureSwiftPackages({ root });
  if (r.error !== undefined) {
    console.error(`ERROR: ${r.error}`);
    process.exit(1);
  }
  console.log(`the shared Swift package cache is filled: ${r.dir}`);
}
