import type { Thread, ThreadMoveView } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { copyingLine, hoursLine, morningOf, type Night, nightPhase, staysBecause, stepOf, usedLine, workingThreads } from "./night";

const night: Night = {
  at: 1000,
  hostId: "h",
  home: true,
  hoursLeft: 112,
  closed: true,
  seen: [],
  threads: ["a", "b", "c"].map((threadId) => ({ threadId, projectId: "p", title: threadId, agent: "claude" })),
};
const out = (threadId: string, over: Partial<ThreadMoveView> = {}): ThreadMoveView => ({
  moveId: `m-${threadId}`,
  direction: "out",
  threadId,
  sourceThreadId: threadId,
  title: threadId,
  peer: { name: "My cloud host", hostId: "h" },
  state: "done",
  bytesDone: 10,
  bytesTotal: 10,
  error: null,
  peerThreadId: `there-${threadId}`,
  at: 2000,
  ...over,
});
const back = (threadId: string, over: Partial<ThreadMoveView> = {}): ThreadMoveView => ({ ...out(threadId), direction: "in", moveId: `b-${threadId}`, threadId: `back-${threadId}`, sourceThreadId: `there-${threadId}`, ...over });

describe("which threads can go", () => {
  const t = (over: Partial<Thread>): Thread => ({ id: "x", status: "running", agent: "claude", parentThreadId: null, hidden: false, ...over }) as Thread;

  test("only the person's own that work here", () => {
    const threads = [t({ id: "yes" }), t({ status: "idle" }), t({ status: "awaiting-approval" }), t({ parentThreadId: "yes" }), t({ hidden: true }), t({ move: { state: "moved", peer: null } as never })];
    expect(workingThreads([{ threads }]).map((x) => x.id)).toEqual(["yes"]);
  });

  test("a board card's thread and an agent only this Mac has stay", () => {
    expect(staysBecause(t({}), "Claude")).toBeNull();
    expect(staysBecause(t({ card: {} as never }), "Claude")).toContain("board");
    expect(staysBecause(t({ repos: [{ id: "a", name: "a" }] }), "Claude")).toBe("Stays here. It works in several repositories");
    expect(staysBecause(t({ agent: "muse" as never }), "Muse")).toBe("Stays here. Muse works only on this Mac");
  });
});

describe("how far a thread is", () => {
  test("from the step it ends to working there", () => {
    expect(stepOf(undefined, undefined).kind).toBe("wait");
    expect(stepOf(out("a", { state: "finishing" }), undefined)).toEqual({ kind: "wait", text: "Finishing its step on this Mac" });
    expect(stepOf(out("a", { state: "transferring", bytesDone: 64, bytesTotal: 100 }), undefined)).toEqual({ kind: "copy", percent: 64 });
    expect(stepOf(out("a"), undefined)).toEqual({ kind: "there" });
  });

  test("one that stayed says why, and an agent that isn't signed in there can be connected", () => {
    expect(stepOf(undefined, "busy").kind).toBe("stayed");
    expect(stepOf(out("a", { state: "failed", error: "offline" }), undefined)).toEqual({ kind: "stayed", text: "The connection dropped while copying. Nothing was lost" });
    expect(stepOf(undefined, "agent-signed-out")).toEqual({ kind: "connect" });
  });

  test("the window waits for every one", () => {
    const there = { kind: "there" } as const;
    expect(nightPhase([there, { kind: "copy", percent: 1 }, { kind: "stayed", text: "" }])).toBe("moving");
    expect(nightPhase([there, there])).toBe("done");
    expect(nightPhase([there, { kind: "connect" }])).toBe("stayed");
  });

  test("what is copied", () => {
    expect(copyingLine(true, 4)).toBe("Copying the branch and 4 changed files");
    expect(copyingLine(true, 1)).toBe("Copying the branch and 1 changed file");
    expect(copyingLine(false, 4)).toBe("Copying the thread");
  });
});

describe("the morning", () => {
  test("nothing while this Mac was never closed, or once each was looked at", () => {
    const moves = [out("a", { away: { state: "done", line: "x" } })];
    expect(morningOf({ ...night, closed: false }, moves)).toBeNull();
    expect(morningOf({ ...night, seen: ["a"] }, moves)).toBeNull();
    expect(morningOf(null, moves)).toBeNull();
  });

  test("what needs an answer is first; a thread that came back opens where it is now", () => {
    const m = morningOf(night, [out("a", { away: { state: "done", line: "Word by word" } }), back("a"), out("b", { away: { state: "asking", line: "Which one?" } }), out("c", { away: { state: "failed", line: "Limit reached" } })])!;
    expect(m.returning).toBe(false);
    expect(m.rows.map((r) => [r.thread.threadId, r.state, r.line, r.openId])).toEqual([
      ["b", "asking", "Which one?", "b"],
      ["c", "stopped", "Limit reached", "c"],
      ["a", "back", "Word by word", "back-a"],
    ]);
  });

  test("while work is copied back, how far each is", () => {
    const m = morningOf(night, [out("a", { away: { state: "done", line: "x" } }), back("a"), out("b", { away: { state: "done", line: "y" } }), back("b", { state: "transferring", threadId: null, bytesDone: 38, bytesTotal: 100 })])!;
    expect(m.returning).toBe(true);
    expect(m.rows.map((r) => [r.state, r.percent])).toEqual([["back", null], ["returning", 38]]);
  });

  test("a move from another night is not this one's", () => {
    expect(morningOf(night, [out("a", { at: 10, away: { state: "done", line: "x" } })])).toBeNull();
  });
});

test("the hours", () => {
  expect(hoursLine(112.6)).toBe("Uses about 8 of your 112 hours");
  expect(hoursLine(3)).toBe("You have 3 hours left");
  expect(usedLine(112, 105)).toBe("7 hours used, 105 left");
  expect(usedLine(112, 111.8)).toBe("Less than an hour used, 111 left");
  expect(usedLine(3, 53)).toBeNull();
});

test("a thread nothing is known of long after it was sent stayed here", () => {
  expect(stepOf(undefined, undefined, 1000).kind).toBe("wait");
  expect(stepOf(undefined, undefined, 10 * 60_000).kind).toBe("stayed");
  expect(stepOf(undefined, "agent-signed-out", 10 * 60_000).kind).toBe("connect");
});
