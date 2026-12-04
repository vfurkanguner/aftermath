// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { electronBinary, electronPackageDir, ensureElectron } from "./electron.mjs";

const temps = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix) => {
  // Real paths: the resolver returns them (macOS's /tmp is a link to /private/tmp).
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(d);
  return d;
};

const EXE = "Electron.app/Contents/MacOS/Electron";
const quiet = () => {};

/** A checkout whose apps/desktop resolves an `electron` package, with or without its binary. */
function checkout(prefix, { version = "45.5.0", binary = false } = {}) {
  const root = temp(prefix);
  mkdirSync(join(root, "apps/desktop"), { recursive: true });
  writeFileSync(join(root, "apps/desktop/package.json"), JSON.stringify({ name: "desktop" }));
  const pkg = join(root, "apps/desktop/node_modules/electron");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "electron", version }));
  writeFileSync(join(pkg, "install.js"), "");
  if (binary) putBinary(pkg);
  return { root, pkg };
}

function putBinary(pkg) {
  mkdirSync(join(pkg, "dist/Electron.app/Contents/MacOS"), { recursive: true });
  writeFileSync(join(pkg, "dist", EXE), "binary");
  writeFileSync(join(pkg, "path.txt"), EXE);
}

test("the package resolves as apps/desktop resolves it; the binary only once its installer ran", () => {
  const { root, pkg } = checkout("electron-resolve-");
  assert.equal(electronPackageDir(root), pkg);
  assert.equal(electronBinary(pkg), null, "no path.txt: not installed");
  writeFileSync(join(pkg, "path.txt"), EXE);
  assert.equal(electronBinary(pkg), null, "path.txt but no dist: not installed");
  putBinary(pkg);
  assert.equal(electronBinary(pkg), join(pkg, "dist", EXE));
  assert.equal(electronPackageDir(temp("electron-none-")), null);
});

test("the binary is there: nothing copied, nothing downloaded", () => {
  const { root } = checkout("electron-present-", { binary: true });
  const { root: main } = checkout("electron-main-", { binary: true });
  const missing = ensureElectron({
    root,
    mainCheckout: main,
    exec: () => assert.fail("downloaded"),
    log: () => assert.fail("logged a copy or download"),
  });
  assert.equal(missing, null);
});

test("missing: copied from the main checkout's same version, offline (no download)", () => {
  const { root, pkg } = checkout("electron-copy-");
  const { root: main } = checkout("electron-main-", { binary: true });
  // A half-written dist from an earlier, interrupted download is replaced, not merged into.
  mkdirSync(join(pkg, "dist/partial"), { recursive: true });
  const missing = ensureElectron({ root, mainCheckout: main, exec: () => assert.fail("downloaded"), log: quiet });
  assert.equal(missing, null);
  assert.equal(electronBinary(pkg), join(pkg, "dist", EXE));
  assert.equal(readFileSync(join(pkg, "dist", EXE), "utf8"), "binary");
  assert.equal(existsSync(join(pkg, "dist/partial")), false);
});

test("the main checkout has another version: Electron's own installer, never a mismatched copy", () => {
  const { root, pkg } = checkout("electron-version-");
  const { root: main } = checkout("electron-main-", { version: "44.0.0", binary: true });
  const calls = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd, timeout: opts.timeout });
    putBinary(pkg);
    return { status: 0 };
  };
  assert.equal(ensureElectron({ root, mainCheckout: main, exec, log: quiet }), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, process.execPath);
  assert.deepEqual(calls[0].args, [join(pkg, "install.js")]);
  assert.equal(calls[0].cwd, pkg);
  assert.ok(calls[0].timeout > 0, "the download has a time limit");
});

test("no copy and the download fails or hangs: a clear error before any spec runs", () => {
  const { root } = checkout("electron-fail-");
  const { root: main } = checkout("electron-main-");
  const failed = ensureElectron({ root, mainCheckout: main, exec: () => ({ status: 1 }), log: quiet });
  assert.match(failed, /Electron binary is not ready .*exited 1/);
  const hung = ensureElectron({ root, mainCheckout: null, exec: () => ({ status: null }), log: quiet });
  assert.match(hung, /timed out/);
  // An installer that exits 0 yet leaves no binary is not ready either.
  const empty = ensureElectron({ root, mainCheckout: null, exec: () => ({ status: 0 }), log: quiet });
  assert.match(empty, /not ready/);
});

test("no electron package at all: says to install the dependencies", () => {
  assert.match(ensureElectron({ root: temp("electron-nopkg-"), mainCheckout: null, log: quiet }), /pnpm install/);
});
