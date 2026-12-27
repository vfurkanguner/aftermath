import { MOVE_COPY, type MoveRefusal, type ThreadMoveView } from "@aftermath/contracts";

/* A thread's moves as plain data: which one is under way, which brought it back, and their words. */

export const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

const LIVE: ReadonlySet<ThreadMoveView["state"]> = new Set(["finishing", "preparing", "transferring", "importing", "committing"]);

export const isLiveMove = (m: ThreadMoveView): boolean => LIVE.has(m.state);

export const isOf = (m: ThreadMoveView, threadId: string): boolean => (m.direction === "out" ? m.threadId === threadId : m.sourceThreadId === threadId);

/** What a move is doing, in words. */
export const moveStep = (state: ThreadMoveView["state"], branch: boolean): string => {
  const steps = MOVE_COPY.steps;
  if (state === "transferring") return branch ? steps.transferringBranch : steps.transferring;
  if (state === "finishing") return steps.finishing;
  return state === "importing" ? steps.importing : state === "committing" ? steps.committing : steps.preparing;
};

/**
 * What `thread`'s moves come to, newest first: the move it is in, the one that brought it back from
 * where it went (`back`), and one that failed.
 */
export const movesOf = (moves: ReadonlyArray<ThreadMoveView>, threadId: string) => {
  const mine = moves.find((m) => isOf(m, threadId));
  const gone = moves.find((m) => m.direction === "out" && m.threadId === threadId && m.state === "done");
  const back = gone?.peerThreadId === undefined ? undefined : moves.find((m) => m.direction === "in" && m.sourceThreadId === gone.peerThreadId);
  return { mine, back };
};

/** Why a move was refused, in words. */
export const refusalOf = (error: unknown): string => {
  const reason = typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "ThreadMoveRefused" ? (error as { reason: MoveRefusal }).reason : "failed";
  return MOVE_COPY.errors[reason] ?? MOVE_COPY.errors.failed;
};
