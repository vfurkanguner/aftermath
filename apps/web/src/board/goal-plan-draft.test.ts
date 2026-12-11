import { describe, expect, test } from "vite-plus/test";
import { addCard, depLabel, draftChanged, editCard, moveCard, nextKey, removeCard, toggleDep, type DraftCard } from "./goal-plan-draft";

const c = (key: string, dependsOn: string[] = []): DraftCard => ({ key, title: `T${key}`, description: "", size: "M", dependsOn });

describe("goal plan draft edits", () => {
  test("add: a new card with the next free key", () => {
    expect(nextKey([c("1"), c("2")])).toBe("3");
    expect(nextKey([c("1"), c("3")])).toBe("4");
    expect(addCard([c("1")]).map((x) => x.key)).toEqual(["1", "2"]);
  });
  test("delete: the cards that waited on it no longer do", () => {
    expect(removeCard([c("1"), c("2", ["1", "x"])], "1")).toEqual([c("2", ["x"])]);
  });
  test("reorder: up and down, ends stay", () => {
    const cards = [c("1"), c("2"), c("3")];
    expect(moveCard(cards, "2", -1).map((x) => x.key)).toEqual(["2", "1", "3"]);
    expect(moveCard(cards, "2", 1).map((x) => x.key)).toEqual(["1", "3", "2"]);
    expect(moveCard(cards, "1", -1).map((x) => x.key)).toEqual(["1", "2", "3"]);
  });
  test("edit and dependencies", () => {
    expect(editCard([c("1")], "1", { title: "New", size: "L" })[0]).toMatchObject({ title: "New", size: "L" });
    expect(toggleDep([c("1"), c("2")], "2", "1")[1]!.dependsOn).toEqual(["1"]);
    expect(toggleDep([c("1"), c("2", ["1"])], "2", "1")[1]!.dependsOn).toEqual([]);
    expect(toggleDep([c("1")], "1", "1")[0]!.dependsOn).toEqual([]);
    expect(depLabel("1", [c("1")], () => undefined)).toBe("T1");
    expect(depLabel("card-x", [], (id) => (id === "card-x" ? "Existing" : undefined))).toBe("Existing");
    expect(draftChanged([c("1")], [c("1")])).toBe(false);
    expect(draftChanged([c("1")], [c("2")])).toBe(true);
  });
});
