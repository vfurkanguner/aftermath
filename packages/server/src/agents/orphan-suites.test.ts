import { expect, test } from "vite-plus/test";
import { type CommandRow, leftoverReason, ORPHAN_MIN_AGE_MS, orphanLeftovers, parseCommandRows, type SweepWorld } from "./orphan-suites.js";

/*
 * Hotfix 2026-12-09: the server's periodic sweep kills only orphaned (ppid 1), old processes that
 * name a dead place: a harness fake suite's deleted temp dir, a deleted `ae2e-*` dir or run output
 * dir, or a card worktree that is gone or has no live run.
 */

const NOW = Date.parse("2026-12-09T12:00:00Z");
const OLD = NOW - ORPHAN_MIN_AGE_MS - 1_000;
const SUITE = "/opt/node/bin/node /private/var/folders/x/T/whole-suite-AbC123/suite.cjs --output .aftermath/e2e/run";
const row = (over: Partial<CommandRow> = {}): CommandRow => ({ pid: 4242, ppid: 1, startedAt: OLD, command: SUITE, ...over });
const allGone: SweepWorld = { dirExists: () => false, liveWorktrees: null };

test("an orphaned, old fake suite whose temp dir is gone is taken", () => {
  expect(orphanLeftovers([row()], NOW, allGone).map((r) => r.pid)).toEqual([4242]);
  // Not orphaned, too young, its dir still there, or pid 1: left alone.
  expect(orphanLeftovers([row({ ppid: 777 })], NOW, allGone)).toEqual([]);
  expect(orphanLeftovers([row({ startedAt: NOW - 60_000 })], NOW, allGone)).toEqual([]);
  expect(orphanLeftovers([row()], NOW, { dirExists: () => true, liveWorktrees: null })).toEqual([]);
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
  const world = (existing: ReadonlyArray<string>, live: ReadonlyArray<string> | null): SweepWorld => ({
    dirExists: (d) => existing.includes(d),
    liveWorktrees: live === null ? null : new Set(live),
  });
  expect(leftoverReason(electron, world([], null))).toBe("e2e-temp");
  expect(leftoverReason(electron, world(["/var/T/ae2e-main-123-AbCdEf"], null))).toBeNull();
  expect(leftoverReason(app, world(["/p/.aftermath/worktrees/card-a"], ["/p/.aftermath/worktrees/card-a"]))).toBe("run-output");
  expect(leftoverReason(worker, world([], null))).toBe("worktree-gone");
  // The worktree exists: taken only when the engine says no live run uses it.
  expect(leftoverReason(worker, world(["/p/.aftermath/worktrees/card-a"], null))).toBeNull();
  expect(leftoverReason(worker, world(["/p/.aftermath/worktrees/card-a"], ["/p/.aftermath/worktrees/card-a"]))).toBeNull();
  expect(leftoverReason(worker, world(["/p/.aftermath/worktrees/card-a"], ["/p/.aftermath/worktrees/card-b"]))).toBe("worktree-idle");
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
