import type { CardActivity } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";
import type { StepTone } from "@/components/ui/step-mark";

/*
 * What an activity line is (UI 15), read from the server's wording: its kind (what the burst of it
 * is called), its icon and its tone (`components/ui/step-mark.tsx`: the same colours as a turn's
 * steps). The server writes plain sentences ("Review approved → Test (e2e)", "Started by the
 * dispatcher", "Moved to Review by the owner"); the first rule that matches wins, so the more
 * particular ones come first.
 */

export type ActivityKind =
  | "created"
  | "moved"
  | "run"
  | "review"
  | "tests"
  | "merge"
  | "attention"
  | "failure"
  | "plan"
  | "edit"
  | "other";

/** Who did it, when the line says: the owner (`accent`), the steward or pipeline (`info`), else an agent or nobody named. */
export type ActivityActor = "owner" | "automatic" | "agent";

export interface ActivityStep {
  readonly kind: ActivityKind;
  readonly icon: IconName;
  readonly tone: StepTone;
  readonly actor: ActivityActor;
}

type Rule = readonly [RegExp, ActivityKind, IconName, StepTone];

const MOVED_TO: ReadonlyArray<readonly [string, IconName]> = [
  ["Backlog", "backlog"],
  ["To do", "todo"],
  ["In progress", "inProgress"],
  ["Verify", "review"],
  ["Review", "review"],
  ["Code Review", "review"],
  ["Test", "test"],
  ["Merge", "merge"],
];

const RULES: readonly Rule[] = [
  // Harness and attention: something outside the card's code, or a gate, wants a look.
  [/^Harness\b|^Opened by the harness\b|^Agent reported a problem\b|\bharness error\b/i, "attention", "warning", "warning"],
  [/^Main (is )?red\b|^Merge held\b/, "attention", "warning", "warning"],
  [/^Rule files changed\b|^The card changes rule files\b|^Risk\b/, "attention", "important", "warning"],
  // An automatic run that never started (the steward's main-conflict fix): it waits for the owner.
  [/\bdid not start\b/, "attention", "warning", "warning"],
  [/^Network blocked: /, "attention", "lock", "warning"],
  [/^Secret found\b|^The card's changes add a secret\b/, "attention", "lock", "danger"],
  // Reviews.
  [/^Review approved\b/, "review", "approve", "success"],
  [/^Review requested changes\b|^Review ended without a verdict\b/, "review", "review", "warning"],
  [/^Review\b/, "review", "review", "neutral"],
  // Tests.
  [/^Tests? passed\b|^Passed:/, "tests", "test", "success"],
  [/^Tests? failed\b|^Failed:/, "tests", "test", "danger"],
  [/^Tests?\b/, "tests", "test", "neutral"],
  // Merges.
  [/^Merge check failed\b|^Not merged\b/, "merge", "merge", "danger"],
  [/^Merge conflict\b|^Merging .* conflicts\b/, "merge", "merge", "warning"],
  [/^Reverted\b/, "merge", "undo", "warning"],
  [/^Merged\b/, "merge", "merge", "success"],
  [/^Moved to Done\b/, "merge", "done", "success"],
  // Plans (goals).
  [/^Planning failed\b/, "failure", "error", "danger"],
  [/^Planning started\b/, "plan", "plan", "running"],
  [/^Plan approved\b/, "plan", "plan", "success"],
  [/^Plan\b/, "plan", "plan", "neutral"],
  // Anything else that failed.
  [/^Gave up\b|\bfailed\b|\berror\b/i, "failure", "error", "danger"],
  // Runs.
  [/^Started\b|^Resumed\b|^Retrying\b/, "run", "play", "running"],
  [/^Moved to In progress\b/, "run", "inProgress", "running"],
  [/^Stopped\b/, "run", "stop", "neutral"],
  [/^Uncommitted work committed\b/, "run", "commit", "neutral"],
  // Facts.
  [/^Created\b/, "created", "add", "neutral"],
  // Verify's e2e stage (`BOARD_STAGE_LABELS`); its review stage reads as Verify below.
  [/^Moved to Verify \(e2e\)/, "moved", "test", "neutral"],
  ...MOVED_TO.map(([column, icon]): Rule => [new RegExp(`^Moved to ${column}\\b`), "moved", icon, "neutral"]),
  [/^Moved\b|^Collected into\b/, "moved", "move", "neutral"],
  [/^Dependenc/, "edit", "dependency", "neutral"],
  [/^Archived\b|^Cancelled\b/, "edit", "archive", "neutral"],
  [/^Restored\b/, "edit", "undo", "neutral"],
  [/^Title\b|^Description\b|^Edited\b|^Priority\b|^Type\b/, "edit", "edit", "neutral"],
];

/**
 * The owner did it: "… by the owner", "let through by the owner", or an agent acting for them in
 * the owner's chat ("Moved to Review by Claude for the owner"). A line that only waits for the owner
 * ("Rule files changed → waiting for the owner") is no owner's action.
 */
const OWNER = /\bby the owner\b|\bby [^→]*\bfor the owner\b/;
const AUTOMATIC = /\bby the (dispatcher|pipeline|steward|harness|board)\b|\bautomatic(ally)?\b|→ fix run\b|\bretried\b/i;
const AGENT = /\bby (?!the\b)\S/;

export const activityActor = (text: string): ActivityActor | null => {
  if (OWNER.test(text)) return "owner";
  if (AUTOMATIC.test(text)) return "automatic";
  if (AGENT.test(text)) return "agent";
  return null;
};

/**
 * A line's step. A line with no judgement of its own (neutral) takes its actor's tone: the owner's
 * accent, the steward's info; a verdict (approved, failed, running) keeps its own.
 */
export const activityStep = (text: string): ActivityStep => {
  const rule = RULES.find(([re]) => re.test(text));
  const [, kind, icon, base] = rule ?? [undefined, "other" as const, "history" as const, "neutral" as const];
  const actor = activityActor(text);
  const tone: StepTone = base !== "neutral" ? base : actor === "owner" ? "accent" : actor === "automatic" ? "info" : "neutral";
  return { kind, icon, tone, actor: actor ?? "agent" };
};

/** The icon alone (kept for the callers that only draw the mark). */
export const activityIcon = (text: string): IconName => activityStep(text).icon;

/** What a burst of one kind is called: "3 moves", "4 test updates". */
const BURST_NOUN: Readonly<Record<ActivityKind, readonly [string, string]>> = {
  created: ["creation", "creations"],
  moved: ["move", "moves"],
  run: ["run step", "run steps"],
  review: ["review step", "review steps"],
  tests: ["test update", "test updates"],
  merge: ["merge step", "merge steps"],
  attention: ["notice", "notices"],
  failure: ["failure", "failures"],
  plan: ["plan step", "plan steps"],
  edit: ["edit", "edits"],
  other: ["update", "updates"],
};

export const burstLabel = (kind: ActivityKind, n: number): string => `${n} ${BURST_NOUN[kind][n === 1 ? 0 : 1]}`;

/** A burst: this many lines of one kind and tone in a row, each within this long of the last. */
export const BURST_MIN = 3;
export const BURST_GAP_MS = 10 * 60_000;

export interface ActivityEntry {
  readonly line: CardActivity;
  /** Its place in the card's activity (oldest first): a stable key. */
  readonly index: number;
  readonly step: ActivityStep;
}

export type TimelineItem =
  | { readonly type: "line"; readonly entry: ActivityEntry }
  | { readonly type: "burst"; readonly kind: ActivityKind; readonly tone: StepTone; readonly icon: IconName; readonly entries: readonly ActivityEntry[] };

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Number.NaN;
};

/**
 * The timeline's items, oldest first: lines one by one, except a run of `BURST_MIN` or more lines
 * of the same kind and tone, each within `BURST_GAP_MS` of the one before, which folds into one
 * burst ("5 moves"). Failures and warnings never fold: they stand on their own line.
 */
export const timelineItems = (activity: readonly CardActivity[]): TimelineItem[] => {
  const entries = activity.map((line, index): ActivityEntry => ({ line, index, step: activityStep(line.text) }));
  const items: TimelineItem[] = [];
  let i = 0;
  while (i < entries.length) {
    const first = entries[i]!;
    let j = i + 1;
    const foldable = first.step.tone !== "danger" && first.step.tone !== "warning";
    while (
      foldable &&
      j < entries.length &&
      entries[j]!.step.kind === first.step.kind &&
      entries[j]!.step.tone === first.step.tone &&
      time(entries[j]!.line.at) - time(entries[j - 1]!.line.at) <= BURST_GAP_MS
    ) {
      j++;
    }
    if (j - i >= BURST_MIN) {
      const run = entries.slice(i, j);
      const icons = new Set(run.map((e) => e.step.icon));
      items.push({
        type: "burst",
        kind: first.step.kind,
        tone: first.step.tone,
        icon: icons.size === 1 ? first.step.icon : first.step.kind === "moved" ? "move" : first.step.icon,
        entries: run,
      });
      i = j;
    } else {
      items.push({ type: "line", entry: first });
      i++;
    }
  }
  return items;
};

/** The timeline as the drawer reads it (UI v2): newest first, a burst's own lines too. */
export const newestFirst = (items: readonly TimelineItem[]): TimelineItem[] =>
  [...items].reverse().map((item) => (item.type === "burst" ? { ...item, entries: [...item.entries].reverse() } : item));
