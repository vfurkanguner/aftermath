import type { Machine, SshHost, ThreadMoveView } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { moveRows } from "./move-targets";
import { movesOf, moveStep } from "./moves";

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
