import { expect, test } from "vite-plus/test";
import { IDLE_MS, nextIdleSince, parseBadShas, shouldUpdate, tailLines, type UpdateInputs } from "./decide.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const NOW = 1_000_000_000;

const base: UpdateInputs = {
  headSha: B,
  buildSha: A,
  liveRuns: 0,
  mergeInFlight: false,
  idleSince: NOW - IDLE_MS,
  badShas: new Set(),
  nowMs: NOW,
};

test("updates when HEAD moved and the board has been idle for 2 minutes", () => {
  expect(shouldUpdate(base)).toEqual({ kind: "update", sha: B });
  expect(shouldUpdate({ ...base, idleSince: NOW - IDLE_MS - 60_000 })).toEqual({ kind: "update", sha: B });
});

test("off without a build sha (dev run) or an unreadable HEAD", () => {
  expect(shouldUpdate({ ...base, buildSha: null })).toEqual({ kind: "off" });
  expect(shouldUpdate({ ...base, headSha: null })).toEqual({ kind: "off" });
});

test("up to date when HEAD is the build's commit, even while busy", () => {
  expect(shouldUpdate({ ...base, headSha: A, liveRuns: 3 })).toEqual({ kind: "up-to-date" });
});

test("a bad sha is never retried", () => {
  expect(shouldUpdate({ ...base, badShas: new Set([B]) })).toEqual({ kind: "bad-sha", sha: B });
  // Another (newer) HEAD is tried.
  expect(shouldUpdate({ ...base, badShas: new Set([A]) })).toEqual({ kind: "update", sha: B });
});

test("busy while a card run is live, a merge is in flight, or the idle clock is not started", () => {
  expect(shouldUpdate({ ...base, liveRuns: 1 })).toEqual({ kind: "busy", sha: B });
  expect(shouldUpdate({ ...base, mergeInFlight: true })).toEqual({ kind: "busy", sha: B });
  expect(shouldUpdate({ ...base, idleSince: null })).toEqual({ kind: "busy", sha: B });
});

test("waits out the rest of the 2 idle minutes", () => {
  expect(shouldUpdate({ ...base, idleSince: NOW - 30_000 })).toEqual({ kind: "wait-idle", sha: B, retryInMs: IDLE_MS - 30_000 });
  expect(shouldUpdate({ ...base, idleSince: NOW })).toEqual({ kind: "wait-idle", sha: B, retryInMs: IDLE_MS });
});

test("the idle clock resets on busy and keeps its start while idle", () => {
  expect(nextIdleSince(null, false, 5)).toBe(5);
  expect(nextIdleSince(5, false, 9)).toBe(5);
  expect(nextIdleSince(5, true, 9)).toBe(null);
  expect(nextIdleSince(null, true, 9)).toBe(null);
});

test("bad-shas file: full shas only", () => {
  expect(parseBadShas(`${A}\n\n  ${B}  \nnot-a-sha\n${"c".repeat(7)}\n`)).toEqual(new Set([A, B]));
});

test("tailLines keeps the last lines", () => {
  expect(tailLines("1\n2\n3\n4\n", 2)).toBe("3\n4");
  expect(tailLines("only", 5)).toBe("only");
});
