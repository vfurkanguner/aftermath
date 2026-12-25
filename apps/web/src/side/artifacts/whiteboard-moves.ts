import { freshId, isWhiteboardLine, itemBox, lineEnds, type Whiteboard, type WhiteboardItem } from "@aftermath/contracts";
import type { Box } from "./canvas-view";

/* What the pointer does to a whiteboard's items. Pure. */

export interface Place {
  readonly x: number;
  readonly y: number;
}
export const byIdOf = (board: Whiteboard): ReadonlyMap<string, WhiteboardItem> => new Map(board.items.map((i) => [i.id, i]));

const near = (p: Place, a: Place, b: Place): number => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
};
/** The frontmost item at a place; `slack`: how near counts for a line. A frame is taken by its name or its edge. */
export const itemAt = (board: Whiteboard, p: Place, slack: number): WhiteboardItem | null => {
  const byId = byIdOf(board);
  for (const i of [...board.items].reverse()) {
    if (isWhiteboardLine(i)) {
      const [x1, y1, x2, y2] = lineEnds(i, byId);
      if (near(p, { x: x1, y: y1 }, { x: x2, y: y2 }) <= slack) return i;
      continue;
    }
    if (i.type === "pen") {
      const at = i.points ?? [];
      for (let n = 0; n + 3 < at.length; n += 2) if (near(p, { x: i.x + at[n]!, y: i.y + at[n + 1]! }, { x: i.x + at[n + 2]!, y: i.y + at[n + 3]! }) <= slack) return i;
      continue;
    }
    const inside = (grow: number): boolean => p.x >= i.x - grow && p.y >= i.y - grow && p.x <= i.x + i.w + grow && p.y <= i.y + i.h + grow;
    if (i.type !== "frame") {
      if (inside(0)) return i;
    } else if ((inside(slack) && !inside(-slack)) || (i.text !== undefined && p.x >= i.x && p.x <= i.x + i.w && p.y >= i.y - 24 && p.y <= i.y)) return i;
  }
  return null;
};
/** What a line can be joined to at a place. */
export const joinAt = (board: Whiteboard, p: Place, not: string): WhiteboardItem | null =>
  itemAt({ items: board.items.filter((i) => i.id !== not && !isWhiteboardLine(i) && i.type !== "pen" && i.type !== "frame") }, p, 0);

const holds = (outer: Box, inner: Box): boolean => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
export const itemsIn = (board: Whiteboard, box: Box): string[] => {
  const byId = byIdOf(board);
  return board.items.filter((i) => holds(box, itemBox(i, byId))).map((i) => i.id);
};
/** The taken items moved; a frame takes what is in it along. */
export const movedItems = (board: Whiteboard, ids: ReadonlySet<string>, dx: number, dy: number): WhiteboardItem[] => {
  const all = new Set(ids);
  for (const i of board.items) if (i.type === "frame" && ids.has(i.id)) for (const id of itemsIn(board, { x: i.x, y: i.y, width: i.w, height: i.h })) all.add(id);
  // A line joined at both ends goes where they go.
  return board.items.filter((i) => all.has(i.id) && !(i.from !== undefined && i.to !== undefined)).map((i) => ({ ...i, x: i.x + dx, y: i.y + dy }));
};

export type Corner = "nw" | "ne" | "sw" | "se";
const SMALLEST = 16;
export const resized = (item: WhiteboardItem, corner: Corner, dx: number, dy: number): WhiteboardItem => {
  const west = corner.endsWith("w");
  const north = corner.startsWith("n");
  const w = Math.max(SMALLEST, item.w + (west ? -dx : dx));
  const h = Math.max(SMALLEST, item.h + (north ? -dy : dy));
  const x = west ? item.x + item.w - w : item.x;
  const y = north ? item.y + item.h - h : item.y;
  if (item.type !== "pen" || item.w === 0 || item.h === 0) return { ...item, x, y, w, h };
  return { ...item, x, y, w, h, points: (item.points ?? []).map((n, i) => (i % 2 === 0 ? (n * w) / item.w : (n * h) / item.h)) };
};
/** A line with one end at `p`, joined to what is there. */
export const endMoved = (board: Whiteboard, line: WhiteboardItem, end: "from" | "to", p: Place): WhiteboardItem => {
  const [x1, y1, x2, y2] = lineEnds(line, byIdOf(board));
  const a = end === "from" ? p : { x: x1, y: y1 };
  const b = end === "to" ? p : { x: x2, y: y2 };
  const joined = joinAt(board, p, line.id)?.id;
  const { from, to, ...rest } = line;
  const ends = { from: end === "from" ? joined : from, to: end === "to" ? joined : to };
  // Both ends on one thing would be no line at all.
  if (ends.from !== undefined && ends.from === ends.to) ends[end] = undefined;
  return { ...rest, x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, ...(ends.from === undefined ? {} : { from: ends.from }), ...(ends.to === undefined ? {} : { to: ends.to }) };
};
/** A pen's strokes as an item: places it has been, without those that say nothing. */
export const penItem = (id: string, places: readonly Place[], scale: number): WhiteboardItem => {
  const kept = places.filter((p, i) => i === 0 || i === places.length - 1 || Math.hypot(p.x - places[i - 1]!.x, p.y - places[i - 1]!.y) > 1.5 / scale);
  const x = Math.min(...kept.map((p) => p.x));
  const y = Math.min(...kept.map((p) => p.y));
  return { id, type: "pen", x, y, w: Math.max(...kept.map((p) => p.x)) - x, h: Math.max(...kept.map((p) => p.y)) - y, points: kept.flatMap((p) => [p.x - x, p.y - y]) };
};
/** Copies with ids of their own, joined to each other as the originals are. */
export const copied = (board: Whiteboard, items: readonly WhiteboardItem[], dx: number, dy: number): WhiteboardItem[] => {
  const taken = new Set(board.items.map((i) => i.id));
  const ids = new Map<string, string>();
  for (const i of items) {
    const id = freshId(i.id.replace(/-\d+$/, ""), taken);
    taken.add(id);
    ids.set(i.id, id);
  }
  return items.map(({ from, to, ...i }) => {
    const a = from === undefined ? undefined : ids.get(from);
    const b = to === undefined ? undefined : ids.get(to);
    return { ...i, id: ids.get(i.id)!, x: i.x + dx, y: i.y + dy, ...(a === undefined ? {} : { from: a }), ...(b === undefined ? {} : { to: b }) };
  });
};
