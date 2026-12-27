import type { CardStackEntry, WorkflowMergeConfig } from "@aftermath/contracts";
import { Effect } from "effect";
import { orderStacksBottomUp } from "./stack-sync.js";

/*
 * Board Workflow v2.1 — Phase 4: Adaptive Speculative Batch Merge Train & Binary-Search Bisect.
 *
 * Security & stack integrity invariants (hardened against B4):
 *   1. `planMergeBatch`: a stacked child card (`card_stacks` has a `parentCardId`) is NEVER
 *      included in a batch unless its parent is ALREADY in `batchIds` (or already merged — in
 *      which case its `card_stacks` row was removed). Prevents smuggling unreviewed/unapproved
 *      parent commits onto `main` when the child reaches Merge ahead of its parent!
 *   2. `executeMergeTrainBatch`: when a parent fails or conflicts during batch verification or
 *      bisection, ALL of its stacked descendants are immediately cascade-deferred and NEVER tested
 *      or landed without their parent!
 */

export interface MergeTrainCandidate {
  readonly id: string;
  readonly branchSha: string;
  readonly touchedFiles: ReadonlyArray<string>;
}

export interface MergeBatchSelection {
  readonly mode: "single" | "speculative-batch";
  readonly batch: ReadonlyArray<MergeTrainCandidate>;
  readonly deferredToNextWave: ReadonlyArray<MergeTrainCandidate>;
}

/**
 * Selects the next merge wave from ordered queue candidates:
 *   - Enforces strict parent-before-child stack gating: a child whose parent is NOT already in the
 *     current batch is ALWAYS deferred (even if the parent is not yet in `queued`, B4!).
 *   - Groups independent cards with disjoint touched files up to `maxBatchSize`.
 *   - Stacked child cards may share files with their own ancestors in the same batch.
 */
export const planMergeBatch = (p: {
  readonly queued: ReadonlyArray<MergeTrainCandidate>;
  readonly stacks?: ReadonlyArray<Pick<CardStackEntry, "cardId" | "parentCardId">>;
  readonly config: Pick<WorkflowMergeConfig, "maxBatchSize">;
}): MergeBatchSelection => {
  if (p.queued.length === 0) {
    return { mode: "single", batch: [], deferredToNextWave: [] };
  }
  const stacks = p.stacks ?? [];
  const ordered = stacks.length > 0 ? orderStacksBottomUp(p.queued, stacks) : p.queued;
  const maxBatch = Math.max(1, p.config.maxBatchSize);
  const parentOf = new Map(stacks.map((s) => [s.cardId, s.parentCardId]));

  const batch: MergeTrainCandidate[] = [];
  const batchIds = new Set<string>();
  const deferred: MergeTrainCandidate[] = [];
  const claimedFiles = new Map<string, string>(); // file -> owner card id

  for (const card of ordered) {
    const parentId = parentOf.get(card.id);
    // B4: Never schedule a stacked child unless its parent is ALREADY in this batch!
    if (parentId !== undefined && !batchIds.has(parentId)) {
      deferred.push(card);
      continue;
    }

    if (batch.length >= maxBatch) {
      deferred.push(card);
      continue;
    }

    // Check file overlap against non-ancestor cards in current batch.
    const ancestors = new Set<string>();
    let cur = parentId;
    while (cur !== undefined && !ancestors.has(cur)) {
      ancestors.add(cur);
      cur = parentOf.get(cur);
    }

    const overlapsOther = card.touchedFiles.some((f) => {
      const owner = claimedFiles.get(f);
      return owner !== undefined && !ancestors.has(owner);
    });
    if (overlapsOther) {
      deferred.push(card);
      continue;
    }

    batch.push(card);
    batchIds.add(card.id);
    for (const f of card.touchedFiles) claimedFiles.set(f, card.id);
  }

  return {
    mode: batch.length > 1 ? "speculative-batch" : "single",
    batch,
    deferredToNextWave: deferred,
  };
};

export type BatchVerifyResult =
  | { readonly kind: "passed"; readonly mergedSha: string }
  | { readonly kind: "conflict"; readonly culpritCardId: string; readonly conflictedFiles: ReadonlyArray<string> }
  | { readonly kind: "failed"; readonly detail: string };

export interface MergeTrainExecutor {
  /**
   * Builds a temporary speculative merge tree applying `cards` in order onto current `main`,
   * runs required checks (leveraging Pass Reuse when sound), and returns passed/conflict/failed.
   */
  readonly verifyBatch: (cards: ReadonlyArray<MergeTrainCandidate>) => Effect.Effect<BatchVerifyResult>;
  /** Fast-forwards `main` to `mergedSha` for the passing batch of cards. */
  readonly landBatch: (cards: ReadonlyArray<MergeTrainCandidate>, mergedSha: string) => Effect.Effect<void>;
}

export interface MergeTrainOutcome {
  readonly landed: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{
    readonly cardId: string;
    readonly kind: "conflict" | "failed" | "parent-failed";
    readonly detail: string;
  }>;
  readonly verifyCalls: number;
}

/** Collects `rootId` plus all transitive stacked descendants of `rootId`. */
const collectDescendants = (
  rootId: string,
  childrenOf: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlySet<string> => {
  const out = new Set<string>();
  const queue = [...(childrenOf.get(rootId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const next of childrenOf.get(id) ?? []) queue.push(next);
  }
  return out;
};

/**
 * Executes a speculative merge batch with automatic binary-search bisection on failure AND strict
 * parent-to-descendant cascade protection (B4):
 *   - 1 verify call in the happy path (N cards land together!).
 *   - On conflict or single-card failure → cascades to all stacked descendants of the failed card
 *     so a child can NEVER smuggle a failed parent's commits onto `main`!
 *   - On check failure with N > 1 → bisects `[left]` then `[right]`; any card in `[right]` whose
 *     parent failed in `[left]` is skipped with `kind: "parent-failed"`.
 */
export const executeMergeTrainBatch = (p: {
  readonly batch: ReadonlyArray<MergeTrainCandidate>;
  readonly stacks?: ReadonlyArray<Pick<CardStackEntry, "cardId" | "parentCardId">>;
  readonly executor: MergeTrainExecutor;
}): Effect.Effect<MergeTrainOutcome> =>
  Effect.gen(function* () {
    const landed: string[] = [];
    const failed: Array<{ readonly cardId: string; readonly kind: "conflict" | "failed" | "parent-failed"; readonly detail: string }> = [];
    const failedIds = new Set<string>();
    let verifyCalls = 0;

    const childrenOf = new Map<string, string[]>();
    const parentOf = new Map<string, string>();
    for (const s of p.stacks ?? []) {
      parentOf.set(s.cardId, s.parentCardId);
      const list = childrenOf.get(s.parentCardId) ?? [];
      list.push(s.cardId);
      childrenOf.set(s.parentCardId, list);
    }

    const markFailedWithDescendants = (cardId: string, kind: "conflict" | "failed", detail: string) => {
      if (!failedIds.has(cardId)) {
        failedIds.add(cardId);
        failed.push({ cardId, kind, detail });
      }
      for (const desc of collectDescendants(cardId, childrenOf)) {
        if (!failedIds.has(desc)) {
          failedIds.add(desc);
          failed.push({
            cardId: desc,
            kind: "parent-failed",
            detail: `deferred because stacked parent ${cardId} did not land`,
          });
        }
      }
    };

    const hasFailedAncestor = (cardId: string): boolean => {
      let cur = parentOf.get(cardId);
      const seen = new Set<string>();
      while (cur !== undefined && !seen.has(cur)) {
        if (failedIds.has(cur)) return true;
        seen.add(cur);
        cur = parentOf.get(cur);
      }
      return false;
    };

    const process = (rawSlice: ReadonlyArray<MergeTrainCandidate>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const slice = rawSlice.filter((c) => !failedIds.has(c.id) && !hasFailedAncestor(c.id));
        if (slice.length === 0) return;

        verifyCalls += 1;
        const result = yield* p.executor.verifyBatch(slice);

        if (result.kind === "passed") {
          yield* p.executor.landBatch(slice, result.mergedSha);
          for (const c of slice) landed.push(c.id);
          return;
        }

        if (result.kind === "conflict") {
          const culprit = slice.find((c) => c.id === result.culpritCardId) ?? slice[slice.length - 1]!;
          markFailedWithDescendants(culprit.id, "conflict", `merge conflict in: ${result.conflictedFiles.join(", ")}`);
          const remaining = slice.filter((c) => !failedIds.has(c.id));
          if (remaining.length > 0) yield* process(remaining);
          return;
        }

        if (slice.length === 1) {
          markFailedWithDescendants(slice[0]!.id, "failed", result.detail);
          return;
        }

        const mid = Math.ceil(slice.length / 2);
        const left = slice.slice(0, mid);
        const right = slice.slice(mid);
        yield* process(left);
        yield* process(right);
      });

    yield* process(p.batch);
    return { landed, failed, verifyCalls } satisfies MergeTrainOutcome;
  });
