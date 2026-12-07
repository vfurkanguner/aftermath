/*
 * Git panel part 2 §S7: the commit graph's lanes, computed on the server. Pure. Input: commits in
 * `--topo-order` (children before parents). Each row says which lane its commit sits in and which
 * line segments cross it: `top` from the row's top edge (lane `from`) to its middle (lane `to`),
 * `bottom` from the middle (lane `from`) to the bottom edge (lane `to`). A lane's colour stays the
 * same along one line of history.
 */

export type LaneCommit = { readonly sha: string; readonly parents: ReadonlyArray<string> };

export type LaneSegment = { readonly from: number; readonly to: number; readonly color: number };

export type LaneRow = {
  readonly lane: number;
  readonly color: number;
  readonly top: ReadonlyArray<LaneSegment>;
  readonly bottom: ReadonlyArray<LaneSegment>;
  /** Lanes in use across this row (the SVG's width). */
  readonly width: number;
};

/** How many colours the panel cycles through. */
export const LANE_COLORS = 8;

type Slot = { readonly sha: string; readonly color: number } | null;

export const layoutLanes = (commits: ReadonlyArray<LaneCommit>): LaneRow[] => {
  /** What each lane waits for next (a commit's sha), with its colour; null: free. */
  let slots: Slot[] = [];
  let nextColor = 0;
  const takeColor = () => {
    const c = nextColor % LANE_COLORS;
    nextColor += 1;
    return c;
  };
  const freeSlot = (avoid: number) => {
    const i = slots.findIndex((s, k) => s === null && k !== avoid);
    if (i !== -1) return i;
    slots.push(null);
    return slots.length - 1;
  };
  const rows: LaneRow[] = [];
  for (const c of commits) {
    const waiting = slots.flatMap((s, i) => (s?.sha === c.sha ? [i] : []));
    let lane: number;
    let color: number;
    if (waiting.length > 0) {
      lane = waiting[0] ?? 0;
      color = slots[lane]?.color ?? 0;
    } else {
      lane = freeSlot(-1);
      color = takeColor();
    }
    const top: LaneSegment[] = [];
    slots.forEach((s, i) => {
      if (s === null) return;
      top.push(s.sha === c.sha ? { from: i, to: lane, color: s.color } : { from: i, to: i, color: s.color });
    });
    // The commit's own lane goes on to its first parent; the other lanes that waited for it end.
    for (const i of waiting) slots[i] = null;
    const [first, ...others] = c.parents;
    const bottom: LaneSegment[] = [];
    /** Lanes this commit opened (for its merge parents): drawn by their own diagonal. */
    const fresh = new Set<number>();
    if (first !== undefined) {
      const already = slots.findIndex((s) => s?.sha === first);
      if (already !== -1 && already > lane) {
        // A lane to the right waits for the same parent: this lane keeps it (history stays to the
        // left) and that lane folds into this one.
        const other = slots[already];
        slots[already] = null;
        slots[lane] = { sha: first, color };
        bottom.push({ from: lane, to: lane, color });
        bottom.push({ from: already, to: lane, color: other?.color ?? color });
      } else if (already !== -1) {
        // A lane to the left already waits for that parent: join it.
        bottom.push({ from: lane, to: already, color: slots[already]?.color ?? color });
      } else {
        slots[lane] = { sha: first, color };
        bottom.push({ from: lane, to: lane, color });
      }
    }
    for (const p of others) {
      const already = slots.findIndex((s) => s?.sha === p);
      if (already !== -1) {
        bottom.push({ from: lane, to: already, color: slots[already]?.color ?? color });
        continue;
      }
      const k = freeSlot(lane);
      const pc = takeColor();
      slots[k] = { sha: p, color: pc };
      fresh.add(k);
      bottom.push({ from: lane, to: k, color: pc });
    }
    slots.forEach((s, i) => {
      if (s === null || i === lane || fresh.has(i)) return;
      bottom.push({ from: i, to: i, color: s.color });
    });
    const used = Math.max(lane + 1, ...top.flatMap((t) => [t.from + 1, t.to + 1]), ...bottom.flatMap((b) => [b.from + 1, b.to + 1]));
    while (slots.length > 0 && slots.at(-1) === null) slots = slots.slice(0, -1);
    rows.push({ lane, color, top, bottom, width: used });
  }
  return rows;
};
