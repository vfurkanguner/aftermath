// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CAPTURE_BROWSERS, prepareCaptureBrowser } from "./capture-browser.mjs";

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

/** A repo whose main checkout has the capture browser installed (git-ignored), and a card worktree of it. */
function repoWithCardWorktree({ mainHasBrowser }) {
  const main = temp("capture-main-");
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "e2e/.browsers/\n");
  git(main, "add", ".gitignore");
  git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  if (mainHasBrowser) {
    const shell = join(main, CAPTURE_BROWSERS, "chromium_headless_shell-1255", "chrome-headless-shell-mac-arm64");
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, "chrome-headless-shell"), "");
    mkdirSync(join(main, CAPTURE_BROWSERS, "ffmpeg-1013"), { recursive: true });
  }
  const card = join(temp("capture-card-"), "wt");
  git(main, "worktree", "add", "-q", "-b", "card", card);
  return { main, card };
}

test("a card worktree gets the main checkout's capture browser: the phase 14 specs can run", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: true });
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS)), false, "a fresh worktree has none (git-ignored)");
  const lines = [];
  assert.equal(prepareCaptureBrowser({ root: card, log: (l) => lines.push(l) }), true);
  assert.ok(
    existsSync(
      join(card, CAPTURE_BROWSERS, "chromium_headless_shell-1255", "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    ),
  );
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS, "ffmpeg-1013")), false, "only the headless shell is copied");
  assert.match(lines.join("\n"), /copying the capture browser \(chromium_headless_shell-1255\)/);
  // Already there: nothing copied again.
  assert.equal(prepareCaptureBrowser({ root: card, log: () => assert.fail("copied twice") }), true);
});

test("the adapter decides 'capture browser installed' after copying it, not from the worktree alone", () => {
  const source = readFileSync(fileURLToPath(new URL("../board-e2e.mjs", import.meta.url)), "utf8");
  assert.match(source, /const captureBrowserInstalled = prepareCaptureBrowser\(\{ root \}\);/);
});

test("no capture browser in the main checkout either: not installed (its specs are skipped)", () => {
  const { card } = repoWithCardWorktree({ mainHasBrowser: false });
  assert.equal(prepareCaptureBrowser({ root: card, log: () => {} }), false);
  assert.equal(existsSync(join(card, CAPTURE_BROWSERS)), false);
});

test("the main checkout itself: its own e2e/.browsers decides", () => {
  const { main } = repoWithCardWorktree({ mainHasBrowser: true });
  assert.equal(prepareCaptureBrowser({ root: main, log: () => {} }), true);
  // An empty e2e/.browsers (a failed install) is not an installed capture browser.
  const bare = temp("capture-bare-");
  mkdirSync(join(bare, CAPTURE_BROWSERS), { recursive: true });
  assert.equal(prepareCaptureBrowser({ root: bare, mainCheckout: null, log: () => {} }), false);
});
