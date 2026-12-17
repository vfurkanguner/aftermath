import { PROBLEM_KIND_COPY, PROBLEM_KINDS, PROBLEM_MESSAGE_MAX, type ProblemKind, TITLE_MAX } from "@aftermath/contracts";
import { HARNESS_REPEAT_LIMIT } from "./harness-failures.js";

/*
 * 2026-12-12: `board_report_problem`, a card's agent tells the harness its task or its environment
 * is broken. Every report is stored (Metrics' "Harness problems") and adds a line to the card's
 * activity. Environment kinds (every kind but `task`) reported by `HARNESS_REPEAT_LIMIT` distinct cards within
 * `PROBLEM_REPEAT_WINDOW_MS` in one project open the project's one "Harness: agents report …" card
 * (or add this card's evidence to it), as repeated harness failures do. An environment report
 * never stops or moves the card: the agent decides what it can still do. AFT-565: a `task` report
 * on an implement or fix run is a question for the owner (`board_ask_owner`): at the run's end the
 * card waits in In progress with `needs-decision`. Pure: no I/O.
 */

/** Reports of one kind this close together count as repeated. */
export const PROBLEM_REPEAT_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** At most this many reports per turn (a looping agent cannot flood the card or Metrics). */
export const PROBLEMS_PER_TURN_MAX = 3;
/** At most this many reports in Metrics' list. */
export const PROBLEMS_LISTED_MAX = 50;

export const PROBLEM_KIND_INVALID = `kind must be one of: ${PROBLEM_KINDS.join(", ")}.`;
export const PROBLEM_MESSAGE_EMPTY = "message is empty: say what failed and how (the command, the error).";
export const PROBLEM_TOO_MANY = `This turn already reported ${PROBLEMS_PER_TURN_MAX} problems: put anything more in the progress note.`;
export const PROBLEM_REVIEW_NO_CARD = "This turn has no card to report a problem on.";

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The tool's input checked: a known kind and a non-empty message (whitespace folded, clipped). */
export const parseProblemInput = (
  input: Readonly<Record<string, unknown>>,
): { readonly kind: ProblemKind; readonly message: string } | { readonly refused: string } => {
  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!(PROBLEM_KINDS as ReadonlyArray<string>).includes(kind)) return { refused: PROBLEM_KIND_INVALID };
  const message = typeof input.message === "string" ? input.message.replace(/\s+/g, " ").trim() : "";
  if (message === "") return { refused: PROBLEM_MESSAGE_EMPTY };
  return { kind: kind as ProblemKind, message: clip(message, PROBLEM_MESSAGE_MAX) };
};

/** Whether repeated reports of `kind` open a "Harness: …" card (the task's own problems never do). */
export const isHarnessKind = (kind: ProblemKind): boolean => kind !== "task";

/**
 * Whether reports of `kind` from `cards` distinct cards (this one included) in the window open or
 * update the harness card. Cards, not reports: one agent reporting one flaky connection twice is
 * not "card agents keep reporting" it.
 */
export const problemRepeated = (kind: ProblemKind, cards: number): boolean => isHarnessKind(kind) && cards >= HARNESS_REPEAT_LIMIT;

/**
 * Where the repeat count of a kind starts: the window's start, or the moment the last "Harness:
 * agents report …" card of that kind reached Done when that is later. Reports a finished harness
 * card already held never count again: without this, the first report after its merge reopened it
 * at once with every old report ("reported 12 times", harness card -6, 2026-12-12).
 */
export const problemCountSince = (nowMs: number, lastDoneAt: string | null): string => {
  const windowStart = nowMs - PROBLEM_REPEAT_WINDOW_MS;
  const done = lastDoneAt === null ? Number.NaN : Date.parse(lastDoneAt);
  return new Date(Number.isNaN(done) ? windowStart : Math.max(windowStart, done)).toISOString();
};

/**
 * Whether the running app was built before the last "Harness: agents report …" card of the kind
 * reached Done, so it cannot hold that card's fix: its reports are stored but open no new card.
 * Harness card -7 (2026-12-12): an installed build hours older than six merged "MCP did not
 * connect" fixes kept reporting the very failure they fixed and reopened the card each round.
 * Unknown (a dev run with no build time, or no Done card): false, the reports count as before.
 */
export const builtBeforeLastFix = (builtAt: string | null | undefined, lastDoneAt: string | null): boolean => {
  const built = builtAt ? Date.parse(builtAt) : Number.NaN;
  const done = lastDoneAt === null ? Number.NaN : Date.parse(lastDoneAt);
  return !Number.isNaN(built) && !Number.isNaN(done) && built < done;
};

/** The card's activity line (exact copy). */
export const problemActivityLine = (kind: ProblemKind, message: string): string =>
  `Agent reported a problem (${kind}: ${PROBLEM_KIND_COPY[kind]}): ${clip(message, 300)}`;

/** The one "Harness: …" card repeated reports of `kind` open. */
export const problemHarnessTitle = (kind: ProblemKind): string => clip(`Harness: agents report ${PROBLEM_KIND_COPY[kind]}`, TITLE_MAX);

/** One card's evidence on that card (its id in parentheses: added once per card). */
export const problemEvidence = (p: {
  readonly cardTitle: string;
  readonly cardId: string;
  readonly kind: ProblemKind;
  readonly message: string;
  readonly at: string;
}): string =>
  [`- Card “${p.cardTitle}” (${p.cardId}), ${p.at}`, `  Reported (${p.kind}): ${p.message.replace(/\s+/g, " ")}`].join("\n");

/** That card's description when it is first opened. */
export const problemHarnessDescription = (kind: ProblemKind, evidence: string): string =>
  [
    `Card agents keep reporting the same environment problem: ${PROBLEM_KIND_COPY[kind]}.`,
    `Reported by ${HARNESS_REPEAT_LIMIT} or more cards within ${PROBLEM_REPEAT_WINDOW_MS / (24 * 60 * 60_000)} days (board_report_problem). Fix the environment (the tool, its setup or the sandbox), then check the cards below: they carried on with what they could.`,
    "",
    "Reports:",
    evidence,
  ].join("\n");

/** `board_metrics`' summary line: the reports by kind, most first; null with none. */
export const problemsSummaryLine = (reports: ReadonlyArray<{ readonly kind: ProblemKind }>): string | null => {
  if (reports.length === 0) return null;
  const counts = new Map<ProblemKind, number>();
  for (const r of reports) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
  const byKind = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return `Problems agents reported: ${reports.length} (${byKind.map(([k, n]) => `${k} ×${n}`).join(", ")}).`;
};

/** What the tool answers the agent. */
export const problemRecordedNote = (harnessCardTitle: string | null): string =>
  harnessCardTitle === null
    ? "Recorded on the card and in Metrics. Carry on with what you can; if it blocks the task, say what is left in your progress note."
    : `Recorded on the card and in Metrics; it repeats, so the owner's “${harnessCardTitle}” card tracks it. Carry on with what you can; if it blocks the task, say what is left in your progress note.`;
