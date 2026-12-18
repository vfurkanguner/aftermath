import { BOARD_COLUMN_NAME_MAX, BOARD_COLUMN_WIP_MAX, BOARD_COLUMNS, type BoardColumnAction, PRESET_MAX_CHARS } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/* The Workflow pane's plain parts (no React, no connection): action copy, refusal copy, new ids. */

/** What a column does when a card arrives (the design's action grid). */
export const ACTION_COPY: Readonly<Record<BoardColumnAction, { readonly label: string; readonly hint: string; readonly icon: IconName }>> = {
  none: { label: "Nothing", hint: "Cards wait here", icon: "minus" },
  triage: { label: "Triage", hint: "Labels and sizes", icon: "filter" },
  research: { label: "Research", hint: "Reads code, takes notes", icon: "search" },
  plan: { label: "Plan", hint: "Writes a plan first", icon: "plan" },
  build: { label: "Build", hint: "Codes on the card", icon: "code" },
  review: { label: "Review run", hint: "Reviews the diff", icon: "review" },
  security: { label: "Security check", hint: "Flags risky changes", icon: "trusted" },
  tests: { label: "Run tests", hint: "Writes and runs e2e", icon: "test" },
  docs: { label: "Write docs", hint: "Updates the docs", icon: "docs" },
  ask: { label: "Ask a person", hint: "Waits for an approval", icon: "ask" },
  merge: { label: "Merge queue", hint: "Merges when green", icon: "merge" },
  release: { label: "Release", hint: "Tags and ships", icon: "publish" },
};

/** Why `boardColumnsInvalid` refused the columns, for the owner. */
export const COLUMNS_INVALID_COPY: Readonly<Record<string, string>> = {
  count: "A board has 1 to 20 columns.",
  id: "That column id is not valid.",
  "duplicate-id": "Two columns have the same id.",
  name: `Name the column (up to ${BOARD_COLUMN_NAME_MAX} characters).`,
  order: "Columns follow the stages in order: a column can't count as an earlier stage than the one above it.",
  "builtin-id": "A built-in column keeps its stage.",
  action: "That can't run in this stage.",
  wip: `Max cards: 1 to ${BOARD_COLUMN_WIP_MAX}, on the first Started column only.`,
  prompt: `The prompt is too long (up to ${PRESET_MAX_CHARS} characters).`,
  agent: "Pick the agent's model.",
  "missing-stage": "Every stage needs at least one column.",
  "next-step": "A next step names a column that is gone.",
};

/** A new column's id: its name as a slug, unique on the board and never a built-in id. */
export const newColumnId = (name: string, taken: ReadonlyArray<string>): string => {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "column";
  const used = new Set([...taken, ...BOARD_COLUMNS]);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
};
