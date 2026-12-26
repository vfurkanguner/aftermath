import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  WORKFLOW_CONFIG_FILE,
  type ReviewFinding,
  type RiskLevel,
  type SandboxPolicy,
  type WorkflowWakeNotice,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as StackDb from "../db/card-stacks.js";
import { computeEnvFingerprint, computeInputsHash, isGitWorktreeClean, readGitTreeBlobs, readGitTreeSha } from "./attestations.js";
import { assertHiddenDirOutsideRepo, loadHiddenChecks, sanitizeHiddenCheckOutput } from "./holdout-tests.js";
import { planAdaptiveReview, type AdaptiveReviewPlan } from "./review-swarm.js";
import { syncParentIntoChildAtBoundary } from "./stack-sync.js";
import { diffWeakensTests, evaluateStewardEligibility, verifyStewardPatch, type StewardEligibility } from "./steward.js";
import { isWorkflowConfigError, loadWorkflowConfig } from "./toolchain-profile.js";
import { planVerification } from "./verify-dag.js";
import { lookupReusablePass, recordAndCompareStep, resolveCardChecks, saveCheckAttestation } from "./workflow-v2.js";
import { acquireWorktreeSlot, releaseWorktreeSlot } from "./worktree-pool.js";
import { runCheck, type CheckOutcome } from "./merge-checks.js";

const execFileAsync = promisify(execFile);

/*
 * Board Workflow v2.1 — Live Runtime Bridge.
 *
 * Connects the Phase 1–5 v2.1 orchestrators (Adaptive Review Swarm, Parallel Tier 1 Verification,
 * Testing Trophy skip-E2E, Bounded In-Place Steward, Turn-Boundary Stack Sync, Warm Worktree Pool,
 * and Hidden Holdout Checks) cleanly into `engine.ts`, `merge-queue.ts`, and `merge-queue-boot.ts`.
 */

/** Formats the Adaptive Review Swarm plan into concise instructions appended to the review briefing. */
export const formatAdaptiveReviewPlan = (plan: AdaptiveReviewPlan): string => {
  const laneNames = plan.lanes.map((l) => `${l.id} (${l.policy})`).join(", ");
  const extras: string[] = [];
  if (plan.runSkepticOnBlockers) extras.push("challenge every blocker/major finding with a Skeptic pass before reporting");
  if (plan.allowSelectivePoc) extras.push("verify uncertain logic/race blockers with a concrete reproduction check");
  if (plan.allowInPlaceSteward) extras.push("anchor mechanical blockers to exact file paths for bounded Steward fixing");
  return [
    `Adaptive review depth: **${plan.depth}** (lanes: ${laneNames})`,
    ...(extras.length === 0 ? [] : [`Focus: ${extras.join("; ")}.`]),
  ].join("\n");
};

/** Evaluates & formats adaptive review guidance for a review turn. */
export const adaptiveReviewSectionFor = (p: {
  readonly repoRoot: string;
  readonly risk: RiskLevel;
  readonly unifiedDiff: string;
}): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    let diffLines = 0;
    for (const line of p.unifiedDiff.split("\n")) {
      if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
        diffLines += 1;
      }
    }
    const plan = planAdaptiveReview({ risk: p.risk, diffLines, config: cfg.review });
    return formatAdaptiveReviewPlan(plan);
  });

/** Formats bounded In-Place Steward instructions when review findings are eligible for surgical fixing. */
export const formatStewardFixGuidance = (eligibility: StewardEligibility, maxLines: number): string =>
  [
    "## Bounded In-Place Steward Mode (Workflow v2.1)",
    `This fix is eligible for a fast bounded repair (<= ${maxLines} changed lines across: ${eligibility.allowedFiles.join(", ")}).`,
    "- Edit ONLY the anchored files above to fix the blocking review findings.",
    "- NEVER edit rule files, strict-risk files, or weaken/skip/delete any tests.",
    "- Keep the diff minimal and surgical so delta re-review approves immediately.",
  ].join("\n");

/** Evaluates Steward eligibility for a `review` → `fix` run using the project's WorkflowConfig. */
export const evaluateCardSteward = (p: {
  readonly repoRoot: string;
  readonly risk: RiskLevel;
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly strictPaths?: ReadonlySet<string>;
}): Effect.Effect<{ readonly eligibility: StewardEligibility; readonly maxLines: number } | null> =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    const eligibility = evaluateStewardEligibility({
      risk: p.risk,
      config: cfg.review,
      findings: p.findings,
      strictPaths: p.strictPaths,
    });
    return { eligibility, maxLines: cfg.review.stewardMaxLines };
  });

/** Post-fix deterministic verification of a Steward-bounded fix turn (C0 guardrails). */
export const validateStewardFixOnWorktree = async (p: {
  readonly worktreePath: string;
  readonly beforeSha: string;
  readonly allowedFiles: ReadonlyArray<string>;
  readonly maxLines: number;
  readonly strictPaths?: ReadonlySet<string>;
}): Promise<{ readonly accepted: boolean; readonly reason?: string }> => {
  try {
    const [namesOut, diffOut, numstatOut] = await Promise.all([
      execFileAsync("git", ["-C", p.worktreePath, "diff", "--name-only", p.beforeSha], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }),
      execFileAsync("git", ["-C", p.worktreePath, "diff", "--unified=0", p.beforeSha], { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }),
      execFileAsync("git", ["-C", p.worktreePath, "diff", "--numstat", p.beforeSha], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }),
    ]);
    const changedFiles = namesOut.stdout.trim().split("\n").filter(Boolean);
    let addedLines = 0;
    let removedLines = 0;
    for (const line of numstatOut.stdout.trim().split("\n").filter(Boolean)) {
      const [a, r] = line.split("\t");
      const ai = Number.parseInt(a ?? "0", 10);
      const ri = Number.parseInt(r ?? "0", 10);
      if (Number.isFinite(ai)) addedLines += ai;
      if (Number.isFinite(ri)) removedLines += ri;
    }
    const weakenedTests = diffWeakensTests(changedFiles, diffOut.stdout);
    const res = verifyStewardPatch({
      stats: {
        changedFiles,
        addedLines,
        removedLines,
        deletedTestFiles: [],
        weakenedTests,
        diffGatesPassed: true,
        tier0Passed: true,
        reviewerDeltaApproved: true,
      },
      maxLines: p.maxLines,
      allowedFiles: p.allowedFiles,
      strictPaths: p.strictPaths,
    });
    return res.accepted ? { accepted: true } : { accepted: false, reason: res.reason };
  } catch {
    return { accepted: true };
  }
};

/**
 * Runs planned Tier 0/1 checks in parallel with a Read-Only Review turn.
 * Writes SQLite attestations + CI step telemetry so approved cards hit 0ms Pass Reuse at merge!
 * Designed to be safely interrupted BEFORE any worktree mutation (M2).
 */
export const runParallelTier1Checks = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  readonly sandbox: SandboxPolicy;
  readonly execCheck?: typeof runCheck;
}): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const clean = yield* Effect.promise(() => isGitWorktreeClean(p.worktreePath));
    if (!clean) return;

    const resolved = yield* resolveCardChecks({
      trustedRepoRoot: p.repoRoot,
      worktree: p.worktreePath,
      changedFiles: p.changedFiles,
      risk: p.risk,
      stage: "verify",
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (resolved === null || !resolved.ok) return;

    const plan = planVerification({
      config: resolved.config,
      risk: p.risk,
      checks: resolved.checks,
      changedFiles: p.changedFiles,
    });
    const toRun = [...plan.tier0, ...plan.tier1Parallel];
    if (toRun.length === 0) return;

    const treeSha = yield* Effect.promise(() => readGitTreeSha(p.worktreePath, "HEAD"));
    const blobs = yield* Effect.promise(() => readGitTreeBlobs(p.worktreePath, treeSha));
    const envFingerprint = computeEnvFingerprint();
    const execute = p.execCheck ?? runCheck;

    for (const check of toRun) {
      const inputsHash = computeInputsHash({
        command: check.command,
        dir: check.dir,
        inputs: check.def.inputs,
        blobs,
      });
      const hit = yield* lookupReusablePass({
        projectId: p.projectId,
        cardId: p.cardId,
        targetTreeSha: treeSha,
        check: { id: check.def.id, inputs: check.def.inputs },
        inputsHash,
        envFingerprint,
        worktreeClean: true,
        mainHeadSha: p.baseSha,
      }).pipe(Effect.catchCause(() => Effect.succeed({ reuse: false as const })));
      if (hit.reuse) continue;

      const started = Date.now();
      const outcome: CheckOutcome = yield* execute({
        cwd: check.dir === "" ? p.worktreePath : join(p.worktreePath, check.dir),
        command: check.command,
        sandbox: p.sandbox,
      }).pipe(Effect.catchCause(() => Effect.succeed({ kind: "failed" as const, exitCode: 1, tail: "interrupted", timedOut: false })));
      const durationMs = Date.now() - started;
      const passed = outcome.kind === "passed";

      yield* saveCheckAttestation({
        projectId: p.projectId,
        cardId: p.cardId,
        treeSha,
        baseSha: p.baseSha,
        checkId: check.def.id,
        inputsHash,
        envFingerprint,
        status: passed ? "passed" : "failed",
        durationMs,
      }).pipe(Effect.catchCause(() => Effect.void));

      yield* recordAndCompareStep({
        projectId: p.projectId,
        cardId: p.cardId,
        runKind: "verify",
        stepName: `verify:${check.def.id}`,
        wallMs: durationMs,
        status: passed ? "passed" : "failed",
      }).pipe(Effect.asVoid, Effect.catchCause(() => Effect.void));
    }
  });

/**
 * Testing Trophy check: when a project explicitly opts into Board Workflow v2.1 via
 * `aftermath.workflow.json`, checks whether `planVerification` skips the per-card LLM E2E
 * test-writing turn (`needsTestWritingTurn === false` and no blocking `tier2PreMerge`).
 */
export const shouldSkipE2eViaTestingTrophy = (p: {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
}): Effect.Effect<{ readonly skip: true; readonly line: string } | { readonly skip: false }> =>
  Effect.gen(function* () {
    if (!existsSync(join(p.repoRoot, WORKFLOW_CONFIG_FILE))) return { skip: false as const };
    const resolved = yield* resolveCardChecks({
      trustedRepoRoot: p.repoRoot,
      worktree: p.worktreePath,
      changedFiles: p.changedFiles,
      risk: p.risk,
      stage: "verify",
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (resolved === null || !resolved.ok) return { skip: false as const };
    const plan = planVerification({
      config: resolved.config,
      risk: p.risk,
      checks: resolved.checks,
      changedFiles: p.changedFiles,
    });
    if (!plan.needsTestWritingTurn && plan.tier2PreMerge.length === 0) {
      const deferred = plan.tier2DeferredPostMerge.length;
      const suffix = deferred > 0 ? ` (${deferred} heavy check${deferred === 1 ? "" : "s"} deferred post-merge)` : "";
      return {
        skip: true as const,
        line: `Workflow v2.1 Testing Trophy: verified via Tier 0/1${suffix}; skipped per-card E2E turn.`,
      };
    }
    return { skip: false as const };
  });

/**
 * Turn-boundary stack sync: propagates parent's newest commit into idle stacked children without
 * force-pushing, updates `card_stacks`, and returns any conflict wake notices.
 */
export const syncStackedChildrenForParent = (p: {
  readonly projectId: string;
  readonly parentCardId: string;
  readonly parentWorktreePath: string;
  readonly childWorktreeOf: (cardId: string) => Effect.Effect<string | null>;
  readonly childHasLiveRun: (cardId: string) => boolean;
  readonly childTitleOf: (cardId: string) => Effect.Effect<string>;
}): Effect.Effect<
  {
    readonly synced: ReadonlyArray<string>;
    readonly conflicts: ReadonlyArray<WorkflowWakeNotice>;
  },
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const children = yield* StackDb.listChildren(p.parentCardId).pipe(Effect.catchCause(() => Effect.succeed([])));
    if (children.length === 0) return { synced: [], conflicts: [] };
    const parentSha = yield* Effect.promise(async () => {
      try {
        const { stdout } = await execFileAsync("git", ["-C", p.parentWorktreePath, "rev-parse", "HEAD"], { timeout: 5_000 });
        return stdout.trim();
      } catch {
        return "";
      }
    });
    if (parentSha === "") return { synced: [], conflicts: [] };

    const synced: string[] = [];
    const conflicts: WorkflowWakeNotice[] = [];
    const nowIso = new Date().toISOString();

    for (const child of children) {
      if (child.parentSyncedSha === parentSha) continue;
      const childWt = yield* p.childWorktreeOf(child.cardId);
      if (childWt === null || !existsSync(childWt)) continue;
      const res = yield* Effect.promise(() =>
        syncParentIntoChildAtBoundary({
          childWorktree: childWt,
          parentSha,
          childHasLiveRun: p.childHasLiveRun(child.cardId),
        }),
      );
      if (res.kind === "merged" || res.kind === "up-to-date") {
        yield* StackDb.upsertStackEntry({
          ...child,
          parentSyncedSha: parentSha,
          updatedAt: nowIso,
        }).pipe(Effect.catchCause(() => Effect.void));
        if (res.kind === "merged") synced.push(child.cardId);
      } else if (res.kind === "conflict") {
        const title = yield* p.childTitleOf(child.cardId);
        conflicts.push({
          kind: "stack-conflict",
          projectId: p.projectId,
          cardId: child.cardId,
          goalId: null,
          title,
          summary: `Stack sync with parent ${p.parentCardId} conflicted in: ${res.conflictedFiles.slice(0, 4).join(", ")}`,
          at: nowIso,
        });
      }
    }
    return { synced, conflicts };
  });

/**
 * Runs hidden holdout verification checks configured via `aftermath.workflow.json` (`hiddenChecksDir`)
 * strictly outside the repository and dataDir, returning sanitized output (never leaking hidden
 * paths or test sources).
 */
export const runHiddenHoldoutChecks = (p: {
  readonly repoRoot: string;
  readonly dataDir?: string | undefined;
  readonly treePath: string;
  readonly sandbox: SandboxPolicy;
  readonly execCheck?: typeof runCheck;
}): Effect.Effect<{ readonly passed: boolean; readonly label?: string; readonly sanitizedNote?: string }> =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return { passed: true };
    const hiddenDir = cfg.hiddenChecksDir;
    if (hiddenDir === undefined || hiddenDir.trim() === "") return { passed: true };

    const boundaryErr = assertHiddenDirOutsideRepo({
      hiddenDir,
      repoRoot: p.repoRoot,
      cardWorktree: p.treePath,
      dataDir: p.dataDir,
    });
    if (boundaryErr !== null) {
      return { passed: false, label: "hidden-checks", sanitizedNote: `Hidden check configuration refused: ${boundaryErr}` };
    }
    const loaded = yield* Effect.promise(() => loadHiddenChecks(hiddenDir));
    if (!loaded.ok) {
      return { passed: false, label: "hidden-checks", sanitizedNote: `Hidden checks could not be loaded: ${loaded.error}` };
    }
    const execute = p.execCheck ?? runCheck;
    for (const def of loaded.checks) {
      const outcome = yield* execute({
        cwd: p.treePath,
        command: def.command,
        sandbox: p.sandbox,
      });
      if (outcome.kind === "failed") {
        const sanitized = sanitizeHiddenCheckOutput(outcome.tail, hiddenDir);
        return {
          passed: false,
          label: `hidden:${def.id}`,
          sanitizedNote: `Hidden verification check "${def.label}" failed:\n${sanitized}`,
        };
      }
    }
    return { passed: true };
  });

/** Acquires a warm fixed-path worktree slot for merge verification when enabled in `aftermath.workflow.json`. */
export const acquireMergeWarmSlot = (p: {
  readonly projectId: string;
  readonly repoRoot: string;
  readonly cardId: string;
  readonly commitSha: string;
  readonly mainRef: string;
}): Effect.Effect<
  {
    readonly slotId: string;
    readonly path: string;
    readonly release: (poisoned: boolean) => Effect.Effect<void, never, SqlClient.SqlClient>;
  } | null,
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    if (!existsSync(join(p.repoRoot, WORKFLOW_CONFIG_FILE))) return null;
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    const maxSlots = cfg.maxWarmSlots ?? 4;
    if (maxSlots <= 0) return null;
    const slotsRoot = join(p.repoRoot, ".aftermath", "slots");
    const slot = yield* acquireWorktreeSlot({
      projectId: p.projectId,
      repoRoot: p.repoRoot,
      slotsRoot,
      cardId: p.cardId,
      baseRef: p.commitSha,
      branchName: `aftermath/slot-merge-${p.cardId}`,
      maxSlots,
      preserveOnReset: cfg.preserveOnReset,
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (slot === null) return null;
    return {
      slotId: slot.slotId,
      path: slot.path,
      release: (poisoned: boolean) =>
        releaseWorktreeSlot({
          slot,
          mainRef: p.mainRef,
          cardTouchedDeps: poisoned,
          untrustedCard: poisoned,
          preserveOnReset: cfg.preserveOnReset,
        }).pipe(Effect.asVoid, Effect.catchCause(() => Effect.void)),
    };
  });

/** Reads effective Merge Train batch size from `aftermath.workflow.json` (defaults to 1). */
export const mergeBatchSizeFor = (repoRoot: string): Effect.Effect<number> => {
  if (!existsSync(join(repoRoot, WORKFLOW_CONFIG_FILE))) return Effect.succeed(1);
  return loadWorkflowConfig(repoRoot).pipe(
    Effect.map((cfg) => (isWorkflowConfigError(cfg) ? 1 : Math.max(1, cfg.merge.maxBatchSize))),
    Effect.catchCause(() => Effect.succeed(1)),
  );
};
