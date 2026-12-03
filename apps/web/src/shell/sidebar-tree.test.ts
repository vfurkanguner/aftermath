import type { Thread } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  buildSidebarTree,
  CHILD_LAMP,
  CHILD_STATUS_LABEL,
  childDeletable,
  childStatus,
  childSummary,
  defaultExpanded,
  treeKeyAction,
  type VisibleItem,
} from "./sidebar-tree";

const t = (id: string, over: Record<string, unknown> = {}): Thread =>
  ({
    id,
    status: "idle",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    parentThreadId: null,
    hidden: false,
    ...over,
  }) as unknown as Thread;

const card = (column: string, attention: string | null = null) => ({
  card: { id: "c", title: "T", column, attention },
});

describe("childStatus", () => {
  const rows: ReadonlyArray<[string, Thread, string]> = [
    ["awaiting-approval", t("a", { status: "awaiting-approval" }), "needs-approval"],
    ["approval beats test", t("a", { status: "awaiting-approval", ...card("test") }), "needs-approval"],
    ["running", t("a", { status: "running" }), "running"],
    ["running beats failed", t("a", { status: "running", ...card("review", "failed") }), "running"],
    ["failed", t("a", card("in_progress", "failed")), "failed"],
    ["tests-failed", t("a", card("in_progress", "tests-failed")), "failed"],
    ["test-error", t("a", card("test", "test-error")), "failed"],
    ["review-error", t("a", card("review", "review-error")), "failed"],
    ["review", t("a", card("review")), "in-review"],
    ["test", t("a", card("test")), "testing"],
    ["interrupted", t("a", card("in_progress", "interrupted")), "waiting"],
    ["rounds-exhausted", t("a", card("review", "rounds-exhausted")), "in-review"],
    ["idle no card", t("a"), "waiting"],
  ];
  test.each(rows)("%s", (_n, thread, want) => {
    expect(childStatus(thread)).toBe(want);
  });
  test("lamps and labels", () => {
    expect(CHILD_LAMP["needs-approval"]).toBe("needs-you");
    expect(CHILD_LAMP["in-review"]).toBe("queued");
    expect(CHILD_STATUS_LABEL.waiting).toBe("Waiting");
  });
});

describe("childDeletable", () => {
  const rows: ReadonlyArray<[string, Thread, boolean]> = [
    ["in_progress", t("a", card("in_progress")), false],
    ["review", t("a", card("review")), false],
    ["test", t("a", card("test")), false],
    ["backlog", t("a", card("backlog")), true],
    ["todo", t("a", card("todo")), true],
    ["done", t("a", card("done")), true],
    ["no card", t("a"), true],
  ];
  test.each(rows)("%s", (_n, thread, want) => {
    expect(childDeletable(thread)).toBe(want);
  });
});

describe("buildSidebarTree", () => {
  test("drops hidden threads, pinned or not", () => {
    const tree = buildSidebarTree([
      t("chat"),
      t("h", { parentThreadId: "chat", hidden: true }),
      t("hp", { hidden: true, pinnedAt: "2026-02-01T00:00:00.000Z" }),
    ]);
    expect(tree.map((n) => n.thread.id)).toEqual(["chat"]);
    expect(tree[0]?.children).toEqual([]);
  });
  test("children ordered by createdAt", () => {
    const tree = buildSidebarTree([
      t("late", { parentThreadId: "chat", createdAt: "2026-01-03T00:00:00.000Z" }),
      t("early", { parentThreadId: "chat", createdAt: "2026-01-02T00:00:00.000Z" }),
      t("chat"),
    ]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.children.map((c) => c.id)).toEqual(["early", "late"]);
  });
  test("orphan child becomes a root", () => {
    const tree = buildSidebarTree([t("a"), t("o", { parentThreadId: "gone" })]);
    expect(tree.map((n) => n.thread.id)).toEqual(["a", "o"]);
  });
  test("a child pointing at a hidden parent is a root", () => {
    const tree = buildSidebarTree([t("hp", { hidden: true }), t("k", { parentThreadId: "hp" })]);
    expect(tree.map((n) => n.thread.id)).toEqual(["k"]);
  });
  test("root position ignores a newer child", () => {
    const tree = buildSidebarTree([
      t("r1"),
      t("r2"),
      t("c", { parentThreadId: "r2", updatedAt: "2027-01-01T00:00:00.000Z" }),
    ]);
    expect(tree.map((n) => n.thread.id)).toEqual(["r1", "r2"]);
  });
  test("pinned parent stays first; a pinned child stays a child", () => {
    const tree = buildSidebarTree([
      t("p", { pinnedAt: "2026-02-01T00:00:00.000Z" }),
      t("other"),
      t("c", { parentThreadId: "p", pinnedAt: "2026-02-02T00:00:00.000Z" }),
    ]);
    expect(tree.map((n) => n.thread.id)).toEqual(["p", "other"]);
    expect(tree[0]?.children.map((c) => c.id)).toEqual(["c"]);
  });
});

describe("defaultExpanded", () => {
  test("only a running or approving child opens it", () => {
    expect(defaultExpanded([t("w")])).toBe(false);
    expect(defaultExpanded([t("w"), t("r", { status: "running" })])).toBe(true);
    expect(defaultExpanded([t("n", { status: "awaiting-approval" })])).toBe(true);
  });
});

describe("treeKeyAction", () => {
  const items: ReadonlyArray<VisibleItem> = [
    { id: "p1", parentId: null, expandable: true, expanded: true },
    { id: "c1", parentId: "p1", expandable: false, expanded: false },
    { id: "p2", parentId: null, expandable: true, expanded: false },
  ];
  const rows: ReadonlyArray<[string, string, string, unknown]> = [
    ["down", "p1", "ArrowDown", { focus: "c1" }],
    ["down at end", "p2", "ArrowDown", null],
    ["up", "c1", "ArrowUp", { focus: "p1" }],
    ["up at start", "p1", "ArrowUp", null],
    ["left child", "c1", "ArrowLeft", { focus: "p1" }],
    ["left expanded parent", "p1", "ArrowLeft", { toggle: "p1", expanded: false }],
    ["left collapsed root", "p2", "ArrowLeft", null],
    ["right collapsed", "p2", "ArrowRight", { toggle: "p2", expanded: true }],
    ["right expanded", "p1", "ArrowRight", { focus: "c1" }],
    ["right child", "c1", "ArrowRight", null],
    ["home", "p2", "Home", { focus: "p1" }],
    ["end", "p1", "End", { focus: "p2" }],
    ["other", "p1", "a", null],
    ["unknown id", "zz", "ArrowDown", null],
  ];
  test.each(rows)("%s", (_n, id, key, want) => {
    expect(treeKeyAction(items, id, key as never)).toEqual(want);
  });
});

describe("childSummary", () => {
  test("counts the chats, running ones and ones needing you", () => {
    expect(childSummary(["waiting"])).toBe("1 card chat");
    expect(childSummary(["running", "testing", "waiting"])).toBe("3 card chats, 2 running");
    expect(childSummary(["needs-approval", "running"])).toBe("2 card chats, 1 running, 1 needs you");
    expect(childSummary(["needs-approval", "needs-approval"])).toBe("2 card chats, 2 need you");
  });
});
