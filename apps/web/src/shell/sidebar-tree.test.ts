import type { Thread } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  buildSidebarTree,
  childDeletable,
  childState,
  childSummary,
  collapsedLampOf,
  defaultExpanded,
  rowMark,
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

/** A card chat as the server sends it: the board's badge, queue position and live kind on `card`. */
const boardCard = (
  column: string,
  badge: string | null,
  over: { queuePosition?: number | null; liveKind?: string | null; attention?: string | null } = {},
) => ({
  card: {
    id: "c",
    title: "T",
    column,
    attention: over.attention ?? null,
    badge,
    queuePosition: over.queuePosition ?? null,
    liveKind: over.liveKind ?? null,
  },
});

describe("childState: the row says what the board card says", () => {
  // [case, thread, data-child-status, lamp, status word, danger tone, tooltip]
  const rows: ReadonlyArray<[string, Thread, string, string, string, boolean, string]> = [
    ["reviewing", t("a", boardCard("review", "reviewing")), "reviewing", "running", "Reviewing", false, "Code Review · Reviewing"],
    [
      "review starting",
      t("a", boardCard("review", "starting", { liveKind: "review" })),
      "starting",
      "queued",
      "Reviewing…",
      false,
      "Code Review · Reviewing…",
    ],
    ["testing", t("a", boardCard("test", "starting", { liveKind: "test" })), "starting", "queued", "Testing…", false, "Test (e2e) · Testing…"],
    ["running", t("a", { status: "running", ...boardCard("in_progress", "running") }), "running", "running", "Running", false, "In progress · Running"],
    ["starting", t("a", boardCard("in_progress", "starting", { liveKind: "first" })), "starting", "queued", "Starting…", false, "In progress · Starting…"],
    [
      "test error",
      t("a", boardCard("test", "test-error", { attention: "test-error" })),
      "test-error",
      "failed",
      "Test error",
      true,
      "Test (e2e) · Test error. Run tests again on the board",
    ],
    [
      "tests failed",
      t("a", boardCard("in_progress", "tests-failed")),
      "tests-failed",
      "failed",
      "Tests failed",
      true,
      "In progress · Tests failed. Resume on the board",
    ],
    ["queued #2", t("a", boardCard("in_progress", "queued", { queuePosition: 2 })), "queued", "queued", "Queued #2", false, "In progress · Queued #2"],
    [
      "needs approval",
      t("a", { status: "awaiting-approval", ...boardCard("in_progress", "needs-approval") }),
      "needs-approval",
      "needs-you",
      "Needs approval",
      false,
      "In progress · Needs approval",
    ],
    [
      "interrupted",
      t("a", boardCard("in_progress", "interrupted")),
      "interrupted",
      "needs-you",
      "Interrupted",
      false,
      "In progress · Interrupted. Resume on the board",
    ],
    [
      "rounds used up",
      t("a", boardCard("review", "rounds-exhausted")),
      "rounds-exhausted",
      "needs-you",
      "Rounds used up",
      false,
      "Code Review · Rounds used up",
    ],
    ["review error", t("a", boardCard("review", "review-error")), "review-error", "failed", "Review error", true, "Code Review · Review error"],
    ["to do", t("a", boardCard("todo", null)), "todo", "idle", "To do", false, "To do"],
    ["backlog", t("a", boardCard("backlog", null)), "backlog", "idle", "Backlog", false, "Backlog"],
    ["done", t("a", boardCard("done", null)), "done", "idle", "Done", false, "Done"],
    ["review, nothing live", t("a", boardCard("review", null)), "review", "idle", "Code Review", false, "Code Review"],
    ["test, nothing live", t("a", boardCard("test", null)), "test", "idle", "Test (e2e)", false, "Test (e2e). Run tests again on the board"],
    // An older host sends no badge: the thread's status, then the stored attention.
    ["old host: running", t("a", { status: "running", ...card("review", "failed") }), "running", "running", "Running", false, "Code Review · Running"],
    ["old host: approval", t("a", { status: "awaiting-approval", ...card("test") }), "needs-approval", "needs-you", "Needs approval", false, "Test (e2e) · Needs approval"],
    ["old host: attention", t("a", card("test", "test-error")), "test-error", "failed", "Test error", true, "Test (e2e) · Test error. Run tests again on the board"],
    ["old host: quiet", t("a", card("review")), "review", "idle", "Code Review", false, "Code Review"],
    ["no card", t("a"), "idle", "idle", "", false, ""],
  ];
  test.each(rows)("%s", (_n, thread, key, lamp, text, failed, tooltip) => {
    const state = childState(thread);
    expect(state.key).toBe(key);
    expect(state.lamp).toBe(lamp);
    expect(state.text).toBe(text);
    expect(state.failed).toBe(failed);
    expect(state.tooltip).toBe(tooltip);
  });
  test("the server's null badge wins over the thread's status", () => {
    // The server already folded the thread's status into the badge.
    expect(childState(t("a", { status: "running", ...boardCard("todo", null) })).badge).toBeNull();
  });
  test("an unknown badge from a newer host is none", () => {
    expect(childState(t("a", boardCard("todo", "something-new"))).key).toBe("todo");
  });
  test("a badge update for a moved card shows the new column's label, not the stale snapshot's", () => {
    // The thread snapshot was taken in Review; the card-state update (badge plus the card's row)
    // says Test (e2e) with a test error. Everything the row shows comes from that one update.
    const stale = t("a", boardCard("review", null));
    const updated = t("a", { card: { ...stale.card!, column: "test", badge: "test-error", attention: "test-error" } });
    expect(childState(stale).tooltip).toBe("Code Review");
    const state = childState(updated);
    expect(state.text).toBe("Test error");
    expect(state.tooltip).toBe("Test (e2e) · Test error. Run tests again on the board");
    // The Delete rule reads the same fresh column: a card moved out of To do is not deletable.
    const todo = t("b", boardCard("todo", null));
    expect(childDeletable(todo)).toBe(true);
    expect(childDeletable(t("b", { card: { ...todo.card!, column: "in_progress", badge: "running" } }))).toBe(false);
  });
  test("Done draws a check, not a lamp", () => {
    expect(childState(t("a", boardCard("done", null))).done).toBe(true);
    expect(childState(t("a", boardCard("todo", null))).done).toBe(false);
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
  test("only a running, reviewing or approving child opens it", () => {
    expect(defaultExpanded([t("w")])).toBe(false);
    expect(defaultExpanded([t("w"), t("r", { status: "running" })])).toBe(true);
    expect(defaultExpanded([t("n", { status: "awaiting-approval" })])).toBe(true);
    expect(defaultExpanded([t("v", boardCard("review", "reviewing"))])).toBe(true);
    expect(defaultExpanded([t("e", boardCard("test", "test-error"))])).toBe(false);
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

describe("rowMark", () => {
  test("shows the more pressing of the row's own state and its folded card threads', its own on a tie", () => {
    expect(rowMark("idle", null)).toEqual({ state: "idle", fromChild: false });
    expect(rowMark("running", null)).toEqual({ state: "running", fromChild: false });
    expect(rowMark("idle", "failed")).toEqual({ state: "failed", fromChild: true });
    expect(rowMark("failed", "needs-you")).toEqual({ state: "needs-you", fromChild: true });
    expect(rowMark("needs-you", "failed")).toEqual({ state: "needs-you", fromChild: false });
    expect(rowMark("running", "running")).toEqual({ state: "running", fromChild: false });
  });
});

describe("childSummary", () => {
  const states = (...threads: Thread[]) => threads.map(childState);
  test("counts the threads, then each state in the rows' words", () => {
    expect(childSummary(states(t("a", boardCard("todo", null))))).toBe("1 card thread");
    expect(childSummary(states(t("a", boardCard("review", "reviewing")), t("b", boardCard("test", "test-error"))))).toBe(
      "2 card threads · 1 test error · 1 reviewing",
    );
    expect(
      childSummary(
        states(
          t("a", boardCard("in_progress", "queued", { queuePosition: 1 })),
          t("b", boardCard("in_progress", "queued", { queuePosition: 2 })),
          t("c", { status: "awaiting-approval", ...boardCard("in_progress", "needs-approval") }),
          t("d", boardCard("review", "starting", { liveKind: "review" })),
          t("e", boardCard("todo", null)),
        ),
      ),
    ).toBe("5 card threads · 1 needs approval · 2 queued · 1 reviewing");
  });
  test("a collapsed parent's lamp: needs you, then failed, then running", () => {
    const reviewing = t("a", boardCard("review", "reviewing"));
    const testError = t("b", boardCard("test", "test-error"));
    const approval = t("c", boardCard("in_progress", "needs-approval"));
    expect(collapsedLampOf(states(reviewing))).toBe("running");
    expect(collapsedLampOf(states(reviewing, testError))).toBe("failed");
    expect(collapsedLampOf(states(reviewing, testError, approval))).toBe("needs-you");
    expect(collapsedLampOf(states(t("d", boardCard("todo", null))))).toBeNull();
  });
});
