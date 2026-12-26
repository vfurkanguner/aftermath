import { Effect } from "effect";

/*
 * How many agents work at once on a cloud host: its package's number, as the control plane answers it.
 * A turn takes a place before its agent starts and gives it back when it ends; one too many waits, in
 * the order they came. A turn that waits for a person (an approval, a question) uses no place: four
 * open questions must not hold back a fifth thread. It goes on once answered even if that makes one more.
 */

const LOOK_EVERY_MS = 1_000;

export const makePlaces = (o: {
  /** Undefined: no limit. */
  readonly limit: () => number | undefined;
  /** Whether the thread's turn waits for a person right now. */
  readonly resting: (threadId: string) => boolean;
  readonly everyMs?: number;
}) => {
  const inside = new Map<string, string>();
  const waiting: string[] = [];
  const working = () => [...inside.values()].filter((threadId) => !o.resting(threadId)).length;
  const full = () => {
    const limit = o.limit();
    return limit !== undefined && working() >= limit;
  };
  return {
    /**
     * Waits until the turn may start; true: it has its place (at once, if it had one). `told` runs once
     * when it has to wait, `waited` at every look; it gives up when `stopped`.
     */
    enter: (turn: {
      readonly turnId: string;
      readonly threadId: string;
      readonly told: (limit: number) => Effect.Effect<void>;
      readonly waited: (ms: number) => void;
      readonly stopped: () => boolean;
    }): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const { turnId, threadId } = turn;
        if (inside.has(turnId)) return true;
        const everyMs = o.everyMs ?? LOOK_EVERY_MS;
        const mayGo = () => (waiting.length === 0 || waiting[0] === turnId || o.limit() === undefined) && !full();
        if (!mayGo()) {
          waiting.push(turnId);
          yield* turn.told(o.limit() ?? 1);
          while (!mayGo()) {
            if (turn.stopped()) return false;
            yield* Effect.sleep(everyMs);
            turn.waited(everyMs);
          }
        }
        inside.set(turnId, threadId);
        return true;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const at = waiting.indexOf(turn.turnId);
            if (at >= 0) waiting.splice(at, 1);
          }),
        ),
      ),
    leave: (turnId: string): void => void inside.delete(turnId),
  };
};

export const placeNotice = (limit: number): string => `This cloud host runs ${limit} agents at once. This thread starts when one of them is done.`;
