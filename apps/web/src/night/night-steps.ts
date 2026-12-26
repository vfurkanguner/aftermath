import type { ThreadMoveView } from "@aftermath/contracts";
import { moveOut, type Night, type NightStep, type NightThread, stepOf } from "./night";
import { useNight } from "./night-store";

/** Each thread of the night with how far it is. */
export function useNightSteps(night: Night | null, moves: ReadonlyArray<ThreadMoveView>): ReadonlyArray<{ readonly thread: NightThread; readonly move: ThreadMoveView | undefined; readonly step: NightStep }> {
  const { refused, again } = useNight();
  return (night?.threads ?? []).map((thread) => {
    const move = moveOut(again[thread.threadId] ?? night!.at, thread.threadId, moves);
    return { thread, move, step: stepOf(move, refused[thread.threadId]) };
  });
}
