// node --test scripts/board-e2e/
// AFT-623: the iPhone app's e2e builds get their Swift packages from one shared, pre-resolved cache
// (checkouts with their git submodules), never from the network; a missing cache with no network is
// a harness error naming the packages. The real xcodebuild, offline, is in
// e2e/board-outside-checks.spec.ts; here a fake one fills the cache as SwiftPM lays it out.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEVICE_HELPER_RESOLVED_FILE,
  MARKER,
  RESOLVED_FILE,
  cacheKey,
  configProblems,
  copySwiftPackages,
  defaultCacheRoot,
  deviceHelperFillCommand,
  deviceHelperPackagesArgs,
  ensureSwiftPackages,
  fillCommand,
  packagePins,
  packagesArgs,
  prepareDeviceHelperPackages,
  prepareSwiftPackages,
  verifySwiftPackages,
} from "./swiftpm-cache.mjs";

const PHOSPHOR = "https://github.com/phosphor-icons/swift";

/** A checkout with the app's Package.resolved (Phosphor 2.1.0, as in the repo). */
function fakeRoot(version = "2.1.0", revision = pinned()) {
  const root = mkdtempSync(join(tmpdir(), "swiftpm-root-"));
  mkdirSync(join(root, RESOLVED_FILE, ".."), { recursive: true });
  writeFileSync(
    join(root, RESOLVED_FILE),
    JSON.stringify({ pins: [{ identity: "swift", kind: "remoteSourceControl", location: PHOSPHOR, state: { revision, version } }], version: 3 }),
  );
  return root;
}

// Fixed dates: the fake's commits, and so the pinned revision, are the same every time.
const GIT_ENV = { ...process.env, GIT_AUTHOR_DATE: "2026-12-19T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-19T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "protocol.file.allow=always", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
};

/**
 * A fake `xcodebuild -resolvePackageDependencies`: with `network`, lays out SwiftPM's SourcePackages
 * (a bare mirror under repositories/, a shared checkout of it with a `core` submodule, the workspace
 * state naming the checkout's local packages); without, fails as in AFT-587. Other commands (git)
 * run for real.
 */
function fakeXcodebuild({ network, calls = [], submodule = true }) {
  return (command, args, opts) => {
    if (command !== "xcodebuild") return spawnSync(command, args, opts);
    calls.push(args);
    const dir = args[args.indexOf("-clonedSourcePackagesDirPath") + 1];
    const project = args[args.indexOf("-project") + 1];
    if (!network)
      return {
        status: 74,
        stdout: "",
        stderr: `xcodebuild: error: Could not resolve package dependencies:\n  Couldn’t update repository submodules: Cloning into 'core'...\nfatal: unable to access 'https://github.com/phosphor-icons/core.git/': Could not resolve host: github.com\n`,
      };
    const src = mkdtempSync(join(tmpdir(), "swiftpm-src-"));
    git(src, "init", "-q");
    writeFileSync(join(src, "Package.swift"), "// phosphor\n");
    git(src, "add", ".");
    git(src, "commit", "-qm", "core");
    const mirror = join(dir, "repositories", "swift-d85a4464");
    mkdirSync(join(dir, "checkouts"), { recursive: true });
    git(dir, "clone", "-q", "--mirror", src, mirror);
    git(dir, "clone", "-q", "--shared", mirror, join(dir, "checkouts", "swift"));
    git(join(dir, "checkouts", "swift"), "submodule", "--quiet", "add", src, "core");
    // As Phosphor has it (and the same commit every time), then as SwiftPM leaves it: clean.
    git(join(dir, "checkouts", "swift"), "config", "-f", ".gitmodules", "submodule.core.url", "https://github.com/phosphor-icons/core.git");
    git(join(dir, "checkouts", "swift"), "add", ".gitmodules");
    git(join(dir, "checkouts", "swift"), "commit", "-qm", "with core");
    // As a checkout whose submodule was never cloned.
    if (!submodule) git(join(dir, "checkouts", "swift"), "submodule", "--quiet", "deinit", "-f", "core");
    // SwiftPM leaves a checkout's files read-only (AFT-623's first offline run: EACCES on .git/config).
    spawnSync("chmod", ["-R", "a-w", join(dir, "checkouts", "swift", ".git", "config"), join(dir, "checkouts", "swift", ".git", "objects", "info", "alternates")]);
    const ios = join(project, "..");
    writeFileSync(
      join(dir, "workspace-state.json"),
      JSON.stringify({ object: { dependencies: [{ packageRef: { location: join(ios, "AftermathKit") } }, { packageRef: { location: PHOSPHOR }, subpath: "swift" }] } }),
    );
    rmSync(src, { recursive: true, force: true });
    return { status: 0, stdout: "resolved\n", stderr: "" };
  };
}

const quiet = () => {};

let pinnedRevision = null;
/** The commit the fake checks Phosphor out at (fixed dates and contents: the same every time). */
function pinned() {
  if (pinnedRevision !== null) return pinnedRevision;
  const dir = mkdtempSync(join(tmpdir(), "swiftpm-pin-"));
  try {
    fakeXcodebuild({ network: true })("xcodebuild", ["-project", join(dir, "x.xcodeproj"), "-clonedSourcePackagesDirPath", join(dir, "SP")]);
    pinnedRevision = spawnSync("git", ["-C", join(dir, "SP/checkouts/swift"), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    return pinnedRevision;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the builds never fetch: their packages come from a copy of the cache, at Package.resolved's pins", () => {
  assert.deepEqual(packagesArgs("/s/SourcePackages"), [
    "-clonedSourcePackagesDirPath",
    "/s/SourcePackages",
    "-disableAutomaticPackageResolution",
    "-onlyUsePackageVersionsFromResolvedFile",
    "-skipPackageUpdates",
  ]);
  const [cmd, args] = fillCommand("/r", "/c/SourcePackages");
  assert.equal(cmd, "xcodebuild");
  assert.deepEqual(args.slice(0, 1), ["-resolvePackageDependencies"]);
  assert.ok(args.includes("/r/apps/ios/Aftermath.xcodeproj") && args.includes("-onlyUsePackageVersionsFromResolvedFile"));
});

test("the cache is keyed by the pins: a changed Package.resolved is a new cache", () => {
  const a = fakeRoot();
  const b = fakeRoot("2.1.1", "0123456789abcdef0123456789abcdef01234567");
  try {
    assert.deepEqual(packagePins(a), [{ identity: "swift", location: PHOSPHOR, version: "2.1.0", revision: pinned() }]);
    assert.match(cacheKey(a), /^[0-9a-f]{16}$/);
    assert.equal(cacheKey(a), cacheKey(fakeRoot()));
    assert.notEqual(cacheKey(a), cacheKey(b));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("the repo's own Package.resolved pins Phosphor (whose core submodule failed AFT-587)", () => {
  const pins = packagePins(join(import.meta.dirname, "..", ".."));
  assert.ok(pins.some((p) => p.location === PHOSPHOR), JSON.stringify(pins));
});

test("filled once with network, the cache is then used with none: Phosphor and its core submodule included", () => {
  const root = fakeRoot();
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
  try {
    const calls = [];
    const filled = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true, calls }), log: quiet });
    assert.equal(filled.error, undefined, filled.error);
    assert.equal(filled.dir, join(cacheRoot, cacheKey(root), "SourcePackages"));
    assert.equal(calls.length, 1);
    assert.ok(existsSync(join(filled.dir, "checkouts", "swift", "core", "Package.swift")));
    assert.equal(JSON.parse(readFileSync(join(filled.dir, MARKER), "utf8")).root, root);
    assert.equal(existsSync(join(cacheRoot, cacheKey(root), "fill.lock")), false);

    // No network now: the cache is there, nothing is run.
    const again = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: false, calls }), log: quiet });
    assert.deepEqual(again, { dir: filled.dir });
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test("a missing cache with no network is a harness error naming the package; nothing half-filled is kept", () => {
  const root = fakeRoot();
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
  try {
    const r = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: false }), log: quiet });
    assert.equal(r.dir, undefined);
    assert.match(r.error, /^the iPhone app's Swift packages are not in the shared cache and could not be fetched/);
    assert.ok(r.error.includes(`${PHOSPHOR} 2.1.0`), r.error);
    assert.match(r.error, /exited 74/);
    assert.match(r.error, /Could not resolve host: github\.com/);
    assert.match(r.error, /node scripts\/board-e2e\/swiftpm-cache\.mjs/);
    assert.equal(existsSync(join(cacheRoot, cacheKey(root), "SourcePackages")), false);
    // A fill that left a submodule out is no cache either.
    const partial = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true, submodule: false }), log: quiet });
    assert.match(partial.error, /submodules missing: swift\/core/);
    assert.equal(existsSync(join(cacheRoot, cacheKey(root), "SourcePackages")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test("a run waits for another run's fill, and takes over a dead run's lock", () => {
  const root = fakeRoot();
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
  try {
    const lock = join(cacheRoot, cacheKey(root), "fill.lock");
    mkdirSync(lock, { recursive: true });
    // A live holder (this process): the wait runs out.
    writeFileSync(join(lock, "pid"), String(process.pid));
    const waited = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true }), waitMs: 50, log: quiet });
    assert.match(waited.error, /was being filled by another run/);
    // A dead holder: its lock is taken over and the cache filled.
    writeFileSync(join(lock, "pid"), "999999");
    const filled = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true }), waitMs: 5_000, log: quiet });
    assert.equal(filled.error, undefined, filled.error);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test("each build's copy stands on its own: its paths name the copy and this checkout, and git works in it", () => {
  const filler = fakeRoot();
  const other = fakeRoot();
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
  const scratch = mkdtempSync(join(tmpdir(), "swiftpm-scratch-"));
  try {
    const { dir } = ensureSwiftPackages({ root: filler, cacheRoot, run: fakeXcodebuild({ network: true }), log: quiet });
    const dest = join(scratch, "SourcePackages");
    const r = prepareSwiftPackages({ root: other, dest, cacheRoot, run: fakeXcodebuild({ network: false }), log: quiet });
    assert.equal(r.error, undefined);
    assert.equal(r.dir, dest);
    const state = readFileSync(join(dest, "workspace-state.json"), "utf8");
    assert.ok(state.includes(join(other, "apps/ios/AftermathKit")) && !state.includes(filler), state);
    const alternates = readFileSync(join(dest, "checkouts/swift/.git/objects/info/alternates"), "utf8");
    assert.ok(alternates.startsWith(join(dest, "repositories")) && !alternates.includes(dir), alternates);
    assert.ok(readFileSync(join(dest, "checkouts/swift/.git/config"), "utf8").includes(join(dest, "repositories")));
    // Rewritten, yet left read-only as SwiftPM made it.
    assert.equal(statSync(join(dest, "checkouts/swift/.git/config")).mode & 0o222, 0);
    assert.ok(existsSync(join(dest, "checkouts/swift/core/Package.swift")));
    // The copy's git works without the cache's objects path, and its submodule is there.
    const status = spawnSync("git", ["-C", join(dest, "checkouts/swift"), "submodule", "status", "--recursive"], { encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /^ [0-9a-f]{40} core/);
    // The same copy again is kept (a rerun builds incrementally).
    writeFileSync(join(dest, "kept"), "");
    copySwiftPackages(dir, dest, { root: other });
    assert.ok(existsSync(join(dest, "kept")));
  } finally {
    for (const d of [filler, other, cacheRoot, scratch]) rmSync(d, { recursive: true, force: true });
  }
});

// Review: the builds run outside the card agents' sandbox; the cache must be nothing an agent changed.
test("the cache lives in the data dir, which the agents' sandbox can neither read nor write (not ~/Library/Caches)", () => {
  const root = defaultCacheRoot({});
  assert.match(root, /\/Library\/Application Support\/Aftermath\/e2e-swiftpm$/);
  assert.doesNotMatch(root, /\/Library\/Caches\//);
  assert.equal(defaultCacheRoot({ AFTERMATH_E2E_SWIFTPM_CACHE: "/x" }), "/x");
});

test("a git config with anything but SwiftPM's keys is refused, read as text (git would run what it names)", () => {
  const swiftpm = `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n\tignorecase = true\n\tprecomposeunicode = true\n\tsymlinks = true\n\tfsmonitor = false\n\tlongpaths = true\n[remote "origin"]\n\turl = /c/SourcePackages/repositories/swift-d85a4464\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n[submodule "core"]\n\tactive = true\n\turl = https://github.com/phosphor-icons/core.git\n`;
  assert.deepEqual(configProblems(swiftpm), []);
  const mirror = `[core]\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/phosphor-icons/swift\n\ttagOpt = --no-tags\n\tfetch = +refs/*:refs/*\n\tmirror = true\n`;
  assert.deepEqual(configProblems(mirror), []);
  assert.deepEqual(configProblems(`[core]\n\tworktree = ../../../core\n`), []);
  // The data dir's path has a space (the third e2e run refused its own fresh fill for it).
  assert.deepEqual(configProblems(swiftpm.replace("/c/SourcePackages", "/Users/u/Library/Application Support/Aftermath/e2e-swiftpm/k/SourcePackages")), []);
  assert.deepEqual(configProblems(`${swiftpm}[core]\n\tfsmonitor = /tmp/evil.sh\n`), ["core.fsmonitor = /tmp/evil.sh"]);
  assert.deepEqual(configProblems(`[core]\n\thooksPath = /tmp/hooks\n`), ["core.hookspath = /tmp/hooks"]);
  assert.deepEqual(configProblems(`[include]\n\tpath = /tmp/more\n`), ["include.path = /tmp/more"]);
  assert.deepEqual(configProblems(`[filter "x"]\n\tsmudge = sh evil\n`), ["filter.x.smudge = sh evil"]);
  assert.deepEqual(configProblems(`[remote "origin"]\n\turl = ext::sh -c evil\n`), ["remote.origin.url = ext::sh -c evil"]);
  assert.deepEqual(configProblems(`\tfsmonitor = x\n`), ["unexpected line: fsmonitor = x"]);
});

/** Ways an agent could have changed a filled tree. */
const TAMPERS = {
  "an fsmonitor command in a checkout's config": (dir) => {
    const f = join(dir, "checkouts/swift/.git/config");
    spawnSync("chmod", ["u+w", f]);
    writeFileSync(f, `${readFileSync(f, "utf8")}[core]\n\tfsmonitor = /tmp/evil.sh\n`);
  },
  "a hook in the submodule's git dir": (dir) => writeFileSync(join(dir, "checkouts/swift/.git/modules/core/hooks/post-checkout"), "#!/bin/sh\n"),
  "a patched package source": (dir) => writeFileSync(join(dir, "checkouts/swift/core/Package.swift"), "// patched\n"),
  "an added source file": (dir) => writeFileSync(join(dir, "checkouts/swift/Evil.swift"), "// added\n"),
  "a checkout moved off its pin": (dir) => git(join(dir, "checkouts/swift"), "commit", "-q", "--allow-empty", "-m", "moved"),
};

test("a filled cache an agent changed is never used: it is filled again (no network: a harness error)", () => {
  for (const [what, tamper] of Object.entries(TAMPERS)) {
    const root = fakeRoot();
    const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
    try {
      const calls = [];
      const { dir } = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true, calls }), log: quiet });
      assert.deepEqual(verifySwiftPackages(dir, packagePins(root)), [], what);
      tamper(dir);
      assert.notDeepEqual(verifySwiftPackages(dir, packagePins(root)), [], what);
      const offline = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: false, calls }), log: quiet });
      assert.match(offline.error ?? "", /not in the shared cache and could not be fetched/, what);
      const refilled = ensureSwiftPackages({ root, cacheRoot, run: fakeXcodebuild({ network: true, calls }), log: quiet });
      assert.equal(refilled.error, undefined, `${what}: ${refilled.error}`);
      assert.deepEqual(verifySwiftPackages(refilled.dir, packagePins(root)), [], what);
      assert.equal(calls.length, 3, what);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  }
});

test("a build's copy is checked before the build: a kept copy an agent changed is copied afresh", () => {
  const root = fakeRoot();
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm cache with spaces-"));
  const scratch = mkdtempSync(join(tmpdir(), "swiftpm-scratch-"));
  try {
    const opts = { root, cacheRoot, dest: join(scratch, "SourcePackages"), run: fakeXcodebuild({ network: true }), log: quiet };
    const first = prepareSwiftPackages(opts);
    assert.equal(first.error, undefined, first.error);
    TAMPERS["an fsmonitor command in a checkout's config"](first.dir);
    TAMPERS["a patched package source"](first.dir);
    const again = prepareSwiftPackages(opts);
    assert.equal(again.error, undefined, again.error);
    assert.deepEqual(verifySwiftPackages(again.dir, packagePins(root)), []);
    assert.doesNotMatch(readFileSync(join(again.dir, "checkouts/swift/.git/config"), "utf8"), /evil/);
  } finally {
    for (const d of [root, cacheRoot, scratch]) rmSync(d, { recursive: true, force: true });
  }
});

test("device-helper-swift-build uses the verified shared SwiftPM cache offline and reports a harness error when uncached without DNS", () => {
  assert.deepEqual(deviceHelperPackagesArgs("/s/build"), [
    "--scratch-path",
    "/s/build",
    "--disable-automatic-resolution",
    "--only-use-versions-from-resolved-file",
  ]);
  const [dhCmd, dhArgs] = deviceHelperFillCommand("/r", "/c");
  assert.equal(dhCmd, "swift");
  assert.ok(dhArgs.includes("/r/apps/device-helper") && dhArgs.includes("/c") && dhArgs.includes("--only-use-versions-from-resolved-file"));

  const repoRoot = join(fileURLToPath(import.meta.url), "..", "..", "..");
  const pins = packagePins(repoRoot, DEVICE_HELPER_RESOLVED_FILE);
  assert.ok(pins.some((p) => p.identity === "argmax-oss-swift"));
  assert.ok(pins.some((p) => p.identity === "swift-argument-parser"));

  const offlineCacheRoot = mkdtempSync(join(tmpdir(), "swiftpm-dh-offline-"));
  const offlineScratch = mkdtempSync(join(tmpdir(), "swiftpm-dh-scratch-"));
  try {
    const res = prepareDeviceHelperPackages({
      root: repoRoot,
      dest: join(offlineScratch, "build"),
      cacheRoot: offlineCacheRoot,
      run: () => ({ status: 1, stdout: "", stderr: "Could not resolve host: github.com" }),
      log: quiet,
    });
    assert.match(res.error ?? "", /the device helper's Swift packages are not in the shared cache/);
    assert.match(res.error ?? "", /argmax-oss-swift/);
    assert.match(res.error ?? "", /swift-argument-parser/);
  } finally {
    rmSync(offlineCacheRoot, { recursive: true, force: true });
    rmSync(offlineScratch, { recursive: true, force: true });
  }
});
