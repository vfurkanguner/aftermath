import { type Machine, MOVE_COPY, type MoveRefusal, type ThreadMoveView } from "@aftermath/contracts";

/* A thread's moves as plain data: which one is under way, which brought it back, and their words. */

export const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

/** What a message on its way waits for, once it takes long: its machine to wake, or to answer. */
export const reachingWords = (machine: Pick<Machine, "kind" | "name" | "cloud"> | undefined): string => {
  const words = MOVE_COPY.there;
  if (machine === undefined) return words.reaching;
  const name = machine.kind === "cloud" ? MOVE_COPY.picker.cloud : machine.name;
  const state = machine.cloud?.state;
  return fill(state === "asleep" || state === "waking" ? words.waking : words.reachingName, { name });
};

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

/**
 * A new thread on its way to the machine it starts on, with its first message, until what it does
 * there is known here. `before`: the same as last seen, since the message is gone once it is there. The
 * thread and its moves are told apart: until the thread itself has left "moving", it still starts.
 * `empty`: for a conversation with nothing in it here, which starts until its first turn is here too.
 */
export const startingOf = (state: "moving" | "moved" | "arriving" | undefined, mine: ThreadMoveView | undefined, before: ThreadMoveView | null, empty = false): ThreadMoveView | null => {
  if (state === undefined || mine === undefined || (mine.away !== undefined && state !== "moving" && !(empty && mine.away.state === "working"))) return null;
  if (mine.message !== undefined) return mine;
  return (state === "moving" || mine.state === "done") && before?.message !== undefined && before.moveId === mine.moveId ? { ...mine, message: before.message } : null;
};

/** Why a move was refused, in words. */
export const refusalOf = (error: unknown): string => {
  const reason = typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "ThreadMoveRefused" ? (error as { reason: MoveRefusal }).reason : "failed";
  return MOVE_COPY.errors[reason] ?? MOVE_COPY.errors.failed;
};
