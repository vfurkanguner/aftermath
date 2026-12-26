import type { AgentId, RiskLevel, WorkflowConfig } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import {
  computeEnvFingerprint,
  computeInputsHash,
  isGitWorktreeClean,
  lookupReusablePass,
  readGitTreeBlobs,
  readGitTreeSha,
  saveCheckAttestation,
} from "./attestations.js";
import * as AttestationDb from "../db/check-attestations.js";
import {
  WorkflowWakeBus,
  compareStepAgainstHistory,
  formatTimingComparison,
  recordAndCompareStep,
} from "./ci-telemetry.js";
import { canAutoResolveConflict, verifyConflictResolution } from "./conflict-fixer.js";
import { assertHiddenDirOutsideRepo, extractSignatureOnlyView, sanitizeHiddenCheckOutput } from "./holdout-tests.js";
import { executeMergeTrainBatch, planMergeBatch } from "./merge-train.js";
import { formatMutationAdvisory, runMicroMutationAdvisory } from "./micro-mutation.js";
import {
  buildPreReviewPacket,
  filterAndMergeFindings,
  formatPreReviewPacketPrompt,
  planAdaptiveReview,
  resolveRoleAgent,
} from "./review-swarm.js";
import { evaluateStackEligibility, orderStacksBottomUp, syncParentIntoChildAtBoundary } from "./stack-sync.js";
import { evaluateStewardEligibility, verifyStewardPatch } from "./steward.js";
import {
  buildLocalReproCommand,
  defaultCapabilityProbe,
  discoverUnitDirs,
  discoverUnitNames,
  isWorkflowConfigError,
  loadWorkflowConfig,
  resolveWorkflowChecks,
  type CapabilityProbe,
  type ResolvedWorkflowCheck,
} from "./toolchain-profile.js";
import { canAutoRevertMerge, executeVerifyDag, planVerification, type VerifyDagRunner } from "./verify-dag.js";
import { acquireWorktreeSlot, buildIsolatedRunEnv, releaseWorktreeSlot } from "./worktree-pool.js";
import * as TelemetryDb from "../db/ci-step-telemetry.js";

/*
 * Board Workflow v2.1 Unified Facade.
 *
 * Keeps `engine.ts` decoupled and clean by exposing cohesive, pure/Effect entry points for:
 *   - Phase 1: Universal toolchain config, content-addressed attestations, fixed-path warm slots
 *   - Phase 2: Universal Verify DAG (Testing Trophy Tier 0/1/2 + cancellation + opt-in auto-revert)
 *   - Phase 3: Adaptive agent-agnostic review swarm + pre-approval bounded In-Place Steward
 *   - Phase 4: Speculative Batch Merge Train + bisect + bounded Conflict Fixer + Stacked Worktrees
 *   - Phase 5: Zero-LLM Micro-Mutation + Signature-only Holdout/Hidden Checks + Step/CPU Telemetry + Wake Bus
 */

export {
  // Phase 1
  loadWorkflowConfig,
  isWorkflowConfigError,
  resolveWorkflowChecks,
  buildLocalReproCommand,
  computeInputsHash,
  computeEnvFingerprint,
  isGitWorktreeClean,
  readGitTreeBlobs,
  readGitTreeSha,
  lookupReusablePass,
  saveCheckAttestation,
  AttestationDb,
  acquireWorktreeSlot,
  releaseWorktreeSlot,
  buildIsolatedRunEnv,
  // Phase 2
  planVerification,
  executeVerifyDag,
  canAutoRevertMerge,
  // Phase 3
  resolveRoleAgent,
  planAdaptiveReview,
  buildPreReviewPacket,
  formatPreReviewPacketPrompt,
  filterAndMergeFindings,
  evaluateStewardEligibility,
  verifyStewardPatch,
  // Phase 4
  evaluateStackEligibility,
  syncParentIntoChildAtBoundary,
  orderStacksBottomUp,
  planMergeBatch,
  executeMergeTrainBatch,
  canAutoResolveConflict,
  verifyConflictResolution,
  // Phase 5
  runMicroMutationAdvisory,
  formatMutationAdvisory,
  extractSignatureOnlyView,
  assertHiddenDirOutsideRepo,
  sanitizeHiddenCheckOutput,
  recordAndCompareStep,
  formatTimingComparison,
  WorkflowWakeBus,
};

/**
 * Builds a complete, agent-ready review briefing + role assignments for a card entering Verify.
 */
export const prepareCardReviewPlan = (p: {
  readonly config: WorkflowConfig;
  readonly risk: RiskLevel;
  readonly round: number;
  readonly diffLines: number;
  readonly changedFiles: ReadonlyArray<string>;
  readonly unifiedDiff: string;
  readonly authorAgent: AgentId;
  readonly defaultAgent: AgentId;
  readonly registeredAgents: ReadonlyArray<AgentId>;
  readonly fastAgent?: AgentId;
  readonly mutationAdvisory?: string | null;
  readonly attestationSummary?: ReadonlyArray<string>;
}) => {
  const plan = planAdaptiveReview({ risk: p.risk, diffLines: p.diffLines, config: p.config.review });
  const lanes = plan.lanes.map((lane) => ({
    ...lane,
    resolved: resolveRoleAgent({
      role: lane.role,
      policy: lane.policy,
      authorAgent: p.authorAgent,
      defaultAgent: p.defaultAgent,
      registeredAgents: p.registeredAgents,
      ...(p.fastAgent !== undefined ? { fastAgent: p.fastAgent } : {}),
    }),
  }));
  const packet = buildPreReviewPacket({
    round: p.round,
    changedFiles: p.changedFiles,
    unifiedDiff: p.unifiedDiff,
    mutationAdvisory: p.mutationAdvisory ?? null,
    attestationSummary: p.attestationSummary ?? [],
  });
  return {
    plan,
    lanes,
    packet,
    briefingPrompt: formatPreReviewPacketPrompt(packet),
  };
};

/**
 * Resolves a project's workflow checks for a card at `stage`, backed by SQLite attestations
 * and git tree hashing (zero-reexecution when inputs have a valid passing attestation).
 */
export const createAttestedVerifyRunner = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly worktree: string;
  readonly baseSha: string;
  readonly envFingerprint?: string;
  readonly runCommand: (
    check: ResolvedWorkflowCheck,
    treeSha: string,
  ) => Effect.Effect<{ readonly passed: boolean; readonly durationMs: number; readonly detail: string | null }>;
  readonly runReview: VerifyDagRunner["runReview"];
}): VerifyDagRunner<SqlClient.SqlClient> => {
  const envFingerprint = p.envFingerprint ?? computeEnvFingerprint();
  const blobCache = new Map<string, ReturnType<typeof readGitTreeBlobs>>();

  const blobsFor = (treeSha: string) => {
    let cached = blobCache.get(treeSha);
    if (cached === undefined) {
      cached = readGitTreeBlobs(p.worktree, treeSha);
      blobCache.set(treeSha, cached);
    }
    return cached;
  };

  return {
    inputsHashFor: (check, treeSha) =>
      Effect.promise(async () => {
        const blobs = await blobsFor(treeSha);
        return computeInputsHash({ command: check.command, dir: check.dir, inputs: check.def.inputs, blobs });
      }),
    lookupAttestation: (check, treeSha) =>
      Effect.gen(function* () {
        // B3: Refuse attestation reuse when worktree has uncommitted/untracked edits!
        const clean = yield* Effect.promise(() => isGitWorktreeClean(p.worktree));
        if (!clean) return null;
        const blobs = yield* Effect.promise(() => blobsFor(treeSha));
        const inputsHash = computeInputsHash({ command: check.command, dir: check.dir, inputs: check.def.inputs, blobs });
        const reuse = yield* lookupReusablePass({
          projectId: p.projectId,
          cardId: p.cardId,
          targetTreeSha: treeSha,
          check: check.def,
          inputsHash,
          envFingerprint,
          worktreeClean: clean,
        });
        return reuse.reuse ? reuse.attestation : null;
      }),
    runCheck: (check, treeSha) =>
      Effect.gen(function* () {
        const cleanBefore = yield* Effect.promise(() => isGitWorktreeClean(p.worktree));
        const res = yield* p.runCommand(check, treeSha);
        const cleanAfter = cleanBefore && (yield* Effect.promise(() => isGitWorktreeClean(p.worktree)));
        // B3: Persist attestation ONLY when the worktree was clean (prevents poisoning HEAD^{tree}).
        if (cleanAfter) {
          const blobs = yield* Effect.promise(() => blobsFor(treeSha));
          const inputsHash = computeInputsHash({ command: check.command, dir: check.dir, inputs: check.def.inputs, blobs });
          yield* saveCheckAttestation({
            projectId: p.projectId,
            cardId: p.cardId,
            treeSha,
            baseSha: p.baseSha,
            checkId: check.def.id,
            inputsHash,
            envFingerprint,
            status: res.passed ? "passed" : "failed",
            durationMs: res.durationMs,
            summary: res.detail,
          });
        }
        yield* recordAndCompareStep({
          projectId: p.projectId,
          cardId: p.cardId,
          runKind: "verify",
          stepName: check.def.id,
          wallMs: res.durationMs,
          status: res.passed ? "passed" : "failed",
        });
        return res;
      }),
    runReview: p.runReview,
  };
};

/**
 * Formats a card's CI timing report (`board_ci_timing` MCP helper) comparing every recorded step
 * against the project's rolling 10-pass median.
 */
export const readCardTimingReport = (projectId: string, cardId: string) =>
  Effect.gen(function* () {
    const steps = yield* TelemetryDb.listCardStepTelemetry(cardId);
    if (steps.length === 0) return "No CI step telemetry recorded for this card yet.";
    const lines: string[] = [];
    for (const s of steps) {
      const history = yield* TelemetryDb.recentPassingSteps(projectId, s.stepName, 10);
      const others = history.filter((h) => h.id !== s.id);
      const cmp = compareStepAgainstHistory(s, others);
      lines.push(formatTimingComparison(cmp));
    }
    return lines.join("\n");
  });

/** Convenience loader resolving checks for a worktree using trusted base config + discovered units. */
export const resolveCardChecks = (p: {
  readonly trustedRepoRoot: string;
  readonly worktree: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  readonly stage: "hand-in" | "verify" | "merge" | "post-merge";
  readonly probe?: CapabilityProbe;
}) =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.trustedRepoRoot);
    if (isWorkflowConfigError(cfg)) return { ok: false as const, error: cfg };
    const knownUnitDirs = yield* Effect.promise(() => discoverUnitDirs(p.trustedRepoRoot));
    const unitNameByPath = yield* Effect.promise(() => discoverUnitNames(p.trustedRepoRoot, knownUnitDirs));
    const checks = yield* Effect.promise(() =>
      resolveWorkflowChecks({
        config: cfg,
        changedFiles: p.changedFiles,
        risk: p.risk,
        stage: p.stage,
        probe: p.probe ?? defaultCapabilityProbe(p.worktree),
        knownUnitDirs,
        unitNameByPath,
      }),
    );
    const treeSha = yield* Effect.promise(() => readGitTreeSha(p.worktree, "HEAD"));
    return { ok: true as const, config: cfg, checks, treeSha };
  });
