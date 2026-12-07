import { describe, expect, test } from "vite-plus/test";
import {
  desiredHidden,
  parentFor,
  planBackfill,
  visibilityChanges,
  type CardThreadState,
  type CreatorFacts,
} from "./thread-tree.js";

describe("parentFor", () => {
  test.each<[string, CreatorFacts | null, string | null]>([
    ["no creator", null, null],
    ["root chat", { id: "chat", parentThreadId: null, cardish: false }, "chat"],
    ["card thread with a parent", { id: "c1", parentThreadId: "chat", cardish: true }, "chat"],
    ["owner-made card thread", { id: "c0", parentThreadId: null, cardish: true }, null],
    ["worktree chat", { id: "wt", parentThreadId: null, cardish: false }, "wt"],
  ])("%s", (_name, creator, expected) => {
    expect(parentFor(creator)).toBe(expected);
  });
});

describe("desiredHidden", () => {
  test.each<["card" | "review", string, string | null, boolean]>([
    ["card", "in_progress", "chat", false],
    ["card", "done", "chat", true],
    ["card", "merge", "chat", true],
    ["card", "test", "chat", false],
    ["card", "review", null, true],
    ["review", "review", "chat", true],
  ])("%s in %s under %s -> %s", (kind, column, parentThreadId, expected) => {
    expect(desiredHidden({ kind, column, parentThreadId })).toBe(expected);
  });
});

const row = (
  threadId: string,
  cardId: string,
  kind: "card" | "review",
  column: string,
  parentThreadId: string | null,
  hidden: boolean,
): CardThreadState => ({ threadId, cardId, kind, column, parentThreadId, hidden });

describe("visibilityChanges", () => {
  test("hides, shows and sweeps a done card's threads", () => {
    expect(
      visibilityChanges([
        row("t1", "k1", "card", "review", "chat", true),
        row("t2", "k2", "card", "done", "chat", false),
        row("r2", "k2", "review", "done", "chat", true),
        row("t3", "k3", "card", "todo", "chat", false),
      ]),
    ).toEqual({ hide: ["t2"], show: ["t1"], sweep: ["t2", "r2"] });
  });

  test("hides and sweeps a card's threads once it enters Merge (handed in, before Done)", () => {
    expect(
      visibilityChanges([
        row("t5", "k5", "card", "merge", "chat", false),
        row("r5", "k5", "review", "merge", "chat", true),
      ]),
    ).toEqual({ hide: ["t5"], show: [], sweep: ["t5", "r5"] });
  });

  test("a hide for a null parent never sweeps", () => {
    expect(visibilityChanges([row("t4", "k4", "card", "in_progress", null, false)])).toEqual({
      hide: ["t4"],
      show: [],
      sweep: [],
    });
  });
});

describe("planBackfill", () => {
  const plan = planBackfill({
    cardThreads: [
      { id: "c0", createdByThreadId: null, column: "todo" },
      { id: "c1", createdByThreadId: "chat", column: "in_progress" },
      { id: "c2", createdByThreadId: "c1", column: "in_progress" },
      { id: "c3", createdByThreadId: "chat", column: "done" },
      { id: "c4", createdByThreadId: "c0", column: "todo" },
    ],
    reviewThreads: [{ id: "r1", cardThreadId: "c1" }],
    orphanCardThreads: ["o1"],
    strayReviewThreads: ["s1"],
  });

  test.each<[string, string | null, boolean]>([
    ["c1", "chat", false],
    ["c2", "chat", false],
    ["c3", "chat", true],
    ["c0", null, true],
    ["c4", null, true],
    ["r1", "chat", true],
    ["o1", null, true],
    ["s1", null, true],
  ])("%s", (id, parentThreadId, hidden) => {
    expect(plan.find((p) => p.id === id)).toEqual({ id, parentThreadId, hidden });
  });
});
