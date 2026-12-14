import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

/* Goals 2 follow-up: in Group by goal a drag never reaches another lane's cells or cards. */

let lanes: typeof import("./goal-lanes");
/** The first import transforms the board's whole module graph: over 10 s on a cold, loaded run. */
const IMPORT_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  // The board data store reads `window` at load: a bare one will do.
  vi.stubGlobal("window", {});
  lanes = await import("./goal-lanes");
}, IMPORT_TIMEOUT_MS);
afterAll(() => {
  vi.unstubAllGlobals();
});

test("a lane cell's id gives back its column and lane", () => {
  const { laneCellId, laneCellColumn, laneCellLane } = lanes;
  expect([laneCellColumn(laneCellId("review", "g1")), laneCellLane(laneCellId("review", "g1"))]).toEqual(["review", "g1"]);
  expect(laneCellLane(laneCellId("todo", ""))).toBe("");
  expect([laneCellColumn("card-1"), laneCellLane("card-1")]).toEqual([null, null]);
});

test("a cell or card of another lane is crossed; its own lane's are not", () => {
  const { crossesLane, laneCellId } = lanes;
  expect(crossesLane(laneCellId("todo", "g2"), "g1", null)).toBe(true);
  expect(crossesLane(laneCellId("todo", "g1"), "g1", null)).toBe(false);
  // The "No goal" lane against a goal's, both ways.
  expect(crossesLane(laneCellId("todo", ""), "g1", null)).toBe(true);
  expect(crossesLane(laneCellId("todo", "g1"), "", null)).toBe(true);
  // A card target: its own lane decides.
  expect(crossesLane("card-9", "g1", "g2")).toBe(true);
  expect(crossesLane("card-9", "g1", "g1")).toBe(false);
  // Neither a cell nor a known card (a flat column): not a lane matter.
  expect(crossesLane("todo", "g1", null)).toBe(false);
});
