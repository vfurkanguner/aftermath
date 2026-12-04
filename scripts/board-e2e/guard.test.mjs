// node --test scripts/board-e2e/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { artifactGuard } from "./artifacts.mjs";
import { needsWebFixture, prepareWebFixture, WEB_FIXTURE } from "./web-fixture.mjs";

const ARTIFACTS_MODULE = fileURLToPath(new URL("./artifacts.mjs", import.meta.url));
const temps = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};

const COMMITTED = {
  "phase-1/report.json": '{"tests":1}\n',
  "phase-1/shot.png": "png-bytes",
  "phase-13/sub/evidence.json": '{"ok":true}\n',
};

/** A repo with committed e2e/artifacts. */
function repo() {
  const root = temp("guard-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  for (const [rel, body] of Object.entries(COMMITTED)) {
    mkdirSync(join(root, "e2e/artifacts", rel, ".."), { recursive: true });
    writeFileSync(join(root, "e2e/artifacts", rel), body);
  }
  writeFileSync(join(root, ".gitignore"), "e2e/.board-e2e*/\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

/** What a run does to the tree: wipes it, then writes new files. */
function simulateRun(root) {
  rmSync(join(root, "e2e/artifacts"), { recursive: true, force: true });
  mkdirSync(join(root, "e2e/artifacts/phase-1"), { recursive: true });
  writeFileSync(join(root, "e2e/artifacts/phase-1/report.json"), '{"rewritten":true}\n');
  writeFileSync(join(root, "e2e/artifacts/phase-1/new.png"), "new");
}

const status = (root) =>
  execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
const read = (root, rel) => readFileSync(join(root, "e2e/artifacts", rel), "utf8");

test("clean tree: restored to the commit, the record removed, no staging left", () => {
  const root = repo();
  const g = artifactGuard({ root });
  assert.equal(g.guard(), false);
  assert.ok(g.stateDir.includes(".git"), "the record lives in the git dir");
  simulateRun(root);
  assert.deepEqual(g.restore(), { ok: true });
  assert.equal(status(root), "");
  assert.equal(g.pending(), false);
  assert.deepEqual(readdirSync(join(root, "e2e")).sort(), ["artifacts"]);
});

for (const step of ["staged", "moved-old", "swapped"]) {
  test(`a SIGKILL mid-restore (${step}) loses nothing: the next run repairs the tree`, () => {
    const root = repo();
    artifactGuard({ root }).guard();
    simulateRun(root);
    // The restore, in its own process, killed outright at `step`.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { artifactGuard } from ${JSON.stringify(ARTIFACTS_MODULE)};
         artifactGuard({ root: process.argv[1], faultAt: (s) => { if (s === process.argv[2]) process.kill(process.pid, "SIGKILL"); } }).restore();`,
        root,
        step,
      ],
      { encoding: "utf8" },
    );
    assert.equal(child.signal, "SIGKILL");
    const next = artifactGuard({ root });
    assert.equal(next.pending(), true, "the record survived the kill");
    assert.deepEqual(next.restore(), { ok: true });
    assert.equal(status(root), "");
    assert.equal(next.pending(), false);
    assert.deepEqual(readdirSync(join(root, "e2e")).sort(), ["artifacts"]);
  });
}

test("a tree the card had changed comes back changed, untracked files too", () => {
  const root = repo();
  writeFileSync(join(root, "e2e/artifacts/phase-1/report.json"), '{"card":"edit"}\n');
  writeFileSync(join(root, "e2e/artifacts/phase-1/added.png"), "added");
  const before = status(root);
  const g = artifactGuard({ root });
  assert.equal(g.guard(), true);
  simulateRun(root);
  assert.deepEqual(g.restore(), { ok: true });
  assert.equal(status(root), before);
  assert.equal(read(root, "phase-1/report.json"), '{"card":"edit"}\n');
  assert.equal(read(root, "phase-1/added.png"), "added");
  assert.equal(existsSync(join(root, "e2e/artifacts/phase-1/new.png")), false);
});

test("a stopped run keeps its record; the next run restores again (late writes undone)", () => {
  const root = repo();
  const g = artifactGuard({ root });
  g.guard();
  simulateRun(root);
  assert.deepEqual(g.restore({ keepMarker: true }), { ok: true });
  assert.equal(g.pending(), true);
  // The stopped suite's children write once more after the restore.
  writeFileSync(join(root, "e2e/artifacts/phase-1/late.png"), "late");
  const next = artifactGuard({ root });
  assert.deepEqual(next.restore(), { ok: true });
  assert.equal(status(root), "");
  assert.equal(next.pending(), false);
});

test("a missing pre-run copy fails the restore and keeps the record", () => {
  const root = repo();
  writeFileSync(join(root, "e2e/artifacts/phase-1/report.json"), "dirty");
  const g = artifactGuard({ root });
  g.guard();
  rmSync(join(g.stateDir, "artifacts"), { recursive: true });
  const r = g.restore();
  assert.equal(r.ok, false);
  assert.match(r.error, /copy of e2e\/artifacts is missing/);
  assert.equal(g.pending(), true);
});

// ---------------------------------------------------------------- the e2e-web fixture

test("only specs that drive the fixture web project need it", () => {
  assert.equal(needsWebFixture([`const repo = makeE2eRepo();`]), true);
  assert.equal(needsWebFixture([`ensureE2eProjectInstalled();`, ""]), true);
  assert.equal(needsWebFixture([`getByTestId("start-toast")`]), false);
});

/** A worktree whose fixture has its dependencies (and playwright-core), and a main checkout. */
function fixtureDirs({ mainWebkit }) {
  const root = temp("fixture-root-");
  const fixture = join(root, WEB_FIXTURE);
  mkdirSync(join(fixture, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(fixture, "node_modules/.bin/e2e"), "");
  mkdirSync(
    join(fixture, "node_modules/.pnpm/playwright-core@1.65.1/node_modules/playwright-core"),
    { recursive: true },
  );
  writeFileSync(
    join(fixture, "node_modules/.pnpm/playwright-core@1.65.1/node_modules/playwright-core/cli.js"),
    "",
  );
  const main = temp("fixture-main-");
  if (mainWebkit) {
    mkdirSync(join(main, WEB_FIXTURE, ".browsers/webkit-2200/Playwright.app"), { recursive: true });
    writeFileSync(join(main, WEB_FIXTURE, ".browsers/webkit-2200/INSTALLATION_COMPLETE"), "");
  }
  return { root, main, browsers: join(fixture, ".browsers") };
}

test("WebKit is copied from the main checkout when it has it: no install", () => {
  const { root, main, browsers } = fixtureDirs({ mainWebkit: true });
  const calls = [];
  const missing = prepareWebFixture({
    root,
    mainCheckout: main,
    exec: (...a) => (calls.push(a), { status: 1 }),
    log: () => {},
  });
  assert.equal(missing, null);
  assert.deepEqual(calls, []);
  assert.ok(existsSync(join(browsers, "webkit-2200/INSTALLATION_COMPLETE")));
});

test("no WebKit anywhere: installed once, into the fixture's browsers dir", () => {
  const { root, main, browsers } = fixtureDirs({ mainWebkit: false });
  const calls = [];
  const exec = (cmd, args, opts) => {
    calls.push({ args, path: opts.env.PLAYWRIGHT_BROWSERS_PATH, timeout: opts.timeout });
    mkdirSync(join(browsers, "webkit-2200"), { recursive: true });
    return { status: 0 };
  };
  assert.equal(prepareWebFixture({ root, mainCheckout: main, exec, log: () => {} }), null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(1), ["install", "webkit"]);
  assert.equal(calls[0].path, browsers);
  assert.ok(calls[0].timeout > 0, "the install has a time limit");
  // Ready now: a second call does nothing.
  assert.equal(
    prepareWebFixture({
      root,
      mainCheckout: main,
      exec: () => assert.fail("installed twice"),
      log: () => {},
    }),
    null,
  );
});

test("an install that fails or hangs is a clear error, before any spec runs", () => {
  const { root, main } = fixtureDirs({ mainWebkit: false });
  const failed = prepareWebFixture({
    root,
    mainCheckout: main,
    exec: () => ({ status: 1 }),
    log: () => {},
  });
  assert.match(failed, /WebKit could not be installed .*exited 1/);
  const hung = prepareWebFixture({
    root,
    mainCheckout: main,
    exec: () => ({ status: null }),
    log: () => {},
  });
  assert.match(hung, /timed out/);
});
