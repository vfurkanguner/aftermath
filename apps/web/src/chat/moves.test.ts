import type { Machine, SshHost, ThreadMoveView } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { moveRows } from "./move-targets";
import { movesOf, moveStep, startingOf } from "./moves";

const view = (over: Partial<ThreadMoveView>): ThreadMoveView => ({
  moveId: "m",
  direction: "out",
  threadId: "t",
  sourceThreadId: "t",
  title: "T",
  peer: { name: "Studio", hostId: "h" },
  state: "done",
  bytesDone: 0,
  bytesTotal: 0,
  error: null,
  ...over,
});
const machine = (over: Partial<Machine>): Machine => ({ id: "h1", kind: "mac", name: "Studio", state: "done", route: "lan", routes: ["lan"], notices: [], problem: null, lastSeenAt: null, connected: true, ...over });

describe("a thread's moves", () => {
  test("a new thread is starting there until what it does there is known", () => {
    const waits = view({ state: "preparing", message: "Fix it", waits: "host" });
    expect(startingOf("moving", waits, null)).toBe(waits);
    // There now: the move no longer says the message, the last one seen does.
    expect(startingOf("moved", view({}), waits)?.message).toBe("Fix it");
    expect(startingOf("moved", view({}), null)).toBeNull();
    expect(startingOf("moved", view({ moveId: "other" }), waits)).toBeNull();
    expect(startingOf("moved", view({ away: { state: "working" } as ThreadMoveView["away"] }), waits)).toBeNull();
    // Its conversation keeps the message until the first turn is here, but not once it stopped there.
    expect(startingOf("moved", view({ away: { state: "working" } as ThreadMoveView["away"] }), waits, true)?.message).toBe("Fix it");
    expect(startingOf("moved", view({ away: { state: "failed" } as ThreadMoveView["away"] }), waits, true)).toBeNull();
    // The thread is ahead of its moves.
    expect(startingOf("moved", waits, waits)).toBe(waits);
    // The moves are ahead of the thread: the composer must not go for that moment.
    expect(startingOf("moving", view({ state: "failed" }), waits)?.message).toBe("Fix it");
    expect(startingOf("moving", view({ state: "cancelled" }), waits)?.message).toBe("Fix it");
    expect(startingOf("moving", view({ away: { state: "working" } as ThreadMoveView["away"] }), waits)?.message).toBe("Fix it");
    // Cancelled or failed: it rests here.
    expect(startingOf("moved", view({ state: "cancelled" }), waits)).toBeNull();
    expect(startingOf(undefined, waits, waits)).toBeNull();
  });

  test("the move that brought it back is found by the thread the other machine made", () => {
    const gone = view({ moveId: "away", peerThreadId: "there" });
    const back = view({ moveId: "home", direction: "in", threadId: "new", sourceThreadId: "there" });
    expect(movesOf([back, gone], "t")).toEqual({ mine: gone, back });
    expect(movesOf([gone], "t").back).toBeUndefined();
    // A move without the other thread's id (an older one) never claims an unrelated arrival.
    expect(movesOf([back, view({ moveId: "away" })], "t").back).toBeUndefined();
  });

  test("says what is copied: a branch only when the thread has one", () => {
    expect(moveStep("transferring", true)).toContain("branch");
    expect(moveStep("transferring", false)).not.toContain("branch");
    expect(moveStep("preparing", true)).toBe("Getting the thread ready");
  });
});

describe("where a thread can move", () => {
  test("each machine with its state: available, asleep (wakes first), offline (not offered)", () => {
    const rows = moveRows([machine({ id: "this", kind: "this-mac" }), machine({}), machine({ id: "off", kind: "server", state: "offline" }), machine({ id: "c", kind: "cloud", state: "asleep" })], []);
    expect(rows.map((r) => [r.value, r.state, r.target?.how ?? null])).toEqual([
      ["h1", "Available", "move"],
      ["off", "Offline", null],
      ["c", "Asleep", "wake"],
    ]);
  });

  test("an SSH host connects first; without a cloud host its row sets one up", () => {
    const rows = moveRows([], [{ alias: "box", state: "idle", machineId: null } as unknown as SshHost]);
    expect(rows.map((r) => [r.label, r.target?.how ?? null, r.setup ?? false])).toEqual([
      ["box", "ssh", false],
      ["Aftermath Cloud", null, true],
    ]);
  });
});
