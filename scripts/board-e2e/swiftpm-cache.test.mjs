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
import {
  MARKER,
  RESOLVED_FILE,
  cacheKey,
  copySwiftPackages,
  ensureSwiftPackages,
  fillCommand,
  packagePins,
  packagesArgs,
  prepareSwiftPackages,
} from "./swiftpm-cache.mjs";

const PHOSPHOR = "https://github.com/phosphor-icons/swift";

/** A checkout with the app's Package.resolved (Phosphor 2.1.0, as in the repo). */
function fakeRoot(version = "2.1.0", revision = "9a9467181782bbe319ad4935d0993c77cd8a5fbc") {
  const root = mkdtempSync(join(tmpdir(), "swiftpm-root-"));
  mkdirSync(join(root, RESOLVED_FILE, ".."), { recursive: true });
  writeFileSync(
    join(root, RESOLVED_FILE),
    JSON.stringify({ pins: [{ identity: "swift", kind: "remoteSourceControl", location: PHOSPHOR, state: { revision, version } }], version: 3 }),
  );
  return root;
}

const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "protocol.file.allow=always", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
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
    assert.deepEqual(packagePins(a), [{ identity: "swift", location: PHOSPHOR, version: "2.1.0", revision: "9a9467181782bbe319ad4935d0993c77cd8a5fbc" }]);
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
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm-cache-"));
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
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm-cache-"));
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
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm-cache-"));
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
  const cacheRoot = mkdtempSync(join(tmpdir(), "swiftpm-cache-"));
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
