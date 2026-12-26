import {
  DEFAULT_PRESERVE_ON_RESET,
  DEFAULT_WORKFLOW_MERGE_CONFIG,
  DEFAULT_WORKFLOW_REVIEW_CONFIG,
  type CheckAttestation,
  type WorkflowConfig,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import type { ResolvedWorkflowCheck } from "./toolchain-profile.js";
import { canAutoRevertMerge, executeVerifyDag, planVerification, type VerifyDagRunner } from "./verify-dag.js";

const mkCheck = (id: string, tier: "fast" | "integration" | "heavy", skipReason: string | null = null): ResolvedWorkflowCheck => ({
  def: { id, tier, scope: "repo", command: `run ${id}` },
  label: id,
  command: `run ${id}`,
  dir: "",
  skipReason,
});

const baseConfig = (optimisticPostMerge = false, autoRevertOnMainRed = false): WorkflowConfig => ({
  version: 1,
  preserveOnReset: [...DEFAULT_PRESERVE_ON_RESET],
  checks: [],
  merge: { ...DEFAULT_WORKFLOW_MERGE_CONFIG, optimisticPostMerge, autoRevertOnMainRed },
  review: { ...DEFAULT_WORKFLOW_REVIEW_CONFIG },
});

describe("verify-dag (Phase 2 — Parallel Verify & Testing Trophy)", () => {
  it("runs Tier 1 in parallel with Review, reuses Tier 0 attestation, and launches Tier 2 only after settled approval", async () => {
    const events: string[] = [];
    const plan = planVerification({
      config: baseConfig(),
      risk: "strict",
      checks: [mkCheck("unit", "fast"), mkCheck("api-int", "integration"), mkCheck("golden-smoke", "heavy")],
      changedFiles: ["packages/server/src/a.ts"],
    });
    expect(plan.needsTestWritingTurn).toBe(false);
    expect(plan.tier1Parallel.map((c) => c.def.id)).toEqual(["api-int"]);
    expect(plan.tier2PreMerge.map((c) => c.def.id)).toEqual(["golden-smoke"]);

    const unitAttestation: CheckAttestation = {
      id: "att-u",
      projectId: "p1",
      cardId: "c1",
      treeSha: "tree-1",
      baseSha: "main-1",
      checkId: "unit",
      inputsHash: "h-unit",
      envFingerprint: "env-1",
      status: "passed",
      durationMs: 300,
      summary: "ok",
      createdAt: "2026-12-26T00:00:00.000Z",
    };

    const runner: VerifyDagRunner = {
      lookupAttestation: (c, tree) => Effect.succeed(c.def.id === "unit" && tree === "tree-1" ? unitAttestation : null),
      inputsHashFor: (c) => Effect.succeed(`h-${c.def.id}`),
      runCheck: (c) =>
        Effect.gen(function* () {
          events.push(`start:${c.def.id}`);
          yield* Effect.sleep("20 millis");
          events.push(`end:${c.def.id}`);
          return { passed: true, durationMs: 20, detail: null };
        }),
      runReview: (tree) =>
        Effect.gen(function* () {
          events.push("start:review");
          yield* Effect.sleep("25 millis");
          events.push("end:review");
          return { verdict: "approve", settledTreeSha: tree, stewardEdited: false, summary: "clean" };
        }),
    };

    const out = await Effect.runPromise(
      executeVerifyDag({ treeSha: "tree-1", envFingerprint: "env-1", plan, runner }),
    );
    expect(out.verdict).toBe("passed");
    expect(out.results.find((r) => r.checkId === "unit")?.status).toBe("reused");
    expect(out.results.find((r) => r.checkId === "api-int")?.status).toBe("passed");
    expect(out.results.find((r) => r.checkId === "golden-smoke")?.status).toBe("passed");
    // Tier 2 golden-smoke must start ONLY AFTER review ends!
    expect(events.indexOf("start:golden-smoke")).toBeGreaterThan(events.indexOf("end:review"));
  });

  it("immediately cancels in-flight Tier 1 checks when Review requests changes", async () => {
    let tier1Completed = false;
    const plan = planVerification({
      config: baseConfig(),
      risk: "normal",
      checks: [mkCheck("api-int", "integration"), mkCheck("golden-smoke", "heavy")],
      changedFiles: ["src/a.ts"],
    });

    const runner: VerifyDagRunner = {
      lookupAttestation: () => Effect.succeed(null),
      inputsHashFor: (c) => Effect.succeed(`h-${c.def.id}`),
      runCheck: () =>
        Effect.gen(function* () {
          yield* Effect.sleep("5 seconds");
          tier1Completed = true;
          return { passed: true, durationMs: 5000, detail: null };
        }),
      runReview: (tree) =>
        Effect.succeed({ verdict: "changes", settledTreeSha: tree, stewardEdited: false, summary: "blocker found" }),
    };

    const out = await Effect.runPromise(
      executeVerifyDag({ treeSha: "tree-1", envFingerprint: "env-1", plan, runner }),
    );
    expect(out.verdict).toBe("review-changes");
    expect(tier1Completed).toBe(false);
    expect(out.cancelledChecks).toEqual(["api-int"]);
  });

  it("interrupts Tier 1 BEFORE running Steward (zero worktree mutation race, M2) and re-runs on the settled tree_sha", async () => {
    const events: string[] = [];
    const ranOnTrees: Array<readonly [string, string]> = [];
    const plan = planVerification({
      config: baseConfig(),
      risk: "normal",
      checks: [mkCheck("unit", "fast"), mkCheck("api-int", "integration")],
      changedFiles: ["src/a.ts"],
    });

    const runner: VerifyDagRunner = {
      lookupAttestation: () => Effect.succeed(null),
      inputsHashFor: (c, tree) => Effect.succeed(`h-${c.def.id}-${tree}`),
      runCheck: (c, tree) =>
        Effect.gen(function* () {
          ranOnTrees.push([c.def.id, tree]);
          events.push(`check:${c.def.id}@${tree}`);
          yield* Effect.sleep(tree === "tree-pre" ? "500 millis" : "5 millis");
          return { passed: true, durationMs: 5, detail: null };
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              events.push(`interrupted:${c.def.id}@${tree}`);
            }),
          ),
        ),
      runReview: (tree) =>
        Effect.gen(function* () {
          yield* Effect.sleep("15 millis");
          events.push("review:changes");
          return { verdict: "changes", settledTreeSha: tree, stewardEdited: false, summary: "needs null guard" };
        }),
      runSteward: () =>
        Effect.sync(() => {
          events.push("steward:mutate");
          return { verdict: "approve", settledTreeSha: "tree-post-steward", stewardEdited: true, summary: "steward fixed null guard" };
        }),
    };

    const out = await Effect.runPromise(
      executeVerifyDag({ treeSha: "tree-pre", envFingerprint: "env-1", plan, runner }),
    );
    expect(out.verdict).toBe("passed");
    expect(out.settledTreeSha).toBe("tree-post-steward");
    // Tier 1 on tree-pre MUST be interrupted BEFORE steward mutates the worktree!
    expect(events.indexOf("interrupted:api-int@tree-pre")).toBeGreaterThan(-1);
    expect(events.indexOf("interrupted:api-int@tree-pre")).toBeLessThan(events.indexOf("steward:mutate"));
    expect(ranOnTrees).toContainEqual(["unit", "tree-post-steward"]);
    expect(ranOnTrees).toContainEqual(["api-int", "tree-post-steward"]);
  });

  it("defers heavy Tier 2 to post-merge ONLY when opted in, non-strict, and non-deploy paths", () => {
    const optIn = baseConfig(true, true);
    const normalPlan = planVerification({
      config: optIn,
      risk: "normal",
      checks: [mkCheck("golden-smoke", "heavy")],
      changedFiles: ["apps/web/src/button.tsx"],
      deployPaths: ["infra/**", "apps/landing/**"],
    });
    expect(normalPlan.tier2DeferredPostMerge).toHaveLength(1);
    expect(normalPlan.tier2PreMerge).toHaveLength(0);

    const deployPlan = planVerification({
      config: optIn,
      risk: "normal",
      checks: [mkCheck("golden-smoke", "heavy")],
      changedFiles: ["infra/auth-worker/index.ts"],
      deployPaths: ["infra/**"],
    });
    expect(deployPlan.tier2PreMerge).toHaveLength(1);
    expect(deployPlan.tier2DeferredPostMerge).toHaveLength(0);

    const strictPlan = planVerification({
      config: optIn,
      risk: "strict",
      checks: [mkCheck("golden-smoke", "heavy")],
      changedFiles: ["packages/server/src/db/migrations.ts"],
    });
    expect(strictPlan.tier2PreMerge).toHaveLength(1);

    expect(
      canAutoRevertMerge({ config: optIn, risk: "normal", changedFiles: ["apps/web/a.ts"], revertHasConflicts: false }).allow,
    ).toBe(true);
    expect(
      canAutoRevertMerge({ config: optIn, risk: "strict", changedFiles: ["packages/server/src/db/a.ts"], revertHasConflicts: false }).allow,
    ).toBe(false);
    expect(
      canAutoRevertMerge({ config: optIn, risk: "normal", changedFiles: ["apps/web/a.ts"], revertHasConflicts: true }).allow,
    ).toBe(false);
  });
});
