import { BOARD_RULE_UNSUPPORTED, type BoardRule, boardRulesInvalid, defaultBoardColumns } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  ACTION_OPTIONS,
  CONDITION_OPTIONS,
  defaultAction,
  defaultCondition,
  defaultTrigger,
  durationCopy,
  newRule,
  NOTIFY_TARGETS,
  ruleSummary,
  rulesInvalidCopy,
  tidyRule,
  TRIGGER_OPTIONS,
} from "./automations-view";

const columns = defaultBoardColumns();
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("the builder's kinds", () => {
  it("never offers a kind the server refuses", () => {
    const unsupported = new Set(Object.keys(BOARD_RULE_UNSUPPORTED));
    for (const o of [...TRIGGER_OPTIONS, ...CONDITION_OPTIONS, ...ACTION_OPTIONS]) expect(unsupported.has(o.kind)).toBe(false);
    expect(NOTIFY_TARGETS).not.toContain("person");
  });
  it("offers every trigger, condition and action the server runs", () => {
    expect(TRIGGER_OPTIONS.map((o) => o.kind)).toEqual([
      "enters-column",
      "leaves-column",
      "agent-finished",
      "review-result",
      "tests",
      "merged",
      "needs-you",
      "label-added",
      "schedule",
      "main-red",
    ]);
    expect(CONDITION_OPTIONS.map((o) => o.kind)).toEqual(["label", "priority", "risk", "column"]);
    expect(ACTION_OPTIONS.map((o) => o.kind)).toEqual(["move", "add-label", "notify", "run-column-action", "add-card"]);
  });
  it("starts each offered kind with values the server accepts", () => {
    for (const t of TRIGGER_OPTIONS) {
      // A scheduled rule that only notifies needs no condition.
      const rule: BoardRule = { ...newRule(ID, columns, "Europe/Istanbul"), name: "r", trigger: defaultTrigger(t.kind, columns, "Europe/Istanbul") };
      expect(boardRulesInvalid([rule], columns), t.kind).toBeNull();
    }
    for (const c of CONDITION_OPTIONS) {
      const rule: BoardRule = { ...newRule(ID, columns), name: "r", conditions: [defaultCondition(c.kind, columns)] };
      expect(boardRulesInvalid([rule], columns), c.kind).toBeNull();
    }
    for (const a of ACTION_OPTIONS) {
      const action = defaultAction(a.kind, columns);
      const filled = action.kind === "add-card" ? { ...action, title: "Fix main" } : action;
      const rule: BoardRule = { ...newRule(ID, columns), name: "r", actions: [filled] };
      expect(boardRulesInvalid([rule], columns), a.kind).toBeNull();
    }
  });
});

describe("newRule", () => {
  it("is on, enters Review, notifies me, and needs a name", () => {
    const r = newRule(ID, columns);
    expect(r).toMatchObject({ id: ID, name: "", enabled: true, trigger: { kind: "enters-column", columnId: "review" }, actions: [{ kind: "notify", to: "me" }] });
    expect(boardRulesInvalid([r], columns)?.reason).toBe("name");
  });
});

describe("tidyRule", () => {
  it("trims the name and drops empty optional fields", () => {
    const r = tidyRule({
      ...newRule(ID, columns),
      name: "  Bugs to To do  ",
      conditions: [],
      actions: [{ kind: "add-card", column: "todo", title: " Fix ", description: "  " }],
    });
    expect(r.name).toBe("Bugs to To do");
    expect("conditions" in r).toBe(false);
    expect(r.actions).toEqual([{ kind: "add-card", column: "todo", title: "Fix" }]);
  });
});

describe("ruleSummary", () => {
  it("reads When … then … with the board's column names", () => {
    const rule: BoardRule = {
      id: ID,
      name: "Bugs back",
      enabled: true,
      trigger: { kind: "label-added", label: "bug" },
      conditions: [{ kind: "priority", priority: "high" }],
      actions: [{ kind: "move", columnId: "todo" }, { kind: "notify", to: "phone" }],
    };
    expect(ruleSummary(rule, columns)).toEqual({
      when: "Card gets the bug label, if priority is high",
      actions: "Move to To do, then Notify my phone",
    });
  });
  it("names each trigger", () => {
    const when = (trigger: BoardRule["trigger"]) => ruleSummary({ ...newRule(ID, columns), trigger }, columns).when;
    expect(when({ kind: "enters-column", columnId: "review" })).toBe("Card enters Code Review");
    expect(when({ kind: "needs-you", minutes: 60 })).toBe("Card needs you for 1 h");
    expect(when({ kind: "main-red" })).toBe("Main is red");
    expect(when({ kind: "tests" })).toBe("Tests finish");
    expect(when({ kind: "review-result", verdict: "changes" })).toBe("Review asks for changes");
  });
  it("shows a column the board no longer has by its id", () => {
    expect(ruleSummary({ ...newRule(ID, columns), trigger: { kind: "leaves-column", columnId: "qa" } }, columns).when).toBe("Card leaves qa");
  });
});

describe("durationCopy", () => {
  it("says minutes, hours and days", () => {
    expect(durationCopy(5)).toBe("5 min");
    expect(durationCopy(60)).toBe("1 h");
    expect(durationCopy(90)).toBe("1 h 30 min");
    expect(durationCopy(2880)).toBe("2 d");
  });
});

describe("rulesInvalidCopy", () => {
  it("names another rule that blocks the save", () => {
    const rules = [{ name: "Old rule" }, { name: "New" }];
    expect(rulesInvalidCopy({ index: 1, message: "Bad." }, rules, 1)).toBe("Bad.");
    expect(rulesInvalidCopy({ index: 0, message: "Bad." }, rules, 1)).toBe("“Old rule”: Bad.");
    expect(rulesInvalidCopy({ index: -1, message: "Too many." }, rules, 1)).toBe("Too many.");
  });
});
