// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CAPTURE_BROWSERS, headlessShellRevision, prepareCaptureBrowser } from "./capture-browser.mjs";

const temps = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(d);
  return d;
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });

/** An installed @playwright/test + playwright-core in `root`'s node_modules, naming `revision`. */
function fakePlaywright(root, version, revision) {
  const test = join(root, "node_modules", "@playwright", "test");
  mkdirSync(test, { recursive: true });
  writeFileSync(join(test, "package.json"), JSON.stringify({ name: "@playwright/test", version, main: "index.js" }));
  writeFileSync(join(test, "index.js"), "");
  const core = join(root, "node_modules", "playwright-core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), JSON.stringify({ name: "playwright-core", version }));
  writeFileSync(join(core, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision }] }));
}

/** A repo whose main checkout has the capture browser installed (git-ignored), and a card worktree of it. */
function repoWithCardWorktree({ mainHasBrowser, mainRevision = "1255", lockedCore = null, mainCore = null }) {
  const main = temp("capture-main-");
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "e2e/.browsers/\nnode_modules/\n");
  writeFileSync(join(main, "package.json"), "{}\n");
  if (lockedCore !== null) {
    writeFileSync(
      join(main, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'\n\npackages:\n\n  '@playwright/test@${lockedCore}':\n    resolution: {}\n\n  playwright-core@${lockedCore}:\n    resolution: {}\n\nsnapshots:\n\n  playwright-core@${lockedCore}: {}\n`,
    );
  }
  if (mainCore !== null) fakePlaywright(main, mainCore, mainRevision);
  git(main, "add", ".");
  git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  if (mainHasBrowser) {
    const shell = join(main, CAPTURE_BROWSERS, `chromium_headless_shell-${mainRevision}`, "chrome-headless-shell-mac-arm64");
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, "chrome-headless-shell"), "");
    mkdirSync(join(main, CAPTURE_BROWSERS, "ffmpeg-1013"), { recursive: true });
  }
  const card = join(temp("capture-card-"), "wt");
  git(main, "worktree", "add", "-q", "-b", "card", card);
  return { main, card };
}

/** The revision and arch the tests' worktrees "launch" (auth-browser.ts's path). */
const SHELL = { revision: "1255", arch: "arm64" };
const SHELL_EXE = join(CAPTURE_BROWSERS, "chromium_headless_shell-1255", "chrome-headless-shell-mac-arm64", "chrome-headless-shell");

test("a card worktree gets the main checkout's capture browser: the phase 14 specs can run", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: true });
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS)), false, "a fresh worktree has none (git-ignored)");
  const lines = [];
  assert.equal(prepareCaptureBrowser({ root: card, ...SHELL, log: (l) => lines.push(l) }), true);
  assert.ok(
    existsSync(
      join(card, CAPTURE_BROWSERS, "chromium_headless_shell-1255", "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    ),
  );
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS, "ffmpeg-1013")), false, "only the headless shell is copied");
  assert.match(lines.join("\n"), /copying the capture browser \(chromium_headless_shell-1255\)/);
  // Already there: nothing copied again.
  assert.equal(prepareCaptureBrowser({ root: card, ...SHELL, log: () => assert.fail("copied twice") }), true);
});

test("the adapter decides 'capture browser installed' after copying it, not from the worktree alone", () => {
  const source = readFileSync(fileURLToPath(new URL("../board-e2e.mjs", import.meta.url)), "utf8");
  assert.match(source, /const captureBrowserInstalled = prepareCaptureBrowser\(\{ root \}\);/);
});

test("no capture browser in the main checkout either: not installed (its specs are skipped)", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: false });
  assert.equal(prepareCaptureBrowser({ root: card, ...SHELL, log: () => {} }), false);
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS)), false);
});

test("the main checkout itself: its own e2e/.browsers decides", () => {
  const { main } = repoWithCardWorktree({ mainHasBrowser: true });
  assert.equal(prepareCaptureBrowser({ root: main, ...SHELL, log: () => {} }), true);
  // An empty e2e/.browsers (a failed install) is not an installed capture browser.
  const bare = temp("capture-bare-");
  mkdirSync(join(bare, CAPTURE_BROWSERS), { recursive: true });
  assert.equal(prepareCaptureBrowser({ root: bare, mainCheckout: null, ...SHELL, log: () => {} }), false);
});

test("the main checkout has another revision than this worktree's Playwright launches: not copied, not installed", () => {
  // A card bumped Playwright: the main checkout's older build would only make the specs fail with
  // "executable doesn't exist" instead of being skipped.
  const { card } = repoWithCardWorktree({ mainHasBrowser: true, mainRevision: "1200" });
  const lines = [];
  assert.equal(prepareCaptureBrowser({ root: card, ...SHELL, log: (l) => lines.push(l) }), false);
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS, "chromium_headless_shell-1200")), false);
  assert.match(lines.join("\n"), /chromium_headless_shell-1200\) is not chromium_headless_shell-1255/);
});

test("a copy cut short (the dir without its executable) is copied again on the next run", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: true });
  const partial = join(card, CAPTURE_BROWSERS, "chromium_headless_shell-1255");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "INSTALLATION_COMPLETE"), "");
  assert.equal(prepareCaptureBrowser({ root: card, ...SHELL, log: () => {} }), true);
  assert.ok(existsSync(join(card, SHELL_EXE)));
  assert.equal(existsSync(join(partial, "INSTALLATION_COMPLETE")), false, "the partial dir was replaced");
});

test("the revision is the one this repo's Playwright names (auth-browser.ts reads the same browsers.json)", () => {
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  assert.match(String(headlessShellRevision(repo)), /^\d+$/);
  assert.equal(headlessShellRevision(temp("capture-noplaywright-")), null);
});

test("a fresh card worktree (no node_modules yet): the main checkout's Playwright names the revision when the lockfile pins it", () => {
  // board-e2e.mjs selects specs before its `pnpm install`: the revision cannot wait for the worktree's own.
  const { card } = repoWithCardWorktree({ mainHasBrowser: true, lockedCore: "1.65.1", mainCore: "1.65.1" });
  assert.equal(existsSync(join(card, "node_modules")), false);
  assert.equal(prepareCaptureBrowser({ root: card, arch: "arm64", log: () => {} }), true);
  assert.ok(existsSync(join(card, SHELL_EXE)));
});

test("a fresh card worktree whose lockfile pins another Playwright than the main checkout's: no revision, not installed", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: true, lockedCore: "1.66.0", mainCore: "1.65.1" });
  const lines = [];
  assert.equal(prepareCaptureBrowser({ root: card, arch: "arm64", log: (l) => lines.push(l) }), false);
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS)), false);
  assert.match(lines.join("\n"), /no capture browser revision/);
});

test("the worktree's own Playwright wins over the main checkout's", () => {
  const { main, card } = repoWithCardWorktree({ mainHasBrowser: true, lockedCore: "1.65.1", mainCore: "1.65.1" });
  fakePlaywright(card, "1.66.0", "1300");
  assert.equal(headlessShellRevision(card, main), "1300");
});
