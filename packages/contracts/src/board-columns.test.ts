import { describe, expect, test } from "vite-plus/test";
import {
  BOARD_COLUMN_LABELS,
  BOARD_DISPLAY_COLUMNS,
  type BoardColumnDef,
  boardColumnsInvalid,
  boardProjectSettingKey,
  columnActionOf,
  defaultBoardColumns,
  displayColumnOf,
  isVerifyStage,
  resolveCardColumn,
  stagesForDisplayColumn,
} from "./board.js";

/* UI v3 P7a/P7b: per-board setting keys and the custom columns' rules. */

const withExtra = (extra: BoardColumnDef, after: string): BoardColumnDef[] => {
  const cols = [...defaultBoardColumns()];
  cols.splice(cols.findIndex((c) => c.id === after) + 1, 0, extra);
  return cols;
};

describe("per-board settings keys", () => {
  test("a board's key is the global key suffixed with the project id", () => {
    expect(boardProjectSettingKey("autoPipeline", "p1")).toBe("board.autoPipeline.p1");
    expect(boardProjectSettingKey("watchdog", "p1")).toBe("board.watchdog.p1");
  });
});

describe("defaultBoardColumns", () => {
  test("the default 6 columns unify review and test into Verify and are valid", () => {
    const cols = defaultBoardColumns();
    expect(cols.map((c) => c.id)).toEqual([...BOARD_DISPLAY_COLUMNS]);
    expect(cols.map((c) => c.name)).toEqual(["Backlog", "To do", "In progress", "Verify", "Merge", "Done"]);
    expect(cols.every((c) => c.countsAs === c.id)).toBe(true);
    expect(boardColumnsInvalid(cols)).toBeNull();
    expect(columnActionOf(cols[2]!)).toBe("build");
    expect(columnActionOf(cols[3]!)).toBe("review");
    expect(BOARD_COLUMN_LABELS.review).toBe("Verify");
    expect(BOARD_COLUMN_LABELS.test).toBe("Verify");
    expect(isVerifyStage("review")).toBe(true);
    expect(isVerifyStage("test")).toBe(true);
    expect(isVerifyStage("merge")).toBe(false);
    expect(displayColumnOf("test")).toBe("review");
    expect(displayColumnOf("review")).toBe("review");
    expect(stagesForDisplayColumn("review")).toEqual(["review", "test"]);
    expect(stagesForDisplayColumn("merge")).toEqual(["merge"]);
  });
});

describe("boardColumnsInvalid", () => {
  const security: BoardColumnDef = { id: "security", name: "Security review", countsAs: "review", action: "security" };
  test("an extra column in a stage, in order, is fine (including an optional separate test column)", () => {
    expect(boardColumnsInvalid(withExtra(security, "review"))).toBeNull();
    expect(boardColumnsInvalid(withExtra({ id: "test", name: "Test (e2e)", countsAs: "test" }, "review"))).toBeNull();
  });
  test("ids unique and well formed; names present and short", () => {
    expect(boardColumnsInvalid(withExtra({ ...security, id: "review" }, "review"))).toBe("duplicate-id");
    expect(boardColumnsInvalid(withExtra({ ...security, id: "Bad Id" }, "review"))).toBe("id");
    expect(boardColumnsInvalid(withExtra({ ...security, name: "  " }, "review"))).toBe("name");
    expect(boardColumnsInvalid(withExtra({ ...security, name: "x".repeat(41) }, "review"))).toBe("name");
  });
  test("every required display stage keeps a column, and stages never go back", () => {
    expect(boardColumnsInvalid(defaultBoardColumns().filter((c) => c.id !== "review"))).toBe("missing-stage");
    expect(boardColumnsInvalid(defaultBoardColumns().filter((c) => c.id !== "merge"))).toBe("missing-stage");
    expect(boardColumnsInvalid(withExtra(security, "merge"))).toBe("order");
    expect(boardColumnsInvalid([])).toBe("count");
  });
  test("a built-in id counts as itself", () => {
    const cols = defaultBoardColumns().map((c) => (c.id === "todo" ? { ...c, countsAs: "backlog" as const } : c));
    expect(boardColumnsInvalid(cols)).toBe("builtin-id");
  });
  test("an action only in a stage that runs it", () => {
    expect(boardColumnsInvalid(withExtra({ ...security, countsAs: "in_progress" }, "in_progress"))).toBe("action");
    expect(boardColumnsInvalid(withExtra({ id: "research", name: "Research", countsAs: "in_progress", action: "research" }, "todo"))).toBeNull();
    expect(boardColumnsInvalid(withExtra({ id: "approve", name: "Approve", countsAs: "review", action: "ask" }, "review"))).toBeNull();
    expect(boardColumnsInvalid(withExtra({ id: "wait", name: "Wait", countsAs: "test", action: "none" }, "review"))).toBe("action");
  });
  test("WIP, prompt and next steps", () => {
    expect(boardColumnsInvalid(withExtra({ ...security, wip: 1 }, "review"))).toBe("wip");
    const started = defaultBoardColumns().map((c) => (c.id === "in_progress" ? { ...c, wip: 0 } : c));
    expect(boardColumnsInvalid(started)).toBe("wip");
    expect(boardColumnsInvalid(started.map((c) => (c.id === "in_progress" ? { ...c, wip: 3 } : c)))).toBeNull();
    expect(boardColumnsInvalid(withExtra({ ...security, prompt: "x".repeat(8_001) }, "review"))).toBe("prompt");
    expect(boardColumnsInvalid(withExtra({ ...security, onApproved: "nowhere" }, "review"))).toBe("next-step");
    expect(boardColumnsInvalid(withExtra({ ...security, onApproved: "merge", onChangesRequested: "in_progress" }, "review"))).toBeNull();
  });
});

describe("resolveCardColumn", () => {
  const cols = withExtra({ id: "security", name: "Security review", countsAs: "review" }, "review");
  test("the card's column while it counts as its stage, else the stage's first (and test falls back to Verify)", () => {
    expect(resolveCardColumn(cols, "review", "security")?.id).toBe("security");
    expect(resolveCardColumn(cols, "review", null)?.id).toBe("review");
    expect(resolveCardColumn(cols, "test", "security")?.id).toBe("review");
    expect(resolveCardColumn(cols, "test", null)?.id).toBe("review");
    expect(resolveCardColumn(cols, "review", "gone")?.id).toBe("review");
    const withSeparateTest = withExtra({ id: "test", name: "Test (e2e)", countsAs: "test" }, "review");
    expect(resolveCardColumn(withSeparateTest, "test", null)?.id).toBe("test");
  });
});
