import { describe, expect, test } from "vite-plus/test";
import {
  BOARD_COLUMNS,
  type BoardColumnDef,
  boardColumnsInvalid,
  boardProjectSettingKey,
  columnActionOf,
  defaultBoardColumns,
  resolveCardColumn,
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
  test("the fixed columns, each counting as itself, are valid columns", () => {
    const cols = defaultBoardColumns();
    expect(cols.map((c) => c.id)).toEqual([...BOARD_COLUMNS]);
    expect(cols.every((c) => c.countsAs === c.id)).toBe(true);
    expect(boardColumnsInvalid(cols)).toBeNull();
    expect(columnActionOf(cols[2]!)).toBe("build");
    expect(columnActionOf(cols[3]!)).toBe("review");
  });
});

describe("boardColumnsInvalid", () => {
  const security: BoardColumnDef = { id: "security", name: "Security review", countsAs: "review", action: "security" };
  test("an extra column in a stage, in order, is fine", () => {
    expect(boardColumnsInvalid(withExtra(security, "review"))).toBeNull();
  });
  test("ids unique and well formed; names present and short", () => {
    expect(boardColumnsInvalid(withExtra({ ...security, id: "review" }, "review"))).toBe("duplicate-id");
    expect(boardColumnsInvalid(withExtra({ ...security, id: "Bad Id" }, "review"))).toBe("id");
    expect(boardColumnsInvalid(withExtra({ ...security, name: "  " }, "review"))).toBe("name");
    expect(boardColumnsInvalid(withExtra({ ...security, name: "x".repeat(41) }, "review"))).toBe("name");
  });
  test("every stage keeps a column, and stages never go back", () => {
    expect(boardColumnsInvalid(defaultBoardColumns().filter((c) => c.id !== "test"))).toBe("missing-stage");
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
    expect(boardColumnsInvalid(withExtra({ id: "wait", name: "Wait", countsAs: "test", action: "none" }, "test"))).toBe("action");
  });
  test("WIP, prompt and next steps", () => {
    expect(boardColumnsInvalid(withExtra({ ...security, wip: 1 }, "review"))).toBe("wip");
    const started = defaultBoardColumns().map((c) => (c.id === "in_progress" ? { ...c, wip: 0 } : c));
    expect(boardColumnsInvalid(started)).toBe("wip");
    expect(boardColumnsInvalid(started.map((c) => (c.id === "in_progress" ? { ...c, wip: 3 } : c)))).toBeNull();
    expect(boardColumnsInvalid(withExtra({ ...security, prompt: "x".repeat(8_001) }, "review"))).toBe("prompt");
    expect(boardColumnsInvalid(withExtra({ ...security, onApproved: "nowhere" }, "review"))).toBe("next-step");
    expect(boardColumnsInvalid(withExtra({ ...security, onApproved: "test", onChangesRequested: "in_progress" }, "review"))).toBeNull();
  });
});

describe("resolveCardColumn", () => {
  const cols = withExtra({ id: "security", name: "Security review", countsAs: "review" }, "review");
  test("the card's column while it counts as its stage, else the stage's first", () => {
    expect(resolveCardColumn(cols, "review", "security")?.id).toBe("security");
    expect(resolveCardColumn(cols, "review", null)?.id).toBe("review");
    expect(resolveCardColumn(cols, "test", "security")?.id).toBe("test");
    expect(resolveCardColumn(cols, "review", "gone")?.id).toBe("review");
  });
});
