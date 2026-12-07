import {
  PREVIOUS_FINDING_STATUSES,
  type PreviousFindingCheck,
  type PreviousFindingStatus,
  REVIEW_FINDING_ORIGINS,
  REVIEW_FINDINGS_MAX,
  REVIEW_SERVER_NAME,
  REVIEW_SEVERITIES,
  REVIEW_TEXT_MAX,
  REVIEW_TOOL_NAME,
  type ReviewFinding,
  type ReviewReport,
  type ReviewSeverity,
  type TurnToolResult,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Effect } from "effect";

/*
 * Kanban agent pipeline: `board_submit_review`, the review run's verdict (server
 * `aftermath-review`). Only a review run's own turn gets it; the engine accepts the first valid
 * call and refuses every later one. Its input is checked here (the stored `ReviewReport` schema does
 * not bound the sizes): every refusal is a tool error the agent can correct and call again.
 */

const VERDICTS = ["approve", "changes"] as const;
const SEVERITY_LIST = REVIEW_SEVERITIES.join(", ");

const VERDICT_INVALID = 'verdict must be "approve" or "changes".';
const SUMMARY_MISSING = "summary is required: say what you checked and why you decided so.";
const SUMMARY_TOO_LONG = `summary is too long: at most ${REVIEW_TEXT_MAX} characters.`;
const FINDINGS_NOT_JSON = 'findings must be a JSON array string, e.g. [{"file":"src/a.ts","line":3,"severity":"major","text":"…"}].';
const FINDINGS_NOT_ARRAY = "findings must be a JSON array of finding objects.";
const FINDINGS_TOO_MANY = `findings has too many items: at most ${REVIEW_FINDINGS_MAX}. Merge or drop the least important.`;
const findingInvalid = (i: number, why: string) => `findings[${i}]: ${why}`;

/**
 * C0 §4: an approve may not leave open what would stop a merge (a new blocker or major finding, or
 * a previous one checked `not-fixed`).
 */
export const VERDICT_APPROVE_WITH_BLOCKERS =
  "approve cannot leave a blocker or major finding open (a new one, or a previous one not fixed): use changes, or downgrade findings you accept.";
/**
 * Review convergence: `changes` only for an open blocker or major finding. Minor and nit findings
 * alone never send a card back: the review approves, and the harness opens a follow-up card.
 */
export const VERDICT_CHANGES_WITHOUT_BLOCKERS =
  "changes needs an open blocker or major finding. With only minor and nit findings, approve: the harness opens a follow-up card listing them.";
/** C0 §4 (the engine's check, `approveRefusal`): there is no change to approve. */
export const VERDICT_APPROVE_EMPTY_DIFF = "nothing to approve: the card has no changes since its base.";
/** The severities that block a merge: an approve cannot leave them open; changes needs one. */
export const BLOCKING_SEVERITIES: ReadonlyArray<ReviewSeverity> = ["blocker", "major"];
/** Whether `findings` holds a blocker or major one. */
export const hasBlocking = (findings: ReadonlyArray<ReviewFinding>): boolean =>
  findings.some((f) => BLOCKING_SEVERITIES.includes(f.severity));

const STATUS_LIST = PREVIOUS_FINDING_STATUSES.join(", ");
const PREVIOUS_NOT_JSON =
  'previous must be a JSON array string, e.g. [{"finding":1,"status":"fixed"},{"finding":2,"status":"not-fixed","note":"…"}].';
const previousMissing = (n: number) =>
  `previous must check every finding of the last review (1 to ${n}), each once, with status ${STATUS_LIST}.`;
const previousInvalid = (i: number, why: string) => `previous[${i}]: ${why}`;
const OPEN_TOO_MANY = `findings plus the previous findings still not fixed are more than ${REVIEW_FINDINGS_MAX}. Merge or drop the least important new ones.`;

/** Already holds a verdict: the run's first valid call is the one that counts. */
export const ALREADY_SUBMITTED_COPY = "A verdict was already submitted for this review; it cannot be changed. Finish your reply.";
/** The review run is over (or not running): nothing is recorded. */
export const NOT_LIVE_COPY = "This review run is not running any more; the verdict was not recorded.";
/** The verdict was stored. */
export const REVIEW_RECORDED_COPY = "Verdict recorded. Finish your reply now.";
/** The DB refused the verdict: nothing was stored, so a second call is not refused. */
export const REVIEW_NOT_RECORDED_COPY = "The verdict could not be recorded; call board_submit_review again.";
/** Another turn on the review's thread (not the run's own). */
export const NOT_THIS_TURN_COPY = "Only the review run's own turn can submit its verdict.";

const positiveLine = (raw: unknown): number | null | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
};

const parseFinding = (raw: unknown, i: number): ReviewFinding | string => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return findingInvalid(i, "must be an object.");
  const item = raw as Record<string, unknown>;
  const text = typeof item.text === "string" ? item.text.trim() : "";
  if (text === "") return findingInvalid(i, "text is required.");
  if (text.length > REVIEW_TEXT_MAX) return findingInvalid(i, `text is too long: at most ${REVIEW_TEXT_MAX} characters.`);
  if (typeof item.severity !== "string" || !(REVIEW_SEVERITIES as ReadonlyArray<string>).includes(item.severity)) {
    return findingInvalid(i, `severity must be one of ${SEVERITY_LIST}.`);
  }
  const severity = item.severity as ReviewSeverity;
  if (item.file !== undefined && item.file !== null && typeof item.file !== "string") {
    return findingInvalid(i, "file must be a path string.");
  }
  const file = typeof item.file === "string" ? item.file.trim() : "";
  if (file.length > REVIEW_TEXT_MAX) return findingInvalid(i, "file is too long.");
  const line = positiveLine(item.line);
  if (line === null) return findingInvalid(i, "line must be a positive whole number.");
  const origin = item.origin === undefined || item.origin === null ? undefined : item.origin;
  if (origin !== undefined && !(REVIEW_FINDING_ORIGINS as ReadonlyArray<unknown>).includes(origin)) {
    return findingInvalid(i, `origin must be one of ${REVIEW_FINDING_ORIGINS.join(", ")} (or left out).`);
  }
  return {
    ...(file === "" ? {} : { file }),
    ...(line === undefined ? {} : { line }),
    severity,
    text,
    // Only "older" is kept: a finding without one is about code the change introduced.
    ...(origin === "older" ? { origin: "older" as const } : {}),
  };
};

/** A JSON array given as a string (or already an array); `[]` when absent; null when not JSON. */
const jsonList = (raw: unknown): unknown => {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return [];
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

/**
 * Review convergence: the check of each finding of the last `changes` verdict (`prior`, numbered
 * from 1). Every one must be checked exactly once; anything else is a tool error saying so.
 */
const parsePrevious = (raw: unknown, prior: ReadonlyArray<ReviewFinding>): ReadonlyArray<PreviousFindingCheck> | string => {
  const list = jsonList(raw);
  if (list === null || !Array.isArray(list)) return PREVIOUS_NOT_JSON;
  const seen = new Set<number>();
  const checks: PreviousFindingCheck[] = [];
  for (const [i, item] of list.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return previousInvalid(i, "must be an object.");
    const entry = item as Record<string, unknown>;
    const finding = positiveLine(entry.finding);
    if (finding === undefined || finding === null || finding > prior.length) {
      return previousInvalid(i, `finding must be a number from 1 to ${prior.length}.`);
    }
    if (seen.has(finding)) return previousInvalid(i, `finding ${finding} is checked twice.`);
    if (typeof entry.status !== "string" || !(PREVIOUS_FINDING_STATUSES as ReadonlyArray<string>).includes(entry.status)) {
      return previousInvalid(i, `status must be one of ${STATUS_LIST}.`);
    }
    const note = typeof entry.note === "string" ? entry.note.trim() : "";
    if (note.length > REVIEW_TEXT_MAX) return previousInvalid(i, `note is too long: at most ${REVIEW_TEXT_MAX} characters.`);
    seen.add(finding);
    checks.push({ finding, status: entry.status as PreviousFindingStatus, ...(note === "" ? {} : { note }) });
  }
  if (seen.size !== prior.length) return previousMissing(prior.length);
  return checks.sort((a, b) => a.finding - b.finding);
};

/**
 * The tool's input as a report, or the tool error text that says what to fix. `prior`: the findings
 * of the card's last `changes` verdict, when this review is an anchored re-review (none: a first
 * review). Then `previous` must check each of them, and the stored report's `findings` are the new
 * ones plus every previous finding left `not-fixed`, with the severity stored with it: the harness,
 * not the reviewer, decides what is still open and how much it weighs.
 *
 * Verdict policy (C0 §4, convergence): `changes` only with an open blocker or major finding;
 * `approve` never with one. Minor and nit findings alone approve.
 */
export const parseReviewInput = (
  input: Readonly<Record<string, unknown>>,
  prior: ReadonlyArray<ReviewFinding> = [],
): ReviewReport | string => {
  const verdict = input.verdict;
  if (typeof verdict !== "string" || !(VERDICTS as ReadonlyArray<string>).includes(verdict)) return VERDICT_INVALID;
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (summary === "") return SUMMARY_MISSING;
  if (summary.length > REVIEW_TEXT_MAX) return SUMMARY_TOO_LONG;
  const list = jsonList(input.findings);
  if (list === null) return FINDINGS_NOT_JSON;
  if (!Array.isArray(list)) return FINDINGS_NOT_ARRAY;
  if (list.length > REVIEW_FINDINGS_MAX) return FINDINGS_TOO_MANY;
  const findings: ReviewFinding[] = [];
  for (const [i, raw] of list.entries()) {
    const finding = parseFinding(raw, i);
    if (typeof finding === "string") return finding;
    findings.push(finding);
  }
  let previous: ReadonlyArray<PreviousFindingCheck> | undefined;
  if (prior.length > 0) {
    const checks = parsePrevious(input.previous, prior);
    if (typeof checks === "string") return checks;
    previous = checks;
    for (const check of checks) {
      if (check.status === "not-fixed") findings.push(prior[check.finding - 1]!);
    }
    if (findings.length > REVIEW_FINDINGS_MAX) return OPEN_TOO_MANY;
  }
  // C0 §4: the verdict must agree with what is still open.
  const blocking = hasBlocking(findings);
  if (verdict === "approve" && blocking) return VERDICT_APPROVE_WITH_BLOCKERS;
  if (verdict === "changes" && !blocking) return VERDICT_CHANGES_WITHOUT_BLOCKERS;
  return { verdict: verdict as ReviewReport["verdict"], summary, findings, ...(previous === undefined ? {} : { previous }) };
};

/**
 * Why a parsed verdict is refused, or null to accept it. A run already holding a verdict always
 * says so first (the agent stops retrying); then a run that is not running; then another turn.
 */
export const submitRefusal = (s: { readonly live: boolean; readonly sameTurn: boolean; readonly submitted: boolean }): string | null =>
  s.submitted ? ALREADY_SUBMITTED_COPY : !s.live ? NOT_LIVE_COPY : !s.sameTurn ? NOT_THIS_TURN_COPY : null;

/**
 * The `aftermath-review` server of one review turn; `submit` gets only a parsed, bounded report.
 * `prior`: the last `changes` verdict's findings an anchored re-review must check (none: a first review).
 */
export const reviewToolServer = (
  submit: (report: ReviewReport) => Effect.Effect<TurnToolResult>,
  prior: ReadonlyArray<ReviewFinding> = [],
): TurnToolServer => ({
  name: REVIEW_SERVER_NAME,
  tools: [
    {
      name: REVIEW_TOOL_NAME,
      description:
        "Submits this review's verdict. Call it exactly once, at the end, after reading the full diff: a second call is refused. Bad input is refused with what to fix; correct it and call again.",
      params: [
        {
          name: "verdict",
          description:
            '"approve" if no blocker or major finding is left open (minor and nit findings go to a follow-up card); "changes" only if a blocker or major finding is open (a new one, or a previous one not fixed).',
          required: true,
          values: VERDICTS,
        },
        { name: "summary", description: `What you checked and why you decided so (at most ${REVIEW_TEXT_MAX} characters).`, required: true },
        {
          name: "findings",
          description: `A JSON array string of new findings (never repeat a previous one: check it in previous), each {"file"?: string, "line"?: positive integer, "severity": one of ${SEVERITY_LIST}, "text": string with a concrete failure scenario, "origin"?: "older" for code this change did not write}; at most ${REVIEW_FINDINGS_MAX}. Default [].`,
          required: false,
        },
        {
          name: "previous",
          description: `Only when the prompt lists the last review's findings: a JSON array string checking each of them once, {"finding": its number, "status": one of ${STATUS_LIST}, "note"?: string}. A not-fixed finding stays open with its earlier severity.`,
          required: false,
        },
      ],
      call: (input) => {
        const parsed = parseReviewInput(input, prior);
        return typeof parsed === "string" ? Effect.succeed({ text: parsed, isError: true }) : submit(parsed);
      },
    },
  ],
});
