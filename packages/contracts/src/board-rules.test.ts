import { describe, expect, test } from "vite-plus/test";
import { BOARD_RULE_UNSUPPORTED, BOARD_RULES_MAX, type BoardRule, boardRulesInvalid, defaultBoardColumns } from "./board.js";

/* UI v3 P7f: what a board's automation rules may be. */

const rule = (over: Partial<BoardRule> = {}): BoardRule => ({
  id: "r1",
  name: "Bugs to To do",
  enabled: true,
  trigger: { kind: "label-added", label: "bug" },
  actions: [{ kind: "move", columnId: "todo" }],
  ...over,
});
const cols = defaultBoardColumns();
const reason = (rules: ReadonlyArray<BoardRule>) => boardRulesInvalid(rules, cols)?.reason ?? null;

describe("boardRulesInvalid", () => {
  test("the design's examples are valid", () => {
    expect(
      reason([
        rule(),
        rule({ id: "r2", name: "Phone", trigger: { kind: "needs-you", minutes: 60 }, actions: [{ kind: "notify", to: "phone" }] }),
        rule({ id: "r3", name: "Main red", trigger: { kind: "main-red" }, actions: [{ kind: "add-card", column: "todo", title: "Fix main" }] }),
        rule({
          id: "r4",
          name: "Second review",
          trigger: { kind: "enters-column", columnId: "review" },
          conditions: [{ kind: "risk", level: "strict" }],
          actions: [{ kind: "run-column-action" }, { kind: "notify", to: "me" }],
        }),
      ]),
    ).toBeNull();
  });

  test("ids, names, counts", () => {
    expect(reason([rule({ id: "bad id" })])).toBe("id");
    expect(reason([rule(), rule()])).toBe("duplicate-id");
    expect(reason([rule({ name: "  " })])).toBe("name");
    expect(reason([rule({ actions: [] })])).toBe("actions");
    expect(reason(Array.from({ length: BOARD_RULES_MAX + 1 }, (_, i) => rule({ id: `r${i}` })))).toBe("count");
    expect(boardRulesInvalid([rule(), rule({ id: "r2", name: "" })], cols)?.index).toBe(1);
  });

  test("columns must be the board's", () => {
    expect(reason([rule({ trigger: { kind: "enters-column", columnId: "nope" } })])).toBe("column");
    expect(reason([rule({ conditions: [{ kind: "column", columnId: "nope" }] })])).toBe("column");
    expect(reason([rule({ actions: [{ kind: "move", columnId: "nope" }] })])).toBe("column");
    const custom = [...cols, { id: "security", name: "Security", countsAs: "review" as const }];
    expect(boardRulesInvalid([rule({ actions: [{ kind: "move", columnId: "security" }] })], custom)).toBeNull();
  });

  test("durations and schedules are sane", () => {
    expect(reason([rule({ trigger: { kind: "needs-you", minutes: 0 } })])).toBe("duration");
    expect(reason([rule({ trigger: { kind: "needs-you", minutes: 8 * 24 * 60 } })])).toBe("duration");
    expect(reason([rule({ trigger: { kind: "schedule", cron: "nonsense", timeZone: "UTC" }, actions: [{ kind: "notify", to: "me" }] })])).toBe("schedule");
    expect(reason([rule({ trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "Mars/Base" }, actions: [{ kind: "notify", to: "me" }] })])).toBe(
      "time-zone",
    );
    expect(reason([rule({ trigger: { kind: "schedule", cron: "*/5 * * * *", timeZone: "UTC" }, actions: [{ kind: "notify", to: "me" }] })])).toBe(
      "schedule-often",
    );
    // A scheduled card action needs a condition to pick the cards.
    expect(reason([rule({ trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" } })])).toBe("schedule-cards");
    expect(
      reason([rule({ trigger: { kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }, conditions: [{ kind: "column", columnId: "review" }] })]),
    ).toBeNull();
  });

  test("the kinds with no server path are refused with their reason", () => {
    const refused = (r: BoardRule) => boardRulesInvalid([r], cols);
    expect(refused(rule({ conditions: [{ kind: "lines-changed", over: 20 }] }))).toMatchObject({
      reason: "lines-changed",
      message: BOARD_RULE_UNSUPPORTED["lines-changed"],
    });
    expect(refused(rule({ actions: [{ kind: "notify", to: "person", accountId: "a" }] }))?.reason).toBe("notify-person");
    expect(refused(rule({ actions: [{ kind: "ask-owner" }] }))?.reason).toBe("ask-owner");
    expect(refused(rule({ actions: [{ kind: "update-from-main" }] }))?.reason).toBe("update-from-main");
  });

  test("a new card needs a title", () => {
    expect(reason([rule({ actions: [{ kind: "add-card", column: "todo", title: " " }] })])).toBe("card-title");
  });
});
