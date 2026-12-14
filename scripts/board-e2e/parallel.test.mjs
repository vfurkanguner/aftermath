// node --test scripts/board-e2e/parallel.test.mjs
//
// Owner rule (2026-12-07): up to 3 e2e runs at once, each running only the tests its change
// affects. Here: the named exclusive lock makes only the specs of its own kind wait; the whole
// suite runs only for a stated reason, which the report says first; and the board's command (the
// "suite only" path runs the very same one) selects, never the whole suite, for an ordinary change.
import assert from "node:assert/strict";
import { spawn as rawSpawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";

/*
 * Hotfix 2026-12-09: every child a test starts runs in its own process group and is killed (its
 * whole group) after the test, passed, failed or timed out alike.
 */
// A child stays here until `afterEach` has killed its group, even after its own exit: a same-group
// grandchild that outlived it (a worker that ignored SIGTERM, a server it spawned) dies too
// (review round 3). The group id cannot be reused while any member lives, and `afterEach` runs
// seconds after the test, so `-pid` is still that child's group.
const live = new Set();
const spawn = (file, args, opts = {}) => {
  const c = rawSpawn(file, args, { ...opts, detached: true });
  live.add(c);
  return c;
};
afterEach(() => {
  for (const c of live) {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  live.clear();
});
import { fileURLToPath } from "node:url";
import { selectionNotes, selectSpecs, wholeSuiteReasons } from "./select.mjs";
import { testWaits, waitSummary } from "../board-test-wait.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOCK = join(root, "e2e", "helpers", "exclusive-lock.mjs");

/** A child that takes `name` (or none), notes when it got it, holds it `holdMs`, and exits. */
const RUNNER = `
import { acquireSync, release } from ${JSON.stringify(LOCK)};
const [name, holdMs] = process.argv.slice(1);
const asked = Date.now();
if (name !== "-") acquireSync(name, { pollMs: 50 });
const got = Date.now();
await new Promise((r) => setTimeout(r, Number(holdMs)));
if (name !== "-") release(name);
console.log(JSON.stringify({ asked, got, done: Date.now() }));
`;

const child = (name, holdMs, env) =>
  new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", RUNNER, name, String(holdMs)], { env });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
  });

test("an exclusive-lock spec waits only for its own kind; the rest of the runs go on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-locks-"));
  const env = { ...process.env, AFTERMATH_E2E_LOCK_DIR: dir };
  try {
    const HOLD = 800;
    const holder = child("device", HOLD, env);
    // Let the holder take it first.
    await new Promise((r) => setTimeout(r, 300));
    const [first, device, other, none] = await Promise.all([
      holder,
      child("device", 10, env),
      child("mic", 10, env),
      child("-", 10, env),
    ]);
    // The second device run waited for the first to give the lock back…
    assert.ok(device.got >= first.done - 20, `device got ${device.got}, holder done ${first.done}`);
    assert.ok(device.got - device.asked >= 200, "the second device run waited");
    // …while another kind of lock, and a run with none, did not wait at all.
    assert.ok(other.got - other.asked < 200, "another lock's run did not wait");
    assert.ok(none.got - none.asked < 50, "a run with no lock did not wait");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock whose owner died is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-locks-"));
  try {
    const { tryAcquire } = await import(LOCK);
    // A pid that is surely gone: a child that has exited.
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    assert.equal(tryAcquire("device", { dir, pid: Number(gone.stdout) }), true);
    assert.equal(tryAcquire("device", { dir }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const spec = (name, body) => ({ name, source: `import { x } from "./helpers/launch";\n${body}` });
const SPECS = [
  spec("phase-1.spec.ts", 'test("boots", () => {});'),
  spec("phase-2.spec.ts", 'test("toast", () => { getByTestId("start-toast-text"); });'),
  spec("phase-3.spec.ts", 'test("other", () => {});'),
  spec("phase-12-device.spec.ts", 'test("sim", () => {});'),
];
const change = (path, source = "", patch = null) => ({ path, source, patch });

test("an ordinary change runs only its tests, never the whole suite, and the report says so", () => {
  const s = selectSpecs({
    changed: [change("apps/web/src/x.tsx", 'export const X = () => <div data-testid="start-toast-text" />;')],
    specs: SPECS,
    captureBrowserInstalled: true,
  });
  assert.deepEqual(s.whole, []);
  assert.deepEqual(
    s.run.map((r) => r.name),
    ["phase-2.spec.ts"],
  );
  // The measure: the selection against the suite (3 runnable tests here).
  assert.match(
    selectionNotes(s)[0],
    /^Ran only the tests this change affects: 1 of the suite's 3 tests \(33 %\), in 1 spec\(s\); specs picked by name only: at most 8\.$/,
  );
  assert.deepEqual(s.suite, { specs: 3, tests: 3 });
});

test("a global input (the harness) or the boot path is stated, but a card never runs the whole suite for it", () => {
  for (const [path, why] of [
    ["e2e/run.mjs", /e2e\/run\.mjs changed: the e2e runner/],
    ["e2e/playwright.config.ts", /the Playwright config/],
    ["packages/server/src/boot.ts", /the server boot, the app's boot path/],
    ["apps/desktop/src/main.ts", /the desktop main process, the app's boot path/],
  ]) {
    const s = selectSpecs({ changed: [change(path)], specs: SPECS, captureBrowserInstalled: true, max: 1 });
    // 2026-12-13: the reason is kept, the whole suite is left to main's batch.
    assert.deepEqual(s.whole, [], path);
    assert.equal(s.deferred.length, 1, path);
    assert.match(s.deferred[0], why);
    assert.ok(s.run.every((r) => r.why.every((w) => w !== "whole suite")), path);
    assert.ok(selectionNotes(s).some((n) => n.startsWith("Not the whole suite on this card (")), path);
  }
  // The batch on main: every runnable spec, whole, past the cap; the device spec stays skipped.
  const s = selectSpecs({ changed: [], specs: SPECS, captureBrowserInstalled: true, max: 1, nightly: true });
  assert.deepEqual(
    s.run.map((r) => [r.name, r.tests]).sort(),
    [
      ["phase-1.spec.ts", null],
      ["phase-2.spec.ts", null],
      ["phase-3.spec.ts", null],
    ],
  );
  assert.deepEqual(s.dropped, []);
  assert.deepEqual(
    s.skipped.map((k) => k.name),
    ["phase-12-device.spec.ts"],
  );
  const notes = selectionNotes(s);
  assert.match(notes[0], /^Ran the whole suite \(3 tests\): /);
  assert.ok(notes.some((n) => /^Not run: phase-12-device\.spec\.ts: boots real simulators/.test(n)));
  // Global setup and teardown too.
  for (const path of ["e2e/helpers/global-setup.ts", "e2e/helpers/global-teardown.ts"])
    assert.match(wholeSuiteReasons([change(path)])[0] ?? "", /a global input of every test/);
  // A helper is never a global input, however many specs import it (owner 2026-12-09): its importers.
  const many = Array.from({ length: 30 }, (_, i) => ({
    name: `phase-x${i}.spec.ts`,
    source: `import { b } from "./helpers/board";\ntest("t", () => {});`,
  }));
  assert.deepEqual(wholeSuiteReasons([change("e2e/helpers/board.ts")], many), []);
  for (const path of ["e2e/helpers/launch.ts", "e2e/helpers/target.ts"])
    assert.deepEqual(wholeSuiteReasons([change(path)]), [], path);
});

test("the cap, when hit, is in the report (specs picked by name only)", () => {
  const specs = Array.from({ length: 4 }, (_, i) => ({
    name: `phase-${i + 1}.spec.ts`,
    source: `test("t${i}", () => { getByTestId("composer-thing"); });`,
  }));
  // Named by 4 specs would be generic (> 3): two names, two specs each.
  specs[2].source = specs[2].source.replace("composer-thing", "composer-other");
  specs[3].source = specs[3].source.replace("composer-thing", "composer-other");
  const s = selectSpecs({
    changed: [change("apps/web/src/x.tsx", '<a data-testid="composer-thing" /><b data-testid="composer-other" />')],
    specs,
    captureBrowserInstalled: true,
    max: 2,
  });
  assert.equal(s.run.length, 2);
  assert.equal(s.dropped.length, 2);
  assert.ok(selectionNotes(s).some((n) => /^Not run \(over the 2-spec cap\): /.test(n)));
});

test("the board's command selects (the 'suite only' path runs this same command)", () => {
  // --dry-run: no build, no Electron; only the selection this worktree's change gets.
  const r = spawnSync(process.execPath, [join(root, "scripts", "board-e2e.mjs"), "--dry-run"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf("\n{") + 1));
  assert.ok(Array.isArray(json.whole), "the selection says whether (and why) the whole suite runs");
  assert.ok(Array.isArray(json.notes) && json.notes.length > 0);
  assert.match(json.notes.find((n) => /^(Ran |No test maps|Every affected)/.test(n)) ?? "", /^(Ran |No test maps|Every affected)/);
  if (json.whole.length === 0) assert.ok(json.dropped.length === 0 || json.run.length >= json.max, "capped");
  assert.ok(json.suite.tests > 0, "the selection is measured against the suite");
  assert.ok(Array.isArray(json.quarantined), "quarantined tests are listed");
});

test("a stale lock is taken over by exactly one of the runs that saw its dead owner", async () => {
  // Review finding 3: contenders racing for a dead owner's lock must not both end up holding it.
  const RACER = `
import { tryAcquire } from ${JSON.stringify(LOCK)};
const [dir, at] = process.argv.slice(1);
while (Date.now() < Number(at)) {}
console.log(tryAcquire("device", { dir }) ? "won" : "lost");
// Alive until every racer has answered (the test closes stdin): a winner that exited at once would
// leave a dead holder, which a slower racer may rightly take over (review 4, finding 3).
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), "e2e-locks-"));
    try {
      const { tryAcquire } = await import(LOCK);
      const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
      assert.equal(tryAcquire("device", { dir, pid: Number(gone.stdout) }), true);
      const at = Date.now() + 700;
      const racers = [];
      const results = await Promise.all(
        Array.from(
          { length: 6 },
          () =>
            new Promise((resolve, reject) => {
              const c = spawn(process.execPath, ["--input-type=module", "-e", RACER, dir, String(at)]);
              racers.push(c);
              let out = "";
              c.stdout.on("data", (d) => {
                out += d;
                if (out.includes("\n")) resolve(out.trim());
              });
              c.on("error", reject);
              c.on("close", () => resolve(out.trim()));
            }),
        ),
      );
      // Every racer answered while all were alive; now they may go.
      await Promise.all(racers.map((c) => new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : (c.on("close", r), c.stdin.end())))));
      assert.equal(results.filter((r) => r === "won").length, 1, `round ${round}: ${results.join(",")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the wait from approval to test start: from the approving review's end, else the request", () => {
  const runs = [
    { cardId: "a", kind: "review", state: "completed", requestedAt: "2026-12-06T23:00:00Z", startedAt: "2026-12-06T23:00:01Z", endedAt: "2026-12-06T23:03:00Z" },
    { cardId: "a", kind: "test", state: "completed", requestedAt: "2026-12-06T23:03:01Z", startedAt: "2026-12-07T00:01:00Z", endedAt: "2026-12-07T00:20:00Z" },
    { cardId: "b", kind: "test", state: "completed", requestedAt: "2026-12-07T10:00:00Z", startedAt: "2026-12-07T10:00:06Z", endedAt: null },
    { cardId: "c", kind: "test", state: "queued", requestedAt: "2026-12-07T10:00:00Z", startedAt: null, endedAt: null },
  ];
  const waits = testWaits(runs);
  assert.deepEqual(
    waits.map((w) => [w.cardId, w.waitMs, w.since]),
    [
      ["a", 58 * 60_000, "review"],
      ["b", 6_000, "request"],
    ],
  );
  assert.deepEqual(waitSummary(waits), { count: 2, medianMs: 6_000, p90Ms: 58 * 60_000, maxMs: 58 * 60_000 });
  assert.equal(testWaits(runs, { since: "2026-12-07T05:00:00Z" }).length, 1);
});

test("a lock whose pid was reused by another process is stale (its owner started at another time)", async () => {
  const { tryAcquire } = await import(LOCK);
  // The start time `ps` would report, fixed here (the sandbox may forbid `ps`).
  const STARTED = Date.parse("2026-12-07T10:00:00Z");
  const startOf = () => STARTED;
  const dir = mkdtempSync(join(tmpdir(), "e2e-locks-"));
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  try {
    await new Promise((r) => setTimeout(r, 200));
    // A live process holds the pid, but the record says its owner started an hour earlier.
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dir, "device.lock"));
    writeFileSync(
      join(dir, "device.lock", "owner.json"),
      JSON.stringify({ pid: sleeper.pid, started: STARTED - 3_600_000, name: "device" }),
    );
    // Same start time: the owner still runs, the lock is held.
    writeFileSync(join(dir, "device.lock", "owner.json"), JSON.stringify({ pid: sleeper.pid, started: STARTED, name: "device" }));
    assert.equal(tryAcquire("device", { dir, startOf }), false);
    // Another start time: the pid was reused, the lock is stale and taken over.
    writeFileSync(
      join(dir, "device.lock", "owner.json"),
      JSON.stringify({ pid: sleeper.pid, started: STARTED - 3_600_000, name: "device" }),
    );
    assert.equal(tryAcquire("device", { dir, startOf }), true);
  } finally {
    sleeper.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wait for a lock that never frees ends with a timeout naming its holder, never hangs", async () => {
  const { acquireSync, LockTimeout, tryAcquire } = await import(LOCK);
  const dir = mkdtempSync(join(tmpdir(), "e2e-locks-"));
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(tryAcquire("device", { dir, pid: holder.pid }), true);
    assert.throws(
      () => acquireSync("device", { dir, pollMs: 50, timeoutMs: 300 }),
      (e) => e instanceof LockTimeout && new RegExp(`held by pid ${holder.pid}`).test(e.message),
    );
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs that share the Mac share its workers: 4 alone, 2 of two, 1 of three; the caller's own count wins", async () => {
  const { workersEnvOf, workersFor } = await import("./workers.mjs");
  assert.equal(workersFor(1), null);
  assert.equal(workersFor(Number.NaN), null);
  assert.equal(workersFor(2), 2);
  assert.equal(workersFor(3), 1);
  assert.equal(workersFor(8), 1);
  assert.deepEqual(workersEnvOf({ E2E_PARALLEL_RUNS: "3" }), { workers: 1, env: { AFTERMATH_E2E_WORKERS: "1" } });
  assert.deepEqual(workersEnvOf({ E2E_PARALLEL_RUNS: "1" }), { workers: null, env: {} });
  assert.deepEqual(workersEnvOf({}), { workers: null, env: {} });
  assert.deepEqual(workersEnvOf({ E2E_PARALLEL_RUNS: "3", AFTERMATH_E2E_WORKERS: "4" }), { workers: null, env: {} });
});
