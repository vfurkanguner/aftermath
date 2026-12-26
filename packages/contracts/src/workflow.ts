import { Schema } from "effect";

/*
 * Board Workflow v2.1 shared contracts: universal (platform-, language-, env-, and
 * agent-independent) workflow checks, content-addressed check attestations, fixed-path warm
 * worktree slots, stacked dependency metadata, adaptive review roles, and step/CPU telemetry.
 */

/** Project-level declarative workflow file at the repository root (a C0 rule file: `isRuleFile`). */
export const WORKFLOW_CONFIG_FILE = "aftermath.workflow.json";

export const CHECK_TIERS = ["fast", "integration", "heavy"] as const;
export const CheckTier = Schema.Literals(CHECK_TIERS);
export type CheckTier = typeof CheckTier.Type;

export const CHECK_SCOPES = ["files", "affected-unit", "repo"] as const;
export const CheckScope = Schema.Literals(CHECK_SCOPES);
export type CheckScope = typeof CheckScope.Type;

export const CHECK_RUN_ONS = ["always", "normal", "strict", "post-merge"] as const;
export const CheckRunOn = Schema.Literals(CHECK_RUN_ONS);
export type CheckRunOn = typeof CheckRunOn.Type;

export const ECOSYSTEM_KINDS = ["js", "python", "go", "rust", "swift", "jvm", "generic"] as const;
export const EcosystemKind = Schema.Literals(ECOSYSTEM_KINDS);
export type EcosystemKind = typeof EcosystemKind.Type;

export const CHECK_OSES = ["darwin", "linux", "win32"] as const;
export const CheckOs = Schema.Literals(CHECK_OSES);
export type CheckOs = typeof CheckOs.Type;

export const WORKFLOW_CHECKS_MAX = 64;
export const WORKFLOW_CONFIG_MAX_BYTES = 128 * 1024;
export const DEFAULT_PRESERVE_ON_RESET: ReadonlyArray<string> = [
  "node_modules",
  ".venv",
  "venv",
  "target",
  ".gradle",
  ".build",
];

export const WorkflowCheckDef = Schema.Struct({
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  tier: CheckTier,
  scope: CheckScope,
  command: Schema.String,
  /** Template supporting `{unitPaths}`, `{unitNames}`, `{dirs}`, `{files}`. */
  affectedCommand: Schema.optionalKey(Schema.String),
  /** Glob patterns of files this check depends on (used for sound input-hash reuse). */
  inputs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Environment requirements: `env:<relpath>`, `tcp:[host:]port`, `cmd:<binary>`. */
  requires: Schema.optionalKey(Schema.Array(Schema.String)),
  /** OS platforms this check can run on (omitted = all platforms). */
  os: Schema.optionalKey(Schema.Array(CheckOs)),
  /** Risk/stage triggers (omitted = default for its tier). */
  runOn: Schema.optionalKey(Schema.Array(CheckRunOn)),
  /** Optional relative working directory inside the worktree. */
  dir: Schema.optionalKey(Schema.String),
  /** Optional check timeout in milliseconds. */
  timeoutMs: Schema.optionalKey(Schema.Number),
  /** Ecosystem that produced this check (for auto-discovered checks). */
  ecosystem: Schema.optionalKey(EcosystemKind),
});
export type WorkflowCheckDef = typeof WorkflowCheckDef.Type;

export const WorkflowMergeConfig = Schema.Struct({
  /** Allow normal-risk cards to land after Tier 0+1 and run Tier 2 asynchronously post-merge. Default false. */
  optimisticPostMerge: Schema.Boolean,
  /** Automatically revert an optimistic merge commit if post-merge verification bisects to it. Default false. */
  autoRevertOnMainRed: Schema.Boolean,
  /** Maximum cards grouped into a single speculative merge batch. Default 4. */
  maxBatchSize: Schema.Number,
  /** Allow single-parent `dependsOn` cards to start stacked once parent reaches Verify. Default true. */
  allowStackedDeps: Schema.Boolean,
  /** Maximum lines the in-queue conflict fixer may modify before ejecting back to Review. Default 60. */
  conflictFixerMaxLines: Schema.Number,
});
export type WorkflowMergeConfig = typeof WorkflowMergeConfig.Type;

export const DEFAULT_WORKFLOW_MERGE_CONFIG: WorkflowMergeConfig = {
  optimisticPostMerge: false,
  autoRevertOnMainRed: false,
  maxBatchSize: 4,
  allowStackedDeps: true,
  conflictFixerMaxLines: 60,
};

export const WorkflowReviewConfig = Schema.Struct({
  /** Scale review depth dynamically by diff size and risk level. Default true. */
  adaptiveDepth: Schema.Boolean,
  /** Maximum lines the pre-approval In-Place Steward may edit on non-strict files. Default 30. */
  stewardMaxLines: Schema.Number,
  /** Run zero-LLM diff-scoped micro-mutation as an advisory signal when fast tests run <5s. Default true. */
  microMutationAdvisory: Schema.Boolean,
  /** Prefer a different registered agent/model from the implementer for bug-hunting review. Default true. */
  crossModel: Schema.Boolean,
});
export type WorkflowReviewConfig = typeof WorkflowReviewConfig.Type;

export const DEFAULT_WORKFLOW_REVIEW_CONFIG: WorkflowReviewConfig = {
  adaptiveDepth: true,
  stewardMaxLines: 30,
  microMutationAdvisory: true,
  crossModel: true,
};

export const WorkflowConfig = Schema.Struct({
  version: Schema.Literal(1),
  preserveOnReset: Schema.Array(Schema.String),
  checks: Schema.Array(WorkflowCheckDef),
  merge: WorkflowMergeConfig,
  review: WorkflowReviewConfig,
  /** Optional directory OUTSIDE the repo & dataDir containing hidden holdout checks (`checks.json`). */
  hiddenChecksDir: Schema.optionalKey(Schema.String),
  /** Optional warm worktree slot pool cap (0 disables warm slots; default 4 when workflow file exists). */
  maxWarmSlots: Schema.optionalKey(Schema.Number),
});
export type WorkflowConfig = typeof WorkflowConfig.Type;

// ------------------------------------------------------------------------------------- Attestations

export const ATTESTATION_STATUSES = ["passed", "failed", "skipped"] as const;
export const AttestationStatus = Schema.Literals(ATTESTATION_STATUSES);
export type AttestationStatus = typeof AttestationStatus.Type;

export const CheckAttestation = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  treeSha: Schema.String,
  baseSha: Schema.String,
  checkId: Schema.String,
  inputsHash: Schema.String,
  envFingerprint: Schema.String,
  status: AttestationStatus,
  durationMs: Schema.Number,
  summary: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type CheckAttestation = typeof CheckAttestation.Type;

// ------------------------------------------------------------------------------------- Worktree slots

export const WORKTREE_SLOT_STATES = ["idle", "busy", "refreshing", "broken"] as const;
export const WorktreeSlotState = Schema.Literals(WORKTREE_SLOT_STATES);
export type WorktreeSlotState = typeof WorktreeSlotState.Type;

export const WorktreeSlot = Schema.Struct({
  slotId: Schema.String,
  projectId: Schema.String,
  path: Schema.String,
  state: WorktreeSlotState,
  cardId: Schema.NullOr(Schema.String),
  baseSha: Schema.NullOr(Schema.String),
  depsHash: Schema.NullOr(Schema.String),
  portBase: Schema.Number,
  lastUsedAt: Schema.String,
});
export type WorktreeSlot = typeof WorktreeSlot.Type;

// ------------------------------------------------------------------------------------- Stacked cards

export const CardStackEntry = Schema.Struct({
  cardId: Schema.String,
  projectId: Schema.String,
  parentCardId: Schema.String,
  parentSyncedSha: Schema.String,
  stackRootId: Schema.String,
  updatedAt: Schema.String,
});
export type CardStackEntry = typeof CardStackEntry.Type;

// ------------------------------------------------------------------------------------- Agent-agnostic roles

export const WORKFLOW_ROLES = [
  "implement",
  "holdout-test",
  "review-bug",
  "review-spec",
  "review-skeptic",
  "steward",
  "conflict-fixer",
] as const;
export const WorkflowRole = Schema.Literals(WORKFLOW_ROLES);
export type WorkflowRole = typeof WorkflowRole.Type;

export const ROLE_POLICIES = ["default", "different-from-author", "fast", "explicit"] as const;
export const RolePolicy = Schema.Literals(ROLE_POLICIES);
export type RolePolicy = typeof RolePolicy.Type;

// ------------------------------------------------------------------------------------- CI step telemetry

export const CI_STEP_STATUSES = ["passed", "failed", "skipped", "cancelled"] as const;
export const CiStepStatus = Schema.Literals(CI_STEP_STATUSES);
export type CiStepStatus = typeof CiStepStatus.Type;

export const CiStepTelemetry = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  runKind: Schema.String,
  stepName: Schema.String,
  wallMs: Schema.Number,
  cpuUserMs: Schema.NullOr(Schema.Number),
  cpuSysMs: Schema.NullOr(Schema.Number),
  hostLoad: Schema.NullOr(Schema.Number),
  status: CiStepStatus,
  createdAt: Schema.String,
});
export type CiStepTelemetry = typeof CiStepTelemetry.Type;

export const CiStepComparison = Schema.Struct({
  stepName: Schema.String,
  wallMs: Schema.Number,
  medianWallMs: Schema.NullOr(Schema.Number),
  wallDeltaPct: Schema.NullOr(Schema.Number),
  cpuTotalMs: Schema.NullOr(Schema.Number),
  medianCpuTotalMs: Schema.NullOr(Schema.Number),
  cpuDeltaPct: Schema.NullOr(Schema.Number),
  sampleCount: Schema.Number,
  diagnosis: Schema.Literals(["normal", "code-regression", "host-throttled", "insufficient-data"]),
});
export type CiStepComparison = typeof CiStepComparison.Type;

// ------------------------------------------------------------------------------------- Wake notices

export const WAKE_NOTICE_KINDS = [
  "card-needs-you",
  "card-merge-held",
  "card-merged",
  "card-reverted",
  "goal-completed",
  "stack-conflict",
] as const;
export const WakeNoticeKind = Schema.Literals(WAKE_NOTICE_KINDS);
export type WakeNoticeKind = typeof WakeNoticeKind.Type;

export const WorkflowWakeNotice = Schema.Struct({
  kind: WakeNoticeKind,
  projectId: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  goalId: Schema.NullOr(Schema.String),
  title: Schema.String,
  summary: Schema.String,
  at: Schema.String,
});
export type WorkflowWakeNotice = typeof WorkflowWakeNotice.Type;

// ------------------------------------------------------------------------------------- RPC views

export const CardWorkflowAttestationView = Schema.Struct({
  checkId: Schema.String,
  status: AttestationStatus,
  durationMs: Schema.Number,
  createdAt: Schema.String,
});
export type CardWorkflowAttestationView = typeof CardWorkflowAttestationView.Type;

export const CardWorkflowReproItem = Schema.Struct({
  label: Schema.String,
  tier: CheckTier,
  command: Schema.String,
});
export type CardWorkflowReproItem = typeof CardWorkflowReproItem.Type;

export const CardWorkflowView = Schema.Struct({
  cardId: Schema.String,
  stackedOn: Schema.NullOr(
    Schema.Struct({
      parentCardId: Schema.String,
      parentSyncedSha: Schema.String,
      stackRootId: Schema.String,
    }),
  ),
  attestations: Schema.Array(CardWorkflowAttestationView),
  timing: Schema.Array(CiStepComparison),
  reproCommands: Schema.Array(CardWorkflowReproItem),
});
export type CardWorkflowView = typeof CardWorkflowView.Type;

export const BoardWorkflowStatus = Schema.Struct({
  projectId: Schema.String,
  hasWorkflowFile: Schema.Boolean,
  configError: Schema.NullOr(Schema.String),
  ecosystems: Schema.Array(EcosystemKind),
  checksCount: Schema.Number,
  activeSlots: Schema.Number,
  idleSlots: Schema.Number,
  activeStacks: Schema.Number,
  recentWakeNotices: Schema.Array(WorkflowWakeNotice),
});
export type BoardWorkflowStatus = typeof BoardWorkflowStatus.Type;
