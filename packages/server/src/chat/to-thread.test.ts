import { expect, test } from "vite-plus/test";
import type { ThreadRow } from "../db/threads.js";
import { toThread } from "./chat-service.js";

/*
 * Thread move (phase-14-link › thread-move-pull): the workspace view is what every window reads a
 * thread's move from (the "Moved to …" banner where its composer was). A stored move must reach it.
 */

const row = {
  id: "t1",
  projectId: "p1",
  title: "Move me",
  agent: "claude",
  model: "haiku",
  permissionMode: "auto",
  accountId: "claude-default",
  sandbox: "on",
  createdAt: "2026-12-13T00:00:00.000Z",
  updatedAt: "2026-12-13T00:00:00.000Z",
  parentThreadId: null,
  hidden: false,
} as unknown as ThreadRow;

test("a moved thread's workspace view carries its move (state and peer)", () => {
  const moved = toThread({ ...row, move: { state: "moved", peer: { name: "Studio", hostId: "H1" } } }, "idle", false);
  expect(moved.move).toEqual({ state: "moved", peer: { name: "Studio", hostId: "H1" } });
});

test("a thread that never moved has no move in its view", () => {
  expect(toThread(row, "idle", false).move).toBeUndefined();
  expect("move" in toThread(row, "idle", false)).toBe(false);
});

test("AFT-642: the workspace view carries the thread's effort; none without one", () => {
  expect(toThread({ ...row, effort: "max" }, "idle", false).effort).toBe("max");
  expect("effort" in toThread(row, "idle", false)).toBe(false);
});
