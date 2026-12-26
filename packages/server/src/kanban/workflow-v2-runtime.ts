import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { promisify } from "node:util";
import {
  WORKFLOW_CONFIG_FILE,
  stricterRisk,
  type CheckOs,
  type ProjectPackageManager,
  type ReviewFinding,
  type RiskLevel,
  type SandboxPolicy,
  type WorkflowCheckDef,
  type WorkflowWakeNotice,
} from "@aftermath/contracts";
import { Cause, Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import * as StackDb from "../db/card-stacks.js";
import { maskSecrets, type ProjectRunEnv } from "../environments/environment.js";
import { harnessGit } from "../git/worktree.js";
import { isRuleFile } from "../sandbox/policy.js";
import { computeEnvFingerprint, computeInputsHash, isGitWorktreeClean, readGitTreeBlobs, readGitTreeSha } from "./attestations.js";
import {
  canAutoResolveConflict,
  resolveMechanicalConflictText,
  verifyConflictResolution,
  type ConflictResolutionStats,
} from "./conflict-fixer.js";
import { findSecrets } from "./diff-gates.js";
import { assertHiddenDirOutsideRepo, loadHiddenChecks, sanitizeHiddenCheckOutput } from "./holdout-tests.js";
import { checkCacheEnv, runCheck, type CheckOutcome } from "./merge-checks.js";
import { prepareDependencies, type DepsOutcome, type DepsSpec } from "./merge-deps.js";
import { resolveProjectManager, sandboxedPinnedEnv } from "./package-manager-pin.js";
import { planAdaptiveReview, type AdaptiveReviewPlan } from "./review-swarm.js";
import { changeRiskFrom, isRiskPolicyFile, RISK_POLICY_MAX_BYTES } from "./risk-policy.js";
import { syncParentIntoChildAtBoundary } from "./stack-sync.js";
import { diffWeakensTests, evaluateStewardEligibility, verifyStewardPatch, type StewardEligibility } from "./steward.js";
import {
  commandAvailableInWorktree,
  discoverUnitDirs,
  discoverUnitNames,
  isWorkflowConfigError,
  loadWorkflowConfig,
  matchesAnyGlob,
  resolveWorkflowChecks,
  type CapabilityProbe,
} from "./toolchain-profile.js";
import { probeService } from "./worktree-env.js";
import { planVerification } from "./verify-dag.js";
import { lookupReusablePass, recordAndCompareStep, resolveCardChecks, saveCheckAttestation } from "./workflow-v2.js";
import { acquireWorktreeSlot, releaseWorktreeSlot } from "./worktree-pool.js";

const execFileAsync = promisify(execFile);

/** Safe git configuration flags: disable repo hooks, fsmonitor, external diff, and gpg signing. */
const SAFE_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "commit.gpgsign=false",
] as const;

const safeGitEnv = (extra?: Record<string, string>): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  ...extra,
});

const safeGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  opts?: { readonly env?: Record<string, string>; readonly maxBuffer?: number; readonly timeout?: number },
) =>
  execFileAsync("git", ["-C", cwd, ...SAFE_GIT_ARGS, ...args], {
    env: safeGitEnv(opts?.env),
    maxBuffer: opts?.maxBuffer ?? 4 * 1024 * 1024,
    timeout: opts?.timeout ?? 15_000,
    encoding: "utf8",
  });

const safeGitStdin = (
  cwd: string,
  args: ReadonlyArray<string>,
  input: string,
  env?: Record<string, string>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...SAFE_GIT_ARGS, ...args], {
      env: safeGitEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`git ${args[0] ?? ""} timed out`));
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `git exited ${code}`));
    });
    child.stdin.end(input, "utf8");
  });

const realpathOrSelf = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/*
 * Board Workflow v2.1 — Live Runtime Bridge.
 *
 * Connects the Phase 1–5 v2.1 orchestrators (Adaptive Review Swarm, Parallel Tier 1 Verification,
 * Testing Trophy skip-E2E, Bounded In-Place Steward, Turn-Boundary Stack Sync, Warm Worktree Pool,
 * Detached-Index Conflict Fixer, and Hidden Holdout Checks) cleanly into `engine.ts`,
 * `merge-queue.ts`, and `merge-queue-boot.ts`.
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
  /** Optional precomputed diff line count (used when unifiedDiff was truncated/overflowed > 4MB so review fails closed to multi-lane). */
  readonly diffLinesOverride?: number;
}): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    let diffLines = 0;
    if (p.diffLinesOverride !== undefined) {
      diffLines = p.diffLinesOverride;
    } else {
      for (const line of p.unifiedDiff.split("\n")) {
        if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
          diffLines += 1;
        }
      }
    }
    const plan = planAdaptiveReview({ risk: p.risk, diffLines, config: cfg.review });
    return formatAdaptiveReviewPlan(plan);
  });

/** Reads `.aftermath-risk.json` policy files at a specific trusted git commit ref (fail-closed). */
const readRiskPoliciesAtRef = async (
  repoPath: string,
  ref: string,
): Promise<ReadonlyArray<{ readonly path: string; readonly text: string | null }> | null> => {
  try {
    const treeOut = await safeGit(repoPath, ["ls-tree", "-r", "-z", "--name-only", ref], { timeout: 10_000 });
    const policyPaths = treeOut.stdout.split("\0").filter((p) => p !== "" && isRiskPolicyFile(p));
    const policies: Array<{ readonly path: string; readonly text: string | null }> = [];
    for (const path of policyPaths.slice(0, 64)) {
      try {
        const showOut = await safeGit(repoPath, ["show", `${ref}:${path}`], {
          maxBuffer: RISK_POLICY_MAX_BYTES,
          timeout: 5_000,
        });
        policies.push({ path, text: showOut.stdout });
      } catch {
        policies.push({ path, text: null });
      }
    }
    return policies;
  } catch {
    return null;
  }
};

/** Computes strict paths among `paths` according to `.aftermath-risk.json` at `ref`. */
const strictPathsAtRef = async (
  repoPath: string,
  ref: string,
  paths: ReadonlyArray<string>,
  changedLines: number | null = null,
): Promise<{ readonly level: RiskLevel; readonly strictPaths: ReadonlySet<string> }> => {
  const policies = await readRiskPoliciesAtRef(repoPath, ref);
  if (policies === null) {
    return { level: "strict", strictPaths: new Set(paths) };
  }
  const overall = changeRiskFrom({ policies, changedLines }, paths).level;
  const strictSet = new Set<string>();
  for (const path of paths) {
    if (changeRiskFrom({ policies, changedLines }, [path]).level === "strict") {
      strictSet.add(path);
    }
  }
  return { level: overall, strictPaths: strictSet };
};

/** Formats bounded In-Place Steward instructions when review findings are eligible for surgical fixing. */
export const formatStewardFixGuidance = (eligibility: StewardEligibility, maxLines: number): string =>
  [
    "## Bounded In-Place Steward Mode (Workflow v2.1)",
    `This fix is eligible for a fast bounded repair (<= ${maxLines} changed lines across: ${eligibility.allowedFiles.join(", ")}).`,
    "- Edit ONLY the anchored files above to fix the blocking review findings.",
    "- NEVER edit rule files, strict-risk files, or weaken/skip/delete any tests.",
    "- Keep the diff minimal and surgical so delta re-review approves immediately.",
  ].join("\n");

/** Evaluates Steward eligibility for a `review` → `fix` run using the project's WorkflowConfig + risk policy. */
export const evaluateCardSteward = (p: {
  readonly repoRoot: string;
  readonly risk: RiskLevel;
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly strictPaths?: ReadonlySet<string>;
  readonly baseRef?: string;
}): Effect.Effect<{ readonly eligibility: StewardEligibility; readonly maxLines: number; readonly strictPaths: ReadonlySet<string> } | null> =>
  Effect.gen(function* () {
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    const findingFiles = [...new Set(p.findings.map((f) => f.file).filter((f): f is string => typeof f === "string" && f !== ""))];
    let strictSet = new Set<string>(p.strictPaths ?? []);
    let effectiveRiskLevel = p.risk;
    if (p.baseRef !== undefined && findingFiles.length > 0) {
      const evaluated = yield* Effect.promise(() => strictPathsAtRef(p.repoRoot, p.baseRef!, findingFiles));
      effectiveRiskLevel = stricterRisk(effectiveRiskLevel, evaluated.level);
      for (const sp of evaluated.strictPaths) strictSet.add(sp);
    }
    const eligibility = evaluateStewardEligibility({
      risk: effectiveRiskLevel,
      config: cfg.review,
      findings: p.findings,
      strictPaths: strictSet,
    });
    return { eligibility, maxLines: cfg.review.stewardMaxLines, strictPaths: strictSet };
  });

/** Post-fix deterministic verification of a Steward-bounded fix turn (C0 guardrails; fail-closed, includes untracked files — M7). */
export const validateStewardFixOnWorktree = async (p: {
  readonly worktreePath: string;
  readonly beforeSha: string;
  readonly allowedFiles: ReadonlyArray<string>;
  readonly maxLines: number;
  readonly strictPaths?: ReadonlySet<string>;
}): Promise<{ readonly accepted: boolean; readonly reason?: string }> => {
  try {
    const [namesOut, diffOut, numstatOut, untrackedOut] = await Promise.all([
      safeGit(p.worktreePath, ["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--name-only", p.beforeSha], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }),
      safeGit(p.worktreePath, ["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--unified=0", p.beforeSha], { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }),
      safeGit(p.worktreePath, ["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--numstat", p.beforeSha], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }),
      safeGit(p.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }),
    ]);
    const trackedFiles = namesOut.stdout.trim().split("\n").filter(Boolean);
    const untrackedFiles = untrackedOut.stdout
      .split("\0")
      .filter((f) => f !== "" && !f.startsWith(".aftermath/"));
    const changedFiles = [...new Set([...trackedFiles, ...untrackedFiles])];

    let addedLines = 0;
    let removedLines = 0;
    for (const line of numstatOut.stdout.trim().split("\n").filter(Boolean)) {
      const [a, r] = line.split("\t");
      const ai = Number.parseInt(a ?? "0", 10);
      const ri = Number.parseInt(r ?? "0", 10);
      if (Number.isFinite(ai)) addedLines += ai;
      if (Number.isFinite(ri)) removedLines += ri;
    }
    for (const rel of untrackedFiles) {
      const text = await readFile(join(p.worktreePath, rel), "utf8").catch(() => null);
      if (text === null) {
        return { accepted: false, reason: `unreadable untracked file: ${rel}` };
      }
      addedLines += text === "" ? 0 : text.split("\n").length;
    }

    const strictSet = new Set<string>(p.strictPaths ?? []);
    if (changedFiles.length > 0) {
      const policyCheck = await strictPathsAtRef(p.worktreePath, p.beforeSha, changedFiles, addedLines + removedLines);
      for (const sp of policyCheck.strictPaths) strictSet.add(sp);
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
      strictPaths: strictSet,
    });
    return res.accepted ? { accepted: true } : { accepted: false, reason: res.reason };
  } catch {
    return { accepted: false, reason: "could not verify steward diff" };
  }
};

/**
 * Runs planned Tier 0/1 checks in parallel with a Read-Only Review turn.
 * Writes SQLite attestations + CI step telemetry ONLY when the worktree remains clean.
 * Hardened against M1: NEVER swallows `Cause.interrupt` and cleans up cleanly before any mutation.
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
  readonly env?: Readonly<Record<string, string>>;
  readonly execCheck?: typeof runCheck;
}): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    // Opt-in only: do not run workflow-v2 parallel Tier 1 checks unless aftermath.workflow.json exists.
    if (!existsSync(join(p.repoRoot, WORKFLOW_CONFIG_FILE))) return;
    const clean = yield* Effect.promise(() => isGitWorktreeClean(p.worktreePath));
    if (!clean) return;

    const resolved = yield* resolveCardChecks({
      trustedRepoRoot: p.repoRoot,
      worktree: p.worktreePath,
      changedFiles: p.changedFiles,
      risk: p.risk,
      stage: "verify",
    }).pipe(
      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
    );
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
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed({ reuse: false as const }),
        ),
      );
      if (hit.reuse) continue;

      const started = Date.now();
      const outcome: CheckOutcome = yield* execute({
        cwd: check.dir === "" ? p.worktreePath : join(p.worktreePath, check.dir),
        command: check.command,
        sandbox: p.sandbox,
        ...(p.env === undefined ? {} : { env: p.env }),
        ...(check.def.timeoutMs === undefined ? {} : { timeoutMs: check.def.timeoutMs }),
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.succeed({ kind: "failed" as const, exitCode: 1, tail: "check runner error", timedOut: false }),
        ),
      );
      const durationMs = Date.now() - started;
      const passed = outcome.kind === "passed";

      // Re-verify worktree cleanliness AFTER each check before attesting (M1: never poison attestations).
      const stillClean = yield* Effect.promise(() => isGitWorktreeClean(p.worktreePath));
      if (stillClean) {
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
        }).pipe(
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
        );
      }

      yield* recordAndCompareStep({
        projectId: p.projectId,
        cardId: p.cardId,
        runKind: "verify",
        stepName: `verify:${check.def.id}`,
        wallMs: durationMs,
        status: passed ? "passed" : "failed",
      }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
      );
    }
  });

/**
 * Testing Trophy check (hardened against B2):
 *   - NEVER skips E2E for `strict`-risk cards or when `requireE2e === true`.
 *   - Requires `aftermath.workflow.json` AND verifies that EVERY planned Tier 0/1 check actually
 *     has a passing attestation on the exact current `HEAD^{tree}` (via `lookupReusablePass`)
 *     before skipping the per-card E2E turn.
 */
export const shouldSkipE2eViaTestingTrophy = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  readonly requireE2e?: boolean;
}): Effect.Effect<{ readonly skip: true; readonly line: string } | { readonly skip: false }, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (p.risk === "strict" || p.requireE2e === true) return { skip: false as const };
    if (!existsSync(join(p.repoRoot, WORKFLOW_CONFIG_FILE))) return { skip: false as const };
    const clean = yield* Effect.promise(() => isGitWorktreeClean(p.worktreePath));
    if (!clean) return { skip: false as const };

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
    if (plan.needsTestWritingTurn || plan.tier2PreMerge.length > 0 || plan.tier2DeferredPostMerge.length > 0) {
      return { skip: false as const };
    }
    // Never skip E2E when any applicable Tier 0/1 check could not run due to missing tool/env/service OR OS mismatch.
    const unrunnableTier01 = plan.skipped.some(
      (c) =>
        (c.def.tier === "fast" || c.def.tier === "integration") &&
        ((c.skipReason?.startsWith("environment:") ?? false) || (c.skipReason?.startsWith("requires OS ") ?? false)),
    );
    if (unrunnableTier01) return { skip: false as const };

    const requiredChecks = [...plan.tier0, ...plan.tier1Parallel];
    // Never claim "verified via Tier 0/1" when zero Tier 0/1 checks matched the changed files (e.g. Swift-only edits).
    if (requiredChecks.length === 0) return { skip: false as const };
    const treeSha = yield* Effect.promise(() => readGitTreeSha(p.worktreePath, "HEAD"));
    const blobs = yield* Effect.promise(() => readGitTreeBlobs(p.worktreePath, treeSha));
    const envFingerprint = computeEnvFingerprint();
    for (const check of requiredChecks) {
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
      if (!hit.reuse) return { skip: false as const };
    }

    return {
      skip: true as const,
      line: "Workflow v2.1 Testing Trophy: verified via attested Tier 0/1 passes; skipped per-card E2E turn.",
    };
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
  readonly childEligibleForSync?: (cardId: string) => Effect.Effect<boolean>;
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
        const { stdout } = await safeGit(p.parentWorktreePath, ["rev-parse", "HEAD"], { timeout: 5_000 });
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
      if (p.childEligibleForSync !== undefined) {
        const ok = yield* p.childEligibleForSync(child.cardId);
        if (!ok) continue;
      }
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
 * Syncs a stacked child card with its parent's newest committed HEAD (used both right after child
 * worktree creation so turn 1 starts with parent code, and when a child finishes a turn after a
 * previously deferred sync).
 */
export const syncStackedParentIntoChild = (p: {
  readonly projectId: string;
  readonly childCardId: string;
  readonly childWorktreePath: string;
  readonly parentWorktreeOf: (parentCardId: string) => Effect.Effect<string | null>;
  readonly childHasLiveRun: boolean;
  readonly childTitle: string;
}): Effect.Effect<
  { readonly synced: boolean; readonly conflict: WorkflowWakeNotice | null },
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const entry = yield* StackDb.getStackEntry(p.childCardId).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (entry === null) return { synced: false, conflict: null };
    const parentWt = yield* p.parentWorktreeOf(entry.parentCardId);
    if (parentWt === null || !existsSync(parentWt)) return { synced: false, conflict: null };
    const parentSha = yield* Effect.promise(async () => {
      try {
        const { stdout } = await safeGit(parentWt, ["rev-parse", "HEAD"], { timeout: 5_000 });
        return stdout.trim();
      } catch {
        return "";
      }
    });
    if (parentSha === "" || entry.parentSyncedSha === parentSha) return { synced: false, conflict: null };
    const nowIso = new Date().toISOString();
    const res = yield* Effect.promise(() =>
      syncParentIntoChildAtBoundary({
        childWorktree: p.childWorktreePath,
        parentSha,
        childHasLiveRun: p.childHasLiveRun,
      }),
    );
    if (res.kind === "merged" || res.kind === "up-to-date") {
      yield* StackDb.upsertStackEntry({
        ...entry,
        parentSyncedSha: parentSha,
        updatedAt: nowIso,
      }).pipe(Effect.catchCause(() => Effect.void));
      return { synced: res.kind === "merged", conflict: null };
    }
    if (res.kind === "conflict") {
      return {
        synced: false,
        conflict: {
          kind: "stack-conflict",
          projectId: p.projectId,
          cardId: p.childCardId,
          goalId: null,
          title: p.childTitle,
          summary: `Stack sync with parent ${entry.parentCardId} conflicted in: ${res.conflictedFiles.slice(0, 4).join(", ")}`,
          at: nowIso,
        },
      };
    }
    return { synced: false, conflict: null };
  });

/**
 * Runs hidden holdout verification checks configured via `aftermath.workflow.json` (`hiddenChecksDir`)
 * strictly outside the repository and inside sandbox-denied `dataDir` (when supplied), returning
 * sanitized output (never leaking hidden paths or test sources). Fail-closed on config/sandbox errors (B3).
 */
export const runHiddenHoldoutChecks = (p: {
  readonly repoRoot: string;
  readonly dataDir?: string | undefined;
  readonly treePath: string;
  readonly sandbox: SandboxPolicy | undefined;
  readonly execCheck?: typeof runCheck;
}): Effect.Effect<{ readonly passed: boolean; readonly label?: string; readonly sanitizedNote?: string }> =>
  Effect.gen(function* () {
    if (!existsSync(join(p.repoRoot, WORKFLOW_CONFIG_FILE))) return { passed: true };
    const cfg = yield* loadWorkflowConfig(p.repoRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) {
      return {
        passed: false,
        label: "hidden-checks",
        sanitizedNote: `Workflow configuration error prevented hidden verification (${cfg === null ? "unreadable" : cfg.error}).`,
      };
    }
    const hiddenDir = cfg.hiddenChecksDir;
    if (hiddenDir === undefined || hiddenDir.trim() === "") return { passed: true };

    const boundary = assertHiddenDirOutsideRepo({
      hiddenDir,
      repoRoot: p.repoRoot,
      cardWorktree: p.treePath,
      ...(p.dataDir === undefined ? {} : { dataDir: p.dataDir }),
    });
    if (!boundary.safe) {
      return {
        passed: false,
        label: "hidden-checks",
        sanitizedNote: `Hidden check configuration refused: ${boundary.reason}`,
      };
    }
    if (p.sandbox === undefined) {
      return {
        passed: false,
        label: "hidden-checks",
        sanitizedNote: "Hidden verification checks require an active harness sandbox.",
      };
    }
    const loaded = yield* Effect.promise(() => loadHiddenChecks(boundary.resolved));
    if (!loaded.ok) {
      return {
        passed: false,
        label: "hidden-checks",
        sanitizedNote: `Hidden checks could not be loaded: ${loaded.error}`,
      };
    }

    // Grant read-only access to the resolved hiddenDir ONLY for this harness check execution
    // (never writable, never exposed to card agent sandboxes).
    const hiddenSandbox: SandboxPolicy = {
      ...p.sandbox,
      allowRead: [...new Set([...p.sandbox.allowRead, boundary.resolved])],
      denyWrite: [...new Set([...p.sandbox.denyWrite, boundary.resolved])],
    };

    const execute = p.execCheck ?? runCheck;
    for (const def of loaded.checks) {
      const outcome = yield* execute({
        cwd: p.treePath,
        command: def.command,
        sandbox: hiddenSandbox,
        ...(def.timeoutMs === undefined ? {} : { timeoutMs: def.timeoutMs }),
      });
      if (outcome.kind === "failed") {
        const sanitized = sanitizeHiddenCheckOutput(outcome.tail, boundary.resolved);
        return {
          passed: false,
          label: `hidden:${def.id}`,
          sanitizedNote: `Hidden verification check "${def.label}" failed:\n${sanitized}`,
        };
      }
    }
    return { passed: true };
  });

/**
 * Acquires a detached fixed-path warm worktree slot for merge verification when enabled in
 * `aftermath.workflow.json` (M2: resolves realRoot to prevent symlink rejection, uses detached HEAD
 * so zero local branches leak).
 */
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
    readonly preserveOnReset: ReadonlyArray<string>;
    readonly release: (poisoned: boolean) => Effect.Effect<void, never, SqlClient.SqlClient>;
  } | null,
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const realRoot = realpathOrSelf(p.repoRoot);
    if (!existsSync(join(realRoot, WORKFLOW_CONFIG_FILE))) return null;
    const cfg = yield* loadWorkflowConfig(realRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) return null;
    const maxSlots = cfg.maxWarmSlots ?? 4;
    if (maxSlots <= 0) return null;
    const slotsRoot = join(realRoot, ".aftermath", "slots");
    const slot = yield* acquireWorktreeSlot({
      projectId: p.projectId,
      repoRoot: realRoot,
      slotsRoot,
      cardId: p.cardId,
      baseRef: p.commitSha,
      maxSlots,
      preserveOnReset: cfg.preserveOnReset,
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (slot === null) return null;
    return {
      slotId: slot.slotId,
      path: slot.path,
      preserveOnReset: cfg.preserveOnReset,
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

export interface WorkflowHeavyCheckCandidate {
  readonly id: string;
  readonly label: string;
  readonly dir: string;
  /** Command to run on the merged tree (may expand `{files}`/`{dirs}`, capped at 4000 chars). */
  readonly command: string;
  /** Unexpanded base command (`def.command`) used for runner placement (`configured`) and `mainRedWhy`. */
  readonly baseCommand: string;
  readonly timeoutMs?: number;
  readonly os?: ReadonlyArray<CheckOs>;
  readonly requires?: ReadonlyArray<string>;
}

export type PreMergeHeavyChecksResult =
  | {
      readonly kind: "ok";
      readonly checks: ReadonlyArray<WorkflowHeavyCheckCandidate>;
      /** Skip notes to surface on the card via `checkSkipped` (invalid config, deleted targets). */
      readonly skips: ReadonlyArray<string>;
    }
  | {
      /** Unexpected internal error while loading/planning heavy checks: card must wait & retry, never merge unchecked. */
      readonly kind: "error";
      readonly reason: string;
    };

export type LocalHeavyCapabilityResult =
  | { readonly kind: "ok" }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "wait"; readonly reason: string };

const COMMAND_PATH_FLAG_RE =
  /(?:^|\s)(?:--(?:package-path|manifest-path|prefix|cwd|dir)(?:=|\s+)|-C\s+)(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
const DIRECT_SCRIPT_RE =
  /(?:^|&&|\|\||;)\s*(?:node|sh|bash|zsh|python3?)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&-]+[^\s;|&]*))/g;

const cleanRelativeTarget = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.startsWith("$") || trimmed.startsWith("~")) {
    return null;
  }
  if (/[*?[\]{}]/.test(trimmed)) return null;
  const norm = normalize(trimmed.replace(/\\/g, "/").replace(/^\.\//, ""));
  if (norm === "." || norm === "" || norm.startsWith("..") || norm.startsWith("/")) return null;
  return norm;
};

const staticGlobPrefix = (pattern: string): string => {
  const segs = pattern.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
  const kept: string[] = [];
  for (const s of segs) {
    if (s === "" || /[*?[\]{}]/.test(s)) break;
    kept.push(s);
  }
  return kept.join("/");
};

/** Checks whether a repo-relative file or directory existed in commit `ref` (e.g. pre-merge `targetSha`). */
const pathExistedAtRef = async (repoRoot: string, ref: string, rel: string): Promise<boolean> => {
  const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (clean === "" || clean === "." || clean.startsWith("..") || clean.startsWith("/")) return false;
  try {
    await safeGit(repoRoot, ["cat-file", "-e", `${ref}:${clean}`], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
};

/**
 * Detects when a check's target directory, command path target, or entire scoped `inputs` component
 * was genuinely deleted by the merge: it MUST have existed in the pre-merge `main` commit (`targetSha`)
 * AND no longer exist in the merged tree (`treePath`). Paths that never existed in `main` (e.g. build
 * outputs like `dist/smoke.js`, `--prefix out/pkg`, or subshell-relative `cd src && node tools/x.js`)
 * never skip the check.
 */
export const missingHeavyCheckTarget = async (p: {
  readonly treePath: string;
  readonly def: WorkflowCheckDef;
  readonly changedFiles: ReadonlyArray<string>;
  readonly existedInBase: (rel: string) => Promise<boolean>;
}): Promise<string | null> => {
  const dir = p.def.dir ?? "";
  if (dir !== "" && !existsSync(join(p.treePath, dir)) && (await p.existedInBase(dir))) {
    return `directory "${dir}" no longer exists in merged tree`;
  }

  const checkRel = async (raw: string): Promise<string | null> => {
    const rel = cleanRelativeTarget(raw);
    if (rel === null) return null;
    if (existsSync(join(p.treePath, rel))) return null;
    if (dir !== "" && existsSync(join(p.treePath, dir, rel))) return null;
    const existed =
      (await p.existedInBase(rel)) ||
      (dir !== "" && (await p.existedInBase(normalize(join(dir, rel)).replace(/\\/g, "/"))));
    return existed ? rel : null;
  };

  for (const m of p.def.command.matchAll(COMMAND_PATH_FLAG_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    const missing = await checkRel(raw);
    if (missing !== null) return `target "${missing}" no longer exists in merged tree`;
  }
  for (const m of p.def.command.matchAll(DIRECT_SCRIPT_RE)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    if (!raw.includes("/")) continue;
    const missing = await checkRel(raw);
    if (missing !== null) return `script "${missing}" no longer exists in merged tree`;
  }

  if (p.def.inputs !== undefined && p.def.inputs.length > 0 && p.changedFiles.length > 0) {
    const matchingFiles = p.changedFiles.filter((f) => matchesAnyGlob(f, p.def.inputs));
    if (matchingFiles.length > 0 && matchingFiles.every((f) => !existsSync(join(p.treePath, f)))) {
      const prefixes = p.def.inputs.map(staticGlobPrefix);
      if (prefixes.every((pref) => pref !== "" && !existsSync(join(p.treePath, pref)))) {
        let allExistedInBase = true;
        for (const pref of prefixes) {
          if (!(await p.existedInBase(pref))) {
            allExistedInBase = false;
            break;
          }
        }
        if (allExistedInBase) {
          const unique = [...new Set(prefixes)];
          return `target "${unique.join(", ")}" no longer exists in merged tree`;
        }
      }
    }
  }
  return null;
};

/** Checks OS compatibility for a heavy check placed on `this-mac` (never called for remote runner placements). */
export const checkLocalHeavyOs = (
  check: Pick<WorkflowHeavyCheckCandidate, "label" | "os">,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  if (check.os === undefined || check.os.length === 0) return null;
  if (check.os.includes(platform as CheckOs)) return null;
  return `Workflow heavy check skipped: ${check.label} (requires OS ${check.os.join("/")}, current is ${platform})`;
};

/**
 * Probes `env:`, `cmd:`, and `tcp:` requirements for a heavy check placed on `this-mac` AFTER
 * dependency installation (`installInto`) and `pinEnv` preparation.
 * - Missing `env:` or `cmd:` -> `skip` (surfaced via `checkSkipped` on the card).
 * - Unreachable `tcp:` service or unexpected probe error -> `wait` (card waits & retries, never merges unchecked).
 */
export const probeLocalHeavyRequirements = async (p: {
  readonly check: Pick<WorkflowHeavyCheckCandidate, "label" | "dir" | "requires">;
  readonly treePath: string;
  readonly extraPath?: string;
  readonly probe?: Pick<CapabilityProbe, "fileExists" | "tcpListening" | "hasCommand">;
}): Promise<LocalHeavyCapabilityResult> => {
  const reqs = p.check.requires ?? [];
  if (reqs.length === 0) return { kind: "ok" };
  const fileExistsFn = p.probe?.fileExists ?? (async (rel: string) => existsSync(join(p.treePath, rel)));
  const tcpFn = p.probe?.tcpListening ?? ((host: string, port: number) => probeService({ kind: "tcp", host, port }));
  const cmdFn =
    p.probe?.hasCommand ??
    ((bin: string) =>
      commandAvailableInWorktree(p.treePath, bin, {
        ...(p.check.dir !== "" ? { dir: p.check.dir } : {}),
        ...(p.extraPath !== undefined ? { extraPath: p.extraPath } : {}),
      }));

  try {
    for (const req of reqs) {
      if (req.startsWith("env:")) {
        const rel = req.slice(4);
        if (!(await fileExistsFn(rel))) {
          return { kind: "skip", reason: `Workflow heavy check skipped: ${p.check.label} (missing env file ${rel})` };
        }
      } else if (req.startsWith("tcp:")) {
        const spec = req.slice(4);
        const at = spec.lastIndexOf(":");
        const host = at === -1 ? "127.0.0.1" : spec.slice(0, at);
        const port = Number(at === -1 ? spec : spec.slice(at + 1));
        if (!Number.isInteger(port) || port < 1 || port > 65535 || !(await tcpFn(host, port))) {
          return {
            kind: "wait",
            reason: `Workflow heavy check "${p.check.label}" waiting for required service at ${host}:${port}`,
          };
        }
      } else if (req.startsWith("cmd:")) {
        const bin = req.slice(4);
        if (!(await cmdFn(bin))) {
          return { kind: "skip", reason: `Workflow heavy check skipped: ${p.check.label} (required tool "${bin}" not installed)` };
        }
      }
    }
    return { kind: "ok" };
  } catch (err) {
    return {
      kind: "wait",
      reason: `Workflow heavy check "${p.check.label}" failed requirement probe: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
};

/**
 * Resolves `tier2PreMerge` heavy check candidates declared in `aftermath.workflow.json` WITHOUT
 * probing local OS or `requires` yet, so `mergeOne` can choose runner placement first and probe
 * local `cmd:` / `env:` / `tcp:` after dependency installation.
 */
export const resolvePreMergeHeavyChecks = (p: {
  readonly repoRoot: string;
  readonly treePath: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  /** Pre-merge `main` commit SHA used to verify a missing target genuinely existed before this merge. */
  readonly targetSha?: string;
}): Effect.Effect<PreMergeHeavyChecksResult> =>
  Effect.gen(function* () {
    const realRoot = realpathOrSelf(p.repoRoot);
    if (!existsSync(join(realRoot, WORKFLOW_CONFIG_FILE))) {
      return { kind: "ok" as const, checks: [], skips: [] };
    }
    const cfg = yield* loadWorkflowConfig(realRoot);
    if (isWorkflowConfigError(cfg)) {
      return {
        kind: "ok" as const,
        checks: [],
        skips: [`Workflow heavy checks skipped: invalid ${cfg.file} (${cfg.error})`],
      };
    }
    const knownUnitDirs = yield* Effect.promise(() => discoverUnitDirs(p.treePath));
    const unitNameByPath = yield* Effect.promise(() => discoverUnitNames(p.treePath, knownUnitDirs));
    const resolved = yield* Effect.promise(() =>
      resolveWorkflowChecks({
        config: cfg,
        changedFiles: p.changedFiles,
        risk: p.risk,
        stage: "merge",
        deferCapabilities: true,
        probe: {
          platform: process.platform,
          fileExists: async (rel) => existsSync(join(p.treePath, rel)),
          tcpListening: async () => true,
          hasCommand: async () => true,
        },
        knownUnitDirs,
        unitNameByPath,
      }),
    );
    const plan = planVerification({
      config: cfg,
      risk: p.risk,
      checks: resolved,
      changedFiles: p.changedFiles,
    });
    const baseRef = p.targetSha ?? "HEAD";
    const baseExistsCache = new Map<string, boolean>();
    const existedInBase = async (rel: string): Promise<boolean> => {
      const key = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      const cached = baseExistsCache.get(key);
      if (cached !== undefined) return cached;
      const exists = await pathExistedAtRef(realRoot, baseRef, key);
      baseExistsCache.set(key, exists);
      return exists;
    };
    const checks: WorkflowHeavyCheckCandidate[] = [];
    const skips: string[] = [];
    for (const check of plan.tier2PreMerge) {
      const missingTarget = yield* Effect.promise(() =>
        missingHeavyCheckTarget({
          treePath: p.treePath,
          def: check.def,
          changedFiles: p.changedFiles,
          existedInBase,
        }),
      );
      if (missingTarget !== null) {
        skips.push(`Workflow heavy check skipped: ${check.label} (${missingTarget})`);
        continue;
      }
      checks.push({
        id: check.def.id,
        label: check.label,
        dir: check.dir,
        command: check.command,
        baseCommand: check.def.command,
        ...(check.def.timeoutMs !== undefined ? { timeoutMs: check.def.timeoutMs } : {}),
        ...(check.def.os !== undefined && check.def.os.length > 0 ? { os: check.def.os } : {}),
        ...(check.def.requires !== undefined && check.def.requires.length > 0 ? { requires: check.def.requires } : {}),
      });
    }
    return { kind: "ok" as const, checks, skips };
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed<PreMergeHeavyChecksResult>({
            kind: "error",
            reason: `Workflow heavy checks failed unexpectedly: ${Cause.pretty(cause).split("\n")[0] ?? "internal error"}`,
          }),
    ),
  );

/**
 * Prepares JS/TS dependencies (cloning root + workspace `node_modules` from the project checkout
 * or running frozen-lockfile install via `prepareDependencies`) inside a freshly reset warm slot.
 * Non-JS repos (no tracked `package.json`) return `{ ok: true, kind: "none" }` immediately.
 */
export const prepareSlotDependencies = (p: {
  readonly repoRoot: string;
  readonly slotPath: string;
  readonly packageManager?: ProjectPackageManager;
  readonly installDeps?: (spec: DepsSpec) => Effect.Effect<DepsOutcome>;
}): Effect.Effect<
  | { readonly ok: true; readonly kind: "none" | "cloned" | "installed" | "guarded" }
  | { readonly ok: false; readonly reason: string }
> =>
  Effect.gen(function* () {
    const realRoot = realpathOrSelf(p.repoRoot);
    const git = Option.getOrNull(yield* harnessGit(realRoot).pipe(Effect.option));
    if (git === null) return { ok: false as const, reason: "repository is not a usable git checkout" };

    const list = (at: string, args: ReadonlyArray<string>) =>
      git.records(at, ["ls-files", "-z", ...args]).pipe(
        Effect.map((files): ReadonlyArray<string> | null => files),
        Effect.orElseSucceed(() => null),
      );
    const packageJsons = ["--", ":(glob)**/package.json"];
    const mergedPackages = yield* list(p.slotPath, packageJsons);
    if (mergedPackages !== null && mergedPackages.length === 0) {
      return { ok: true as const, kind: "none" as const };
    }
    const rootPackages = yield* list(git.realRoot, packageJsons);
    const mergedSymlinks = yield* git.records(p.slotPath, ["ls-files", "-s", "-z"]).pipe(
      Effect.map((rows): ReadonlyArray<string> | null =>
        rows.flatMap((row) => (row.startsWith("120000 ") ? [row.slice(row.indexOf("\t") + 1)] : [])),
      ),
      Effect.orElseSucceed(() => null),
    );
    const outcome = yield* (p.installDeps ?? prepareDependencies)({
      root: git.realRoot,
      mergePath: p.slotPath,
      mergedPackages,
      mergedSymlinks,
      rootPackages,
      ...(p.packageManager === undefined ? {} : { packageManager: p.packageManager }),
    });
    if (outcome.kind === "failed") {
      return { ok: false as const, reason: outcome.reason };
    }
    return { ok: true as const, kind: outcome.kind };
  });

/** Resolves the checkout's pinned package-manager env for sandboxed checks in `slotPath`. */
export const pinnedSlotEnv = async (
  repoRoot: string,
  slotPath: string,
): Promise<{ readonly ok: true; readonly env: Record<string, string> } | { readonly ok: false; readonly reason: string }> => {
  const realRoot = realpathOrSelf(repoRoot);
  return sandboxedPinnedEnv(await resolveProjectManager(realRoot), realRoot, slotPath);
};

/**
 * Executes deferred `post-merge` / heavy checks asynchronously after a card lands on `main` when
 * `aftermath.workflow.json` enables `merge.optimisticPostMerge: true`. Runs in an isolated warm
 * slot (installing deps via `prepareSlotDependencies` with `projectEnv` + `pinnedSlotEnv` +
 * `checkCacheEnv`, always purged on release), masks secrets in failure details, and NEVER triggers
 * `autoRevert` on harness, pin, install, or runner errors.
 */
export const runPostMergeDeferredChecks = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly repoRoot: string;
  readonly mergedSha: string;
  readonly mainRef: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  readonly packageManager?: ProjectPackageManager;
  readonly projectEnv?: ProjectRunEnv;
  readonly pinnedCheckEnv?: (
    root: string,
    tree: string,
  ) => Promise<{ readonly ok: true; readonly env: Record<string, string> } | { readonly ok: false; readonly reason: string }>;
  readonly sandboxFor: (treePath: string) => Effect.Effect<SandboxPolicy | undefined>;
  readonly installDeps?: (spec: DepsSpec) => Effect.Effect<DepsOutcome>;
  readonly execCheck?: typeof runCheck;
}): Effect.Effect<
  | { readonly ran: false }
  | { readonly ran: true; readonly passed: true; readonly checkCount: number }
  | { readonly ran: true; readonly passed: false; readonly failedCheck: string; readonly detail: string; readonly autoRevert: boolean },
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const realRoot = realpathOrSelf(p.repoRoot);
    if (!existsSync(join(realRoot, WORKFLOW_CONFIG_FILE))) return { ran: false as const };
    const cfg = yield* loadWorkflowConfig(realRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg) || !cfg.merge.optimisticPostMerge) {
      return { ran: false as const };
    }

    const slot = yield* acquireMergeWarmSlot({
      projectId: p.projectId,
      repoRoot: realRoot,
      cardId: p.cardId,
      commitSha: p.mergedSha,
      mainRef: p.mainRef,
    });
    if (slot === null) return { ran: false as const };

    return yield* Effect.gen(function* () {
      const depsReady = yield* prepareSlotDependencies({
        repoRoot: realRoot,
        slotPath: slot.path,
        ...(p.packageManager === undefined ? {} : { packageManager: p.packageManager }),
        ...(p.installDeps === undefined ? {} : { installDeps: p.installDeps }),
      });
      if (!depsReady.ok) {
        // Harness/dependency setup failure must NEVER auto-revert a landed merge commit!
        return {
          ran: true as const,
          passed: false as const,
          failedCheck: "dependencies",
          detail: depsReady.reason,
          autoRevert: false,
        };
      }

      const pin = yield* Effect.promise(() => (p.pinnedCheckEnv ?? pinnedSlotEnv)(realRoot, slot.path));
      if (!pin.ok) {
        return {
          ran: true as const,
          passed: false as const,
          failedCheck: "package-manager",
          detail: pin.reason,
          autoRevert: false,
        };
      }

      const resolved = yield* resolveCardChecks({
        trustedRepoRoot: realRoot,
        worktree: slot.path,
        changedFiles: p.changedFiles,
        risk: p.risk,
        stage: "post-merge",
      }).pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (resolved === null || !resolved.ok) return { ran: false as const };

      const toRun = resolved.checks.filter((c) => c.skipReason === null && (c.def.tier === "heavy" || c.def.runOn?.includes("post-merge") === true));
      if (toRun.length === 0) return { ran: false as const };

      const sandbox = yield* p.sandboxFor(slot.path).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
      if (sandbox === undefined) {
        return {
          ran: true as const,
          passed: false as const,
          failedCheck: toRun[0]!.label,
          detail: "Post-merge verification sandbox unavailable.",
          autoRevert: false,
        };
      }

      const execute = p.execCheck ?? runCheck;
      const treeSha = yield* Effect.promise(() => readGitTreeSha(slot.path, "HEAD").catch(() => ""));
      const blobs = treeSha === "" ? [] : yield* Effect.promise(() => readGitTreeBlobs(slot.path, treeSha).catch(() => []));
      const envFingerprint = computeEnvFingerprint({ extra: { trustTier: "merge-clean" } });
      const mergedEnv = { ...p.projectEnv?.env, ...checkCacheEnv(slot.path), ...pin.env };
      const secrets = p.projectEnv?.secretValues ?? [];

      for (const check of toRun) {
        const started = Date.now();
        let runnerError = false;
        const outcome = yield* execute({
          cwd: check.dir === "" ? slot.path : join(slot.path, check.dir),
          command: check.command,
          sandbox,
          env: mergedEnv,
          ...(check.def.timeoutMs === undefined ? {} : { timeoutMs: check.def.timeoutMs }),
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            runnerError = true;
            return Effect.succeed({ kind: "failed" as const, exitCode: 1, tail: "post-merge check runner error", timedOut: false });
          }),
        );
        const durationMs = Date.now() - started;
        const passed = outcome.kind === "passed";

        yield* recordAndCompareStep({
          projectId: p.projectId,
          cardId: p.cardId,
          runKind: "post-merge",
          stepName: `post-merge:${check.def.id}`,
          wallMs: durationMs,
          status: passed ? "passed" : "failed",
        }).pipe(Effect.asVoid, Effect.catchCause(() => Effect.void));

        if (treeSha !== "" && !runnerError) {
          const inputsHash = computeInputsHash({ command: check.command, dir: check.dir, inputs: check.def.inputs, blobs });
          yield* saveCheckAttestation({
            projectId: p.projectId,
            cardId: p.cardId,
            treeSha,
            baseSha: p.mergedSha,
            checkId: check.def.id,
            inputsHash,
            envFingerprint,
            status: passed ? "passed" : "failed",
            durationMs,
          }).pipe(Effect.catchCause(() => Effect.void));
        }

        if (!passed) {
          const rawDetail = outcome.kind === "failed" ? outcome.tail : "post-merge check failed";
          return {
            ran: true as const,
            passed: false as const,
            failedCheck: check.label,
            detail: maskSecrets(rawDetail, secrets),
            // Runner/harness crashes must NEVER auto-revert a landed merge commit.
            autoRevert: !runnerError && cfg.merge.autoRevertOnMainRed,
          };
        }
      }
      return { ran: true as const, passed: true as const, checkCount: toRun.length };
    }).pipe(Effect.ensuring(slot.release(true)));
  });

const runGitMergeFileDiff3 = async (base: string, ours: string, theirs: string): Promise<string | null> => {
  const dir = await mkdtemp(join(tmpdir(), "aftermath-conflict-"));
  try {
    const basePath = join(dir, "base");
    const oursPath = join(dir, "ours");
    const theirsPath = join(dir, "theirs");
    await Promise.all([writeFile(basePath, base, "utf8"), writeFile(oursPath, ours, "utf8"), writeFile(theirsPath, theirs, "utf8")]);
    try {
      const { stdout } = await execFileAsync("git", ["merge-file", "-p", "--diff3", oursPath, basePath, theirsPath], {
        env: safeGitEnv(),
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
        encoding: "utf8",
      });
      return stdout;
    } catch (err) {
      const e = err as { readonly code?: unknown; readonly stdout?: unknown };
      if (typeof e.code === "number" && e.code > 0 && e.code < 128 && typeof e.stdout === "string") {
        return e.stdout;
      }
      return null;
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};

const countDiffLineDelta = (before: string, after: string): { readonly added: number; readonly removed: number } => {
  const a = before.split("\n");
  const b = after.split("\n");
  const freq = new Map<string, number>();
  for (const line of a) freq.set(line, (freq.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of b) {
    const c = freq.get(line) ?? 0;
    if (c > 0) {
      freq.set(line, c - 1);
      matched += 1;
    }
  }
  return { added: Math.max(0, b.length - matched), removed: Math.max(0, a.length - matched) };
};

interface UnmergedFileStages {
  readonly mode: string;
  readonly stage1Sha?: string;
  readonly stage2Sha?: string;
  readonly stage3Sha?: string;
}

const parseUnmergedIndexEntries = (nulOutput: string): Map<string, UnmergedFileStages> | null => {
  const map = new Map<string, UnmergedFileStages>();
  for (const record of nulOutput.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab === -1) return null;
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const relPath = record.slice(tab + 1);
    const mode = meta[0] ?? "";
    const sha = meta[1] ?? "";
    const stage = Number(meta[2] ?? "0");
    if (mode !== "100644" && mode !== "100755") {
      // Refuse symlinks (120000), submodules (160000), or unknown modes!
      return null;
    }
    const existing = map.get(relPath) ?? { mode };
    if (stage === 1) map.set(relPath, { ...existing, mode, stage1Sha: sha });
    else if (stage === 2) map.set(relPath, { ...existing, mode, stage2Sha: sha });
    else if (stage === 3) map.set(relPath, { ...existing, mode, stage3Sha: sha });
  }
  return map;
};

const readBlobText = async (repoRoot: string, blobSha: string): Promise<string | null> => {
  try {
    const { stdout } = await safeGit(repoRoot, ["cat-file", "-p", blobSha], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
    });
    if (stdout.includes("\0")) return null;
    return stdout;
  } catch {
    return null;
  }
};

export type DetachedConflictResolution =
  | {
      readonly resolved: true;
      readonly resolvedTreeSha: string;
      readonly stats: ConflictResolutionStats;
      readonly maxLines: number;
      readonly strictPaths: ReadonlySet<string>;
    }
  | { readonly resolved: false; readonly reason: string };

/**
 * Bounded, deterministic, C0-safe in-queue mechanical conflict resolver (hardened against B5, B6, m1).
 *
 * Operates PURELY in git's object database via a temporary `GIT_INDEX_FILE` (`git read-tree -m`,
 * `git hash-object -w`, `git update-index --cacheinfo`, `git write-tree`):
 *   - NEVER writes to the card worktree or mutates the card's branch `HEAD` (`approvalCovers` stays
 *     100% intact across any retry, wait, or restart).
 *   - Evaluates `.aftermath-risk.json` at BOTH `baseSha` AND `targetSha`, combined with the card's
 *     persisted/owner-raised risk (`cardRisk`), refusing ANY `strict` card or strict path.
 *   - Enforces regular-file git modes (`100644`/`100755` only), real diff-gate checks (`findSecrets` +
 *     `!isRuleFile`), and hunk-level `conflictFixerMaxLines` budget.
 */
export const resolveMechanicalConflictDetached = (p: {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly targetSha: string;
  readonly cardRisk: RiskLevel;
}): Effect.Effect<DetachedConflictResolution> =>
  Effect.gen(function* () {
    const realRoot = realpathOrSelf(p.repoRoot);
    // Opt-in only: never activate in-queue conflict resolution unless the project declares aftermath.workflow.json.
    if (!existsSync(join(realRoot, WORKFLOW_CONFIG_FILE))) {
      return { resolved: false as const, reason: "aftermath.workflow.json not configured" };
    }
    const cfg = yield* loadWorkflowConfig(realRoot).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (cfg === null || isWorkflowConfigError(cfg)) {
      return { resolved: false as const, reason: "workflow config unavailable" };
    }
    if (cfg.merge.conflictFixerMaxLines <= 0) {
      return { resolved: false as const, reason: "in-queue conflict fixer disabled in workflow config" };
    }
    if (p.cardRisk === "strict") {
      return { resolved: false as const, reason: "strict-risk card conflicts require full review" };
    }

    return yield* Effect.promise(async (): Promise<DetachedConflictResolution> => {
      const tmpDir = await mkdtemp(join(tmpdir(), "aftermath-merge-idx-"));
      const indexFile = join(tmpDir, "index");
      const idxEnv = { GIT_INDEX_FILE: indexFile };
      try {
        const mbOut = await safeGit(realRoot, ["merge-base", p.targetSha, p.headSha], { timeout: 10_000 });
        const mergeBase = mbOut.stdout.trim();
        if (mergeBase === "") {
          return { resolved: false, reason: "no common merge base between target and card" };
        }

        // Build 3-way merge index in temp file (stage 1 = mergeBase, stage 2 = headSha (ours), stage 3 = targetSha (theirs)).
        await safeGit(realRoot, ["read-tree", "-m", mergeBase, p.headSha, p.targetSha], { env: idxEnv, timeout: 15_000 });
        const unmergedOut = await safeGit(realRoot, ["ls-files", "--unmerged", "-z"], { env: idxEnv, timeout: 10_000 });
        const unmerged = parseUnmergedIndexEntries(unmergedOut.stdout);
        if (unmerged === null) {
          return { resolved: false, reason: "conflict touches symlink, submodule, or non-regular file" };
        }
        const conflictedFiles = [...unmerged.keys()].sort();
        if (conflictedFiles.length === 0) {
          return { resolved: false, reason: "no conflicted files found in merge index" };
        }

        // Evaluate card + conflicted-file risk at BOTH baseSha AND targetSha (fail-closed — B6).
        const cardChangedOut = await safeGit(realRoot, ["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--name-only", `${p.baseSha}..${p.headSha}`], {
          timeout: 10_000,
        });
        const cardChangedPaths = cardChangedOut.stdout.trim().split("\n").filter(Boolean);
        const allPaths = [...new Set([...cardChangedPaths, ...conflictedFiles])];
        const [baseRiskInfo, targetRiskInfo] = await Promise.all([
          strictPathsAtRef(realRoot, p.baseSha, allPaths),
          strictPathsAtRef(realRoot, p.targetSha, allPaths),
        ]);
        const strictPaths = new Set<string>([...baseRiskInfo.strictPaths, ...targetRiskInfo.strictPaths]);
        const effectiveCardRisk = stricterRisk(p.cardRisk, stricterRisk(baseRiskInfo.level, targetRiskInfo.level));

        const eligibility = canAutoResolveConflict({
          risk: effectiveCardRisk,
          config: cfg.merge,
          conflictedFiles,
          strictPaths,
        });
        if (!eligibility.eligible) {
          return { resolved: false, reason: eligibility.reason };
        }

        const resolvedContents = new Map<string, string>();
        const resolvedModes = new Map<string, string>();
        let totalAdded = 0;
        let totalRemoved = 0;
        const diffChunks: string[] = [];

        for (const relPath of conflictedFiles) {
          if (isRuleFile(relPath)) {
            return { resolved: false, reason: `conflict touches rule file: ${relPath}` };
          }
          const entry = unmerged.get(relPath)!;
          if (entry.stage2Sha === undefined || entry.stage3Sha === undefined) {
            return { resolved: false, reason: `delete/modify conflict in ${relPath}` };
          }
          const [baseText, oursText, theirsText] = await Promise.all([
            entry.stage1Sha === undefined ? Promise.resolve("") : readBlobText(realRoot, entry.stage1Sha),
            readBlobText(realRoot, entry.stage2Sha),
            readBlobText(realRoot, entry.stage3Sha),
          ]);
          if (baseText === null || oursText === null || theirsText === null) {
            return { resolved: false, reason: `binary or unreadable conflict in ${relPath}` };
          }
          const diff3Text = await runGitMergeFileDiff3(baseText, oursText, theirsText);
          if (diff3Text === null) {
            return { resolved: false, reason: `git merge-file failed for ${relPath}` };
          }
          const res = resolveMechanicalConflictText({
            filePath: relPath,
            baseText,
            oursText,
            theirsText,
            diff3Text,
          });
          if (!res.ok) {
            return { resolved: false, reason: `${relPath}: ${res.reason}` };
          }
          // Real secret diff-gate check on resolved content (B6).
          if (findSecrets(res.content).length > 0) {
            return { resolved: false, reason: `resolved content in ${relPath} triggered secret diff gate` };
          }
          // Measure conflict delta against the closer side so unrelated main edits don't penalize budget (m1).
          const dOurs = countDiffLineDelta(oursText, res.content);
          const dTheirs = countDiffLineDelta(theirsText, res.content);
          const delta = dOurs.added + dOurs.removed <= dTheirs.added + dTheirs.removed ? dOurs : dTheirs;
          totalAdded += delta.added;
          totalRemoved += delta.removed;
          if (totalAdded + totalRemoved > cfg.merge.conflictFixerMaxLines) {
            return {
              resolved: false,
              reason: `mechanical resolution exceeds conflictFixerMaxLines (${cfg.merge.conflictFixerMaxLines})`,
            };
          }
          resolvedContents.set(relPath, res.content);
          resolvedModes.set(relPath, entry.mode);
          diffChunks.push(`--- a/${relPath}\n+++ b/${relPath}\n+${res.content.split("\n").join("\n+")}`);
        }

        const stats: ConflictResolutionStats = {
          conflictedFiles,
          modifiedFiles: conflictedFiles,
          addedLines: totalAdded,
          removedLines: totalRemoved,
          resolvedContents,
          unifiedDiff: diffChunks.join("\n"),
          diffGatesPassed: true,
          checksPassed: true,
        };
        const verified = verifyConflictResolution({
          stats,
          maxLines: cfg.merge.conflictFixerMaxLines,
          strictPaths,
        });
        if (!verified.accepted) {
          return { resolved: false, reason: verified.reason };
        }

        // Write resolved blobs to object DB & update temp index (card worktree & branch stay 100% untouched!).
        for (const relPath of conflictedFiles) {
          const content = resolvedContents.get(relPath)!;
          const mode = resolvedModes.get(relPath)!;
          const blobSha = (await safeGitStdin(realRoot, ["hash-object", "-w", "--stdin"], content, idxEnv)).trim();
          if (!/^[0-9a-f]{40,64}$/.test(blobSha)) {
            return { resolved: false, reason: `failed to hash resolved blob for ${relPath}` };
          }
          await safeGit(realRoot, ["update-index", "--cacheinfo", `${mode},${blobSha},${relPath}`], {
            env: idxEnv,
            timeout: 10_000,
          });
        }

        const remainingUnmerged = await safeGit(realRoot, ["ls-files", "--unmerged", "-z"], { env: idxEnv, timeout: 10_000 });
        if (remainingUnmerged.stdout.trim() !== "") {
          return { resolved: false, reason: "unresolved entries remain in merge index" };
        }
        const treeOut = await safeGit(realRoot, ["write-tree"], { env: idxEnv, timeout: 10_000 });
        const resolvedTreeSha = treeOut.stdout.trim();
        if (!/^[0-9a-f]{40,64}$/.test(resolvedTreeSha)) {
          return { resolved: false, reason: "could not write resolved merge tree" };
        }
        return {
          resolved: true,
          resolvedTreeSha,
          stats,
          maxLines: cfg.merge.conflictFixerMaxLines,
          strictPaths,
        };
      } catch (err) {
        return {
          resolved: false,
          reason: err instanceof Error ? err.message : "detached conflict resolution failed",
        };
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });
