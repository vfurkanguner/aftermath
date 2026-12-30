import { OUTSIDE_EMPTY, type OutsideKind, type OutsideState, type OutsideTurn } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useSyncExternalStore } from "react";
import { onConnected } from "@/data/connection";

/* Outside agents as this Mac's server tells them; watched once by the app (`OutsidePrompt`). */

let state: OutsideState = OUTSIDE_EMPTY;
let turns: ReadonlyMap<string, OutsideTurn> = new Map();
const listeners = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const watchOutside = (): (() => void) =>
  onConnected((client) =>
    Stream.runForEach(client.WatchOutsideAgents({}), (next) =>
      Effect.sync(() => {
        state = next;
        turns = new Map(next.turns.map((t) => [t.turnId, t]));
        for (const l of listeners) l();
      }),
    ).pipe(Effect.ignore),
  );

export const useOutside = (): OutsideState => useSyncExternalStore(subscribe, () => state);
/** The outside agent whose message opened a turn. */
export const useOutsideTurn = (turnId: string | undefined): OutsideTurn | undefined => useSyncExternalStore(subscribe, () => (turnId === undefined ? undefined : turns.get(turnId)));

const inTerminal = (kind: OutsideKind): boolean => kind === "claude-code" || kind === "codex" || kind === "terminal";
/** "Claude Code in your terminal", "Cursor", "your terminal". */
export const outsideFrom = (kind: OutsideKind, name: string): string => (kind === "terminal" ? "your terminal" : inTerminal(kind) ? `${name} in your terminal` : name);
export const outsidePlace = (kind: OutsideKind): string => (inTerminal(kind) && kind !== "terminal" ? "From your terminal on this Mac." : "On this Mac.");

const DAY_MS = 86_400_000;
const midnight = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);
/** When an agent was last heard from: "Now", "Today", "Yesterday", "3 days ago". */
export const heardFrom = (at: number, now: number): string => {
  if (now - at < 5 * 60_000) return "Now";
  const days = Math.round((midnight(now) - midnight(at)) / DAY_MS);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : `${days} days ago`;
};
