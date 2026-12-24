import type { ThreadView } from "@/data/thread-view";

/** Under this there is plenty of room, and nothing to decide. */
const SHOWN_FROM = 50;

/** How full the agent's context is, in whole percent; null when unknown or far from full. */
export const fullness = (view: Pick<ThreadView, "room">): number | null => {
  if (view.room === undefined) return null;
  const pct = Math.min(100, Math.round((view.room.used / view.room.window) * 100));
  return pct < SHOWN_FROM ? null : pct;
};

/** What sending the edit can do about the files changed since: `none` changed, all can go back, or not. */
export const undoSince = (view: Pick<ThreadView, "turns">, turnId: string): "none" | "can" | "cannot" => {
  const from = view.turns.findIndex((t) => t.turnId === turnId);
  if (from === -1) return "none";
  const changed = view.turns.slice(from).filter((t) => t.changes !== undefined && t.undone === undefined);
  return changed.length === 0 ? "none" : changed.every((t) => t.changes!.undo) ? "can" : "cannot";
};
