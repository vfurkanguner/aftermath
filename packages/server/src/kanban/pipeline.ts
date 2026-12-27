import {
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  AUTO_ROUNDS_DEFAULT,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  type BoardColumn,
  type CardAttention,
  type CardRunKind,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  MAX_TEST_RUNS_MAX,
  MAX_TEST_RUNS_MIN,
  REVIEW_CHANGED_WORKTREE_COPY,
  REVIEW_FINDINGS_MAX,
  REVIEW_NO_VERDICT_COPY,
  ROUNDS_EXHAUSTED_COPY,
  type ReviewFinding,
  type ReviewReport,
  type TestInstruction,
  TESTS_FAILED_COPY,
  TITLE_MAX,
} from "@aftermath/contracts";
import { Option } from "effect";
import type { LastVerdict, SavedApproval } from "../db/card-runs.js";
import type { ReviewAnchor } from "./prompt.js";
import type { CardSyncResult } from "../git/card-sync.js";
import { isGeneratedPath } from "../git/generated-paths.js";
import type { ChangedFile, WorktreeFingerprint } from "../git/worktree.js";
import {
  DIFF_GATES_UNREAD_COPY,
  type DiffGates,
  type GatesRead,
  type RuleFileState,
  type SecretHit,
} from "./diff-gates.js";
import { classifySecretHits } from "./harness-failures.js";
import type { HarnessFailure } from "./harness-write.js";
import { BLOCKING_SEVERITIES, isEvidenceClaim, REVIEW_NOT_RECORDED_COPY, VERDICT_APPROVE_EMPTY_DIFF } from "./review-tool.js";
import { productChangesSince } from "./test-paths.js";

/*
 * Kanban agent pipeline: the pure decisions the engine takes at a pipeline run's end. No I/O.
 */

/**
 * How a pipeline step's run starts (the review after a completed run, a fix, the test run an
 * approve requests): at the depth of the run whose end started it, so an agent turn inside the
 * step still counts `board.agentRunDepth` from the chain's real origin. The step is the
 * pipeline's own, never an agent's: it carries no agent label (its `byAgent` stays null).
 */
export const pipelineStart = (ended: { readonly depth: number; readonly byAgent: string | null }): { readonly depth: number } => ({
  depth: ended.depth,
});

/**
 * `board_create_card`: the columns it makes a card in by staging it and starting a run. A card
 * created in Review is placed there unstarted (no review is requested), so Review is not one.
 */
export const createStartsRun = (column: BoardColumn): boolean => column === "in_progress" || column === "test";

/**
 * Pipeline: whether a card placed in Review gets a review run (`requestReview`): only while "Run
 * the pipeline automatically" is on and the card has run (it has a thread: something to review).
 */
export const reviewWouldStart = (p: { readonly autoPipeline: boolean; readonly cardThreadId: string | null }): boolean =>
  p.autoPipeline && p.cardThreadId !== null;

/**
 * C0 §5: whether a `board_move_card` into `column` starts a run, counted against the per-turn
 * start cap. In progress and Test (e2e) always do; Review only when it requests a review
 * (`reviewStarts`, see `reviewWouldStart`): a move into Review that starts nothing takes no slot.
 */
export const moveStartsRun = (column: BoardColumn, reviewStarts: boolean): boolean =>
  column === "in_progress" || column === "test" || (column === "review" && reviewStarts);

/**
 * Whether a board-tool move is made for the owner (2026-12-06, "Agent import"): the turn is the
 * owner's own message (`origin` "owner": never a board run or an unprompted turn) from this Mac or
 * the owner's remote account (never a grantee), in a chat that is no card's (never a card turn,
 * which could otherwise give itself endless rounds), and no card run is behind it.
 */
export const ownerChatMove = (p: {
  readonly origin: "owner" | "board" | "agent";
  readonly caller: "local" | "remote-owner" | "remote-non-owner";
  /** The turn's thread is a card's (implement, review or test chat). */
  readonly cardTurn: boolean;
  /** The turn belongs to a card run (`card_runs.turn_id`). */
  readonly cardRun: boolean;
}): boolean => p.origin === "owner" && p.caller !== "remote-non-owner" && !p.cardTurn && !p.cardRun;

/**
 * Whether a move resets the card's automatic rounds (`cards.auto_rounds`): the owner's own move
 * (a drag) to another column; an agent's only when made for the owner (`ownerChatMove`) into a
 * run column (In progress, Review, Test (e2e)). Nothing to reset when no round was used.
 */
export const movesResetRounds = (p: {
  readonly byAgent: boolean;
  readonly forOwner: boolean;
  readonly from: BoardColumn;
  readonly toColumn: BoardColumn;
  readonly usedRounds: number;
}): boolean => {
  if (p.toColumn === p.from || p.usedRounds === 0) return false;
  if (!p.byAgent) return true;
  return p.forOwner && (p.toColumn === "in_progress" || p.toColumn === "review" || p.toColumn === "test");
};

/**
 * C0 §5: an agent's move past `board.agentRunDepth`: refused when it would start a run (In
 * progress, Test (e2e), or a review that `reviewStarts`). An agent moving its own card into
 * Review is the exception: it hands in its own work, which always stays allowed. A move into
 * Review that starts no review (the pipeline off, or the card never ran) is never too deep.
 */
export const agentMoveTooDeep = (p: {
  readonly toColumn: BoardColumn;
  readonly depth: number;
  readonly agentRunDepth: number;
  readonly ownCard: boolean;
  readonly reviewStarts: boolean;
}): boolean => {
  if (p.depth <= p.agentRunDepth) return false;
  if (p.toColumn === "in_progress" || p.toColumn === "test") return true;
  return p.toColumn === "review" && p.reviewStarts && !p.ownCard;
};

/** `board.autoRounds` as stored: an integer in `AUTO_ROUNDS_MIN..AUTO_ROUNDS_MAX`, else the default. */
export const parseAutoRounds = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return AUTO_ROUNDS_DEFAULT;
  const text = raw.value.trim();
  if (!/^\d+$/.test(text)) return AUTO_ROUNDS_DEFAULT;
  const n = Number.parseInt(text, 10);
  return n >= AUTO_ROUNDS_MIN && n <= AUTO_ROUNDS_MAX ? n : AUTO_ROUNDS_DEFAULT;
};

const inRange = (n: number | undefined, min: number, max: number): boolean =>
  n === undefined || (Number.isInteger(n) && n >= min && n <= max);

/**
 * `SetBoardSettings`' numeric fields, all checked before anything is written: the `CardInvalid`
 * reason of the first one out of range, or null when every given field is valid.
 */
export const boardSettingsInvalid = (p: {
  readonly maxRunning?: number | undefined;
  readonly maxTestRuns?: number | undefined;
  readonly agentRunDepth?: number | undefined;
  readonly autoRounds?: number | undefined;
}): "max-running" | "max-test-runs" | "agent-run-depth" | "auto-rounds" | null => {
  if (!inRange(p.maxRunning, MAX_RUNNING_MIN, MAX_RUNNING_MAX)) return "max-running";
  if (!inRange(p.maxTestRuns, MAX_TEST_RUNS_MIN, MAX_TEST_RUNS_MAX)) return "max-test-runs";
  if (!inRange(p.agentRunDepth, AGENT_RUN_DEPTH_MIN, AGENT_RUN_DEPTH_MAX)) return "agent-run-depth";
  if (!inRange(p.autoRounds, AUTO_ROUNDS_MIN, AUTO_ROUNDS_MAX)) return "auto-rounds";
  return null;
};

export type NextRound = { readonly kind: "fix"; readonly round: number } | { readonly kind: "exhausted" };

/** An automatic return to In progress: round `used + 1` while it fits `limit`, else exhausted. */
export const nextRound = (used: number, limit: number): NextRound =>
  used + 1 <= limit ? { kind: "fix", round: used + 1 } : { kind: "exhausted" };

/*
 * Review convergence (2026-12-06, "Agent import"): a fix run gets the last review's findings, the
 * next review checks them first, minor and nit findings never send a card back (they go to one
 * follow-up card), and unchanged content is never reviewed twice.
 */

/** The title of a card's follow-up card (one per card while it is open). */
export const FOLLOW_UPS_PREFIX = "Follow-ups: ";
export const followUpsTitle = (title: string): string =>
  `${FOLLOW_UPS_PREFIX}${title.replace(/\s+/g, " ").trim()}`.slice(0, TITLE_MAX);
/** Card activity when an approve opens (or adds to) the follow-up card (exact copy). */
export const followUpsLine = (count: number): string =>
  `Review approved with ${count} minor/nit finding${count === 1 ? "" : "s"} → follow-up card`;
/** The follow-up card's own first activity line. */
export const FOLLOW_UPS_OPENED_LINE = "Opened by the harness: minor and nit findings of an approved review";

/**
 * The findings an approve leaves for a follow-up card: its minor ones (the review tool lets an
 * approve carry only minor and nit ones; anything heavier is never passed on as a follow-up).
 * 2026-12-12 (review precision): nits no longer open or join a follow-up card (`noteFindings`).
 */
export const followUpFindings = (report: ReviewReport): ReadonlyArray<ReviewFinding> =>
  report.verdict !== "approve" ? [] : report.findings.filter((f) => f.severity === "minor");

/**
 * 2026-12-12 (review precision): an approve's nits. In 3 days reviews left ~120 minor/nit findings
 * and 62 follow-up cards, 46 of them archived unworked: a nit stays in the reviewed card's progress
 * note (the next run of that card sees it), never on a follow-up card or a fix round.
 */
export const noteFindings = (report: ReviewReport): ReadonlyArray<ReviewFinding> =>
  report.verdict !== "approve" ? [] : report.findings.filter((f) => f.severity === "nit");

/** The progress note's heading over an approve's nits. */
export const NITS_NOTE_HEADING = "Review nits (kept here, no follow-up card):";
/** Card activity when an approve's nits go to the progress note (exact copy). */
export const nitsNotedLine = (count: number): string =>
  `Review approved with ${count} nit${count === 1 ? "" : "s"} → kept in the progress note`;

/**
 * The progress note with `nits` added under `NITS_NOTE_HEADING` (one line each, `findingLabel`),
 * a line the note already has left out, as many as fit `max` characters. Null: nothing added.
 */
export const noteWithNits = (note: string | null, nits: ReadonlyArray<ReviewFinding>, max: number): string | null => {
  let out = (note ?? "").trimEnd();
  let added = false;
  for (const f of nits) {
    const line = `- ${findingLabel(f)}`;
    if (out.includes(line)) continue;
    const next = out.includes(NITS_NOTE_HEADING) ? `${out}\n${line}` : `${out === "" ? "" : `${out}\n\n`}${NITS_NOTE_HEADING}\n${line}`;
    if (Array.from(next).length > max) continue;
    out = next;
    added = true;
  }
  return added ? out : null;
};

/*
 * No follow-ups of follow-ups (owner decision 2026-12-08): a follow-up card's approve that left
 * minor and nit findings open opens no new card. The ones its change introduced go back to its own
 * fix run (a round, as a `changes` verdict's would); the ones about older code are recorded on the
 * card as out of scope and dropped. Once the rounds are used up the card approves and records the
 * rest.
 */

/** A follow-up card's open minor and nit findings, by origin (absent origin: introduced). */
export const polishSplit = (
  findings: ReadonlyArray<ReviewFinding>,
): { readonly introduced: ReadonlyArray<ReviewFinding>; readonly older: ReadonlyArray<ReviewFinding> } => ({
  introduced: findings.filter((f) => f.origin !== "older"),
  older: findings.filter((f) => f.origin === "older"),
});

/** A recorded finding's text in its activity line is cut to this many characters. */
export const RECORDED_FINDING_MAX = 300;
export const findingLabel = (f: ReviewFinding): string => {
  const place = f.file === undefined ? "" : f.line === undefined ? `${f.file}: ` : `${f.file}:${f.line}: `;
  const text = f.text.replace(/\s+/g, " ").trim();
  return `(${f.severity}) ${place}${text.length > RECORDED_FINDING_MAX ? `${text.slice(0, RECORDED_FINDING_MAX)}…` : text}`;
};
/** Card activity of a finding about older code on a follow-up card (exact copy prefix). */
export const OUT_OF_SCOPE_PREFIX = "Not fixed, out of scope:";
export const outOfScopeLine = (f: ReviewFinding): string => `${OUT_OF_SCOPE_PREFIX} ${findingLabel(f)}`;
/** Card activity of an introduced finding left once no round (or no pipeline) is left (exact copy prefix). */
export const NOT_FIXED_PREFIX = "Not fixed, no automatic round left:";
/**
 * Why an introduced finding got no fix run though it could have had one (follow-ups G): the
 * card left Review before its review ended, the review was a background retry, or the automatic
 * pipeline is off. Null: the rounds ran out (`NOT_FIXED_PREFIX`).
 */
export type NotFixedCause = "left-review" | "retry" | "pipeline-off";
const NOT_FIXED_CAUSE: Record<NotFixedCause, string> = {
  "left-review": "Not fixed, the card left Review before its review ended:",
  retry: "Not fixed, a background retry of the review starts no fix run:",
  "pipeline-off": "Not fixed, the automatic pipeline is off:",
};
export const notFixedLine = (f: ReviewFinding, cause: NotFixedCause | null = null): string =>
  `${cause === null ? NOT_FIXED_PREFIX : NOT_FIXED_CAUSE[cause]} ${findingLabel(f)}`;
/** The first reason a review's approve cannot start its own fix run, or null when it can. */
export const notFixedCauseOf = (p: {
  readonly mayTouchCard: boolean;
  readonly retry: boolean;
  readonly autoPipeline: boolean;
}): NotFixedCause | null => (!p.mayTouchCard ? "left-review" : p.retry ? "retry" : !p.autoPipeline ? "pipeline-off" : null);
/** Card activity of a follow-up card's polish round (exact copy). */
export const polishFixRunLine = (round: number, limit: number): string =>
  `Review approved with minor/nit findings in this change → fix run ${round}/${limit}`;
/** The activity line of a review's automatic fix run: a polish round when the review approved. */
export const reviewFixLine = (report: ReviewReport, round: number, limit: number): string =>
  report.verdict === "approve" ? polishFixRunLine(round, limit) : fixRunLine("review", round, limit);

/**
 * Whether a run of `kind` gets the card's last `changes` verdict after its own prompt
 * (`withCarriedFindings`): every implement-thread run that is not the automatic fix (which is
 * prompted with that verdict already): the first run, the owner's move or restart (`continue`, a
 * move from the owner's chat too), a Resume. Never a review, a test or e2e set-up, or a reply.
 */
export const carriesLastVerdict = (kind: CardRunKind): boolean => kind === "first" || kind === "continue" || kind === "resume";

/**
 * The last verdict as a re-review's anchor: a `changes` one with findings. 2026-12-08: on a
 * follow-up card (`followUp`), also an `approve` that left minor or nit findings in its own change
 * (they went to its own fix run): the re-review checks those first (only those; older-code ones
 * were dropped), so a polish round is never spent finding them anew.
 */
export const reviewAnchorOf = (last: LastVerdict | null, followUp = false): ReviewAnchor | null => {
  if (last === null) return null;
  const sinceHead = last.fingerprint?.head ?? null;
  if (last.report.verdict === "changes") {
    return last.report.findings.length === 0 ? null : { report: last.report, sinceHead };
  }
  if (!followUp) return null;
  const { introduced } = polishSplit(followUpFindings(last.report));
  return introduced.length === 0 ? null : { report: { ...last.report, findings: introduced }, sinceHead };
};

/**
 * The verdict a review's `previous` checks number, among the card's earlier verdicts (newest
 * first): the newest one that is not a reuse of the same verdict. A review skipped on unchanged
 * content (`unchangedReviewWrite`) stores the reused verdict's report and thread verbatim, so a
 * verdict on the same review thread, or with the same report, is that verdict again: the anchor
 * lies before it. Null: none.
 */
export const anchorVerdictOf = (
  shown: { readonly threadId: string | null; readonly report: ReviewReport },
  earlier: ReadonlyArray<LastVerdict>,
): LastVerdict | null => {
  const same = JSON.stringify(shown.report);
  return earlier.find((v) => !((shown.threadId !== null && v.threadId === shown.threadId) || JSON.stringify(v.report) === same)) ?? null;
};

/** The findings a re-review must check (`board_submit_review`'s `previous`): the anchor's. */
export const priorFindingsOf = (anchor: ReviewAnchor | null): ReadonlyArray<ReviewFinding> => anchor?.report.findings ?? [];

/**
 * Owner 2026-12-09: the test instructions the card's approving review handed the Test stage, or
 * none (no verdict yet, or the last one asked for changes).
 */
export const testInstructionsOf = (last: Pick<LastVerdict, "report"> | null): ReadonlyArray<TestInstruction> =>
  last === null || last.report.verdict !== "approve" ? [] : (last.report.testInstructions ?? []);

/**
 * Same content, same review: the `changes` verdict a review that is about to start reuses instead
 * of running, or null to run it. Only a pipeline review (`eligible`: never the owner's Retry
 * review, which asks for a fresh look), only when the card's last verdict asked for changes and
 * was given on exactly this worktree (`head` and tree hash). A worktree that could not be read
 * never matches: the review runs.
 */
export const reusedVerdict = (p: {
  readonly eligible: boolean;
  readonly last: LastVerdict | null;
  readonly fingerprint: Pick<WorktreeFingerprint, "head" | "treeSha256"> | null;
}): ReviewReport | null => {
  const { last, fingerprint } = p;
  if (!p.eligible || last === null || last.report.verdict !== "changes") return null;
  if (last.fingerprint === null || fingerprint === null) return null;
  // Owner 2026-12-09: a verdict that only asked for e2e runs or evidence is never reused (the
  // implementer cannot fix it): the review runs again and hands that ask to the Test stage.
  if (!last.report.findings.some((f) => BLOCKING_SEVERITIES.includes(f.severity) && !isEvidenceClaim(f))) return null;
  return last.fingerprint.head === fingerprint.head && last.fingerprint.treeSha256 === fingerprint.treeSha256
    ? last.report
    : null;
};

/** Card activity of a review skipped on unchanged content (exact copy). */
export const UNCHANGED_SINCE_REVIEW_LINE = "Unchanged since the last review → its findings again";
/** The skipped review's run, recorded with the reused verdict (its `error` column, for the log). */
export const UNCHANGED_SINCE_REVIEW_COPY = "Not reviewed again: the content is unchanged since the last review asked for changes.";

/** Card activity of the automatic moves (exact copy). */
export const REVIEW_APPROVED_LINE = "Review approved → Verify (e2e)";
export const fixRunLine = (cause: "review" | "test", round: number, limit: number): string =>
  `${cause === "review" ? "Review requested changes" : "Tests failed"} → fix run ${round}/${limit}`;
/** The line is the same whatever the limit (the limit shows in the fix lines before it). */
export const roundsExhaustedLine = (): string => ROUNDS_EXHAUSTED_COPY;

/** A review run that failed with no message of its own. */
export const REVIEW_FAILED_COPY = "The review run failed.";
/**
 * The attention a run that failed to start leaves on its card, or null to leave the card alone:
 * a review `review-error` (only while the card is still in Review), a test or e2e set-up
 * `test-error`, any other `failed`.
 */
export const startFailureAttention = (
  kind: string,
  column: string | null,
): "review-error" | "test-error" | "failed" | null =>
  kind === "review" ? (column === "review" ? "review-error" : null) : kind === "test" || kind === "setup" ? "test-error" : "failed";

/** A pipeline step that failed to start after the card may have moved (the card's `last_error`). */
export const PIPELINE_STEP_FAILED_COPY = "The next pipeline step could not start.";

/**
 * The attention a pipeline step that failed to start leaves on its card (no run live), by the
 * fix's cause (`null` for an approve's test step) and where the card now is: a test failure's fix
 * puts `tests-failed` back; otherwise `review-error` while still in Review (Retry review),
 * `test-error` in Test (e2e), else `failed` (Resume). Never an idle card with no way on.
 */
export const stepFailureAttention = (
  cause: "review" | "test" | null,
  column: string,
): { readonly attention: "tests-failed" | "review-error" | "test-error" | "failed"; readonly message: string } => {
  if (cause === "test") return { attention: "tests-failed", message: TESTS_FAILED_COPY };
  const attention = column === "review" ? "review-error" : column === "test" ? "test-error" : "failed";
  return { attention, message: PIPELINE_STEP_FAILED_COPY };
};

/**
 * Whether "Retry review" (Resume on a card in Review with no live run) may start a review: after a
 * review that errored, was stopped, or ran out of rounds; or on a card that has run (a thread) but
 * whose review never started: its newest run is no review (an end saved only by the background
 * retry), or a review cancelled in its window (Undo).
 */
export const retryReviewAllowed = (p: {
  readonly attention: string | null;
  readonly hasThread: boolean;
  readonly newest: { readonly kind: string; readonly state: string } | null;
}): boolean => {
  if (
    p.attention === "review-error" ||
    p.attention === "interrupted" ||
    p.attention === "rounds-exhausted" ||
    p.attention === "harness-error"
  ) {
    return true;
  }
  // C0 §3: "Let rule files through & review": the owner's explicit go-ahead, then the review.
  if (p.attention === "rule-file") return p.hasThread;
  if (p.attention !== null || !p.hasThread || p.newest === null) return false;
  return p.newest.kind !== "review" || p.newest.state === "cancelled";
};

export type ReviewDecision =
  | { readonly kind: "approve"; readonly report: ReviewReport }
  | { readonly kind: "changes"; readonly report: ReviewReport }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "interrupted" };

/** C0 §4: an approve whose approval could not be taken (the change list or fingerprint unread). */
export const REVIEW_APPROVAL_UNSAVED_COPY = "The approval could not be saved: the card's changes could not be read.";

/**
 * A review turn's end, in order: stopped; failed (its message); a changed worktree; no verdict;
 * an approve with no approval to save (C0 §4, fail closed); the verdict.
 */
export const reviewDecision = (p: {
  readonly outcome: "completed" | "failed" | "interrupted";
  readonly failedMessage: string | null;
  readonly report: ReviewReport | null;
  readonly worktreeChanged: boolean;
  /**
   * No `SavedApproval` was taken at the turn's end; an approve then counts as an error. Required,
   * so no caller can let an approve through without saying whether its approval was saved.
   */
  readonly approvalMissing: boolean;
}): ReviewDecision => {
  if (p.outcome === "interrupted") return { kind: "interrupted" };
  if (p.outcome === "failed") return { kind: "error", message: p.failedMessage ?? REVIEW_FAILED_COPY };
  if (p.worktreeChanged) return { kind: "error", message: REVIEW_CHANGED_WORKTREE_COPY };
  if (p.report === null) return { kind: "error", message: REVIEW_NO_VERDICT_COPY };
  if (p.report.verdict === "approve") {
    return p.approvalMissing
      ? { kind: "error", message: REVIEW_APPROVAL_UNSAVED_COPY }
      : { kind: "approve", report: p.report };
  }
  return { kind: "changes", report: p.report };
};

/**
 * C0 §4: the engine's refusal of a verdict before it is recorded (a tool error the reviewer can
 * act on), or null to record it. An approve needs a change: none since the card's base is
 * `VERDICT_APPROVE_EMPTY_DIFF`; a change list that could not be read (`null`) is refused too
 * (fail closed), as a verdict not recorded, which the reviewer may submit again.
 */
export const approveRefusal = (
  verdict: ReviewReport["verdict"],
  files: ReadonlyArray<ChangedFile> | null,
): string | null => {
  if (verdict !== "approve") return null;
  if (files === null) return REVIEW_NOT_RECORDED_COPY;
  return files.length === 0 ? VERDICT_APPROVE_EMPTY_DIFF : null;
};

/**
 * C0 §4: the approval an approve saves on its run: the worktree's fingerprint at the review
 * turn's end and the files changed since the card's base. None when either could not be read, or
 * nothing changed (there is nothing to approve).
 */
export const approvalSnapshot = (
  fingerprint: WorktreeFingerprint | null,
  files: ReadonlyArray<ChangedFile> | null,
): SavedApproval | null =>
  fingerprint === null || files === null || files.length === 0
    ? null
    : { head: fingerprint.head, treeSha256: fingerprint.treeSha256, files };

/*
 * C0 §3: the diff gates' decisions. The gates themselves (`checkDiffGates`) are git work, run
 * outside the project lock; these take their result.
 */

export { DIFF_GATES_UNREAD_COPY };
/** An agent's move into Test (e2e) or Done with no approval of the card's current changes. */
export const MOVE_NEEDS_APPROVAL_COPY =
  "The card's current changes have no approved review: move it to Verify (`review`), and the pipeline takes it on from there.";
/** Card activity of a gate's stop (exact copy). */
export const RULE_FILE_LINE = "Rule files changed → waiting for the owner";
export const RULE_FILES_ACCEPTED_LINE = "Rule files let through by the owner";
export const SECRET_FOUND_LINE = "Secret found → back to In progress";
export const secretFixLine = (round: number, limit: number): string => `Secret found → fix run ${round}/${limit}`;

/** How many paths or hits a one-line message names before "and N more". */
const NAMED_MAX = 5;
const named = (items: ReadonlyArray<string>): string =>
  items.length <= NAMED_MAX
    ? items.join(", ")
    : `${items.slice(0, NAMED_MAX).join(", ")} and ${items.length - NAMED_MAX} more`;

/**
 * The card's `rule-file` message: the paths, for the owner. `unrecordedMain`: those of them main
 * also changed in commits the harness has not recorded (an owner's own commit): said, so the owner
 * knows why main's change still counts as the card's. The live main ref is writable to a card
 * turn, so the words never vouch for the files: they send the owner to main's log first.
 */
export const ruleFileCopy = (paths: ReadonlyArray<string>, unrecordedMain: ReadonlyArray<string> = []): string => {
  const base = `The card changes rule files, which only the owner may let through: ${named(paths)}.`;
  if (unrecordedMain.length === 0) return base;
  return `${base} ${named(unrecordedMain)} also changed on main in commits Aftermath has not recorded (made outside the merge queue and sync), so they still count as the card's change. A card can move main too: check main's log for who changed them before letting them through, or update the card from main once a card merges or main syncs.`;
};

/** The card's `secret-found` message: where, which kind, masked. Never the secret. */
export const secretFoundCopy = (hits: ReadonlyArray<SecretHit>): string =>
  `The card's changes add a secret: ${named(hits.map((h) => `${h.file}:${h.line} (${h.kind}, ${h.masked})`))}.`;

/**
 * The card's `secret-found` message when every hit is a test fixture (`secret-in-test`): where,
 * which kind, masked, and that it is a fixture. It still blocks the card.
 */
export const secretInTestCopy = (hits: ReadonlyArray<SecretHit>): string =>
  `secret-in-test: the card's tests add values shaped like real secrets: ${named(hits.map((h) => `${h.file}:${h.line} (${h.kind}, ${h.masked})`))}.`;

/** The harness's gate message: a secret pattern in generated output only (still blocking). */
export const secretInGeneratedCopy = (hits: ReadonlyArray<SecretHit>): string =>
  `The secret gate found a secret pattern only in generated output (${named(hits.map((h) => `${h.file}:${h.line} (${h.kind}, ${h.masked})`))}); the card stays out of Verify (e2e) and Done until the owner looks.`;

/** The fix step's prompt source for test fixtures: replace each with a value no scanner reads as a key. */
export const secretInTestReport = (hits: ReadonlyArray<SecretHit>): ReviewReport => ({
  verdict: "changes",
  summary:
    "secret-in-test: the harness's secret gate found values shaped like real keys in the card's test files. They look like fixtures, but the gate blocks every value with a real key's shape. Replace each with a value that does not have that provider's key format (for example `test-api-key`, or a short obviously fake string), so the test still runs, and commit. Do not move real secrets into tests.",
  findings: hits.slice(0, REVIEW_FINDINGS_MAX).map((h) => ({
    file: h.file,
    line: h.line,
    severity: "blocker" as const,
    text: `A test fixture shaped like a ${h.kind} (${h.masked}) is added here: use a value without that key format.`,
  })),
});

/** The fix step's prompt source for secrets: a `changes` report with one blocker per hit. */
export const secretReport = (hits: ReadonlyArray<SecretHit>): ReviewReport => ({
  verdict: "changes",
  summary:
    "The harness found secrets in the lines this card adds. Remove each one from the change (read it from the environment or a config the owner provides instead), and commit.",
  findings: hits.slice(0, REVIEW_FINDINGS_MAX).map((h) => ({
    file: h.file,
    line: h.line,
    severity: "blocker" as const,
    text: `A ${h.kind} (${h.masked}) is added here.`,
  })),
});

/** C3 §2 step 5, §2a: the card's activity line when the merge queue sends it back. */
export const mergeSentBackLine = (kind: "conflict" | "check-failed", round: number | null, limit: number): string =>
  `${kind === "conflict" ? "Merge conflict" : "Merge check failed"} → ${round === null ? "back to In progress" : `fix run ${round}/${limit}`}`;

/**
 * C3: the fix step's prompt source when the merge queue sends a card back: a `changes` report
 * whose one blocker is the queue's note (the conflict's files, or the failed check and its output).
 */
export const mergeReport = (kind: "conflict" | "check-failed", note: string): ReviewReport => ({
  verdict: "changes",
  summary:
    kind === "conflict"
      ? "Merging this card into its base branch conflicted. The base branch is merged into this worktree with the conflict markers left in place: resolve them, keep the card's change and the base branch's, and commit the merge."
      : "The merge queue's checks failed on the merged tree (this card merged with its base branch). Fix the card so the check passes, and commit.",
  findings: [{ severity: "blocker", text: note }],
});

/*
 * 2026-12-11 (board steward): a Review or Test run that stopped on a main conflict (`main-conflict`)
 * gets one automatic run: the card goes to In progress with a fix run that merges main and resolves
 * the conflicts (its own main update prepends the merge note), then on through Review as usual.
 * Once per main commit (the activity line names it), and only with the pipeline on and a round
 * left; otherwise, or when that run did not resolve it, the card waits for the owner as before.
 */

/** Card activity of the steward's resolve run; also its once-per-main-commit marker (exact copy). */
export const mainConflictStewardLine = (main: string, mainSha: string): string =>
  `Merging ${main} (${mainSha.slice(0, 7)}) conflicts → automatic run to resolve it`;

/** Card activity when the resolve run could not be made: the card waits for its owner (exact copy). */
export const MAIN_CONFLICT_STEWARD_NOT_STARTED_LINE = "Automatic run to resolve the main conflict did not start → waits for the owner";

const mainConflictLead = (main: string): string => `This card's branch is behind ${main}, and merging ${main} into it conflicts. `;
const MAIN_CONFLICT_MERGE_STEP = "Run `git merge ";

/**
 * The resolve run's prompt source: a `changes` report whose one blocker is the wait message.
 * Written when the run is requested, before its own update from main: it says to merge main,
 * which `resolveRunReport` replaces when that update began the merge.
 */
export const mainConflictReport = (main: string, mainSha: string, message: string): ReviewReport => ({
  verdict: "changes",
  summary:
    `${mainConflictLead(main)}${MAIN_CONFLICT_MERGE_STEP}${mainSha}\`, ` +
    `resolve the conflicts keeping both this card's change and ${main}'s, run the affected tests, and commit the merge. Change nothing else.`,
  findings: [{ severity: "blocker", text: message }],
});

/*
 * Harness 2026-12-15 (card "Steward's resolve-run text still tells the agent to run `git merge` in
 * the sandbox"): the resolve run's update from main begins the conflicted merge outside the
 * sandbox (`started`, card-sync.ts) and its note says not to run `git merge` again. A `git merge`
 * inside the sandbox fails whenever main touched `.github/workflows`, so the report must agree.
 */

/**
 * The fix report a run is told, once its update from main is known: the steward's resolve report
 * (`mainConflictReport`) says to finish the merge Aftermath began when the update `started` it;
 * otherwise (no merge begun, or any other report) it is unchanged.
 */
export const resolveRunReport = (report: ReviewReport, update: CardSyncResult): ReviewReport => {
  if (update.kind !== "conflict" || update.started !== true) return report;
  const { main } = update;
  if (!report.summary.startsWith(`${mainConflictLead(main)}${MAIN_CONFLICT_MERGE_STEP}`)) return report;
  return {
    ...report,
    summary:
      `${mainConflictLead(main)}Aftermath has already begun that merge in this worktree (${main} at ${update.mainSha.slice(0, 7)}): ` +
      "resolve the conflicted files `git status` lists, keeping both this card's change and " +
      `${main}'s, \`git add\` them, run the affected tests, and commit with \`git commit --no-edit\`. Change nothing else.`,
  };
};

/*
 * 2026-12-12 (card "Steward: main conflicts and catching up with main never cost a round"): the
 * resolve run spends no fix round (a conflict with main is not the card's bug), and the steward
 * tries up to `MAIN_CONFLICT_RESOLVE_TRIES` resolve runs per main commit since the owner last
 * acted. UI 15 (c5304651) waited on `main-conflict` because its one try for main 9fee4b1 ended in
 * a harness error (dependencies) before its agent ran: the marker line was there, so the next
 * conflict on the same commit went to the owner. A try that never got to resolve now leaves one
 * more, and the owner's own move (or a reply) gives the steward fresh tries.
 */
export const MAIN_CONFLICT_RESOLVE_TRIES = 2;

export type MainConflictStep = { readonly kind: "resolve" } | { readonly kind: "owner" };

/** What a main conflict does: the steward's resolve run (no round spent), or wait for the owner. */
export const mainConflictStep = (p: {
  readonly autoPipeline: boolean;
  /** Resolve runs already made for this main commit since the owner last acted (`stewardTries`). */
  readonly tries: number;
}): MainConflictStep => (!p.autoPipeline || p.tries >= MAIN_CONFLICT_RESOLVE_TRIES ? { kind: "owner" } : { kind: "resolve" });

/**
 * An activity line that says the owner acted: "… by the owner", or an agent's move "… for the
 * owner (chat …)". Not "waiting for the owner" (a stop, not an action).
 */
export const isOwnerLine = (text: string): boolean => text.includes("by the owner") || text.includes("for the owner (");

/** How many times `line` was written since the newest owner line (`lines` oldest first). */
export const stewardTries = (lines: ReadonlyArray<{ readonly text: string }>, line: string): number => {
  let n = 0;
  for (const l of lines) {
    if (isOwnerLine(l.text)) n = 0;
    else if (l.text === line) n++;
  }
  return n;
};

/**
 * Card activity of a merge-queue conflict sent back with the steward's resolve run (exact copy).
 * It names the main commit the merge conflicted with, so the tries (`MAIN_CONFLICT_RESOLVE_TRIES`)
 * count per main commit like the steward's other resolve runs: a resolve run that worked and a
 * later conflict on a newer main start fresh (follow-up review 2026-12-14).
 */
export const mergeConflictResolveLine = (mainSha: string): string =>
  `Merge conflict on main ${mainSha.slice(0, 7)} → automatic run to resolve it, no round spent`;

/*
 * Catching up with main: a Test run that failed while the card's branch lacked main's newest
 * commit (main moved during the run, or the update before it was skipped) is not a fix round: the
 * card stays in Test and is tested again on main as it is now (the run's own update merges it).
 * Once per main commit; a second failure on the same main is the card's.
 */
export const testCatchUpLine = (main: string, mainSha: string): string =>
  `Tests failed on an old ${main}; ${main} is now ${mainSha.slice(0, 7)} → updating from ${main} and testing again, no round spent`;

/**
 * Follow-up review 2026-12-14: catch-up retests in a row (no fix round between them) since the
 * owner last acted. On a busy board main moves during most Test runs, so without a cap a card with
 * a real bug (whose failures have no baseline verdict) would retest for free again and again and
 * its fix agent would never see the failure.
 */
export const TEST_CATCH_UP_TRIES = 2;

const TEST_CATCH_UP_PREFIX = "Tests failed on an old ";

/** Catch-up retests since the newest owner line or fix round (`lines` oldest first). */
export const testCatchUpTries = (lines: ReadonlyArray<{ readonly text: string }>): number => {
  let n = 0;
  for (const l of lines) {
    if (isOwnerLine(l.text) || ROUND_LINE.test(l.text)) n = 0;
    else if (l.text.startsWith(TEST_CATCH_UP_PREFIX)) n++;
  }
  return n;
};

/** Whether the failed Test run catches up with main instead of a fix round. */
export const testCatchUpStep = (p: {
  readonly autoPipeline: boolean;
  readonly updateFromMain: boolean;
  /** Main's commit the card's branch lacks (null: the branch has main). */
  readonly behind: { readonly main: string; readonly mainSha: string } | null;
  /** `testCatchUpLine` for that commit is already on the card. */
  readonly tried: boolean;
  /** Catch-up retests in a row so far (`testCatchUpTries`). */
  readonly tries: number;
}): boolean => p.autoPipeline && p.updateFromMain && p.behind !== null && !p.tried && p.tries < TEST_CATCH_UP_TRIES;

/*
 * A rounds-exhausted card whose rounds all went on catching up with main (merge conflicts sent
 * back before they stopped counting a round) gets its rounds back once, and
 * the fix goes on (`ROUNDS_CATCH_UP_RETRY_LINE`). Once since the owner last acted.
 */
export const ROUNDS_CATCH_UP_RETRY_LINE = "Rounds went only on catching up with main → rounds reset once, automatic retry";

const ROUND_LINE = /→ fix run \d+\/\d+$/;
/* Only the merge queue's conflict send-back counted a round for main (the steward's resolve line never names one). */
const MAIN_ROUND_LINE = /^Merge conflict → fix run \d+\/\d+$/;

/** Whether the card's last `limit` round-spending lines (oldest first) were all main catch-up, and no retry yet. */
export const roundsWentOnMain = (lines: ReadonlyArray<{ readonly text: string }>, limit: number): boolean => {
  let since: Array<string> = [];
  for (const l of lines) {
    if (isOwnerLine(l.text)) since = [];
    else since.push(l.text);
  }
  if (since.includes(ROUNDS_CATCH_UP_RETRY_LINE)) return false;
  const rounds = since.filter((t) => ROUND_LINE.test(t) || MAIN_ROUND_LINE.test(t)).slice(-limit);
  return rounds.length > 0 && rounds.every((t) => MAIN_ROUND_LINE.test(t));
};

/*
 * Every automatic action of the steward shows in Metrics as a stall the owner never acted on: a
 * main conflict by its attention (`main-conflict`) or merge state (`conflict`), the rest by its
 * activity line (`stewardStallOf`, read with the card's lines).
 */
export const UNCOMMITTED_SAVED_PREFIX = "Saved the worktree's uncommitted changes";

/** The Metrics stall reason of a steward activity line, or null. */
export const stewardStallOf = (text: string): string | null =>
  text.startsWith("Tests failed on an old ")
    ? "main-catch-up"
    : text === ROUNDS_CATCH_UP_RETRY_LINE
      ? "rounds-catch-up"
      : text.startsWith(UNCOMMITTED_SAVED_PREFIX)
        ? "uncommitted-saved"
        : null;

/** SQL `LIKE` patterns that find the lines `stewardStallOf` names. */
export const STEWARD_STALL_LIKE: ReadonlyArray<string> = [
  "Tests failed on an old %",
  ROUNDS_CATCH_UP_RETRY_LINE,
  `${UNCOMMITTED_SAVED_PREFIX}%`,
];

export type GateOutcome =
  | { readonly kind: "clean" }
  | {
      readonly kind: "secret";
      /** `secret-in-test`: every hit is a test fixture (`classifySecretHits`); it still blocks. */
      readonly reason: "secret" | "secret-in-test";
      readonly report: ReviewReport;
      readonly message: string;
    }
  /** The gate tripped on generated output only: the harness's, no round spent; still blocking. */
  | { readonly kind: "harness"; readonly failure: HarnessFailure; readonly message: string }
  | { readonly kind: "rule-file"; readonly message: string };

/** The secret gate's name in harness failures (the "Harness: …" card's title). */
export const SECRET_GATE_LABEL = "secret gate";

/**
 * What the gates' result does to a card entering Review, or leaving the suite for Done. A secret
 * wins (the agent can remove it; a rule file is caught again on the way back): the card goes to
 * In progress with a fix (test fixtures get their own instruction, `secret-in-test`). A secret
 * pattern in generated output only is the harness's: the card stops in Review with
 * `harness-error`, no round spent. A rule file alone stops the card in Review for the owner.
 */
export const gateOutcome = (gates: DiffGates): GateOutcome => {
  if (gates.secrets.length > 0) {
    const cls = classifySecretHits(gates.secrets);
    if (cls.origin === "harness") {
      const message = secretInGeneratedCopy(gates.secrets);
      return {
        kind: "harness",
        message,
        failure: { origin: "harness", where: SECRET_GATE_LABEL, reason: cls.reason, detail: message, retried: false },
      };
    }
    return cls.reason === "secret-in-test"
      ? { kind: "secret", reason: cls.reason, report: secretInTestReport(gates.secrets), message: secretInTestCopy(gates.secrets) }
      : { kind: "secret", reason: cls.reason, report: secretReport(gates.secrets), message: secretFoundCopy(gates.secrets) };
  }
  if (gates.ruleFiles.length > 0) return { kind: "rule-file", message: ruleFileCopy(gates.ruleFiles, gates.unrecordedMain) };
  return { kind: "clean" };
};

/**
 * C0 §3: an agent's move into Test (e2e) or Done, refused (the reason) or let through (null). A
 * card with no worktree never ran: no change to check. Otherwise the gates must have been read
 * (fail closed), find no secret and no rule file, and the card's saved approval must match the
 * worktree as it is now, so an agent can never skip review.
 */
export const agentMoveGateRefusal = (p: {
  readonly toColumn: BoardColumn;
  readonly hasWorktree: boolean;
  readonly fingerprint: WorktreeFingerprint | null;
  /** The gates (owner-accepted rule files already taken out), or why they could not be read. */
  readonly gates: GatesRead | null;
  readonly approval: SavedApproval | null;
}): string | null => {
  if (p.toColumn !== "test" && p.toColumn !== "merge" && p.toColumn !== "done") return null;
  if (!p.hasWorktree) return null;
  if (p.gates !== null && "unread" in p.gates) return p.gates.unread;
  if (p.fingerprint === null || p.gates === null) return DIFF_GATES_UNREAD_COPY;
  if (p.gates.secrets.length > 0) return secretFoundCopy(p.gates.secrets);
  if (p.gates.ruleFiles.length > 0) return ruleFileCopy(p.gates.ruleFiles, p.gates.unrecordedMain);
  if (p.approval === null) return MOVE_NEEDS_APPROVAL_COPY;
  const matches = p.approval.head === p.fingerprint.head && p.approval.treeSha256 === p.fingerprint.treeSha256;
  return matches ? null : MOVE_NEEDS_APPROVAL_COPY;
};

/**
 * C0 §3: what a move into Test (e2e) or Done must pass. Every move (the owner's too) passes the
 * diff gates: no secret, no rule file the owner has not let through. The saved-approval check
 * applies to an agent's move; whether an owner's move needs one too is the owner's call, still
 * open (see spec §3), so the owner can still close a card by hand.
 */
export const moveChecks = (p: {
  readonly toColumn: BoardColumn;
  readonly byAgent: boolean;
}): { readonly gates: boolean; readonly approval: boolean } => {
  // Merge (2026-12-07) is where Done's checks moved: a move into either passes them.
  const into = p.toColumn === "test" || p.toColumn === "merge" || p.toColumn === "done";
  return { gates: into, approval: into && p.byAgent };
};

/**
 * An owner's move into Test (e2e) or Done, refused by the diff gates: the move error's reason, and
 * the attention and message the card is flagged with so the owner sees what was found (none for
 * an unreadable change: the move error says it). Null: the gates pass.
 */
export const ownerMoveGateRefusal = (
  gates: GatesRead,
):
  | { readonly reason: "secret-found" | "rule-file"; readonly attention: "secret-found" | "rule-file"; readonly message: string }
  | { readonly reason: "diff-gates"; readonly attention: null; readonly message: string }
  | null => {
  if ("unread" in gates) return { reason: "diff-gates", attention: null, message: gates.unread };
  if (gates.secrets.length > 0) {
    return { reason: "secret-found", attention: "secret-found", message: secretFoundCopy(gates.secrets) };
  }
  if (gates.ruleFiles.length > 0) return { reason: "rule-file", attention: "rule-file", message: ruleFileCopy(gates.ruleFiles, gates.unrecordedMain) };
  return null;
};

/**
 * The attention an owner's move refused by the gates flags the card with (`ownerMoveGateRefusal`'s),
 * or null to leave the card alone. Not while a run is live on it: that run's own end decides the
 * card's attention, and a badge saying "Secret found" over a running card would be wrong once the
 * run ends; the move error alone says why it was refused. Never for an unreadable change either.
 */
export const ownerRefusalAttention = (
  refusal: { readonly attention: "secret-found" | "rule-file" | null },
  runLive: boolean,
): "secret-found" | "rule-file" | null => (runLive ? null : refusal.attention);

/** A gate's stop: the outcomes that are not `clean`. */
export type GateStopOutcome = Exclude<GateOutcome, { readonly kind: "clean" }>;

/**
 * What a diff gate's stop does to a card (the engine's `gateStopWrite` applies it in one
 * transaction): the column it ends in (placed there when not already), its attention and message,
 * the activity lines, and the round a secret's fix counts (null: no fix starts).
 */
export interface GateStop {
  readonly column: "review" | "in_progress";
  readonly attention: "rule-file" | "secret-found" | "harness-error";
  readonly message: string;
  readonly activity: ReadonlyArray<string>;
  readonly fixRound: number | null;
  /** A harness gate stop: the failure `harnessFailureWrite` records (its attention, its streak). */
  readonly harness?: HarnessFailure;
}

/**
 * C0 §3: a gate's stop. A rule file: Review with `rule-file`, for the owner. A secret: In
 * progress with `secret-found`; while the pipeline is on, the stop `mayStart` (never a background
 * retry) and a round is left, the secret's fix counts that round (its own line comes with the fix);
 * else the stop's line, and the rounds-exhausted line when none was left.
 */
export const gateStop = (p: {
  readonly outcome: GateStopOutcome;
  readonly autoPipeline: boolean;
  readonly mayStart: boolean;
  readonly usedRounds: number;
  readonly limit: number;
}): GateStop => {
  const { outcome } = p;
  if (outcome.kind === "rule-file") {
    return { column: "review", attention: "rule-file", message: outcome.message, activity: [RULE_FILE_LINE], fixRound: null };
  }
  if (outcome.kind === "harness") {
    // Never a round, never a fix: the harness write adds its own line.
    return { column: "review", attention: "harness-error", message: outcome.message, activity: [], fixRound: null, harness: outcome.failure };
  }
  const next = p.autoPipeline && p.mayStart ? nextRound(p.usedRounds, p.limit) : null;
  if (next !== null && next.kind === "fix") {
    return { column: "in_progress", attention: "secret-found", message: outcome.message, activity: [], fixRound: next.round };
  }
  return {
    column: "in_progress",
    attention: "secret-found",
    message: outcome.message,
    activity: next === null ? [SECRET_FOUND_LINE] : [SECRET_FOUND_LINE, roundsExhaustedLine()],
    fixRound: null,
  };
};

/**
 * C0 §3 (`stopAtGate`): a review run whose card failed the gates at its start. The run itself
 * always ends `failed` with the gate's message; the card is stopped only while it is still in
 * Review (the owner may have moved it during the start's git work), and such a stop may start a
 * secret's fix. Null: the card is left alone.
 */
export const reviewStartGateStop = (p: {
  readonly column: BoardColumn | null;
  readonly outcome: GateStopOutcome;
  readonly autoPipeline: boolean;
  readonly usedRounds: number;
  readonly limit: number;
}): GateStop | null =>
  p.column !== "review"
    ? null
    : gateStop({ outcome: p.outcome, autoPipeline: p.autoPipeline, mayStart: true, usedRounds: p.usedRounds, limit: p.limit });

/**
 * C0 §3: a card entering Review while the pipeline is off (a move, or a completed run parking it
 * there) gets no review run, so the gates are run on that entry itself: a secret puts the card back
 * in In progress with `secret-found` (Resume sends what
 * was found), a rule file leaves it in Review with `rule-file` (the owner lets them through from the
 * card). No fix ever starts (the pipeline is off). Null: nothing to stop: the pipeline is on (its
 * review run reads the gates), no change was read (no active worktree), the read failed (the gates
 * still refuse the card on its way to Test (e2e) or Done), or the change is clean.
 */
export const reviewMoveGateStop = (p: {
  readonly autoPipeline: boolean;
  readonly gates: GatesRead | null;
}): GateStop | null => {
  if (p.autoPipeline || p.gates === null || "unread" in p.gates) return null;
  const outcome = gateOutcome(p.gates);
  return outcome.kind === "clean"
    ? null
    : gateStop({ outcome, autoPipeline: false, mayStart: false, usedRounds: 0, limit: 0 });
};

/** The pipeline step a secret's stop starts: a fix run on the card's implement thread. */
export interface SecretFixStep {
  readonly kind: "secret-fix";
  readonly report: ReviewReport;
  readonly message: string;
  readonly round: number;
  readonly limit: number;
}

/** The secret's fix step of a stop that counted a round (`GateStop.fixRound`), or null. */
export const secretFixStep = (stop: GateStop, outcome: GateStopOutcome, limit: number): SecretFixStep | null =>
  stop.fixRound === null || outcome.kind !== "secret"
    ? null
    : { kind: "secret-fix", report: outcome.report, message: outcome.message, round: stop.fixRound, limit };

/**
 * How a secret's fix step starts: only while the card is still in In progress (where the stop put
 * it), as a `review`-caused fix with the synthetic report. Undo of the fix puts `secret-found`
 * back (`undoAttention`; the card stays in In progress). Null: the card moved, nothing starts.
 */
export const secretFixStart = (
  step: SecretFixStep,
  column: BoardColumn,
): {
  readonly undoAttention: { readonly attention: "secret-found"; readonly lastError: string };
  readonly source: { readonly cause: "review"; readonly report: ReviewReport };
  readonly line: string;
} | null =>
  column !== "in_progress"
    ? null
    : {
        undoAttention: { attention: "secret-found", lastError: step.message },
        source: { cause: "review", report: step.report },
        line: secretFixLine(step.round, step.limit),
      };

/** A secret's fix step that failed to start (no run live): the finding stays on the card. */
export const secretFixFailureAttention = (
  step: SecretFixStep,
): { readonly attention: "secret-found"; readonly message: string } => ({
  attention: "secret-found",
  message: step.message,
});

/** Whether Resume reads the card's rule files first (git, before the lock): a `rule-file` stop in Review. */
export const resumeReadsRuleFiles = (p: { readonly column: BoardColumn; readonly attention: string | null }): boolean =>
  p.column === "review" && p.attention === "rule-file";

/**
 * C0 §3: Retry review on a card in Review ("Let rule files through & review" on a `rule-file`
 * stop). `none`: no `rule-file` stop, the usual Retry review. `unread`: the rule files could not be
 * read, so nothing is let through (fail closed). `accept`: those files (path and hash, as they are
 * now) are recorded as the owner's go-ahead; then the review runs (`review`) while the pipeline is
 * on, else the go-ahead alone clears the stop and the owner moves the card on.
 */
export type RuleFileResume =
  | { readonly kind: "none" }
  | { readonly kind: "unread" }
  | { readonly kind: "accept"; readonly files: ReadonlyArray<RuleFileState>; readonly review: boolean };

export const ruleFileResume = (p: {
  readonly attention: string | null;
  readonly accepting: ReadonlyArray<RuleFileState> | null;
  readonly autoPipeline: boolean;
}): RuleFileResume => {
  if (p.attention !== "rule-file") return { kind: "none" };
  if (p.accepting === null) return { kind: "unread" };
  return { kind: "accept", files: p.accepting, review: p.autoPipeline };
};

/**
 * Resume of a `secret-found` card (the pipeline off, or its rounds used up): the agent is told what
 * the gate found, as a `changes` report whose summary is the card's stored message (where, which
 * kind, masked), so `reviewFixPrompt` fences it as data.
 */
export const secretResumeReport = (lastError: string | null): ReviewReport => ({
  verdict: "changes",
  summary: `${lastError ?? "The card's changes add a secret."} Remove each one from the change (read it from the environment or a config the owner provides instead), and commit.`,
  findings: [],
});
/*
 * C0 §4: review integrity at the suite's settle. One rule decides whether a card leaving Test
 * (e2e) needs Code Review first (`suiteProductFinding`), whatever its suite said. The diff gates
 * above (a secret, a rule file) still win on a pass.
 */

/** C0 §4: product code changed after the card's approval (a test turn, a setup run): the paths. */
export const productChangedFinding = (paths: ReadonlyArray<string>): string =>
  `product code changed after the review approved it: ${named(paths)}`;

/** C0 §4: an unapproved card's test turn changed product code (since the run started): the paths. */
export const testTurnChangedFinding = (paths: ReadonlyArray<string>): string =>
  `the test turn changed product code: ${named(paths)}`;

/** Card activity of a suite settle that sent the card to Code Review (exact copy). */
export const PRODUCT_CHANGED_LINE = "Unreviewed product code → Verify (review)";

/**
 * Harness 2026-12-13 ("Unreviewed product code → Code Review" never started the review): whether
 * a suite settle that sent the card to Code Review (`suiteSettleColumn` "review") also requests
 * its review run, like a completed implement run that lands in Review. With the pipeline on and a
 * card that has run (`reviewWouldStart`): yes, so the card goes on by itself (a round counts only
 * if that review asks for changes; a start failure is retried like any review's). Not from a
 * background retry of the settle's write (it never starts a run), and not with the pipeline off:
 * the card then waits in Review with `review-error` and the finding (Retry review).
 */
export const productChangedReviewStarts = (p: {
  readonly autoPipeline: boolean;
  readonly cardThreadId: string | null;
  /** The settle's write is a background retry (`settle`'s second write). */
  readonly retry: boolean;
  /**
   * Follow-up 2026-12-14: the card's earlier settles that already sent it to Code Review since its
   * last implement or fix run (`productChangeBounces`). Such a review approves without a round, so
   * a test turn that edits product code each time would bounce Test → Review → Test forever: past
   * `PRODUCT_CHANGE_BOUNCES_MAX` the card stops on `review-error` again (Retry review).
   */
  readonly bounces: number;
}): boolean => !p.retry && p.bounces < PRODUCT_CHANGE_BOUNCES_MAX && reviewWouldStart(p);

/** Settles in a row (no implement or fix run between) whose review starts by itself. */
export const PRODUCT_CHANGE_BOUNCES_MAX = 2;

/** Card activity when the bounce limit stops the card in Review (exact copy). */
export const PRODUCT_CHANGE_BOUNCES_LINE = `Unreviewed product code ${PRODUCT_CHANGE_BOUNCES_MAX + 1} times in a row: review not started (Retry review)`;

/** The run kinds that write the card's code on its implement thread (a bounce chain ends there). */
const IMPLEMENT_RUN_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply", "fix"]);

/**
 * How many settles already sent the card to Code Review with unreviewed product code
 * (`PRODUCT_CHANGED_LINE`) since its newest implement or fix run was requested (all of them when it
 * has none). `activity` and `runs` in any order; timestamps are ISO strings.
 */
export const productChangeBounces = (
  activity: ReadonlyArray<{ readonly at: string; readonly text: string }>,
  runs: ReadonlyArray<{ readonly kind: string; readonly requestedAt: string }>,
): number => {
  let since = "";
  for (const r of runs) if (IMPLEMENT_RUN_KINDS.has(r.kind) && r.requestedAt > since) since = r.requestedAt;
  return activity.filter((a) => a.text === PRODUCT_CHANGED_LINE && a.at >= since).length;
};

/** C0 §4: the card's changes could not be read once its test turn ended (fail closed). */
export const PRODUCT_CHANGES_UNREAD_COPY = "the card's changes could not be checked against its approval.";

/**
 * C0 §3/§4: a test run an agent started (`board_create_card` / `board_move_card` into Test) on a
 * card with no saved approval (never reviewed, its newest review asked for changes or failed, or
 * the saved row does not decode): an agent never skips review.
 */
export const NO_APPROVAL_COPY = "no saved approval for this card's code: review it before testing";

/**
 * C0 §3/§4: the finding that sends a card in Test (e2e) to Code Review when its suite settles, or
 * null to settle by the suite's outcome. Taken from the card's changed files, read when the test
 * turn ended and before the suite ran (the suite's own output, a dev server's cache, is not the
 * card's change; every read outside the lock). Fails closed on a change list that could not be
 * read. Then:
 * - an approval: product changes since it (a test deleted since it counts) go to Review;
 * - no approval, a run an agent started: Review (`NO_APPROVAL_COPY`);
 * - no approval, the owner's own run (spec §3: the owner may skip review): the suite decides,
 *   unless the test turn itself changed product code, compared with `atStart`, the change list
 *   read when the run started (before its test turn). One that could not be read fails closed.
 */
export const suiteProductFinding = (p: {
  readonly approval: SavedApproval | null;
  readonly files: ReadonlyArray<ChangedFile> | null;
  readonly byAgent: boolean;
  /** The card's change list when its test run started (before the test turn); null: unread. */
  readonly atStart: ReadonlyArray<ChangedFile> | null;
}): string | null => {
  if (p.files === null) return PRODUCT_CHANGES_UNREAD_COPY;
  if (p.approval !== null) {
    const paths = productChangesSince(p.approval, p.files);
    return paths.length === 0 ? null : productChangedFinding(paths);
  }
  if (p.byAgent) return NO_APPROVAL_COPY;
  if (p.atStart === null) return PRODUCT_CHANGES_UNREAD_COPY;
  const paths = productChangesSince({ files: p.atStart }, p.files);
  return paths.length === 0 ? null : testTurnChangedFinding(paths);
};

/**
 * Where a card still in Test (e2e) goes when its suite settles: a passed suite stopped by a diff
 * gate goes where the gate says (`gateStopWrite`); else a product finding (`suiteProductFinding`)
 * sends it to Code Review whatever the suite said (passing tests do not make unreviewed code
 * reviewed); else Done on a pass, In progress on a failure, and it stays in Test on an error or an
 * incomplete run (stopped on its time budget: the harness's, not the card's).
 */
export const suiteSettleColumn = (p: {
  readonly outcome: "passed" | "failed" | "incomplete" | "error";
  /** A passed suite's diff gate stopped it (a secret or a rule file). */
  readonly gateStop: boolean;
  readonly productFinding: string | null;
}): "gate" | "review" | "done" | "in_progress" | "test" => {
  if (p.outcome === "passed" && p.gateStop) return "gate";
  if (p.productFinding !== null) return "review";
  return p.outcome === "passed" ? "done" : p.outcome === "failed" ? "in_progress" : "test";
};

/*
 * C0 §4: Done means committed. A card never enters Done with uncommitted work in its worktree:
 * the harness commits it first (git, outside the project lock), or Done is refused.
 */

/** Done refused: the card's uncommitted work could not be committed (or its status read). */
export const COMMIT_BEFORE_DONE_COPY =
  "Commit your work before Done: the card's worktree has uncommitted changes the harness could not commit.";

/**
 * AFT-604: the attentions of a run that ended in error (the agent's run failed or was cut short, a
 * review or test errored, the harness failed it). `board_resume_card` from the owner's chat
 * restarts such a card as its Resume button does, not only a run paused by a retry or rate limit.
 */
export const RESUMABLE_ERRORS: ReadonlyArray<CardAttention> = ["failed", "interrupted", "review-error", "test-error", "harness-error"];

/** AFT-604: the owner's chat's Resume restarts this card (`RESUMABLE_ERRORS`, nothing live). */
export const ownerResumeRestarts = (p: { readonly attention: CardAttention | null; readonly live: boolean }): boolean =>
  !p.live && p.attention !== null && RESUMABLE_ERRORS.includes(p.attention);

/** How many uncommitted paths `commitBeforeReviewCopy` names before "and N more". */
const COMMIT_BEFORE_REVIEW_NAMED = 3;

/**
 * AFT-604: a move into Review refused while the card's worktree has uncommitted work: the review
 * reads the card's commits, so it would only fail to start. Names the paths (a few).
 */
export const commitBeforeReviewCopy = (paths: ReadonlyArray<string>): string => {
  const named = paths.slice(0, COMMIT_BEFORE_REVIEW_NAMED).join(", ");
  const more = paths.length > COMMIT_BEFORE_REVIEW_NAMED ? ` and ${paths.length - COMMIT_BEFORE_REVIEW_NAMED} more` : "";
  const files = paths.length === 1 ? "1 file" : `${paths.length} files`;
  return `${COMMIT_BEFORE_REVIEW_PREFIX} the card's worktree has uncommitted changes (${files}: ${named}${more}). Commit them, then move the card again. Nothing was changed.`;
};

/** The start every `commitBeforeReviewCopy` text shares. */
const COMMIT_BEFORE_REVIEW_PREFIX = "Commit your work before Review:";

/**
 * AFT-604: the Resume of a card kept from Review for uncommitted work (its `failed` attention's
 * message is `commitBeforeReviewCopy`): the agent is told to commit. Null for any other message.
 */
export const uncommittedResumeReport = (lastError: string | null): ReviewReport | null =>
  lastError !== null && lastError.startsWith(COMMIT_BEFORE_REVIEW_PREFIX)
    ? {
        verdict: "changes",
        summary: `${lastError.replace(/ Nothing was changed\.$/, "")} Review reads the card's commits: check those changes belong to the card, commit them on the card's branch (or remove what does not belong), then end your turn.`,
        findings: [],
      }
    : null;

/**
 * AFT-604: what a move into Review needs, from the worktree's uncommitted paths
 * (`uncommittedPaths`; null: no active worktree, or its status could not be read, which the
 * review's own start checks again and fails closed on). The refusal text, or null to let it in.
 * Generated e2e output alone is never the card's work (`doneCommitDecision`).
 */
export const reviewCommitRefusal = (uncommitted: ReadonlyArray<string> | null): string | null => {
  if (uncommitted === null) return null;
  const work = uncommitted.filter((p) => !isGeneratedPath(p));
  return work.length === 0 ? null : commitBeforeReviewCopy(work);
};

/** Card activity of a passed suite whose card could not be committed (exact copy). */
export const COMMIT_BEFORE_DONE_LINE = "Uncommitted work → back to In progress";

/** Card activity of the harness's commit before Done (exact copy, with the short sha). */
export const committedBeforeDoneLine = (head: string): string => `Uncommitted work committed → ${head.slice(0, 7)}`;

/** The title's subject line: whitespace runs (newlines included) as one space, at most this long. */
const COMMIT_SUBJECT_MAX = 72;
const CONVENTIONAL_PREFIX = /^(feat|fix|docs|test|tests|refactor|perf|chore|build|ci|style|revert)(\([^)]*\))?!?:\s/i;

/**
 * The conventional-commit type for a card title: a title already in `type: …` form keeps its own;
 * else a word saying what kind of change it is (fix, docs, test, refactor), else `feat`.
 */
export const commitType = (title: string): string => {
  const own = CONVENTIONAL_PREFIX.exec(title);
  if (own !== null) return own[1]!.toLowerCase();
  if (/\b(fix|fixes|fixed|bug|broken|crash|regression|error)\b/i.test(title)) return "fix";
  if (/\b(docs?|readme|spec|documentation)\b/i.test(title)) return "docs";
  if (/\b(tests?|e2e|coverage)\b/i.test(title)) return "test";
  if (/\b(refactor|rename|cleanup|clean up|simplify)\b/i.test(title)) return "refactor";
  return "feat";
};

/**
 * The harness's commit message before Done: `<type>: <card title>` (a title already in that form
 * as it is), a line saying why the harness made it, and the attribution trailers.
 */
export const doneCommitMessage = (title: string, cardId: string): string => {
  const flat = title.replace(/\s+/g, " ").trim() || "card work";
  const subject = CONVENTIONAL_PREFIX.test(flat) ? flat : `${commitType(flat)}: ${flat}`;
  const cut = subject.length <= COMMIT_SUBJECT_MAX ? subject : `${subject.slice(0, COMMIT_SUBJECT_MAX - 1).trimEnd()}…`;
  return [
    cut,
    "",
    "Committed by Aftermath before Done: the card's run left this work uncommitted.",
    "",
    `Aftermath-Card: ${cardId}`,
    "Co-Authored-By: Aftermath <noreply@aftermath.local>",
    "",
  ].join("\n");
};

export type DoneCommit =
  | { readonly kind: "none" }
  | { readonly kind: "commit"; readonly message: string }
  | { readonly kind: "refuse"; readonly message: string };

/**
 * What entering Done needs, from the worktree's uncommitted paths (`uncommittedPaths`; null: they
 * could not be read): nothing (clean), a commit (the harness commits the work: it was already
 * reviewed by content, so committing changes nothing reviewed), or a refusal (fail closed).
 * Generated e2e output (`e2e/artifacts/**`, a test run's churn) is never the card's work: alone it
 * needs no commit, and `commitWorktreeChanges` leaves it out of one.
 */
export const doneCommitDecision = (p: {
  readonly uncommitted: ReadonlyArray<string> | null;
  readonly title: string;
  readonly cardId: string;
}): DoneCommit => {
  if (p.uncommitted === null) return { kind: "refuse", message: COMMIT_BEFORE_DONE_COPY };
  if (p.uncommitted.every(isGeneratedPath)) return { kind: "none" };
  return { kind: "commit", message: doneCommitMessage(p.title, p.cardId) };
};

/**
 * The approval to save after the harness's commit before Done, or null to leave it as it is. The
 * commit moves `HEAD` and empties `git diff HEAD`, so the saved fingerprint no longer matches the
 * same content. It is re-saved for the committed tree (`after`) when the card's changes since its
 * base, read after the commit (`files`), carry no product change since the approval: the same
 * test as the suite's settle (`productChangesSince`: tests added after the review are allowed, a
 * changed product file or a deleted test is not). The approved file list is kept as reviewed.
 * Unreviewed product code is never made to look approved, and any read that failed (null), or no
 * approval at all, leaves it alone.
 */
export const approvalAfterCommit = (p: {
  readonly approval: SavedApproval | null;
  readonly after: WorktreeFingerprint | null;
  readonly files: ReadonlyArray<ChangedFile> | null;
}): SavedApproval | null => {
  const { approval, after, files } = p;
  if (approval === null || after === null || files === null) return null;
  if (productChangesSince(approval, files).length > 0) return null;
  return { head: after.head, treeSha256: after.treeSha256, files: approval.files };
};
