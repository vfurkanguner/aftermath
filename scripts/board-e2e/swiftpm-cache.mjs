// AFT-623 (harness): the iPhone app's simulator build never needs the network.
//
// Each e2e build of the app used a fresh DerivedData, so xcodebuild fetched the Swift packages
// again every time. The Test stage's sandbox has no DNS: the Phosphor package came from SwiftPM's
// repository cache ("no connectivity … using previously cached repository state"), but its git
// submodule `core` had to be cloned and failed ("Could not resolve host: github.com", exit 74),
// failing an approved card (AFT-587, AFT-551) for an environment reason.
//
// So there is one shared, pre-resolved copy of the packages (checkouts with their submodules), keyed
// by the project's Package.resolved, in Aftermath's data dir (`defaultCacheRoot`). It is filled once
// per Package.resolved, where there is network (the first run that needs it, or by hand:
// `node scripts/board-e2e/swiftpm-cache.mjs`). Every e2e build gets its own copy of it (an APFS
// clone, cheap) and builds with `packagesArgs`, which never resolve beyond Package.resolved or fetch.
// A cache that is missing and cannot be filled is a harness error naming the packages, never a
// failure of the card.
//
// Review: the builds run outside the card agents' sandbox, so the cache must be nothing an agent can
// change. It lives in the data dir, which the agents' sandbox can neither read nor write (not
// ~/Library/Caches, which it can write), and every copy is checked before a build uses it
// (`verifySwiftPackages`): each git config holds only the keys SwiftPM writes (no fsmonitor command,
// hooks path, include or filter), no hook but git's samples, each checkout at its pinned revision
// and clean, its submodules at their recorded commits. A cache that fails is refilled; a copy that
// fails is a harness error.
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
export const DEVICE_HELPER_PACKAGE = "apps/device-helper";
export const DEVICE_HELPER_RESOLVED_FILE = `${DEVICE_HELPER_PACKAGE}/Package.resolved`;
/** Written into a filled cache (and each copy of it) last: without it, the cache is not there. */
export const MARKER = "aftermath-swiftpm-cache.json";
const MIN = 60_000;
/** How long one fill (`xcodebuild -resolvePackageDependencies`) may take. */
const FILL_MS = 10 * MIN;
/** How long a run waits for another run's fill of the same cache. */
const WAIT_MS = FILL_MS + MIN;
const TAIL_LINES = 15;

/**
 * Where the shared caches live: `$AFTERMATH_E2E_SWIFTPM_CACHE`, else Aftermath's data dir (denied to
 * the card agents' sandbox, read and write).
 */
export const defaultCacheRoot = (env = process.env) =>
  env[SWIFTPM_CACHE_ENV] || join(homedir(), "Library", "Application Support", "Aftermath", "e2e-swiftpm");

/** The remote packages Package.resolved pins (`location`, `version` or `revision`). */
export function packagePins(root, resolvedFile = RESOLVED_FILE) {
  const resolved = JSON.parse(readFileSync(join(root, resolvedFile), "utf8"));
  return (resolved.pins ?? resolved.object?.pins ?? []).map((p) => ({
    identity: p.identity ?? p.package,
    location: p.location ?? p.repositoryURL,
    version: p.state?.version ?? null,
    revision: p.state?.revision ?? null,
  }));
}

/** The cache's key: Package.resolved's pins (a change to them is a new cache). */
export function cacheKey(root, resolvedFile = RESOLVED_FILE) {
  const pins = packagePins(root, resolvedFile).map((p) => `${p.location}@${p.revision ?? p.version}`).sort();
  return createHash("sha256").update(pins.join("\n")).digest("hex").slice(0, 16);
}

/** The shared cache's SourcePackages for this Package.resolved. */
export const cacheDirFor = (root, cacheRoot = defaultCacheRoot(), resolvedFile = RESOLVED_FILE) =>
  join(cacheRoot, cacheKey(root, resolvedFile), "SourcePackages");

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

/** The swift build arguments that build apps/device-helper from `dir` (a copy of the cache) offline. */
export const deviceHelperPackagesArgs = (dir) => [
  "--scratch-path",
  dir,
  "--disable-automatic-resolution",
  "--only-use-versions-from-resolved-file",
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

/** The fill for apps/device-helper: resolves its pinned SwiftPM packages into `dir`. */
export const deviceHelperFillCommand = (root, dir) => [
  "swift",
  [
    "package",
    "resolve",
    "--package-path",
    join(root, DEVICE_HELPER_PACKAGE),
    "--scratch-path",
    dir,
    "--only-use-versions-from-resolved-file",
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

/**
 * The keys SwiftPM's git repositories hold (a checkout, its submodules, the bare mirrors), each
 * with the values it may have. Anything else (an include, `core.fsmonitor` naming a command,
 * `core.hooksPath`, `core.sshCommand`, a filter or a diff driver) runs code: never used.
 */
const BOOL = /^(true|false)$/;
// An absolute path may hold spaces (the data dir is in "Application Support").
const URL_OK = /^(https:\/\/[^\s]+|\/[^\0]+)$/;
const ALLOWED_KEYS = [
  [/^core\.repositoryformatversion$/, /^[01]$/],
  [/^core\.(filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|longpaths)$/, BOOL],
  [/^core\.fsmonitor$/, /^false$/],
  [/^core\.worktree$/, /^(\.\.\/)+[^\s]+$/],
  [/^remote\.origin\.url$/, URL_OK],
  [/^remote\.origin\.fetch$/, /^\+?refs\/[^\s]*:refs\/[^\s]*$/],
  [/^remote\.origin\.tagopt$/, /^--no-tags$/],
  [/^remote\.origin\.mirror$/, BOOL],
  [/^branch\.[^\s]+\.remote$/, /^origin$/],
  [/^branch\.[^\s]+\.merge$/, /^refs\/heads\/[^\s]+$/],
  [/^submodule\.[^\s]+\.active$/, BOOL],
  [/^submodule\.[^\s]+\.url$/, URL_OK],
];

/** What in one git config (read as text: git itself would run what it names) is not SwiftPM's. */
export function configProblems(text) {
  const problems = [];
  let section = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const head = /^\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]$/.exec(line);
    if (head) {
      section = `${head[1].toLowerCase()}${head[2] === undefined ? "" : `.${head[2]}`}`;
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (section === null || kv === null) {
      problems.push(`unexpected line: ${line}`);
      continue;
    }
    const key = `${section}.${kv[1].toLowerCase()}`;
    const value = kv[2].trim();
    const rule = ALLOWED_KEYS.find(([k]) => k.test(key));
    if (rule === undefined || !rule[1].test(value)) problems.push(`${key} = ${value}`);
  }
  return problems;
}

/** Every git dir in a SourcePackages: each checkout's, its submodules', the bare mirrors. */
function gitDirs(dir) {
  const out = [];
  const withModules = (gitDir) => {
    out.push(gitDir);
    const walk = (d) => {
      if (!existsSync(d)) return;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const sub = join(d, e.name);
        if (existsSync(join(sub, "HEAD"))) withModules(sub);
        else walk(sub);
      }
    };
    walk(join(gitDir, "modules"));
  };
  for (const parent of ["checkouts", "repositories"]) {
    const d = join(dir, parent);
    for (const name of existsSync(d) ? readdirSync(d) : []) withModules(parent === "checkouts" ? join(d, name, ".git") : join(d, name));
  }
  return out;
}

/** git, with nothing of the repository's that could run code (its config was checked first). */
const gitIn = (run, cwd, args) =>
  run("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });

const checkoutName = (location) => String(location).replace(/\/+$/, "").split("/").pop().replace(/\.git$/, "");

/**
 * What in a SourcePackages (the shared cache or a build's copy of it) is not as SwiftPM resolved it
 * at `pins`: [] when it may be built. Checked before git runs in it: every git config holds only
 * SwiftPM's keys, no hook but git's samples. Then: each pin's checkout is there at its revision and
 * clean (untracked files too), its submodules there at their recorded commits, no other checkout.
 */
export function verifySwiftPackages(dir, pins, run = spawnSync) {
  const problems = [];
  for (const gitDir of gitDirs(dir)) {
    const rel = gitDir.slice(dir.length + 1);
    const config = join(gitDir, "config");
    if (!existsSync(config)) problems.push(`${rel}: no config`);
    else for (const p of configProblems(readFileSync(config, "utf8"))) problems.push(`${rel}/config: ${p}`);
    const hooks = join(gitDir, "hooks");
    for (const h of existsSync(hooks) ? readdirSync(hooks) : []) if (!h.endsWith(".sample")) problems.push(`${rel}/hooks/${h}`);
  }
  if (problems.length > 0) return problems;
  const checkouts = join(dir, "checkouts");
  const names = existsSync(checkouts) ? readdirSync(checkouts) : [];
  for (const name of names) if (!pins.some((p) => checkoutName(p.location) === name)) problems.push(`checkouts/${name}: no pin`);
  for (const pin of pins) {
    const name = checkoutName(pin.location);
    const checkout = join(checkouts, name);
    if (!existsSync(join(checkout, ".git"))) {
      problems.push(`checkouts/${name}: missing`);
      continue;
    }
    const head = gitIn(run, checkout, ["rev-parse", "HEAD"]);
    if (head.status !== 0) problems.push(`checkouts/${name}: git rev-parse failed`);
    else if (pin.revision !== null && String(head.stdout).trim() !== pin.revision)
      problems.push(`checkouts/${name}: at ${String(head.stdout).trim()}, pinned ${pin.revision}`);
    const status = gitIn(run, checkout, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
    if (status.status !== 0) problems.push(`checkouts/${name}: git status failed`);
    else for (const line of String(status.stdout).split("\n").filter((l) => l !== "")) problems.push(`checkouts/${name}: changed ${line.trim()}`);
    const subs = gitIn(run, checkout, ["submodule", "status", "--recursive"]);
    if (subs.status !== 0) problems.push(`checkouts/${name}: git submodule status failed`);
    else
      for (const line of String(subs.stdout).split("\n").filter((l) => l !== "")) {
        const path = line.slice(1).trim().split(/\s+/)[1];
        if (line.startsWith("-")) problems.push(`submodules missing: ${name}/${path}`);
        else if (line[0] !== " ") problems.push(`checkouts/${name}/${path}: submodule not at its recorded commit`);
      }
  }
  return problems;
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
  resolvedFile = RESOLVED_FILE,
  fill = fillCommand,
  label = "the iPhone app's",
  run = spawnSync,
  fillMs = FILL_MS,
  waitMs = WAIT_MS,
  log = (line) => console.log(line),
} = {}) {
  const pins = packagePins(root, resolvedFile);
  const key = cacheKey(root, resolvedFile);
  const dir = join(cacheRoot, key, "SourcePackages");
  /** Filled, and still as it was filled: else it is filled again. */
  const ready = () => {
    if (readMarker(dir)?.key !== key) return false;
    const problems = verifySwiftPackages(dir, pins, run);
    if (problems.length === 0) return true;
    log(`board-e2e: the shared Swift package cache ${dir} is not as it was filled (${problems.slice(0, 5).join("; ")}); filling it again`);
    return false;
  };
  if (ready()) return { dir };
  mkdirSync(join(cacheRoot, key), { recursive: true });
  const lock = join(cacheRoot, key, "fill.lock");
  const until = Date.now() + waitMs;
  while (!tryLock(lock)) {
    if (readMarker(dir)?.key === key && ready()) return { dir };
    if (Date.now() > until)
      return { error: `the shared Swift package cache ${dir} was being filled by another run for over ${Math.round(waitMs / MIN)} min (${pinsText(pins)})` };
    sleep(1000);
  }
  try {
    if (ready()) return { dir };
    rmSync(dir, { recursive: true, force: true });
    const [command, args] = fill(root, dir);
    log(`board-e2e: filling the shared Swift package cache ${dir} (${pinsText(pins)})\n$ ${command} ${args.join(" ")}`);
    const r = run(command, args, { cwd: root, encoding: "utf8", timeout: fillMs, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`;
    const missing = r.status === 0 ? verifySwiftPackages(dir, pins, run) : [];
    if (r.status !== 0 || missing.length > 0) {
      rmSync(dir, { recursive: true, force: true });
      const why = r.status !== 0 ? `${command} ${r.error ? "did not finish" : `exited ${r.status}`}` : `not as resolved: ${missing.join(", ")}`;
      return {
        error: `${label} Swift packages are not in the shared cache and could not be fetched (no network here?): ${pinsText(pins)}, with their git submodules (${why}). Fill it where there is network: node scripts/board-e2e/swiftpm-cache.mjs\n${tailOf(output)}`,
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
export function prepareSwiftPackages({ root, dest, resolvedFile = RESOLVED_FILE, ...opts }) {
  const cache = ensureSwiftPackages({ root, resolvedFile, ...opts });
  if (cache.error !== undefined) return cache;
  // The copy lies in the temp dir (a kept DerivedData too), which the agents' sandbox can write:
  // checked before the build; a kept copy that fails is copied afresh once.
  let dir = copySwiftPackages(cache.dir, dest, { root });
  let problems = verifySwiftPackages(dir, packagePins(root, resolvedFile), opts.run);
  if (problems.length > 0) {
    rmSync(dir, { recursive: true, force: true });
    dir = copySwiftPackages(cache.dir, dest, { root });
    problems = verifySwiftPackages(dir, packagePins(root, resolvedFile), opts.run);
  }
  if (problems.length > 0) {
    rmSync(dir, { recursive: true, force: true });
    return { error: `the copy of the shared Swift package cache in ${dir} is not as resolved, so it was not built: ${problems.slice(0, 10).join("; ")}`, output: cache.output ?? "" };
  }
  return { dir, output: cache.output ?? "" };
}

/** Pre-resolved, verified SwiftPM cache copy for `apps/device-helper` (never fetches in the offline Test stage). */
export const prepareDeviceHelperPackages = ({ root, dest, ...opts }) =>
  prepareSwiftPackages({
    root,
    dest,
    resolvedFile: DEVICE_HELPER_RESOLVED_FILE,
    fill: deviceHelperFillCommand,
    label: "the device helper's",
    ...opts,
  });

// `node scripts/board-e2e/swiftpm-cache.mjs [root]`: fills the shared caches (where there is network).
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "..", "..", ".."));
  const ios = ensureSwiftPackages({ root });
  if (ios.error !== undefined) {
    console.error(`ERROR: ${ios.error}`);
    process.exit(1);
  }
  console.log(`the shared iOS Swift package cache is filled: ${ios.dir}`);
  if (existsSync(join(root, DEVICE_HELPER_RESOLVED_FILE))) {
    const helper = ensureSwiftPackages({
      root,
      resolvedFile: DEVICE_HELPER_RESOLVED_FILE,
      fill: deviceHelperFillCommand,
      label: "the device helper's",
    });
    if (helper.error !== undefined) {
      console.error(`ERROR: ${helper.error}`);
      process.exit(1);
    }
    console.log(`the shared device-helper Swift package cache is filled: ${helper.dir}`);
  }
}
