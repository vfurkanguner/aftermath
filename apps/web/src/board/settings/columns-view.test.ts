import { BOARD_COLUMN_ACTIONS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { ACTION_COPY, COLUMNS_INVALID_COPY, newColumnId } from "./columns-view";

describe("newColumnId", () => {
  it("slugs the name", () => {
    expect(newColumnId("Security review", [])).toBe("security-review");
    expect(newColumnId("  Ünïcode — QA!  ", [])).toBe("unicode-qa");
  });
  it("never takes a used or built-in id", () => {
    expect(newColumnId("Security review", ["security-review"])).toBe("security-review-2");
    expect(newColumnId("Review", [])).toBe("review-2");
    expect(newColumnId("!!!", [])).toBe("column");
  });
});

describe("copy", () => {
  it("names every action", () => {
    for (const a of BOARD_COLUMN_ACTIONS) expect(ACTION_COPY[a].label).not.toBe("");
  });
  it("explains every refusal of boardColumnsInvalid", () => {
    for (const reason of ["count", "id", "duplicate-id", "name", "order", "builtin-id", "action", "wip", "prompt", "agent", "missing-stage", "next-step"]) {
      expect(COLUMNS_INVALID_COPY[reason], reason).toBeTruthy();
    }
  });
});
