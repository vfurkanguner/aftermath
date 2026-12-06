import type { MergeQueuedBy } from "@aftermath/contracts";
import { Option, Schema } from "effect";
import type { SavedApproval } from "../db/card-runs.js";
import { MERGE_QUEUE_STATES } from "../db/cards.js";
import type { ChangedFile } from "../git/worktree.js";
import { productChangesSince } from "./test-paths.js";

/*
 * C3 merge queue (spec `2026-12-06-c3-merge-queue-design.md`): the pure parts. A card that enters
 * Done joins its project's queue; the queue merges one card at a time into the branch the card
 * started from. `mergeOne` (Task 2) does the git; these decide order, refusals and the target.
 */

/** What the queue order reads of a card. */
export type QueueCard = {
  readonly id: string;
  readonly column: string;
  readonly mergeState: string | null;
  readonly mergeQueuedAt: number | null;
};

const inQueue = new Set<string>(MERGE_QUEUE_STATES);

/**
 * The project's merge queue, next first: the cards in Done that are queued, merging or waiting,
 * by `merge_queued_at` (then id, so equal times read the same every time). Dependency order needs
 * nothing here: the dispatcher starts a card only once its dependencies are reachable.
 */
export const queueOrder = <C extends QueueCard>(cards: ReadonlyArray<C>): ReadonlyArray<C> =>
  cards
    .filter((c) => c.column === "done" && c.mergeState !== null && inQueue.has(c.mergeState))
    .toSorted((a, b) => (a.mergeQueuedAt ?? 0) - (b.mergeQueuedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** 1-based queue positions by card id (`BoardCard.merge.position`, "Queued for merge (Nth)"). */
export const queuePositions = (cards: ReadonlyArray<QueueCard>): ReadonlyMap<string, number> =>
  new Map(queueOrder(cards).map((c, i) => [c.id, i + 1] as const));

/**
 * Whether the card's review approval covers its current changes: the same test as
 * `approvalAfterCommit` (`pipeline.ts`): no product change since the approval (test files a test
 * turn added are fine). No approval, or changes that could not be read (null): not covered.
 */
export const approvalCovers = (p: {
  readonly approval: Pick<SavedApproval, "files"> | null;
  readonly files: ReadonlyArray<ChangedFile> | null;
}): boolean => p.approval !== null && p.files !== null && productChangesSince(p.approval, p.files).length === 0;

export type MergeRefusal = { readonly kind: "ok" } | { readonly kind: "refuse"; readonly reason: string };

export const DIRTY_REASON = "uncommitted changes in the card's worktree";
export const NOT_AHEAD_REASON = "no commits beyond the base";
export const NOT_APPROVED_REASON = "changed after its approval";

/**
 * §2 step 1: whether the pinned head may be merged. Refused when the worktree has uncommitted
 * changes, has no commits beyond its base, or the approval does not cover it; the approval check
 * is skipped for a card the owner queued (owner exemption), the other two are not.
 */
export const mergePreconditions = (p: {
  readonly approvalCovers: boolean;
  readonly dirty: boolean;
  readonly ahead: number;
  readonly queuedBy: MergeQueuedBy;
}): MergeRefusal => {
  if (p.dirty) return { kind: "refuse", reason: DIRTY_REASON };
  if (p.ahead <= 0) return { kind: "refuse", reason: NOT_AHEAD_REASON };
  if (!p.approvalCovers && p.queuedBy !== "owner") return { kind: "refuse", reason: NOT_APPROVED_REASON };
  return { kind: "ok" };
};

export type TargetCheck = { readonly kind: "ok"; readonly target: string } | { readonly kind: "wait"; readonly reason: string };

const branchName = (ref: string) => (ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref);

/**
 * §2 step 2: the target is the local branch the project checkout is on, and only when it is the
 * branch the card's worktree was based on (`worktrees.base_ref`); otherwise the card waits. The
 * queue never moves a branch that is not checked out.
 */
export const targetCheck = (p: {
  readonly headBranch: string | null;
  readonly detached: boolean;
  readonly baseRef: string | null;
}): TargetCheck => {
  if (p.baseRef === null || p.baseRef === "") return { kind: "wait", reason: "the card's base branch is unknown" };
  if (p.detached || p.headBranch === null) return { kind: "wait", reason: "detached HEAD" };
  const target = branchName(p.baseRef);
  const head = branchName(p.headBranch);
  if (head !== target) return { kind: "wait", reason: `the checkout is on ${head}, not ${target}` };
  return { kind: "ok", target };
};

/** §1: who queues a card entering Done; null with `merge.auto` off (it stays in Done with a Merge button). */
export const queuedByOnEnterDone = (p: { readonly auto: boolean; readonly by: MergeQueuedBy }): MergeQueuedBy | null =>
  p.auto ? p.by : null;

/** `merge.auto.<projectId>`: on unless set to "false". */
export const parseMergeAuto = (raw: Option.Option<string>): boolean => !(Option.isSome(raw) && raw.value === "false");

/** `merge.paused.<projectId>`: paused only when set to "true". */
export const parseMergePaused = (raw: Option.Option<string>): boolean => Option.isSome(raw) && raw.value === "true";

/**
 * Stands for "the unit tests of the packages the card touched" in `merge.checks` (resolved by the
 * merge step against the card's changed files).
 */
export const AFFECTED_UNIT_TESTS = "affected-unit-tests";

/** The default checks, cheapest first (the Aftermath repository's). */
export const DEFAULT_MERGE_CHECKS: ReadonlyArray<string> = [
  "pnpm install --prefer-offline",
  "npx vp run -r typecheck",
  AFFECTED_UNIT_TESTS,
];

const decodeChecks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * `merge.checks.<projectId>`: a JSON list of commands, run in order (trimmed). Unset, unreadable,
 * or with a blank entry: the default. An empty list runs no checks.
 */
export const parseMergeChecks = (raw: Option.Option<string>): ReadonlyArray<string> => {
  if (Option.isNone(raw)) return DEFAULT_MERGE_CHECKS;
  const decoded = decodeChecks(raw.value);
  if (Option.isNone(decoded)) return DEFAULT_MERGE_CHECKS;
  const checks = decoded.value.map((c) => c.trim());
  return checks.some((c) => c === "") ? DEFAULT_MERGE_CHECKS : checks;
};
