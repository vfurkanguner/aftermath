import { expect, test } from "vite-plus/test";
import { setWorktreesHome } from "../git/worktree-location.js";
import { namesAftermathPlace } from "../resources/sample.js";
import {
  type CommandRow,
  leftoverReason,
  liveWorktreesSet,
  ORPHAN_MIN_AGE_MS,
  orphanLeftovers,
  ownWorktrees,
  parseCommandRows,
  setLiveWorktrees,
  type SweepWorld,
} from "./orphan-suites.js";

test("a card worktree whose card's chat has a live turn is live, as one a run uses is", () => {
  // Follow-ups batch 4: the owner asks a Human Review card's chat to start the dev server; the turn
  // is not an engine run, but its backgrounded `pnpm dev` must survive while the turn is live.
  const rows = [
    { path: "/p/.aftermath/worktrees/run", cardId: "c-run", chats: ["t-run", null] },
    { path: "/p/.aftermath/worktrees/chat", cardId: "c-chat", chats: ["t-chat", null] },
    { path: "/p/.aftermath/worktrees/own-thread", cardId: "c-own", chats: [null, "t-own"] },
    { path: "/p/.aftermath/worktrees/idle", cardId: "c-idle", chats: ["t-idle", null] },
  ];
  const live = new Set(["t-chat", "t-own"]);
  const got = ownWorktrees(rows, new Set(["c-run"]), (t) => live.has(t));
  expect([...got.known].sort()).toEqual(["/p/.aftermath/worktrees/chat", "/p/.aftermath/worktrees/idle", "/p/.aftermath/worktrees/own-thread", "/p/.aftermath/worktrees/run"]);
  expect([...got.live].sort()).toEqual(["/p/.aftermath/worktrees/chat", "/p/.aftermath/worktrees/own-thread", "/p/.aftermath/worktrees/run"]);
  // The idle one is still judged: an orphan in it is taken.
  const world: SweepWorld = { dirExists: () => true, worktrees: got };
  expect(leftoverReason("node /p/.aftermath/worktrees/chat/node_modules/.bin/vite", world)).toBeNull();
  expect(leftoverReason("node /p/.aftermath/worktrees/idle/node_modules/.bin/vite", world)).not.toBeNull();
});

test("the engine's reader is cleared by its scope's finalizer, never a newer engine's", () => {
  const clearOld = setLiveWorktrees(() => Promise.resolve(null));
  const clearNew = setLiveWorktrees(() => Promise.resolve(null));
  // The old engine's teardown, after a new engine set its own: the new one stays.
  clearOld();
  expect(liveWorktreesSet()).toBe(true);
  clearNew();
  expect(liveWorktreesSet()).toBe(false);
});

/*
 * Hotfix 2026-12-09: the server's periodic sweep kills only orphaned (ppid 1), old processes that
 * name a dead place: a harness fake suite's deleted temp dir, a deleted `ae2e-*` dir or run output
 * dir, or a card worktree that is gone or has no live run.
 */

const NOW = Date.parse("2026-12-09T12:00:00Z");
const OLD = NOW - ORPHAN_MIN_AGE_MS - 1_000;
const SUITE = "/opt/node/bin/node /private/var/folders/x/T/whole-suite-AbC123/suite.cjs --output .aftermath/e2e/run";
const row = (over: Partial<CommandRow> = {}): CommandRow => ({ pid: 4242, ppid: 1, startedAt: OLD, command: SUITE, ...over });
const allGone: SweepWorld = { dirExists: () => false, worktrees: null };

test("an orphaned, old fake suite whose temp dir is gone is taken", () => {
  expect(orphanLeftovers([row()], NOW, allGone).map((r) => r.pid)).toEqual([4242]);
  // Not orphaned, too young, its dir still there, or pid 1: left alone.
  expect(orphanLeftovers([row({ ppid: 777 })], NOW, allGone)).toEqual([]);
  expect(orphanLeftovers([row({ startedAt: NOW - 60_000 })], NOW, allGone)).toEqual([]);
  expect(orphanLeftovers([row()], NOW, { dirExists: () => true, worktrees: null })).toEqual([]);
  expect(orphanLeftovers([row({ pid: 1 })], NOW, allGone)).toEqual([]);
});

test("other commands are never taken, even ones that mention a suite", () => {
  for (const command of [
    "/opt/node/bin/node /Users/me/project/suite.cjs --output x",
    "/opt/node/bin/node /tmp/whole-suite-AbC123/other.cjs --output x",
    "/usr/bin/vim /tmp/whole-suite-AbC123/suite.cjs --output x",
    "/opt/node/bin/node /tmp/whole-suite-AbC123/suite.cjs",
    "/Applications/Aftermath.app/Contents/MacOS/Aftermath",
    "/usr/sbin/syslogd",
    // A relative path names no place.
    "node e2e/run.mjs --output .aftermath/e2e/run-1",
  ]) {
    expect(orphanLeftovers([row({ command })], NOW, allGone)).toEqual([]);
  }
});

test("an e2e temp dir, a run output dir and a card worktree: taken only once dead", () => {
  const electron = "/w/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --user-data-dir=/var/T/ae2e-main-123-AbCdEf/profile";
  const worker = "/opt/node/bin/node /p/.aftermath/worktrees/card-a/node_modules/playwright/lib/worker.js";
  const app = "/opt/node/bin/node /p/.aftermath/worktrees/card-a/.aftermath/e2e/run-9/server.js";
  const A = "/p/.aftermath/worktrees/card-a";
  const B = "/p/.aftermath/worktrees/card-b";
  const world = (
    existing: ReadonlyArray<string>,
    own: { known: ReadonlyArray<string>; live: ReadonlyArray<string> } | null,
  ): SweepWorld => ({
    dirExists: (d) => existing.includes(d),
    worktrees: own === null ? null : { known: new Set(own.known), live: new Set(own.live) },
  });
  expect(leftoverReason(electron, world([], null))).toBe("e2e-temp");
  expect(leftoverReason(electron, world(["/var/T/ae2e-main-123-AbCdEf"], null))).toBeNull();
  expect(leftoverReason(app, world([A], { known: [A], live: [A] }))).toBe("run-output");
  expect(leftoverReason(worker, world([], null))).toBe("worktree-gone");
  // The worktree exists: taken only when it is this server's own and no live run of it uses it.
  expect(leftoverReason(worker, world([A], null))).toBeNull();
  expect(leftoverReason(worker, world([A], { known: [A, B], live: [A] }))).toBeNull();
  expect(leftoverReason(worker, world([A], { known: [A, B], live: [B] }))).toBe("worktree-idle");
});

test("a worktree this server does not know is never judged idle (another Aftermath's live run)", () => {
  // Review round 3: an e2e instance or a second dev server, with no runs and no such worktree,
  // must not kill the owner's live run's `nohup pnpm dev &` in its card worktree.
  const devServer = "/opt/node/bin/node /Users/me/repo/.aftermath/worktrees/card-x/node_modules/.bin/vite";
  const otherServer: SweepWorld = { dirExists: () => true, worktrees: { known: new Set(), live: new Set() } };
  expect(leftoverReason(devServer, otherServer)).toBeNull();
  expect(orphanLeftovers([row({ command: devServer })], NOW, otherServer)).toEqual([]);
});

test("the sweep reads `ps -o pid,ppid,lstart,command` rows", () => {
  const rows = parseCommandRows(
    ["  4242     1 Mon Dec  7 10:00:00 2026     " + SUITE, "garbage", "   12   1 Tue Dec  8 09:01:02 2026 /usr/sbin/syslogd"].join("\n"),
  );
  expect(rows.map((r) => [r.pid, r.ppid, r.command])).toEqual([
    [4242, 1, SUITE],
    [12, 1, "/usr/sbin/syslogd"],
  ]);
  expect(Number.isFinite(rows[0]?.startedAt)).toBe(true);
});

test("AFT-584: a card worktree at the new location (beside the data dir) is swept like one inside the project", () => {
  setWorktreesHome("/Users/me/Library/Application Support/Aftermath-worktrees");
  try {
    const home = "/Users/me/Library/Application Support/Aftermath-worktrees";
    // A path with a space: the home's own spelling is matched as a whole.
    const idle = `${home}/app-1a2b3c4d5e/idle`;
    const live = `${home}/app-1a2b3c4d5e/live`;
    const own = { known: new Set([idle, live]), live: new Set([live]) };
    const at = (dir: string) => `/opt/node/bin/node ${dir}/node_modules/.bin/vite --port 5173`;
    expect(leftoverReason(at(idle), { dirExists: () => true, worktrees: own })).toBe("worktree-idle");
    expect(leftoverReason(at(live), { dirExists: () => true, worktrees: own })).toBeNull();
    expect(leftoverReason(at(`${home}/app-1a2b3c4d5e/gone`), { dirExists: () => false, worktrees: null })).toBe("worktree-gone");
    // Another Aftermath's worktree (not in this server's set) is never judged idle.
    expect(leftoverReason(at(`${home}/other-9f9f9f9f9f/x`), { dirExists: () => true, worktrees: own })).toBeNull();
    // Nothing else under the home's parent counts.
    expect(leftoverReason(at("/Users/me/Library/Application Support/Other/x/y"), { dirExists: () => false, worktrees: null })).toBeNull();
    expect(namesAftermathPlace(at(idle))).toBe(true);
    expect(namesAftermathPlace(at("/Users/me/Library/Application Support/Other/x/y"))).toBe(false);
  } finally {
    setWorktreesHome(null);
  }
});
