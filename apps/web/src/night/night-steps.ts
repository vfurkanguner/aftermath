import type { ThreadMoveView } from "@aftermath/contracts";
import { moveOut, type Night, type NightStep, type NightThread, stepOf } from "./night";

/** Each thread of the night with how far it is. */
export function useNightSteps(night: Night | null, moves: ReadonlyArray<ThreadMoveView>): ReadonlyArray<{ readonly thread: NightThread; readonly move: ThreadMoveView | undefined; readonly step: NightStep }> {
  return (night?.threads ?? []).map((thread) => {
    const sent = night!.again?.[thread.threadId] ?? night!.at;
    const move = moveOut(sent, thread.threadId, moves);
    return { thread, move, step: stepOf(move, night!.refused?.[thread.threadId], Date.now() - sent) };
  });
}
