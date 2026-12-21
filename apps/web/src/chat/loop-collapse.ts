import { LOOP_NO_CHANGE_MARK, LOOP_NOTICE_PREFIX } from "@aftermath/contracts";
import type { TurnView } from "@/data/thread-view";

/** True when a completed turn carries a loop "no change" notice (AFT-586). */
export const isNoChangeLoopTurn = (turn: TurnView): boolean => {
  if (turn.state === "running") return false;
  return turn.parts.some(
    (p) =>
      p.kind === "notice" &&
      p.text.startsWith(LOOP_NOTICE_PREFIX) &&
      p.text.includes(`· ${LOOP_NO_CHANGE_MARK}`),
  );
};

export type GroupedTurnItem =
  | { readonly kind: "turn"; readonly index: number; readonly turn: TurnView }
  | { readonly kind: "no-change-group"; readonly key: string; readonly turns: ReadonlyArray<{ readonly index: number; readonly turn: TurnView }> };

/**
 * Collapses 2 or more consecutive "no change" loop turns into one expandable group.
 * A single "no change" turn stays expanded so the owner still sees the latest quiet run.
 */
export const groupLoopTurns = (turns: ReadonlyArray<TurnView>): ReadonlyArray<GroupedTurnItem> => {
  const out: GroupedTurnItem[] = [];
  let run: Array<{ readonly index: number; readonly turn: TurnView }> = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) out.push({ kind: "turn", index: run[0]!.index, turn: run[0]!.turn });
    else out.push({ kind: "no-change-group", key: `loop-nc:${run[0]!.turn.turnId}`, turns: run });
    run = [];
  };
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (isNoChangeLoopTurn(turn)) run.push({ index: i, turn });
    else {
      flush();
      out.push({ kind: "turn", index: i, turn });
    }
  }
  flush();
  return out;
};
