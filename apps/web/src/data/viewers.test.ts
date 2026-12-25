import { OWNER_VIEWER, type ProjectViewers, type Viewer } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { cardViewersOf, threadViewersOf } from "./viewers";

const ada: Viewer = { accountId: "r-ada", name: "Ada", isOwner: false };

const v: ProjectViewers = {
  projectId: "web",
  people: [OWNER_VIEWER, ada],
  threads: [{ threadId: "t1", viewers: [OWNER_VIEWER, ada] }],
  cards: [{ cardId: "c1", viewers: [ada] }],
};

test("a card's viewers: its drawer and its thread, each person once, owner first", () => {
  expect(cardViewersOf(v, "c1", "t1")).toEqual([OWNER_VIEWER, ada]);
  expect(cardViewersOf(v, "c1", null)).toEqual([ada]);
  expect(cardViewersOf(v, "c2", null)).toEqual([]);
  expect(cardViewersOf(null, "c1", "t1")).toEqual([]);
  expect(threadViewersOf(v, "t1")).toEqual([OWNER_VIEWER, ada]);
  expect(threadViewersOf(v, "t2")).toEqual([]);
});
