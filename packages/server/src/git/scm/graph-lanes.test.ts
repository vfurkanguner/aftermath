import { describe, expect, it } from "vite-plus/test";
import { layoutLanes } from "./graph-lanes.js";

/** Git panel part 2 §S7: lane layout of a topo-ordered history. */

const c = (sha: string, ...parents: string[]) => ({ sha, parents });

describe("layoutLanes", () => {
  it("keeps a linear history in lane 0", () => {
    const rows = layoutLanes([c("c", "b"), c("b", "a"), c("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows[0]?.top).toEqual([]);
    expect(rows[0]?.bottom).toEqual([{ from: 0, to: 0, color: 0 }]);
    expect(rows[2]?.bottom).toEqual([]);
    expect(rows.every((r) => r.width === 1)).toBe(true);
  });

  it("opens a lane for a merge's second parent and closes it at the fork point", () => {
    //   m        (merge of b and x)
    //   |\
    //   b x
    //   |/
    //   a
    const rows = layoutLanes([c("m", "b", "x"), c("b", "a"), c("x", "a"), c("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 1, 0]);
    expect(rows[0]?.bottom).toEqual([
      { from: 0, to: 0, color: 0 },
      { from: 0, to: 1, color: 1 },
    ]);
    // `b` passes lane 1 through.
    expect(rows[1]?.top).toEqual([
      { from: 0, to: 0, color: 0 },
      { from: 1, to: 1, color: 1 },
    ]);
    // `x` joins lane 0, which already waits for `a`.
    expect(rows[2]?.bottom).toEqual([
      { from: 1, to: 0, color: 0 },
      { from: 0, to: 0, color: 0 },
    ]);
    expect(rows[3]?.top).toEqual([{ from: 0, to: 0, color: 0 }]);
    expect(rows[3]?.width).toBe(1);
  });

  it("starts a new lane for a second branch tip and reuses freed lanes", () => {
    const rows = layoutLanes([c("t1", "a"), c("t2", "a"), c("a", "r"), c("r")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(rows[1]?.color).not.toBe(rows[0]?.color);
    // `t2` joins lane 0 (which already waits for `a`) right below itself.
    expect(rows[1]?.bottom).toEqual([
      { from: 1, to: 0, color: 0 },
      { from: 0, to: 0, color: 0 },
    ]);
    expect(rows[2]?.top).toEqual([{ from: 0, to: 0, color: 0 }]);
  });

  it("keeps the first-parent line on lane 0 when git lists the merged side first", () => {
    // `git log --topo-order` after `merge --no-ff side`: merge, side work, main work, init.
    const rows = layoutLanes([c("m", "w", "s"), c("s", "i"), c("w", "i"), c("i")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    // `w` takes `i` back from lane 1.
    expect(rows[2]?.bottom).toEqual([
      { from: 0, to: 0, color: 0 },
      { from: 1, to: 0, color: 1 },
    ]);
    expect(rows[3]?.top).toEqual([{ from: 0, to: 0, color: 0 }]);
  });

  it("handles an octopus merge and parents beyond the page", () => {
    const rows = layoutLanes([c("o", "p1", "p2", "p3")]);
    expect(rows[0]?.bottom.map((b) => b.to)).toEqual([0, 1, 2]);
    expect(rows[0]?.width).toBe(3);
  });
});
