import {
  BOARD_RULE_REVIEW_VERDICTS,
  type BoardColumnDef,
  type BoardRule,
  type BoardRuleAction,
  type BoardRuleCondition,
  type BoardRuleTrigger,
  CARD_PRIORITIES,
  CARD_PRIORITY_LABELS,
  CARD_TYPES,
  type CardPriority,
  type CardType,
  RISK_LEVEL_LABELS,
  RISK_LEVELS,
  type RiskLevel,
} from "@aftermath/contracts";

/*
 * Automations (UI v3 BoardSettingsSheetSlack, P7f): the words of the board's rules ("When … then
 * …"), the kinds the rule builder offers (never a `BOARD_RULE_UNSUPPORTED` one), and the defaults a
 * kind starts with when picked. Plain data, no React.
 */

type TriggerKind = BoardRuleTrigger["kind"];
type ConditionKind = BoardRuleCondition["kind"];
type ActionKind = BoardRuleAction["kind"];

export const AUTOMATIONS_COPY = {
  title: "Your rules",
  hint: "Each rule runs on its own when its moment comes.",
  newRule: "New rule",
  empty: "No rules yet. A rule does a step for you, like moving a card or notifying you.",
  workflowNote: "Column steps are set in Workflow",
  openWorkflow: "Open Workflow",
  loadFailed: "Could not load the rules.",
  when: "When",
  thenWord: "then",
  edit: "Edit",
  delete: "Delete",
  menu: "Rule actions",
  toggle: (name: string) => `Turn “${name}” on or off`,
  deleteTitle: "Delete this rule?",
  deleteDescription: (name: string) => `“${name}” stops running. This cannot be undone.`,
} as const;

export const RULE_COPY = {
  automations: "Automations",
  newRule: "New rule",
  rule: "Rule",
  name: "Name",
  namePlaceholder: "Second review for risky cards",
  when: "When",
  column: "Column",
  verdict: "Result",
  result: "Result",
  either: "Pass or fail",
  minutes: "Minutes",
  label: "Label",
  cron: "Schedule (cron)",
  cronHint: "Five fields: minute hour day month weekday. At most every 15 minutes.",
  timeZone: "Time zone",
  if: "If",
  ifHint: "Optional: the rule runs only for cards that match all of these.",
  and: "and",
  addCondition: "Add a condition",
  remove: "Remove",
  thenTitle: "Then",
  addAction: "Add an action",
  to: "To",
  cardTitle: "Card title",
  cardColumn: "Into",
  noLabel: "No label",
  cancel: "Cancel",
  create: "Create rule",
  save: "Save",
} as const;

/** A card type ("label") in the rule's words. */
export const LABEL_COPY: Readonly<Record<CardType, string>> = { bug: "Bug", feature: "Feature", chore: "Chore" };

export const VERDICT_COPY: Readonly<Record<(typeof BOARD_RULE_REVIEW_VERDICTS)[number], string>> = {
  approve: "Approves",
  changes: "Asks for changes",
};

export const TEST_RESULT_COPY = { pass: "Pass", fail: "Fail" } as const;

export const NOTIFY_COPY = { me: "Me (this Mac)", phone: "My phone" } as const;

export const ADD_CARD_COLUMN_COPY = { backlog: "Backlog", todo: "To do" } as const;

/** The triggers the builder offers, in its order. */
export const TRIGGER_OPTIONS: ReadonlyArray<{ readonly kind: TriggerKind; readonly label: string }> = [
  { kind: "enters-column", label: "Card enters a column" },
  { kind: "leaves-column", label: "Card leaves a column" },
  { kind: "agent-finished", label: "Agent finishes" },
  { kind: "review-result", label: "Review result" },
  { kind: "tests", label: "Tests finish" },
  { kind: "merged", label: "Card is merged" },
  { kind: "needs-you", label: "Card needs you for" },
  { kind: "label-added", label: "Card gets a label" },
  { kind: "schedule", label: "On a schedule" },
  { kind: "main-red", label: "Main is red" },
];

/** The conditions the builder offers (never "lines changed": `BOARD_RULE_UNSUPPORTED`). */
export const CONDITION_OPTIONS: ReadonlyArray<{ readonly kind: Exclude<ConditionKind, "lines-changed">; readonly label: string }> = [
  { kind: "label", label: "Label is" },
  { kind: "priority", label: "Priority is" },
  { kind: "risk", label: "Risk is" },
  { kind: "column", label: "Column is" },
];

/** The actions the builder offers (never ask-owner or update-from-main: `BOARD_RULE_UNSUPPORTED`). */
export const ACTION_OPTIONS: ReadonlyArray<{ readonly kind: Exclude<ActionKind, "ask-owner" | "update-from-main">; readonly label: string }> = [
  { kind: "move", label: "Move to" },
  { kind: "add-label", label: "Set the label" },
  { kind: "notify", label: "Notify" },
  { kind: "run-column-action", label: "Run the column's step again" },
  { kind: "add-card", label: "Add a card" },
];

/** The notify targets the builder offers (never `person`: `BOARD_RULE_UNSUPPORTED`). */
export const NOTIFY_TARGETS = ["me", "phone"] as const;

/** A kind the builder does not offer (a stored rule may still hold one): its words. */
export const UNSUPPORTED_KIND_COPY: Readonly<Record<string, string>> = {
  "lines-changed": "Lines changed over",
  "ask-owner": "Ask the owner",
  "update-from-main": "Update from main",
};

/** The default column for a column trigger or action: the first Review column, else the first. */
export const defaultColumnId = (columns: ReadonlyArray<BoardColumnDef>): string =>
  (columns.find((c) => c.countsAs === "review") ?? columns[0])?.id ?? "review";

/** The browser's IANA time zone (UTC when it cannot say). */
export const localTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

export const defaultTrigger = (kind: TriggerKind, columns: ReadonlyArray<BoardColumnDef>, timeZone: string = localTimeZone()): BoardRuleTrigger => {
  switch (kind) {
    case "enters-column":
    case "leaves-column":
      return { kind, columnId: defaultColumnId(columns) };
    case "review-result":
      return { kind, verdict: "changes" };
    case "tests":
      return { kind, result: "fail" };
    case "needs-you":
      return { kind, minutes: 60 };
    case "label-added":
      return { kind, label: "bug" };
    case "schedule":
      return { kind, cron: "0 9 * * 1-5", timeZone };
    case "agent-finished":
    case "merged":
    case "main-red":
      return { kind };
  }
};

export const defaultCondition = (kind: ConditionKind, columns: ReadonlyArray<BoardColumnDef>): BoardRuleCondition => {
  switch (kind) {
    case "label":
      return { kind, label: "bug" };
    case "priority":
      return { kind, priority: "high" };
    case "risk":
      return { kind, level: "strict" };
    case "column":
      return { kind, columnId: defaultColumnId(columns) };
    case "lines-changed":
      return { kind, over: 200 };
  }
};

export const defaultAction = (kind: ActionKind, columns: ReadonlyArray<BoardColumnDef>): BoardRuleAction => {
  switch (kind) {
    case "move":
      return { kind, columnId: (columns.find((c) => c.countsAs === "todo") ?? columns[0])?.id ?? "todo" };
    case "add-label":
      return { kind, label: "bug" };
    case "notify":
      return { kind, to: "me" };
    case "run-column-action":
    case "update-from-main":
    case "ask-owner":
      return { kind };
    case "add-card":
      return { kind, column: "todo", title: "" };
  }
};

/** A new rule: on, "card enters <Review> → notify me", unnamed. */
export const newRule = (id: string, columns: ReadonlyArray<BoardColumnDef>, timeZone?: string): BoardRule => ({
  id,
  name: "",
  enabled: true,
  trigger: defaultTrigger("enters-column", columns, timeZone),
  actions: [defaultAction("notify", columns)],
});

/** The rule as it is stored: the name trimmed, no empty optional fields, no empty condition list. */
export const tidyRule = (rule: BoardRule): BoardRule => {
  const { conditions, ...rest } = rule;
  return {
    ...rest,
    name: rule.name.trim(),
    ...(conditions === undefined || conditions.length === 0 ? {} : { conditions }),
    actions: rule.actions.map((a) => {
      if (a.kind !== "add-card") return a;
      const { description, label, ...card } = a;
      return {
        ...card,
        title: a.title.trim(),
        ...(description === undefined || description.trim() === "" ? {} : { description }),
        ...(label === undefined ? {} : { label }),
      };
    }),
  };
};

/** "1 h", "90 min" → "1 h 30 min", "2 d". */
export const durationCopy = (minutes: number): string => {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} d`;
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? `${h} h` : `${h} h ${m} min`;
  }
  return `${minutes} min`;
};

const columnName = (columns: ReadonlyArray<BoardColumnDef>, id: string): string => columns.find((c) => c.id === id)?.name ?? id;

export const triggerCopy = (t: BoardRuleTrigger, columns: ReadonlyArray<BoardColumnDef>): string => {
  switch (t.kind) {
    case "enters-column":
      return `Card enters ${columnName(columns, t.columnId)}`;
    case "leaves-column":
      return `Card leaves ${columnName(columns, t.columnId)}`;
    case "agent-finished":
      return "Agent finishes";
    case "review-result":
      return t.verdict === "approve" ? "Review approves" : "Review asks for changes";
    case "tests":
      return t.result === "pass" ? "Tests pass" : t.result === "fail" ? "Tests fail" : "Tests finish";
    case "merged":
      return "Card is merged";
    case "needs-you":
      return `Card needs you for ${durationCopy(t.minutes)}`;
    case "label-added":
      return `Card gets the ${t.label} label`;
    case "schedule":
      return `On a schedule (${t.cron}, ${t.timeZone})`;
    case "main-red":
      return "Main is red";
  }
};

export const conditionCopy = (c: BoardRuleCondition, columns: ReadonlyArray<BoardColumnDef>): string => {
  switch (c.kind) {
    case "label":
      return `label is ${c.label}`;
    case "priority":
      return `priority is ${CARD_PRIORITY_LABELS[c.priority].toLowerCase()}`;
    case "risk":
      return `risk is ${RISK_LEVEL_LABELS[c.level].toLowerCase()}`;
    case "column":
      return `in ${columnName(columns, c.columnId)}`;
    case "lines-changed":
      return `over ${c.over} lines changed`;
  }
};

export const actionCopy = (a: BoardRuleAction, columns: ReadonlyArray<BoardColumnDef>): string => {
  switch (a.kind) {
    case "move":
      return `Move to ${columnName(columns, a.columnId)}`;
    case "add-label":
      return `Set the ${a.label} label`;
    case "notify":
      return a.to === "phone" ? "Notify my phone" : a.to === "me" ? "Notify me" : "Notify a person";
    case "run-column-action":
      return "Run the column's step again";
    case "add-card":
      return `Add a ${ADD_CARD_COLUMN_COPY[a.column]} card`;
    case "ask-owner":
      return "Ask the owner";
    case "update-from-main":
      return "Update from main";
  }
};

/** A rule in one line's two halves: "Card enters Review, if label is bug" / "Move to To do and Notify me". */
export const ruleSummary = (rule: BoardRule, columns: ReadonlyArray<BoardColumnDef>): { readonly when: string; readonly actions: string } => {
  const conditions = rule.conditions ?? [];
  const when = triggerCopy(rule.trigger, columns);
  const ifs = conditions.map((c) => conditionCopy(c, columns)).join(" and ");
  return {
    when: ifs === "" ? when : `${when}, if ${ifs}`,
    actions: rule.actions.map((a) => actionCopy(a, columns)).join(", then "),
  };
};

/**
 * What a refused save says: `boardRulesInvalid`'s (or the server's `BoardRuleInvalid`) message,
 * naming the other rule when it is not the one being edited (`index`).
 */
export const rulesInvalidCopy = (
  invalid: { readonly index: number; readonly message: string },
  rules: ReadonlyArray<Pick<BoardRule, "name">>,
  index: number,
): string => {
  if (invalid.index < 0 || invalid.index === index) return invalid.message;
  const other = rules[invalid.index];
  return other === undefined ? invalid.message : `“${other.name}”: ${invalid.message}`;
};

/** The labels, priorities and risk levels a picker lists. */
export const LABEL_OPTIONS: ReadonlyArray<CardType> = CARD_TYPES;
export const PRIORITY_OPTIONS: ReadonlyArray<CardPriority> = CARD_PRIORITIES;
export const RISK_OPTIONS: ReadonlyArray<RiskLevel> = RISK_LEVELS;
