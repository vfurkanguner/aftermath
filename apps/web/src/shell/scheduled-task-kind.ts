import type { EventKind, ScheduledTask } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/*
 * What a scheduled task does, for the icon tile its row starts with (UI v2 design sync
 * 2026-12-14): a test run, a dependency check, a report, an
 * audit, or any other saved prompt (a written report or summary included). A harness action says it outright; an agent task is read from
 * its title first, then its prompt (a prompt may mention tests in passing, a title rarely does).
 */

export type ScheduledTaskKind = "test" | "dependencies" | "report" | "audit" | "generic" | EventKind;

/** The design's glyphs: flask, shield-check, chart-bar, link, file-text. */
export const SCHEDULED_KIND_ICON: Readonly<Record<ScheduledTaskKind, IconName>> = {
  test: "test",
  dependencies: "trusted",
  report: "usage",
  audit: "audit",
  generic: "fileText",
  slack: "slack",
  issue: "issue",
  "pull-request": "pullRequest",
  webhook: "webhook",
};

/** Checked in this order: "dependency audit" is a dependency check, "test report" a test run. */
const RULES: ReadonlyArray<readonly [ScheduledTaskKind, RegExp]> = [
  ["dependencies", /\b(dependenc(y|ies)|deps|outdated|npm audit|pnpm audit|vulnerabilit(y|ies)|renovate|dependabot|upgrade packages?)\b/i],
  ["test", /\b(e2e|tests?|testing|specs?|test suite|playwright|vitest|jest|smoke)\b/i],
  ["audit", /\b(audit|audits|auditing|webhooks?|security review|compliance)\b/i],
  // A report of numbers (the design's "Weekly usage report": chart-bar). A plain written report or
  // summary stays generic: its file-text tile is the design's "Daily report".
  ["report", /\b(usage|metrics|stats|statistics|analytics|numbers|costs?|spend|spending|tokens|kpis?)\b/i],
];

const kindOfText = (text: string): ScheduledTaskKind | null => {
  for (const [kind, re] of RULES) if (re.test(text)) return kind;
  return null;
};

/** The kind of a task: its harness action, else its title, else its prompt, else generic. */
export const scheduledTaskKind = (task: Pick<ScheduledTask, "action" | "title" | "prompt" | "event">): ScheduledTaskKind => {
  if (task.event !== undefined) return task.event.kind;
  if (task.action === "main-e2e") return "test";
  if (task.action === "board-report") return "report";
  if (task.action === "follow-ups") return "generic";
  return kindOfText(task.title) ?? kindOfText(task.prompt) ?? "generic";
};
