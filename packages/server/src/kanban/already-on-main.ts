import type { BugProof, CardType } from "@aftermath/contracts";

/*
 * Harness 2026-12-14 (cards 019998a8, 324a5b2d): a card whose work reached main through another
 * card. After main was merged into its branch, the branch had no diff against its base: the
 * reviewer could not approve ("nothing to approve"), each review ended without a verdict, and Done
 * was refused for want of an approved review. Only the owner's cancel got the cards out.
 *
 * Now a card in Code Review or Test whose branch has no net diff against main ends as "already on
 * main": the harness finds it before a review or test run starts, or the reviewer reports it (an
 * approve on the empty diff). The card goes to Done, never marked merged by this card. A bug card
 * with a recorded regression test closes only once that test is on main and passes there; else the
 * owner is told instead.
 *
 * This file is the decision (pure); `git/already-on-main.ts` reads the facts.
 */

/** What git says about the card's branch against main (`readAlreadyOnMain`). */
export interface AlreadyOnMainFacts {
  /** Main's branch name and commit. */
  readonly main: string;
  readonly mainSha: string;
  /** Merging the card's branch into main changes nothing, and the worktree has no uncommitted work. */
  readonly netEmpty: boolean;
  /** Commits of the card's own (not merges) that main does not hold. */
  readonly ownCommits: number;
  /** The card's HEAD has exactly main's tree (so a test run in its worktree runs main's code). */
  readonly treeIsMain: boolean;
  /** The commits the agent or reviewer named that main holds (short shas). */
  readonly commits: ReadonlyArray<string>;
}

/** How the card's recorded regression test fared on main. */
export type BugTestOnMain =
  /** No check needed: not a bug card, or no test recorded. */
  | { readonly kind: "none" }
  | { readonly kind: "passed" }
  /** The test file is not on main. */
  | { readonly kind: "missing" }
  /** It ran on main's code and failed (its output's tail). */
  | { readonly kind: "failed"; readonly detail: string }
  /** It could not be run on main's code (why). */
  | { readonly kind: "unchecked"; readonly why: string };

export type AlreadyOnMainOutcome =
  /** Not already on main: the run goes on as before. */
  | { readonly kind: "no" }
  /** Closes: to Done (not marked merged), with `line` in its activity. */
  | { readonly kind: "close"; readonly line: string }
  /** Already on main, but the regression test did not hold: the owner is told (`message`). */
  | { readonly kind: "owner"; readonly message: string; readonly line: string };

/** Whether the card's regression test must be checked on main before it closes. */
export const needsBugTestCheck = (type: CardType | null, proof: BugProof | null): proof is BugProof =>
  type === "bug" && proof !== null;

/** Most commits named in one activity line. */
export const NAMED_COMMITS_MAX = 5;
const SHORT_SHA = 9;

/**
 * The card's activity line when it closes. AFT-605: the Merge column's own line (`alreadyMergedLine`
 * in merge-queue.ts, AFT-561), whatever column the card closed from.
 */
export const alreadyOnMainLine = (main: string, commits: ReadonlyArray<string>): string =>
  commits.length === 0
    ? `Already on ${main}: closed as merged, no merge made`
    : `Already on ${main} in ${commits.slice(0, NAMED_COMMITS_MAX).join(", ")}: closed as merged, no merge made`;

/** The card's activity line when the owner is told instead. */
export const alreadyOnMainOwnerLine = (main: string): string => `Already on ${main}, but its regression test did not hold there → waiting for the owner`;

const bugTestMessage = (main: string, proof: BugProof, test: Exclude<BugTestOnMain, { kind: "none" | "passed" }>): string => {
  const what = `The card's work is already on ${main}, but its regression test ${proof.testFile} (${proof.testName})`;
  if (test.kind === "missing") return `${what} is not on ${main}. Check that the fix on ${main} is the same, then close the card or send it back.`;
  if (test.kind === "failed") return `${what} fails on ${main}: ${test.detail}`;
  return `${what} could not be checked on ${main}: ${test.why}`;
};

/**
 * The decision. `facts`: null when git could not be read (nothing changes). A card with no
 * commits of its own never closes this way by itself (an agent that wrote nothing has done
 * nothing). AFT-605: `reviewerApproved`, the reviewer approved the card on its empty diff: the
 * reviewer judged the card's task done by what main holds, so a branch that adds nothing to main
 * closes even when git cannot tell its own commits (a rebase onto main, a branch reset), as long as
 * a commit main holds is named (AFT-614): the review never ends in review-error and a retry for want
 * of a diff, and an approve on an agent's empty run never closes the card as merged.
 */
export const alreadyOnMainOutcome = (
  facts: AlreadyOnMainFacts | null,
  proof: BugProof | null,
  test: BugTestOnMain,
  reviewerApproved = false,
): AlreadyOnMainOutcome => {
  if (facts === null || !facts.netEmpty) return { kind: "no" };
  // AFT-614: with no commits of its own, the reviewer's word alone is not enough: it must also
  // name a commit main holds (an agent that ended without committing has done nothing).
  if (facts.ownCommits === 0 && !(reviewerApproved && facts.commits.length > 0)) return { kind: "no" };
  const line = alreadyOnMainLine(facts.main, facts.commits);
  if (proof === null || test.kind === "none" || test.kind === "passed") return { kind: "close", line };
  return { kind: "owner", message: bugTestMessage(facts.main, proof, test), line: alreadyOnMainOwnerLine(facts.main) };
};

/** A sha-looking word: 7 to 40 hex digits with at least one letter and one digit. */
const SHA_WORD = /\b[0-9a-f]{7,40}\b/gi;

/**
 * The commit shas named in `texts` (the reviewer's summary, the agent's comments and progress
 * note), each once, in order, at most `max`. Which of them main holds is git's to say.
 */
export const namedShas = (texts: ReadonlyArray<string>, max = 20): ReadonlyArray<string> => {
  const out: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(SHA_WORD)) {
      const word = m[0].toLowerCase();
      if (!/[a-f]/.test(word) || !/[0-9]/.test(word)) continue;
      if (out.includes(word)) continue;
      out.push(word);
      if (out.length >= max) return out;
    }
  }
  return out;
};

/** A full sha as the activity line shows it. */
export const shortSha = (sha: string): string => sha.slice(0, SHORT_SHA);

/** The reviewer's tool result when its approve on an empty diff closes the card. */
export const ALREADY_ON_MAIN_RECORDED_COPY =
  "Recorded: nothing to review, the card's work is already on main: it closes as merged (no merge made). Finish your reply.";
/** The reviewer's tool result when the work is on main but its regression test did not hold. */
export const ALREADY_ON_MAIN_OWNER_COPY =
  "Recorded: the card's work is already on main, but its regression test did not hold there; the owner is told. Finish your reply.";

/**
 * The reviewer's tool result for a bug card whose work is on main: its regression test runs next,
 * at a fresh review's start (never inside the tool call: it may take minutes).
 */
export const ALREADY_ON_MAIN_RECHECK_COPY =
  "Recorded: the card's work is already on main. The harness runs its regression test on main next, then closes the card or tells the owner. Finish your reply.";

/** The tail of a test command's output kept in the owner's message. */
export const TEST_OUTPUT_TAIL = 600;
