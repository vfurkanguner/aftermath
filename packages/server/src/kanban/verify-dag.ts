import type { CheckAttestation, RiskLevel, WorkflowConfig } from "@aftermath/contracts";
import { Effect, Fiber } from "effect";
import { canReuseAttestation } from "./attestations.js";
import { matchesAnyGlob, type ResolvedWorkflowCheck } from "./toolchain-profile.js";

/*
 * Board Workflow v2.1 — Phase 2: Universal Verify DAG & Testing Trophy Orchestrator.
 *
 * Hardened against M2 & m1:
 *   1. No mandatory per-card E2E test-writing turn: universal Tier 0 / Tier 1 / Tier 2 model.
 *   2. Race-free parallelism (M2):
 *      - Tier 1 checks fork in parallel ONLY with read-only Review (`runReviewReadOnly`).
 *      - If Review requests changes and a pre-approval Steward runs (`runSteward`), the harness
 *        interrupts Tier 1 FIRST so Steward NEVER mutates a worktree concurrently with Tier 1!
 *      - Any `settled !== p.treeSha` (regardless of `stewardEdited` flag) invalidates stale Tier 1
 *        and re-verifies Tier 0 + Tier 1 on the settled tree.
 *      - Heavy Tier 2 checks launch ONLY on the settled approved `tree_sha`.
 *   3. Safe defaults (m1): `DEFAULT_DEPLOY_PATHS` protects infra/workflow paths even when callers
 *      omit `deployPaths`; `runOn: ["always"]` is honored even on `light` risk.
 */

export const DEFAULT_DEPLOY_PATHS: ReadonlyArray<string> = ["infra/**", ".github/workflows/**"];

export type VerifyCheckStatus = "passed" | "reused" | "failed" | "skipped" | "deferred-post-merge" | "cancelled";

export interface VerifyCheckResult {
  readonly checkId: string;
  readonly label: string;
  readonly tier: ResolvedWorkflowCheck["def"]["tier"];
  readonly status: VerifyCheckStatus;
  readonly durationMs: number;
  readonly detail: string | null;
}

export interface VerifyReviewOutcome {
  readonly verdict: "approve" | "changes";
  /** May differ from input `treeSha` if a pre-approval Steward committed a bounded fix. */
  readonly settledTreeSha: string;
  readonly stewardEdited: boolean;
  readonly summary: string;
}

export interface VerifyPlan {
  readonly tier0: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly tier1Parallel: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly tier2PreMerge: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly tier2DeferredPostMerge: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly skipped: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly needsTestWritingTurn: boolean;
}

/**
 * Partitions resolved workflow checks into Tier 0 (fast), Tier 1 (parallel with read-only Review),
 * Tier 2 (post-review settled pre-merge), and Tier 2 deferred to post-merge async batch.
 */
export const planVerification = (p: {
  readonly config: WorkflowConfig;
  readonly risk: RiskLevel;
  readonly checks: ReadonlyArray<ResolvedWorkflowCheck>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly deployPaths?: ReadonlyArray<string>;
}): VerifyPlan => {
  const tier0: ResolvedWorkflowCheck[] = [];
  const tier1Parallel: ResolvedWorkflowCheck[] = [];
  const tier2PreMerge: ResolvedWorkflowCheck[] = [];
  const tier2DeferredPostMerge: ResolvedWorkflowCheck[] = [];
  const skipped: ResolvedWorkflowCheck[] = [];

  const effectiveDeployPaths = p.deployPaths ?? DEFAULT_DEPLOY_PATHS;
  const touchesDeploy =
    effectiveDeployPaths.length > 0 && p.changedFiles.some((f) => matchesAnyGlob(f, effectiveDeployPaths));
  const allowOptimistic = p.config.merge.optimisticPostMerge && p.risk !== "strict" && !touchesDeploy;

  for (const check of p.checks) {
    if (check.skipReason !== null) {
      skipped.push(check);
      continue;
    }
    if (check.def.tier === "fast") {
      tier0.push(check);
    } else if (check.def.tier === "integration") {
      tier1Parallel.push(check);
    } else {
      const explicitAlways = check.def.runOn?.includes("always") === true;
      if (p.risk === "light" && !explicitAlways) {
        skipped.push({ ...check, skipReason: "light risk skips heavy tier" });
      } else if (allowOptimistic && !explicitAlways) {
        tier2DeferredPostMerge.push(check);
      } else {
        tier2PreMerge.push(check);
      }
    }
  }

  return {
    tier0,
    tier1Parallel,
    tier2PreMerge,
    tier2DeferredPostMerge,
    skipped,
    needsTestWritingTurn: false,
  };
};

export interface VerifyDagRunner<R = never> {
  /** Looks up an existing passing attestation for `(checkId, treeSha)` (null = cache miss). */
  readonly lookupAttestation: (check: ResolvedWorkflowCheck, treeSha: string) => Effect.Effect<CheckAttestation | null, never, R>;
  /** Computes inputs hash for `(check, treeSha)`. */
  readonly inputsHashFor: (check: ResolvedWorkflowCheck, treeSha: string) => Effect.Effect<string, never, R>;
  /** Executes a single check command on `treeSha`. Must be interruptible! */
  readonly runCheck: (
    check: ResolvedWorkflowCheck,
    treeSha: string,
  ) => Effect.Effect<{ readonly passed: boolean; readonly durationMs: number; readonly detail: string | null }, never, R>;
  /**
   * Runs READ-ONLY Review (no worktree mutations so Tier 1 can execute safely in parallel).
   * If a bounded pre-approval Steward is desired, supply `runSteward` below so the DAG interrupts
   * Tier 1 BEFORE mutating the worktree (M2).
   */
  readonly runReview: (treeSha: string) => Effect.Effect<VerifyReviewOutcome, never, R>;
  /** Optional bounded pre-approval Steward invoked ONLY AFTER Tier 1 has been interrupted/stopped (M2). */
  readonly runSteward?: (
    treeSha: string,
    review: VerifyReviewOutcome,
  ) => Effect.Effect<VerifyReviewOutcome, never, R>;
}

export interface VerifyDagOutcome {
  readonly verdict: "passed" | "review-changes" | "checks-failed";
  readonly settledTreeSha: string;
  readonly review: VerifyReviewOutcome;
  readonly results: ReadonlyArray<VerifyCheckResult>;
  readonly cancelledChecks: ReadonlyArray<string>;
  readonly deferredPostMerge: ReadonlyArray<string>;
}

const runOneWithAttestation = <R>(
  check: ResolvedWorkflowCheck,
  treeSha: string,
  envFingerprint: string,
  runner: VerifyDagRunner<R>,
): Effect.Effect<VerifyCheckResult, never, R> =>
  Effect.gen(function* () {
    const inputsHash = yield* runner.inputsHashFor(check, treeSha);
    const existing = yield* runner.lookupAttestation(check, treeSha);
    const reuse = canReuseAttestation({
      attestation: existing,
      targetTreeSha: treeSha,
      inputsHash,
      envFingerprint,
      check: check.def,
    });
    if (reuse.reuse) {
      return {
        checkId: check.def.id,
        label: check.label,
        tier: check.def.tier,
        status: "reused",
        durationMs: 0,
        detail: `reused passing attestation (${reuse.reason})`,
      } satisfies VerifyCheckResult;
    }
    const res = yield* runner.runCheck(check, treeSha);
    return {
      checkId: check.def.id,
      label: check.label,
      tier: check.def.tier,
      status: res.passed ? "passed" : "failed",
      durationMs: res.durationMs,
      detail: res.detail,
    } satisfies VerifyCheckResult;
  });

/**
 * Executes the Universal Verify DAG without worktree mutation races (M2):
 *   1. Fork cheap Tier 1 checks in parallel with READ-ONLY Review on `p.treeSha`.
 *   2. If Review returns `changes` (or `runSteward` will mutate the worktree):
 *      - Interrupt `tier1Fiber` FIRST so zero processes run against a mutating tree!
 *      - Optionally invoke `runner.runSteward` on the clean idle worktree.
 *   3. If settled `treeSha` differs from `p.treeSha` (regardless of `stewardEdited` boolean!),
 *      interrupt any stale `tier1Fiber` and re-run Tier 0 + Tier 1 on `settledTreeSha`.
 *   4. Launch heavy Tier 2 checks ONLY on the final approved `settledTreeSha`.
 */
export const executeVerifyDag = <R>(p: {
  readonly treeSha: string;
  readonly envFingerprint: string;
  readonly plan: VerifyPlan;
  readonly runner: VerifyDagRunner<R>;
}): Effect.Effect<VerifyDagOutcome, never, R> =>
  Effect.gen(function* () {
    const results: VerifyCheckResult[] = [];
    const cancelledChecks: string[] = [];

    for (const s of p.plan.skipped) {
      results.push({
        checkId: s.def.id,
        label: s.label,
        tier: s.def.tier,
        status: "skipped",
        durationMs: 0,
        detail: s.skipReason,
      });
    }

    // Fork Tier 1 integration checks in parallel with READ-ONLY Review.
    let tier1Fiber =
      p.plan.tier1Parallel.length > 0
        ? yield* Effect.forkChild(
            Effect.forEach(p.plan.tier1Parallel, (c) => runOneWithAttestation(c, p.treeSha, p.envFingerprint, p.runner), {
              concurrency: 2,
            }),
          )
        : null;

    const interruptTier1 = (recordCancelledResult: boolean) =>
      Effect.gen(function* () {
        if (tier1Fiber === null) return;
        yield* Fiber.interrupt(tier1Fiber);
        tier1Fiber = null;
        for (const c of p.plan.tier1Parallel) {
          cancelledChecks.push(c.def.id);
          if (recordCancelledResult) {
            results.push({
              checkId: c.def.id,
              label: c.label,
              tier: c.def.tier,
              status: "cancelled",
              durationMs: 0,
              detail: "cancelled because review requested changes",
            });
          }
        }
      });

    let review = yield* p.runner.runReview(p.treeSha);

    // If Review found fixable issues and a Steward is wired, stop Tier 1 BEFORE mutating the worktree (M2)!
    if (review.verdict === "changes" && p.runner.runSteward !== undefined) {
      yield* interruptTier1(false);
      review = yield* p.runner.runSteward(p.treeSha, review);
    }

    if (review.verdict === "changes") {
      yield* interruptTier1(true);
      return {
        verdict: "review-changes",
        settledTreeSha: review.settledTreeSha,
        review,
        results,
        cancelledChecks,
        deferredPostMerge: [],
      } satisfies VerifyDagOutcome;
    }

    const settled = review.settledTreeSha;
    const treeChanged = settled !== p.treeSha;

    if (treeChanged) {
      // Any tree mutation (even if stewardEdited wasn't flagged!) invalidates pre-edit Tier 1 (M2).
      yield* interruptTier1(false);
      const tier0Res = yield* Effect.forEach(
        p.plan.tier0,
        (c) => runOneWithAttestation(c, settled, p.envFingerprint, p.runner),
        { concurrency: 2 },
      );
      results.push(...tier0Res);
      if (tier0Res.some((r) => r.status === "failed")) {
        return {
          verdict: "checks-failed",
          settledTreeSha: settled,
          review,
          results,
          cancelledChecks,
          deferredPostMerge: [],
        } satisfies VerifyDagOutcome;
      }
      const tier1Fresh = yield* Effect.forEach(
        p.plan.tier1Parallel,
        (c) => runOneWithAttestation(c, settled, p.envFingerprint, p.runner),
        { concurrency: 2 },
      );
      results.push(...tier1Fresh);
    } else {
      const tier0Res = yield* Effect.forEach(
        p.plan.tier0,
        (c) => runOneWithAttestation(c, settled, p.envFingerprint, p.runner),
        { concurrency: 2 },
      );
      results.push(...tier0Res);
      if (tier1Fiber !== null) {
        const tier1Joined = yield* Fiber.join(tier1Fiber);
        tier1Fiber = null;
        results.push(...tier1Joined);
      }
    }

    if (results.some((r) => r.status === "failed")) {
      return {
        verdict: "checks-failed",
        settledTreeSha: settled,
        review,
        results,
        cancelledChecks,
        deferredPostMerge: [],
      } satisfies VerifyDagOutcome;
    }

    const deferredPostMerge: string[] = [];
    for (const d of p.plan.tier2DeferredPostMerge) {
      deferredPostMerge.push(d.def.id);
      results.push({
        checkId: d.def.id,
        label: d.label,
        tier: d.def.tier,
        status: "deferred-post-merge",
        durationMs: 0,
        detail: "deferred to asynchronous post-merge batch (optimisticPostMerge enabled)",
      });
    }

    if (p.plan.tier2PreMerge.length > 0) {
      const tier2Res = yield* Effect.forEach(
        p.plan.tier2PreMerge,
        (c) => runOneWithAttestation(c, settled, p.envFingerprint, p.runner),
        { concurrency: 1 },
      );
      results.push(...tier2Res);
      if (tier2Res.some((r) => r.status === "failed")) {
        return {
          verdict: "checks-failed",
          settledTreeSha: settled,
          review,
          results,
          cancelledChecks,
          deferredPostMerge,
        } satisfies VerifyDagOutcome;
      }
    }

    return {
      verdict: "passed",
      settledTreeSha: settled,
      review,
      results,
      cancelledChecks,
      deferredPostMerge,
    } satisfies VerifyDagOutcome;
  });

/**
 * Safety gate for optimistic post-merge auto-revert: never auto-reverts `strict` merges,
 * deploy-triggering paths (defaults to `DEFAULT_DEPLOY_PATHS`), or projects without opt-in.
 */
export const canAutoRevertMerge = (p: {
  readonly config: WorkflowConfig;
  readonly risk: RiskLevel;
  readonly changedFiles: ReadonlyArray<string>;
  readonly deployPaths?: ReadonlyArray<string>;
  readonly revertHasConflicts: boolean;
}): { readonly allow: boolean; readonly reason: string } => {
  if (!p.config.merge.optimisticPostMerge || !p.config.merge.autoRevertOnMainRed) {
    return { allow: false, reason: "auto-revert is disabled in project workflow config" };
  }
  if (p.risk === "strict") {
    return { allow: false, reason: "strict-risk merges are never auto-reverted without owner review" };
  }
  const effectiveDeployPaths = p.deployPaths ?? DEFAULT_DEPLOY_PATHS;
  if (effectiveDeployPaths.length > 0 && p.changedFiles.some((f) => matchesAnyGlob(f, effectiveDeployPaths))) {
    return { allow: false, reason: "merge touched deploy-triggering paths" };
  }
  if (p.revertHasConflicts) {
    return { allow: false, reason: "git revert has conflicts with newer commits; escalate to owner" };
  }
  return { allow: true, reason: "eligible for clean automatic revert" };
};
