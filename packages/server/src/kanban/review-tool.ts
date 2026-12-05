import {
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

/** C0 §4: an approve may not list what would stop a merge. */
export const VERDICT_APPROVE_WITH_BLOCKERS =
  "approve cannot carry blocker or major findings: use changes, or downgrade findings you accept.";
/** C0 §4: a changes verdict must say what to change. */
export const VERDICT_CHANGES_WITHOUT_FINDINGS = "changes needs at least one finding saying what to change.";
/** C0 §4 (the engine's check, `approveRefusal`): there is no change to approve. */
export const VERDICT_APPROVE_EMPTY_DIFF = "nothing to approve: the card has no changes since its base.";
/** The severities an approve cannot carry. */
const BLOCKING_SEVERITIES: ReadonlyArray<ReviewSeverity> = ["blocker", "major"];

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
  return {
    ...(file === "" ? {} : { file }),
    ...(line === undefined ? {} : { line }),
    severity,
    text,
  };
};

/** The tool's input as a report, or the tool error text that says what to fix. */
export const parseReviewInput = (input: Readonly<Record<string, unknown>>): ReviewReport | string => {
  const verdict = input.verdict;
  if (typeof verdict !== "string" || !(VERDICTS as ReadonlyArray<string>).includes(verdict)) return VERDICT_INVALID;
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (summary === "") return SUMMARY_MISSING;
  if (summary.length > REVIEW_TEXT_MAX) return SUMMARY_TOO_LONG;
  const rawFindings = input.findings;
  let list: unknown;
  if (rawFindings === undefined || rawFindings === null || (typeof rawFindings === "string" && rawFindings.trim() === "")) {
    list = [];
  } else if (typeof rawFindings === "string") {
    try {
      list = JSON.parse(rawFindings) as unknown;
    } catch {
      return FINDINGS_NOT_JSON;
    }
  } else {
    list = rawFindings;
  }
  if (!Array.isArray(list)) return FINDINGS_NOT_ARRAY;
  if (list.length > REVIEW_FINDINGS_MAX) return FINDINGS_TOO_MANY;
  const findings: ReviewFinding[] = [];
  for (const [i, raw] of list.entries()) {
    const finding = parseFinding(raw, i);
    if (typeof finding === "string") return finding;
    findings.push(finding);
  }
  // C0 §4: the verdict must agree with its findings.
  if (verdict === "approve" && findings.some((f) => BLOCKING_SEVERITIES.includes(f.severity))) {
    return VERDICT_APPROVE_WITH_BLOCKERS;
  }
  if (verdict === "changes" && findings.length === 0) return VERDICT_CHANGES_WITHOUT_FINDINGS;
  return { verdict: verdict as ReviewReport["verdict"], summary, findings };
};

/**
 * Why a parsed verdict is refused, or null to accept it. A run already holding a verdict always
 * says so first (the agent stops retrying); then a run that is not running; then another turn.
 */
export const submitRefusal = (s: { readonly live: boolean; readonly sameTurn: boolean; readonly submitted: boolean }): string | null =>
  s.submitted ? ALREADY_SUBMITTED_COPY : !s.live ? NOT_LIVE_COPY : !s.sameTurn ? NOT_THIS_TURN_COPY : null;

/** The `aftermath-review` server of one review turn; `submit` gets only a parsed, bounded report. */
export const reviewToolServer = (submit: (report: ReviewReport) => Effect.Effect<TurnToolResult>): TurnToolServer => ({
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
            '"approve" if you would merge this change as it is (no blocker or major findings); "changes" if it needs fixing first (at least one finding).',
          required: true,
          values: VERDICTS,
        },
        { name: "summary", description: `What you checked and why you decided so (at most ${REVIEW_TEXT_MAX} characters).`, required: true },
        {
          name: "findings",
          description: `A JSON array string of findings, each {"file"?: string, "line"?: positive integer, "severity": one of ${SEVERITY_LIST}, "text": string with a concrete failure scenario}; at most ${REVIEW_FINDINGS_MAX}. Default [].`,
          required: false,
        },
      ],
      call: (input) => {
        const parsed = parseReviewInput(input);
        return typeof parsed === "string" ? Effect.succeed({ text: parsed, isError: true }) : submit(parsed);
      },
    },
  ],
});
