import { describe, expect, test } from "vite-plus/test";
import type { TurnView } from "@/data/thread-view";
import { groupLoopTurns, isNoChangeLoopTurn } from "./loop-collapse";

const turn = (id: string, notice?: string, state: TurnView["state"] = "completed"): TurnView =>
  ({
    turnId: id,
    userText: "check",
    state,
    parts: notice === undefined ? [] : [{ kind: "notice", seq: 1, text: notice }],
  }) as unknown as TurnView;

describe("loop no-change collapse (AFT-586)", () => {
  test("identifies completed loop no-change turns only", () => {
    expect(isNoChangeLoopTurn(turn("1", "Loop · no change · next run in 15 min: quiet"))).toBe(true);
    expect(isNoChangeLoopTurn(turn("2", "Loop · no change · next run in 15 min: quiet", "running"))).toBe(false);
    expect(isNoChangeLoopTurn(turn("3", "Loop · next run in 5 min: found a PR"))).toBe(false);
    expect(isNoChangeLoopTurn(turn("4"))).toBe(false);
  });

  test("collapses 2+ consecutive no-change runs and keeps singletons or normal turns intact", () => {
    const turns = [
      turn("a"),
      turn("b", "Loop · no change · next run in 10 min: quiet"),
      turn("c", "Loop · no change · next run in 20 min: still quiet"),
      turn("d", "Loop · next run in 5 min: deploy started"),
      turn("e", "Loop · no change · next run in 10 min: quiet"),
    ];
    const grouped = groupLoopTurns(turns);
    expect(grouped.map((g) => (g.kind === "turn" ? g.turn.turnId : `group(${g.turns.length})`))).toEqual([
      "a",
      "group(2)",
      "d",
      "e",
    ]);
  });
});
