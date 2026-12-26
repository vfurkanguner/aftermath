import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { RISK_POLICY_FILE, WORKFLOW_CONFIG_FILE, type SandboxPolicy } from "@aftermath/contracts";
import { Effect, Scope } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as AttestationDb from "../db/check-attestations.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as StackDb from "../db/card-stacks.js";
import * as TelemetryDb from "../db/ci-step-telemetry.js";
import type { RefMoveLog } from "../git/sync.js";
import { changedFiles } from "../git/worktree.js";
import { harnessCwdSockets } from "../sandbox/harness-policy.js";
import { makeMergeQueue, mergeOne, type MergeCard, type MergeQueueDeps } from "./merge-queue.js";
import { changeRiskFrom, parseRiskPolicy } from "./risk-policy.js";
import {
  checkAppliesToRisk,
  isWorkflowConfigError,
  loadWorkflowConfig,
  parseWorkflowConfig,
  resolveWorkflowChecks,
  WORKFLOW_COMMAND_MAX_LENGTH,
} from "./toolchain-profile.js";
import { planVerification } from "./verify-dag.js";
import { resolveCardChecks } from "./workflow-v2.js";
import {
  acquireMergeWarmSlot,
  adaptiveReviewSectionFor,
  evaluateCardSteward,
  formatStewardFixGuidance,
  mergeBatchSizeFor,
  resolveMechanicalConflictDetached,
  resolvePreMergeHeavyChecks,
  runHiddenHoldoutChecks,
  runParallelTier1Checks,
  runPostMergeDeferredChecks,
  shouldSkipE2eViaTestingTrophy,
  syncStackedChildrenForParent,
  validateStewardFixOnWorktree,
} from "./workflow-v2-runtime.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);

const tempDirs: string[] = [];
const freshDir = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const initRepo = async (repo: string) => {
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  await writeFile(join(repo, "src.ts"), "export const v = 1;\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "init");
  return (await git(repo, "rev-parse", "HEAD")).stdout.trim();
};

const workflowJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      version: 1,
      preserveOnReset: ["node_modules"],
      checks: [
        { id: "fast-unit", label: "Fast Unit", tier: "fast", scope: "repo", command: "echo ok", ecosystem: "generic" },
        { id: "int-api", label: "API Integration", tier: "integration", scope: "repo", command: "echo int", ecosystem: "generic" },
      ],
      review: { adaptiveDepth: true, crossModel: true, stewardMaxLines: 40, microMutationAdvisory: true },
      merge: { maxBatchSize: 3, optimisticPostMerge: true, autoRevertOnMainRed: false, allowStackedDeps: true, conflictFixerMaxLines: 60 },
      maxWarmSlots: 2,
      ...overrides,
    },
    null,
    2,
  );

describe("Board Workflow v2.1 — Live Runtime Orchestrators (Verify DAG, Swarm, Steward, Pool, Train, Stack Sync, Holdout)", () => {
  it("runs parallel Tier 1 verification with Pass Reuse + telemetry, Testing Trophy skip, Adaptive Review, and Steward validation", async () => {
    const root = freshDir("wf-v2-rt-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const repo = join(root, "repo");
    const wt = join(repo, ".aftermath", "worktrees", "c1");
    await initRepo(repo);
    await writeFile(join(repo, WORKFLOW_CONFIG_FILE), workflowJson());
    await git(repo, "add", WORKFLOW_CONFIG_FILE);
    await git(repo, "commit", "-m", "add workflow config");
    const baseSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
    await git(repo, "worktree", "add", "-b", "aftermath/c1", wt, "main");
    await writeFile(join(wt, "src.ts"), "export const v = 2;\n");
    await git(wt, "add", ".");
    await git(wt, "commit", "-m", "update v");
    const beforeFixSha = (await git(wt, "rev-parse", "HEAD")).stdout.trim();

    // 1. Adaptive Review Swarm section scales by risk/diff
    const smallPlan = await Effect.runPromise(
      adaptiveReviewSectionFor({ repoRoot: repo, risk: "light", unifiedDiff: "+export const v = 2;\n" }),
    );
    expect(smallPlan).toContain("fast-single");
    const strictPlan = await Effect.runPromise(
      adaptiveReviewSectionFor({ repoRoot: repo, risk: "strict", unifiedDiff: "+export const v = 2;\n" }),
    );
    expect(strictPlan).toContain("multi-lane");

    // 2. Steward eligibility + post-edit validation (including untracked file rejection — M7)
    const steward = await Effect.runPromise(
      evaluateCardSteward({
        repoRoot: repo,
        risk: "normal",
        findings: [{ severity: "blocker", text: "Fix typo", file: "src.ts", line: 1 }],
        baseRef: baseSha,
      }),
    );
    expect(steward?.eligibility.eligible).toBe(true);
    expect(formatStewardFixGuidance(steward!.eligibility, steward!.maxLines)).toContain("Bounded In-Place Steward");

    await writeFile(join(wt, "src.ts"), "export const v = 3;\n");
    const validFix = await validateStewardFixOnWorktree({
      worktreePath: wt,
      beforeSha: beforeFixSha,
      allowedFiles: ["src.ts"],
      maxLines: 40,
    });
    expect(validFix).toEqual({ accepted: true });

    // M7: Creating an UNTRACKED file outside allowedFiles is rejected!
    await writeFile(join(wt, "untracked-extra.ts"), "export const sneaky = true;\n");
    const untrackedInvalid = await validateStewardFixOnWorktree({
      worktreePath: wt,
      beforeSha: beforeFixSha,
      allowedFiles: ["src.ts"],
      maxLines: 40,
    });
    expect(untrackedInvalid.accepted).toBe(false);

    // Clean up worktree back to clean commit for parallel Tier 1 check + Testing Trophy gate (B2)
    await git(wt, "reset", "--hard", beforeFixSha);
    await git(wt, "clean", "-fd");

    // 3. Parallel Tier 1 verification records attestations & telemetry, and unlocks Testing Trophy skip (B2)
    let execCount = 0;
    const fakeSandbox: SandboxPolicy = { allowWrite: [wt], denyWrite: [], allowRead: [wt], denyRead: [] };
    await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "demo", path: repo });
        yield* Cards.insert({
          id: "c1",
          projectId: project.id,
          column: "review",
          rank: "a0",
          title: "Card 1",
          description: "",
          agent: "claude",
          model: "sonnet",
          permissionMode: "auto",
          accountId: "a1",
        });

        // B2: Before Tier 0/1 passes are attested on HEAD, Testing Trophy MUST NOT skip E2E!
        const beforeAttest = yield* shouldSkipE2eViaTestingTrophy({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "normal",
        });
        expect(beforeAttest.skip).toBe(false);

        const execCheck = () => {
          execCount += 1;
          return Effect.succeed({ kind: "passed" as const });
        };

        yield* runParallelTier1Checks({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "normal",
          sandbox: fakeSandbox,
          execCheck,
        });
        expect(execCount).toBe(2);

        // B2: Once Tier 0/1 passes ARE attested, normal risk skips E2E, while strict / requireE2e NEVER skip!
        const afterAttest = yield* shouldSkipE2eViaTestingTrophy({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "normal",
        });
        expect(afterAttest.skip).toBe(true);
        const strictNoSkip = yield* shouldSkipE2eViaTestingTrophy({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "strict",
        });
        expect(strictNoSkip.skip).toBe(false);
        const requireE2eNoSkip = yield* shouldSkipE2eViaTestingTrophy({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "normal",
          requireE2e: true,
        });
        expect(requireE2eNoSkip.skip).toBe(false); // fast-unit + int-api ran once

        // Running again on the same tree hits 0-exec Pass Reuse!
        yield* runParallelTier1Checks({
          projectId: project.id,
          cardId: "c1",
          repoRoot: repo,
          worktreePath: wt,
          baseSha,
          changedFiles: ["src.ts"],
          risk: "normal",
          sandbox: fakeSandbox,
          execCheck,
        });
        expect(execCount).toBe(2);

        const atts = yield* AttestationDb.listForCard("c1");
        expect(atts).toHaveLength(2);
        const steps = yield* TelemetryDb.listCardStepTelemetry("c1");
        expect(steps).toHaveLength(2);

        // 5. Warm worktree slot acquisition + release
        const slot = yield* acquireMergeWarmSlot({
          projectId: project.id,
          repoRoot: repo,
          cardId: "c1",
          commitSha: beforeFixSha,
          mainRef: "refs/heads/main",
        });
        expect(slot).not.toBeNull();
        expect(slot!.path).toContain("slot-1");
        yield* slot!.release(false);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );
  });

  it("syncs stacked children cleanly at turn boundaries and emits stack-conflict wake notices on conflict", async () => {
    const root = freshDir("wf-v2-stack-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const repo = join(root, "repo");
    const parentWt = join(repo, ".aftermath", "worktrees", "parent");
    const childOkWt = join(repo, ".aftermath", "worktrees", "child-ok");
    const childBadWt = join(repo, ".aftermath", "worktrees", "child-bad");
    await initRepo(repo);

    await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
    await git(repo, "worktree", "add", "-b", "aftermath/parent", parentWt, "main");
    await writeFile(join(parentWt, "parent.ts"), "export const p = 1;\n");
    await git(parentWt, "add", ".");
    await git(parentWt, "commit", "-m", "parent v1");
    const parentV1 = (await git(parentWt, "rev-parse", "HEAD")).stdout.trim();

    // Child 1 touches a disjoint file → clean merge at boundary
    await git(repo, "worktree", "add", "-b", "aftermath/child-ok", childOkWt, parentV1);
    await writeFile(join(childOkWt, "child.ts"), "export const c = 1;\n");
    await git(childOkWt, "add", ".");
    await git(childOkWt, "commit", "-m", "child ok");

    // Child 2 modifies parent.ts → conflict when parent updates parent.ts
    await git(repo, "worktree", "add", "-b", "aftermath/child-bad", childBadWt, parentV1);
    await writeFile(join(childBadWt, "parent.ts"), "export const p = 999;\n");
    await git(childBadWt, "add", ".");
    await git(childBadWt, "commit", "-m", "child conflict");

    // Parent advances with v2 on parent.ts
    await writeFile(join(parentWt, "parent.ts"), "export const p = 2;\n");
    await git(parentWt, "add", ".");
    await git(parentWt, "commit", "-m", "parent v2");
    const parentV2 = (await git(parentWt, "rev-parse", "HEAD")).stdout.trim();

    await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "stack-demo", path: repo });
        for (const id of ["parent", "child-ok", "child-bad"]) {
          yield* Cards.insert({
            id,
            projectId: project.id,
            column: "in_progress",
            rank: id,
            title: id,
            description: "",
            agent: "claude",
            model: "sonnet",
            permissionMode: "auto",
            accountId: "a1",
          });
        }
        yield* StackDb.upsertStackEntry({
          cardId: "child-ok",
          projectId: project.id,
          parentCardId: "parent",
          parentSyncedSha: parentV1,
          stackRootId: "parent",
          updatedAt: "2026-12-26T00:00:00.000Z",
        });
        yield* StackDb.upsertStackEntry({
          cardId: "child-bad",
          projectId: project.id,
          parentCardId: "parent",
          parentSyncedSha: parentV1,
          stackRootId: "parent",
          updatedAt: "2026-12-26T00:00:00.000Z",
        });

        const out = yield* syncStackedChildrenForParent({
          projectId: project.id,
          parentCardId: "parent",
          parentWorktreePath: parentWt,
          childWorktreeOf: (cid) => Effect.succeed(cid === "child-ok" ? childOkWt : childBadWt),
          childHasLiveRun: () => false,
          childTitleOf: (cid) => Effect.succeed(cid),
        });
        expect(out.synced).toEqual(["child-ok"]);
        expect(out.conflicts).toHaveLength(1);
        expect(out.conflicts[0]!.kind).toBe("stack-conflict");
        expect(out.conflicts[0]!.cardId).toBe("child-bad");

        const updatedOk = yield* StackDb.getStackEntry("child-ok");
        expect(updatedOk?.parentSyncedSha).toBe(parentV2);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );
  });

  it("wires Warm Pool, Hidden Holdout Checks, In-Queue Conflict Fixer, and Merge Train bisect into live mergeOne/makeMergeQueue", async () => {
    const root = freshDir("wf-v2-mq-");
    const repo = join(root, "repo");
    const fakeDataDir = join(root, "data");
    const hiddenDir = join(fakeDataDir, "hidden-checks");
    await mkdir(hiddenDir, { recursive: true });
    await writeFile(
      join(hiddenDir, "checks.json"),
      JSON.stringify([{ id: "secret-inv", label: "Secret Invariant", command: "false" }]),
    );
    const baseSha = await initRepo(repo);
    await writeFile(join(repo, WORKFLOW_CONFIG_FILE), workflowJson({ hiddenChecksDir: hiddenDir }));
    await git(repo, "add", WORKFLOW_CONFIG_FILE);
    await git(repo, "commit", "-m", "workflow with hidden checks");
    const mainSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    expect(await Effect.runPromise(mergeBatchSizeFor(repo))).toBe(3);

    // B3: Verify runHiddenHoldoutChecks ACTUALLY executes checks (passes when passing, sanitizes when failing, fails closed without sandbox)
    const fakeSandbox: SandboxPolicy = { allowWrite: [], denyWrite: [], allowRead: [repo], denyRead: [] };
    let hiddenExecRan = false;
    const hiddenPass = await Effect.runPromise(
      runHiddenHoldoutChecks({
        repoRoot: repo,
        dataDir: fakeDataDir,
        treePath: repo,
        sandbox: fakeSandbox,
        execCheck: (spec) => {
          hiddenExecRan = true;
          // Hidden check sandbox grants read-only access to hiddenDir, never write access.
          expect(spec.sandbox?.allowRead).toContain(hiddenDir);
          expect(spec.sandbox?.denyWrite).toContain(hiddenDir);
          return Effect.succeed({ kind: "passed" as const });
        },
      }),
    );
    expect(hiddenExecRan).toBe(true);
    expect(hiddenPass.passed).toBe(true);

    const hiddenRes = await Effect.runPromise(
      runHiddenHoldoutChecks({
        repoRoot: repo,
        dataDir: fakeDataDir,
        treePath: repo,
        sandbox: fakeSandbox,
        execCheck: () => Effect.succeed({ kind: "failed" as const, exitCode: 1, tail: `Error in ${hiddenDir}/checks.json: failed`, timedOut: false }),
      }),
    );
    expect(hiddenRes.passed).toBe(false);
    expect(hiddenRes.label).toBe("hidden:secret-inv");
    expect(hiddenRes.sanitizedNote).not.toContain(hiddenDir);

    const hiddenNoSandbox = await Effect.runPromise(
      runHiddenHoldoutChecks({ repoRoot: repo, dataDir: fakeDataDir, treePath: repo, sandbox: undefined }),
    );
    expect(hiddenNoSandbox.passed).toBe(false);

    // Prepare 3 cards for Merge Train bisect (c1 & c3 good, c2 bad in batch check)
    await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
    const makeCard = async (id: string, file: string, content: string): Promise<MergeCard & { readonly mergeQueuedAt: number | null }> => {
      const wt = join(repo, ".aftermath", "worktrees", id);
      await git(repo, "worktree", "add", "-b", `aftermath/${id}`, wt, mainSha);
      await writeFile(join(wt, file), content);
      await git(wt, "add", ".");
      await git(wt, "commit", "-m", `edit ${id}`);
      return {
        id,
        projectId: "p1",
        title: `Card ${id}`,
        column: "merge",
        mergeState: "queued",
        queuedBy: "owner",
        mergeQueuedAt: Number(id.replace(/\D/g, "")) * 100,
        hadWorktree: true,
        worktree: { path: wt, branch: `aftermath/${id}`, baseSha: mainSha, baseRef: "refs/heads/main" },
      };
    };

    const c1 = await makeCard("c1", "f1.ts", "export const a = 1;\n");
    const c2 = await makeCard("c2", "f2.ts", "export const b = 2;\n");
    const c3 = await makeCard("c3", "f3.ts", "export const c = 3;\n");
    const allCards = [c1, c2, c3];
    const mergedOrder: string[] = [];
    let warmAcquired = 0;
    let warmReleased = 0;
    const warmPoisonFlags: boolean[] = [];
    const seenDenyWrites: ReadonlyArray<string>[] = [];

    let moveId = 1;
    const moves: RefMoveLog = {
      record: () => Effect.sync(() => moveId++),
      discard: () => Effect.void,
      last: () => Effect.succeed(null),
      lastOnRef: () => Effect.succeed(null),
    };

    const deps: MergeQueueDeps = {
      projects: Effect.succeed(["p1"]),
      cards: () => Effect.succeed(allCards),
      card: (id) => Effect.succeed(allCards.find((c) => c.id === id) ?? null),
      root: () => Effect.succeed(repo),
      checks: () => Effect.succeed(["echo check"]),
      approval: () => Effect.succeed(null),
      changedFiles: (path, sha) => changedFiles(path, sha).pipe(Effect.orElseSucceed(() => null)),
      withProject: (_pid, eff) => eff,
      withGit: (_pid, eff) => eff,
      setMerge: (id, patch) =>
        Effect.sync(() => {
          const card = allCards.find((c) => c.id === id);
          if (card !== undefined) (card as { mergeState: typeof card.mergeState }).mergeState = patch.state;
        }),
      refuse: () => Effect.void,
      sendBack: () => Effect.succeed(true),
      sandbox: () => Effect.succeed(fakeSandbox),
      pinnedCheckEnv: async () => ({ ok: true as const, env: {} }),
      installDeps: () => Effect.succeed({ kind: "none" as const }),
      runCheck: (spec) =>
        Effect.sync(() => {
          if (spec.sandbox !== null) seenDenyWrites.push(spec.sandbox.denyWrite);
          return { kind: "passed" as const };
        }),
      moves,
      refreshMain: () => Effect.succeed({ kind: "current" as const }),
      merged: (id) =>
        Effect.sync(() => {
          mergedOrder.push(id);
        }),
      land: () => Effect.succeed(true),
      changed: () => Effect.void,
      lastMerge: () => Effect.succeed(null),
      revertCard: () => Effect.succeed(null),
      mergeRef: () => Effect.succeed(null),
      openFixCard: () => Effect.succeed(null),
      paused: () => Effect.succeed(false),
      worktreePool: {
        acquire: ({ cardId }) =>
          Effect.sync(() => {
            warmAcquired += 1;
            return {
              slotId: `slot-${cardId}`,
              path: allCards.find((c) => c.id === cardId)!.worktree!.path,
              preserveOnReset: ["node_modules", "target"],
              release: (poisoned) =>
                Effect.sync(() => {
                  warmReleased += 1;
                  warmPoisonFlags.push(poisoned);
                }),
            };
          }),
      },
      hiddenChecks: () => Effect.succeed({ passed: true }),
      mergeTrain: {
        batchSize: () => Effect.succeed(3),
        // Simulate c2 failing speculative batch check → binary-search bisect isolates c2, lands c1 & c3!
        verifyBatch: ({ cards }) =>
          Effect.succeed(cards.some((c) => c.id === "c2") ? { passed: false, reason: "c2 breaks batch" } : { passed: true }),
      },
    };

    const scope = Effect.runSync(Scope.make());
    const queue = makeMergeQueue(deps, scope);
    await Effect.runPromise(queue.kick("p1", false));
    // Wait for train pass to settle: c1 & c3 land first, then isolated c2 ALSO runs through mergeOne (B4: never starved!)
    for (let i = 0; i < 320 && mergedOrder.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));

    expect(mergedOrder).toEqual(["c1", "c3", "c2"]);
    expect(warmAcquired).toBe(3);
    expect(warmReleased).toBe(3);
    // Regression #1: warm slots NEVER add node_modules/target to denyWrite (Vitest/Cargo need them),
    // and ALWAYS release with poisoned=true after running card code so caches are purged before the next card!
    expect(warmPoisonFlags).toEqual([true, true, true]);
    expect(seenDenyWrites.every((dw) => !dw.some((p) => p.endsWith("/node_modules") || p.endsWith("/target")))).toBe(true);
    expect(baseSha.length).toBe(40);

    // Also prove mergeOne rejects a fresh card when hiddenChecks fails (sanitized note propagated!)
    const c4 = await makeCard("c4", "f4.ts", "export const d = 4;\n");
    allCards.push(c4);
    let sentBackNote = "";
    const hiddenFail = await Effect.runPromise(
      mergeOne(
        {
          ...deps,
          hiddenChecks: () => Effect.succeed({ passed: false, label: "hidden:secret-inv", sanitizedNote: "Hidden invariant failed (sanitized)" }),
          sendBack: (_id, why) =>
            Effect.sync(() => {
              sentBackNote = why.note;
              return true;
            }),
        },
        "c4",
      ),
    );
    expect(hiddenFail.kind).toBe("check-failed");
    expect(sentBackNote).toContain("Hidden invariant failed (sanitized)");

    // Prove mergeOne executes workflowHeavyChecks (e.g. device-helper-build) pre-merge and rejects on failure!
    const c5 = await makeCard("c5", "f5.ts", "export const e = 5;\n");
    allCards.push(c5);
    const ranHeavyCmds: string[] = [];
    const heavyFail = await Effect.runPromise(
      mergeOne(
        {
          ...deps,
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "device-helper-build",
                  label: "Swift device-helper build",
                  dir: "",
                  command: "swift build --heavy",
                  baseCommand: "swift build --heavy",
                },
              ],
              skips: [],
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              ranHeavyCmds.push(spec.command);
              // Fail only on c5's merged tree (containing f5.ts); pass on main so mainRedWhy blames the card.
              if (spec.command === "swift build --heavy" && existsSync(join(spec.cwd, "f5.ts"))) {
                return { kind: "failed" as const, exitCode: 1, tail: "swift compile error", timedOut: false };
              }
              return { kind: "passed" as const };
            }),
        },
        "c5",
      ),
    );
    expect(ranHeavyCmds).toContain("swift build --heavy");
    expect(heavyFail.kind).toBe("check-failed");
  }, 30_000);

  it("auto-resolves mechanical additive & JSON conflicts in-queue via mergeOne and fails closed on semantic/strict conflicts", async () => {
    const repo = freshDir("wf-conflict-repo-");
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@aftermath.local");
    await git(repo, "config", "user.name", "Test");
    await mkdir(join(repo, "src", "critical"), { recursive: true });
    await writeFile(join(repo, WORKFLOW_CONFIG_FILE), workflowJson());
    await writeFile(
      join(repo, ".aftermath-risk.json"),
      JSON.stringify({ rules: [{ paths: ["src/critical/"], level: "strict", why: "critical path" }] }),
    );
    await writeFile(join(repo, "src/index.ts"), 'export { base } from "./base.js";\n');
    await writeFile(join(repo, "src/messages.json"), '{\n  "hello": "world"\n}\n');
    await writeFile(join(repo, "src/math.ts"), "export const factor = 1;\n");
    await writeFile(join(repo, "src/critical/core.ts"), 'export { root } from "./root.js";\n');
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");
    const baseSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    const makeCardWt = async (id: string, edits: ReadonlyArray<readonly [string, string]>) => {
      const wt = join(repo, ".aftermath", "worktrees", id);
      await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
      await git(repo, "worktree", "add", "-b", `aftermath/${id}`, wt, baseSha);
      for (const [rel, content] of edits) {
        await writeFile(join(wt, rel), content);
      }
      await git(wt, "add", ".");
      await git(wt, "commit", "-m", id);
      const card: MergeCard & { readonly mergeQueuedAt: number | null } = {
        id,
        projectId: "p1",
        title: `Card ${id}`,
        column: "merge",
        mergeState: "queued",
        mergeReason: null,
        queuedBy: "owner",
        mergeQueuedAt: 100,
        hadWorktree: true,
        worktree: { path: wt, branch: `aftermath/${id}`, baseSha, baseRef: "refs/heads/main" },
      };
      return card;
    };

    // Prepare 3 cards from baseSha before advancing main
    const additiveCard = await makeCardWt("c-add", [
      ["src/index.ts", 'export { base } from "./base.js";\nexport { cardA } from "./a.js";\n'],
      ["src/messages.json", '{\n  "hello": "world",\n  "cardA": "ok"\n}\n'],
    ]);
    const semanticCard = await makeCardWt("c-sem", [["src/math.ts", "export const factor = 2;\n"]]);
    const strictCard = await makeCardWt("c-strict", [
      ["src/critical/core.ts", 'export { root } from "./root.js";\nexport { strictA } from "./sa.js";\n'],
    ]);

    // Advance main with conflicting lines on all 4 files
    await writeFile(join(repo, "src/index.ts"), 'export { base } from "./base.js";\nexport { mainB } from "./b.js";\n');
    await writeFile(join(repo, "src/messages.json"), '{\n  "hello": "world",\n  "mainB": "ok"\n}\n');
    await writeFile(join(repo, "src/math.ts"), "export const factor = 3;\n");
    await writeFile(join(repo, "src/critical/core.ts"), 'export { root } from "./root.js";\nexport { mainStrict } from "./ms.js";\n');
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "main advances");

    const cardsById = new Map<string, MergeCard>([
      [additiveCard.id, additiveCard],
      [semanticCard.id, semanticCard],
      [strictCard.id, strictCard],
    ]);
    const sentBack: string[] = [];
    const mergedIds: string[] = [];
    let moveId = 1;
    const moves: RefMoveLog = {
      record: () => Effect.sync(() => moveId++),
      discard: () => Effect.void,
      last: () => Effect.succeed(null),
      lastOnRef: () => Effect.succeed(null),
    };

    const fakeSandbox: SandboxPolicy = { allowWrite: [], denyWrite: [], allowRead: [repo], denyRead: [] };
    const deps: MergeQueueDeps = {
      projects: Effect.succeed(["p1"]),
      cards: () => Effect.succeed([...cardsById.values()].map((c) => ({ ...c, mergeQueuedAt: 100 }))),
      card: (id) => Effect.succeed(cardsById.get(id) ?? null),
      root: () => Effect.succeed(repo),
      checks: () => Effect.succeed(["echo ok"]),
      approval: () => Effect.succeed(null),
      changedFiles: (path, sha) => changedFiles(path, sha).pipe(Effect.orElseSucceed(() => null)),
      withProject: (_pid, eff) => eff,
      withGit: (_pid, eff) => eff,
      setMerge: (id, patch) =>
        Effect.sync(() => {
          const card = cardsById.get(id);
          if (card !== undefined) (card as { mergeState: typeof card.mergeState }).mergeState = patch.state;
        }),
      refuse: () => Effect.void,
      sendBack: (id) =>
        Effect.sync(() => {
          sentBack.push(id);
          return true;
        }),
      sandbox: () => Effect.succeed(fakeSandbox),
      pinnedCheckEnv: async () => ({ ok: true as const, env: {} }),
      installDeps: () => Effect.succeed({ kind: "none" as const }),
      runCheck: () => Effect.succeed({ kind: "passed" as const }),
      moves,
      refreshMain: () => Effect.succeed({ kind: "current" as const }),
      merged: (id) =>
        Effect.sync(() => {
          mergedIds.push(id);
        }),
      land: () => Effect.succeed(true),
      changed: () => Effect.void,
      lastMerge: () => Effect.succeed(null),
      revertCard: () => Effect.succeed(null),
      mergeRef: () => Effect.succeed(null),
      openFixCard: () => Effect.succeed(null),
      paused: () => Effect.succeed(false),
      resolveConflict: ({ baseSha: bSha, headSha, targetSha, cardRisk }) =>
        resolveMechanicalConflictDetached({
          repoRoot: repo,
          baseSha: bSha,
          headSha,
          targetSha,
          cardRisk,
        }),
    };

    // 1. Additive export + disjoint JSON 3-way conflict → auto-resolved via detached index & merged WITHOUT mutating card branch!
    const cardHeadBefore = (await git(additiveCard.worktree!.path, "rev-parse", "HEAD")).stdout.trim();
    const addRes = await Effect.runPromise(mergeOne(deps, "c-add"));
    expect(addRes.kind).toBe("merged");
    expect(mergedIds).toEqual(["c-add"]);
    expect(sentBack).toEqual([]);
    // B5 regression: card's own branch HEAD was NEVER mutated (approvalCovers stays 100% intact across retries)!
    expect((await git(additiveCard.worktree!.path, "rev-parse", "HEAD")).stdout.trim()).toBe(cardHeadBefore);
    const mergedIndex = readFileSync(join(repo, "src/index.ts"), "utf8");
    expect(mergedIndex).toContain('export { mainB } from "./b.js";');
    expect(mergedIndex).toContain('export { cardA } from "./a.js";');
    expect(JSON.parse(readFileSync(join(repo, "src/messages.json"), "utf8"))).toEqual({
      hello: "world",
      mainB: "ok",
      cardA: "ok",
    });

    // 2. B6 regression: Owner-raised `risk: "strict"` card is refused even for a mechanical export conflict!
    const raisedStrictCard = await makeCardWt("c-raised", [
      ["src/index.ts", 'export { base } from "./base.js";\nexport { raisedC } from "./rc.js";\n'],
    ]);
    const raisedCardWithStrict: MergeCard = { ...raisedStrictCard, risk: "strict" };
    cardsById.set(raisedCardWithStrict.id, raisedCardWithStrict);
    const raisedRes = await Effect.runPromise(mergeOne(deps, "c-raised"));
    expect(raisedRes.kind).toBe("conflict");
    expect(sentBack).toContain("c-raised");

    // 3. Semantic overlapping edit conflict → refused & sent back with untouched conflict markers!
    const semRes = await Effect.runPromise(mergeOne(deps, "c-sem"));
    expect(semRes.kind).toBe("conflict");
    expect(sentBack).toContain("c-sem");
    expect(readFileSync(join(semanticCard.worktree!.path, "src/math.ts"), "utf8")).toContain("<<<<<<<");

    // 4. Strict-risk file conflict → refused even though it is an additive export!
    const strictRes = await Effect.runPromise(mergeOne(deps, "c-strict"));
    expect(strictRes.kind).toBe("conflict");
    expect(sentBack).toContain("c-strict");
    expect(readFileSync(join(strictCard.worktree!.path, "src/critical/core.ts"), "utf8")).toContain("<<<<<<<");
  }, 20_000);

  it("validates Aftermath's own root aftermath.workflow.json and resolves Tier 0/1/2 plans cleanly", async () => {
    const repoRoot = join(import.meta.dirname, "../../../..");
    const raw = readFileSync(join(repoRoot, WORKFLOW_CONFIG_FILE), "utf8");
    const parsed = parseWorkflowConfig(raw);
    expect(isWorkflowConfigError(parsed)).toBe(false);
    if (isWorkflowConfigError(parsed)) return;

    expect(parsed.version).toBe(1);
    expect(parsed.maxWarmSlots).toBe(4);
    expect(parsed.merge.maxBatchSize).toBe(4);
    expect(parsed.merge.allowStackedDeps).toBe(true);
    expect(parsed.merge.conflictFixerMaxLines).toBe(60);
    expect(parsed.review.adaptiveDepth).toBe(true);
    expect(parsed.review.stewardMaxLines).toBe(30);

    const loaded = await Effect.runPromise(loadWorkflowConfig(repoRoot));
    expect(isWorkflowConfigError(loaded)).toBe(false);

    const resolved = await Effect.runPromise(
      resolveCardChecks({
        trustedRepoRoot: repoRoot,
        worktree: repoRoot,
        changedFiles: ["packages/contracts/src/workflow.ts"],
        risk: "normal",
        stage: "verify",
      }),
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const plan = planVerification({
      config: resolved.config,
      risk: "normal",
      checks: resolved.checks,
      changedFiles: ["packages/contracts/src/workflow.ts"],
    });
    expect(plan.tier0.some((c) => c.def.id === "lint")).toBe(true);
    expect(plan.tier0.some((c) => c.def.id === "typecheck")).toBe(true);
    expect(plan.tier1Parallel.some((c) => c.def.id === "unit-tests")).toBe(true);
    expect(plan.needsTestWritingTurn).toBe(false);

    // device-helper-build is NOT in aftermath.workflow.json (Swift is blocked by ESCAPE_RULES in the
    // merge sandbox and runs via scripts/board-e2e/outside-checks.mjs instead). Instead, .aftermath-risk.json
    // marks apps/device-helper/ as strict so Swift+TS cards NEVER skip E2E!
    expect(parsed.checks.some((c) => c.id === "device-helper-build")).toBe(false);
    const heavyUnrelated = await Effect.runPromise(
      resolvePreMergeHeavyChecks({
        repoRoot,
        treePath: repoRoot,
        changedFiles: ["packages/contracts/src/workflow.ts"],
        risk: "normal",
      }),
    );
    expect(heavyUnrelated).toEqual({ kind: "ok", checks: [], skips: [] });

    const riskRaw = readFileSync(join(repoRoot, RISK_POLICY_FILE), "utf8");
    const riskPolicy = parseRiskPolicy(RISK_POLICY_FILE, riskRaw);
    expect("error" in riskPolicy).toBe(false);
    if ("error" in riskPolicy) return;
    const mixedFiles = ["apps/device-helper/Sources/DeviceHelper/Protocol.swift", "packages/contracts/src/workflow.ts"];
    const mixedRisk = changeRiskFrom({ policies: [{ path: RISK_POLICY_FILE, text: riskRaw }], changedLines: 10 }, mixedFiles);
    expect(mixedRisk.level).toBe("strict");

    // Prove a card touching BOTH Swift (apps/device-helper/) and TS never skips E2E even when all TS Tier 0/1 checks
    // already have valid passing attestations on HEAD^{tree}!
    const mixedRepo = freshDir("wf-swift-ts-e2e-");
    const mixedData = join(freshDir("wf-swift-ts-db-"), "data");
    await mkdir(join(mixedRepo, "apps", "device-helper", "Sources", "DeviceHelper"), { recursive: true });
    await mkdir(join(mixedRepo, "packages", "contracts", "src"), { recursive: true });
    await mkdir(mixedData, { recursive: true });
    await initRepo(mixedRepo);
    await writeFile(join(mixedRepo, RISK_POLICY_FILE), riskRaw);
    await writeFile(
      join(mixedRepo, WORKFLOW_CONFIG_FILE),
      workflowJson({
        checks: [{ id: "ts-fast", tier: "fast", scope: "repo", command: "echo ok", inputs: ["**/*.ts"] }],
      }),
    );
    await writeFile(join(mixedRepo, "apps", "device-helper", "Sources", "DeviceHelper", "Protocol.swift"), "struct P {}\n");
    await writeFile(join(mixedRepo, "packages", "contracts", "src", "workflow.ts"), "export const x = 1;\n");
    await git(mixedRepo, "add", ".");
    await git(mixedRepo, "commit", "-m", "swift+ts change");
    const mixedHead = (await git(mixedRepo, "rev-parse", "HEAD")).stdout.trim();
    const mixedComputedRisk = changeRiskFrom({ policies: [{ path: RISK_POLICY_FILE, text: riskRaw }], changedLines: 10 }, mixedFiles);
    expect(mixedComputedRisk.level).toBe("strict");
    await Effect.runPromise(
      Effect.gen(function* () {
        const proj = yield* Projects.insertOrGet({ name: "mixed", path: mixedRepo });
        yield* Cards.insert({
          id: "c-swift-ts",
          projectId: proj.id,
          column: "review",
          rank: "a0",
          title: "Swift + TS Card",
          description: "",
          agent: "claude",
          model: "sonnet",
          permissionMode: "auto",
          accountId: "a1",
        });
        // Run & attest the TS fast check first so normal-risk would skip E2E, proving strict risk blocks the skip!
        yield* runParallelTier1Checks({
          projectId: proj.id,
          cardId: "c-swift-ts",
          repoRoot: mixedRepo,
          worktreePath: mixedRepo,
          baseSha: mixedHead,
          changedFiles: mixedFiles,
          risk: "normal",
          sandbox: { allowWrite: [mixedRepo], denyWrite: [], allowRead: [], denyRead: [] },
          execCheck: () => Effect.succeed({ kind: "passed" as const }),
        });
        const skipIfNormal = yield* shouldSkipE2eViaTestingTrophy({
          projectId: proj.id,
          cardId: "c-swift-ts",
          repoRoot: mixedRepo,
          worktreePath: mixedRepo,
          baseSha: mixedHead,
          changedFiles: mixedFiles,
          risk: "normal",
        });
        expect(skipIfNormal.skip).toBe(true);
        const skipWithPolicyRisk = yield* shouldSkipE2eViaTestingTrophy({
          projectId: proj.id,
          cardId: "c-swift-ts",
          repoRoot: mixedRepo,
          worktreePath: mixedRepo,
          baseSha: mixedHead,
          changedFiles: mixedFiles,
          risk: mixedComputedRisk.level,
        });
        expect(skipWithPolicyRisk.skip).toBe(false);
      }).pipe(Effect.provide(dbLayer(mixedData)), Effect.scoped),
    );

    // Regression #11: warm slots directory is allowed to bind unix sockets under harnessCwdSockets
    expect(harnessCwdSockets(repoRoot, join(repoRoot, ".aftermath", "slots", "slot-1"), [])).toBe(true);

    // Regression #14: >4MB diff overflow (diffLinesOverride = MAX_SAFE_INTEGER) gets multi-lane, never fast-single
    const giantPlan = await Effect.runPromise(
      adaptiveReviewSectionFor({
        repoRoot,
        risk: "light",
        unifiedDiff: "",
        diffLinesOverride: Number.MAX_SAFE_INTEGER,
      }),
    );
    expect(giantPlan).toContain("multi-lane");

    // Regression #4 & #5: Swift-only change (zero matching Tier 0/1 checks) must NOT skip E2E,
    // and projects without aftermath.workflow.json must NOT run detached conflict fixer!
    const noWfRepo = freshDir("wf-no-config-");
    await initRepo(noWfRepo);
    const noWfHead = (await git(noWfRepo, "rev-parse", "HEAD")).stdout.trim();
    const noWfConflict = await Effect.runPromise(
      resolveMechanicalConflictDetached({
        repoRoot: noWfRepo,
        baseSha: noWfHead,
        headSha: noWfHead,
        targetSha: noWfHead,
        cardRisk: "normal",
      }),
    );
    expect(noWfConflict.resolved).toBe(false);
    if (!noWfConflict.resolved) expect(noWfConflict.reason).toContain("not configured");

    // Regression #5: runParallelTier1Checks is a no-op when aftermath.workflow.json does not exist
    const noWfData = join(freshDir("wf-no-wf-db-"), "data");
    await mkdir(noWfData, { recursive: true });
    let parallelRan = 0;
    await Effect.runPromise(
      runParallelTier1Checks({
        projectId: "p-none",
        cardId: "c-none",
        repoRoot: noWfRepo,
        worktreePath: noWfRepo,
        baseSha: noWfHead,
        changedFiles: ["src.ts"],
        risk: "normal",
        sandbox: { allowWrite: [noWfRepo], denyWrite: [], allowRead: [noWfRepo], denyRead: [] },
        execCheck: () => {
          parallelRan += 1;
          return Effect.succeed({ kind: "passed" as const });
        },
      }).pipe(Effect.provide(dbLayer(noWfData)), Effect.scoped),
    );
    expect(parallelRan).toBe(0);

    // Regression #4 & #8: env-skipped Tier 0/1 check blocks E2E skip, and runPostMergeDeferredChecks runs heavy checks!
    const postRepo = freshDir("wf-post-merge-");
    const postData = join(freshDir("wf-post-db-"), "data");
    await mkdir(postData, { recursive: true });
    await initRepo(postRepo);
    await writeFile(
      join(postRepo, WORKFLOW_CONFIG_FILE),
      workflowJson({
        merge: {
          optimisticPostMerge: true,
          autoRevertOnMainRed: true,
          maxBatchSize: 2,
          allowStackedDeps: true,
          conflictFixerMaxLines: 60,
        },
        checks: [
          {
            id: "missing-tool-check",
            tier: "fast",
            scope: "repo",
            command: "echo hi",
            requires: ["cmd:definitely_not_installed_binary_xyz"],
          },
          {
            id: "heavy-post",
            label: "Heavy Post-Merge Suite",
            tier: "heavy",
            scope: "repo",
            command: "echo heavy",
            runOn: ["post-merge"],
          },
        ],
      }),
    );
    await git(postRepo, "add", ".");
    await git(postRepo, "commit", "-m", "post-merge config");
    const postHead = (await git(postRepo, "rev-parse", "HEAD")).stdout.trim();

    await Effect.runPromise(
      Effect.gen(function* () {
        const proj = yield* Projects.insertOrGet({ name: "post", path: postRepo });
        yield* Cards.insert({
          id: "c-post",
          projectId: proj.id,
          column: "done",
          rank: "a0",
          title: "Post card",
          description: "",
          agent: "claude",
          model: "sonnet",
          permissionMode: "auto",
          accountId: "a1",
        });
        // #4: env-skipped fast check prevents E2E skip
        const trophyEnvSkip = yield* shouldSkipE2eViaTestingTrophy({
          projectId: proj.id,
          cardId: "c-post",
          repoRoot: postRepo,
          worktreePath: postRepo,
          baseSha: postHead,
          changedFiles: ["src.ts"],
          risk: "normal",
        });
        expect(trophyEnvSkip.skip).toBe(false);

        // #8: deferred heavy/post-merge check runs with projectEnv + pinnedCheckEnv, masks secrets, and reports autoRevert on real failure!
        let heavyRan = false;
        let seenEnv: Readonly<Record<string, string>> | undefined;
        const postRes = yield* runPostMergeDeferredChecks({
          projectId: proj.id,
          cardId: "c-post",
          repoRoot: postRepo,
          mergedSha: postHead,
          mainRef: "main",
          changedFiles: ["src.ts"],
          risk: "normal",
          projectEnv: { env: { APP_API_URL: "https://api.example.test", SECRET_KEY: "super-secret-xyz" }, secretValues: ["super-secret-xyz"] },
          pinnedCheckEnv: async () => ({ ok: true as const, env: { PINNED_PM_BIN: "/pinned/pnpm" } }),
          sandboxFor: (treePath) =>
            Effect.succeed({ allowWrite: [treePath], denyWrite: [], allowRead: [treePath], denyRead: [] }),
          execCheck: (spec) => {
            heavyRan = true;
            seenEnv = spec.env;
            return Effect.succeed({ kind: "failed" as const, exitCode: 1, tail: "regression with super-secret-xyz", timedOut: false });
          },
        });
        expect(heavyRan).toBe(true);
        expect(seenEnv?.APP_API_URL).toBe("https://api.example.test");
        expect(seenEnv?.PINNED_PM_BIN).toBe("/pinned/pnpm");
        expect(postRes.ran).toBe(true);
        if (postRes.ran && !postRes.passed) {
          expect(postRes.failedCheck).toBe("Heavy Post-Merge Suite");
          expect(postRes.detail).not.toContain("super-secret-xyz");
          expect(postRes.autoRevert).toBe(true);
        }

        // Regression: runner/harness crash in execCheck must NEVER trigger autoRevert!
        const runnerCrashRes = yield* runPostMergeDeferredChecks({
          projectId: proj.id,
          cardId: "c-post",
          repoRoot: postRepo,
          mergedSha: postHead,
          mainRef: "main",
          changedFiles: ["src.ts"],
          risk: "normal",
          pinnedCheckEnv: async () => ({ ok: true as const, env: {} }),
          sandboxFor: (treePath) =>
            Effect.succeed({ allowWrite: [treePath], denyWrite: [], allowRead: [treePath], denyRead: [] }),
          execCheck: () => Effect.die(new Error("spawn ENOMEM")),
        });
        expect(runnerCrashRes.ran).toBe(true);
        if (runnerCrashRes.ran && !runnerCrashRes.passed) {
          expect(runnerCrashRes.autoRevert).toBe(false);
        }

        // Regression: post-merge dependency install failure must NEVER trigger autoRevert even when autoRevertOnMainRed=true!
        yield* Effect.promise(async () => {
          await writeFile(join(postRepo, "package.json"), '{"name":"demo"}\n');
          await git(postRepo, "add", "package.json");
          await git(postRepo, "commit", "-m", "add package.json");
        });
        const postWithPkgHead = (yield* Effect.promise(() => git(postRepo, "rev-parse", "HEAD"))).stdout.trim();
        const depsFailRes = yield* runPostMergeDeferredChecks({
          projectId: proj.id,
          cardId: "c-post",
          repoRoot: postRepo,
          mergedSha: postWithPkgHead,
          mainRef: "main",
          changedFiles: ["src.ts"],
          risk: "normal",
          sandboxFor: (treePath) =>
            Effect.succeed({ allowWrite: [treePath], denyWrite: [], allowRead: [treePath], denyRead: [] }),
          installDeps: () => Effect.succeed({ kind: "failed" as const, blame: "harness" as const, reason: "registry unreachable" }),
        });
        expect(depsFailRes.ran).toBe(true);
        if (depsFailRes.ran && !depsFailRes.passed) {
          expect(depsFailRes.failedCheck).toBe("dependencies");
          expect(depsFailRes.autoRevert).toBe(false);
        }
      }).pipe(Effect.provide(dbLayer(postData)), Effect.scoped),
    );

    // Regression: OS-mismatched Tier 0/1 check blocks Testing Trophy E2E skip!
    const osRepo = freshDir("wf-os-skip-");
    const osData = join(freshDir("wf-os-db-"), "data");
    await mkdir(osData, { recursive: true });
    await initRepo(osRepo);
    const otherOs = process.platform === "win32" ? "darwin" : "win32";
    await writeFile(
      join(osRepo, WORKFLOW_CONFIG_FILE),
      workflowJson({
        checks: [{ id: "other-os-fast", tier: "fast", scope: "repo", command: "echo hi", os: [otherOs] }],
      }),
    );
    await git(osRepo, "add", ".");
    await git(osRepo, "commit", "-m", "other-os config");
    const osHead = (await git(osRepo, "rev-parse", "HEAD")).stdout.trim();
    await Effect.runPromise(
      Effect.gen(function* () {
        const proj = yield* Projects.insertOrGet({ name: "os", path: osRepo });
        const osSkip = yield* shouldSkipE2eViaTestingTrophy({
          projectId: proj.id,
          cardId: "c-os",
          repoRoot: osRepo,
          worktreePath: osRepo,
          baseSha: osHead,
          changedFiles: ["src.ts"],
          risk: "normal",
        });
        expect(osSkip.skip).toBe(false);
      }).pipe(Effect.provide(dbLayer(osData)), Effect.scoped),
    );
  }, 20_000);

  it("enforces heavy check invariants in mergeOne & toolchain-profile (items 2–11: empty merge.checks, normal-risk heavy without runOn, post-install cmd probe, skip notes, tcp/error wait, runner-first OS/tool, mainRedWhy base command, timeoutMs everywhere, deleted component skip, 4000-char cap)", async () => {
    // Item 3: heavy check without `runOn` applies on normal risk at merge (and verify), not dropped!
    const noRunOnCfg = parseWorkflowConfig(
      workflowJson({
        checks: [{ id: "heavy-default", label: "Heavy default", tier: "heavy", scope: "repo", command: "echo heavy", inputs: ["src/**"] }],
      }),
    );
    expect(isWorkflowConfigError(noRunOnCfg)).toBe(false);
    if (isWorkflowConfigError(noRunOnCfg)) return;
    expect(checkAppliesToRisk(noRunOnCfg.checks[0]!, "normal", "merge")).toBe(true);
    expect(checkAppliesToRisk(noRunOnCfg.checks[0]!, "light", "merge")).toBe(false);
    expect(checkAppliesToRisk(noRunOnCfg.checks[0]!, "normal", "hand-in")).toBe(false);

    // Item 11: {files} expansion exceeding 4000 chars falls back cleanly to plain `def.command`!
    const longFiles = Array.from({ length: 120 }, (_, i) => `packages/very-long-package-directory-name/src/file-number-${String(i).padStart(3, "0")}.ts`);
    const longCfg = parseWorkflowConfig(
      workflowJson({
        checks: [
          {
            id: "lint-long",
            tier: "heavy",
            scope: "files",
            command: "lint-all",
            affectedCommand: "lint-files {files}",
            inputs: ["**/*.ts"],
            runOn: ["normal", "strict"],
          },
        ],
      }),
    );
    expect(isWorkflowConfigError(longCfg)).toBe(false);
    if (isWorkflowConfigError(longCfg)) return;
    const resolvedLong = await resolveWorkflowChecks({
      config: longCfg,
      changedFiles: longFiles,
      risk: "normal",
      stage: "merge",
      probe: { platform: "darwin", fileExists: async () => true, tcpListening: async () => true, hasCommand: async () => true },
    });
    expect(resolvedLong[0]?.command).toBe("lint-all");
    expect(resolvedLong[0]!.command.length).toBeLessThanOrEqual(WORKFLOW_COMMAND_MAX_LENGTH);
    const resolvedShort = await resolveWorkflowChecks({
      config: longCfg,
      changedFiles: ["packages/a/src/one.ts", "packages/a/src/two.ts"],
      risk: "normal",
      stage: "merge",
      probe: { platform: "darwin", fileExists: async () => true, tcpListening: async () => true, hasCommand: async () => true },
    });
    expect(resolvedShort[0]?.command).toContain("lint-files ");
    expect(resolvedShort[0]?.command).toContain("packages/a/src/one.ts");

    // Shared real-git harness for Items 2, 4, 5, 6, 7, 8, 9, 10
    const repo = freshDir("wf-heavy-invariants-");
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@aftermath.local");
    await git(repo, "config", "user.name", "Test");
    await mkdir(join(repo, "apps", "old-comp"), { recursive: true });
    await writeFile(join(repo, "apps", "old-comp", "main.txt"), "legacy\n");
    await writeFile(join(repo, "base.txt"), "base\n");
    await writeFile(
      join(repo, WORKFLOW_CONFIG_FILE),
      workflowJson({
        merge: { maxBatchSize: 3, optimisticPostMerge: false, autoRevertOnMainRed: false, allowStackedDeps: true, conflictFixerMaxLines: 60 },
        checks: [
          {
            id: "old-comp-build",
            label: "Old component build",
            tier: "heavy",
            scope: "repo",
            command: "tool build --package-path apps/old-comp",
            inputs: ["apps/old-comp/**"],
            runOn: ["normal", "strict"],
          },
          {
            id: "old-comp-dir",
            label: "Old component dir check",
            tier: "heavy",
            scope: "repo",
            dir: "apps/old-comp",
            command: "make test",
            inputs: ["apps/old-comp/**"],
            runOn: ["normal", "strict"],
          },
          {
            id: "old-comp-inputs",
            label: "Old component inputs-only check",
            tier: "heavy",
            scope: "repo",
            command: "make legacy-smoke",
            inputs: ["apps/old-comp/**"],
            runOn: ["normal", "strict"],
          },
        ],
      }),
    );
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "initial");

    await mkdir(join(repo, ".aftermath", "worktrees"), { recursive: true });
    const baseCards = new Map<string, MergeCard & { readonly mergeQueuedAt: number | null }>();
    let cardSeq = 0;
    const makeBranchCard = async (
      edit: (wt: string) => Promise<void>,
      risk: "light" | "normal" | "strict" = "normal",
    ): Promise<MergeCard & { readonly mergeQueuedAt: number | null }> => {
      cardSeq += 1;
      const id = `hc-${cardSeq}`;
      const baseSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
      const wt = join(repo, ".aftermath", "worktrees", id);
      await git(repo, "worktree", "add", "-b", `aftermath/${id}`, wt, baseSha);
      await edit(wt);
      await git(wt, "add", "-A");
      await git(wt, "commit", "-m", `card ${id}`);
      const card: MergeCard & { readonly mergeQueuedAt: number | null } = {
        id,
        projectId: "proj-hc",
        title: `Card ${id}`,
        column: "merge",
        mergeState: "queued",
        mergeReason: null,
        queuedBy: "owner",
        mergeQueuedAt: cardSeq * 100,
        hadWorktree: true,
        risk,
        worktree: { path: wt, branch: `aftermath/${id}`, baseSha, baseRef: "refs/heads/main" },
      };
      baseCards.set(id, card);
      return card;
    };

    let hcMoveId = 1;
    const refMoves: RefMoveLog = {
      record: () => Effect.sync(() => hcMoveId++),
      discard: () => Effect.void,
      last: () => Effect.succeed(null),
      lastOnRef: () => Effect.succeed(null),
    };
    const mkBaseDeps = (): Parameters<typeof mergeOne>[0] => ({
      root: () => Effect.succeed(repo),
      card: (id) => Effect.succeed(baseCards.get(id) ?? null),
      checks: () => Effect.succeed([]), // Item 2: empty merge.checks!
      sandbox: () => Effect.succeed(null),
      approval: () => Effect.succeed(null),
      changedFiles: (path, sha) => changedFiles(path, sha).pipe(Effect.orElseSucceed(() => null)),
      setMerge: (id, s) =>
        Effect.sync(() => {
          const cur = baseCards.get(id);
          if (cur !== undefined) baseCards.set(id, { ...cur, mergeState: s.state, mergeReason: s.reason });
        }),
      sendBack: () => Effect.succeed(true),
      refuse: () => Effect.void,
      merged: () => Effect.void,
      changed: () => Effect.void,
      withProject: (_p, eff) => eff,
      withGit: (_p, eff) => eff,
      moves: refMoves,
      installDeps: () => Effect.succeed({ kind: "none" as const }),
      pinnedCheckEnv: async () => ({ ok: true as const, env: {} }),
    });

    // Item 2: empty merge.checks STILL runs workflowHeavyChecks and rejects failing heavy check!
    const cEmpty = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item2.ts"), "export const x = 2;\n");
    });
    const item2Ran: string[] = [];
    const item2Res = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [{ id: "h2", label: "Heavy 2", dir: "", command: "heavy-2", baseCommand: "heavy-2" }],
              skips: [],
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              item2Ran.push(spec.command);
              if (existsSync(join(spec.cwd, "item2.ts"))) {
                return { kind: "failed" as const, exitCode: 1, tail: "broken heavy-2", timedOut: false };
              }
              return { kind: "passed" as const };
            }),
        },
        cEmpty.id,
      ),
    );
    expect(item2Ran).toContain("heavy-2");
    expect(item2Res.kind).toBe("check-failed");

    // Item 4: cmd: requirement is probed AFTER installDeps (tool only exists once installDeps populates node_modules/.bin)!
    const cPostInstall = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item4.ts"), "export const x = 4;\n");
    });
    const item4Ran: string[] = [];
    const item4Skips: string[] = [];
    const item4Res = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          installDeps: (spec) =>
            Effect.promise(async () => {
              const binDir = join(spec.mergePath, "node_modules", ".bin");
              await mkdir(binDir, { recursive: true });
              await writeFile(join(binDir, "installed-only-tool-xyz"), "#!/bin/sh\nexit 0\n");
              return { kind: "installed" as const };
            }),
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "h4",
                  label: "Post-install tool check",
                  dir: "",
                  command: "installed-only-tool-xyz --check",
                  baseCommand: "installed-only-tool-xyz --check",
                  requires: ["cmd:installed-only-tool-xyz"],
                },
              ],
              skips: [],
            }),
          checkSkipped: (_id, note) =>
            Effect.sync(() => {
              item4Skips.push(note);
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              item4Ran.push(spec.command);
              return { kind: "passed" as const };
            }),
        },
        cPostInstall.id,
      ),
    );
    expect(item4Skips).toEqual([]);
    expect(item4Ran).toContain("installed-only-tool-xyz --check");
    expect(item4Res.kind).toBe("merged");

    // Item 5: invalid config, wrong OS, and missing tool are all reported via `checkSkipped` (never silently dropped)!
    const badCfgRepo = freshDir("wf-bad-cfg-");
    await initRepo(badCfgRepo);
    await writeFile(join(badCfgRepo, WORKFLOW_CONFIG_FILE), "{ invalid json");
    const badCfgRes = await Effect.runPromise(
      resolvePreMergeHeavyChecks({
        repoRoot: badCfgRepo,
        treePath: badCfgRepo,
        changedFiles: ["a.ts"],
        risk: "normal",
      }),
    );
    expect(badCfgRes.kind).toBe("ok");
    if (badCfgRes.kind === "ok") {
      expect(badCfgRes.checks).toEqual([]);
      expect(badCfgRes.skips.some((s) => s.includes("invalid aftermath.workflow.json"))).toBe(true);
    }

    const cSkipNotes = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item5.ts"), "export const x = 5;\n");
    });
    const item5Skips: string[] = [];
    const item5Res = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          localPlatform: "darwin",
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                { id: "win-only", label: "Windows heavy", dir: "", command: "win-check", baseCommand: "win-check", os: ["win32"] },
                {
                  id: "missing-bin",
                  label: "Missing tool heavy",
                  dir: "",
                  command: "nope-check",
                  baseCommand: "nope-check",
                  requires: ["cmd:definitely-missing-tool-99999"],
                },
              ],
              skips: ["Workflow heavy checks skipped: invalid aftermath.workflow.json (not valid JSON)"],
            }),
          checkSkipped: (_id, note) =>
            Effect.sync(() => {
              item5Skips.push(note);
            }),
          runCheck: () => Effect.succeed({ kind: "passed" as const }),
        },
        cSkipNotes.id,
      ),
    );
    expect(item5Res.kind).toBe("merged");
    expect(item5Skips.some((s) => s.includes("invalid aftermath.workflow.json"))).toBe(true);
    expect(item5Skips.some((s) => s.includes("requires OS win32"))).toBe(true);
    expect(item5Skips.some((s) => s.includes("definitely-missing-tool-99999"))).toBe(true);

    // Item 6: unreachable tcp: service OR internal heavy-check error makes card WAIT (never merges unchecked!)
    const cTcpWait = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item6a.ts"), "export const x = 6;\n");
    });
    const tcpWaitRes = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "tcp-heavy",
                  label: "Postgres heavy",
                  dir: "",
                  command: "pg-heavy",
                  baseCommand: "pg-heavy",
                  requires: ["tcp:127.0.0.1:1"],
                },
              ],
              skips: [],
            }),
        },
        cTcpWait.id,
      ),
    );
    expect(tcpWaitRes.kind).toBe("waiting");

    const cErrWait = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item6b.ts"), "export const x = 66;\n");
    });
    const errWaitRes = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          workflowHeavyChecks: () => Effect.die(new Error("boom inside heavy planner")),
        },
        cErrWait.id,
      ),
    );
    expect(errWaitRes.kind).toBe("waiting");

    // Item 7 + Item 9 (runner timeoutMs): runner placement runs BEFORE local OS & local tool probing!
    // On darwin, a linux-only check requiring a missing local tool STILL runs on the remote Linux runner with its timeoutMs!
    const cRunner = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item7.ts"), "export const x = 7;\n");
    });
    const runnerSpecs: Array<{ command: string; timeoutMs: number }> = [];
    const runnerRes = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          localPlatform: "darwin",
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "linux-heavy",
                  label: "Linux runner heavy",
                  dir: "",
                  command: "linux-only-suite",
                  baseCommand: "linux-only-suite",
                  os: ["linux"],
                  requires: ["cmd:linux-only-tool-99999"],
                  timeoutMs: 77_000,
                },
              ],
              skips: [],
            }),
          runner: {
            choose: () => Effect.succeed({ kind: "machine" as const, machineId: "m-linux", name: "Linux Runner" }),
            run: (_machineId, spec) =>
              Effect.sync(() => {
                runnerSpecs.push({ command: spec.command, timeoutMs: spec.timeoutMs });
                return { kind: "passed" as const };
              }),
          },
        },
        cRunner.id,
      ),
    );
    expect(runnerRes.kind).toBe("merged");
    expect(runnerSpecs).toEqual([{ command: "linux-only-suite", timeoutMs: 77_000 }]);

    // Item 8 + Item 9 (local & mainRedWhy timeoutMs): mainRedWhy uses unexpanded baseCommand (not {files} with brand-new file!)
    // and passes timeoutMs on BOTH the card check and mainRedWhy!
    const cMainCmd = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "brand-new-file.ts"), "export const bad = true;\n");
    });
    const seenMainCmdCalls: Array<{ command: string; timeoutMs: number | undefined; hasNewFile: boolean }> = [];
    const mainCmdRes = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "h8",
                  label: "Files heavy",
                  dir: "",
                  command: "heavy-check 'brand-new-file.ts'",
                  baseCommand: "heavy-check .",
                  timeoutMs: 42_000,
                },
              ],
              skips: [],
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              const hasNewFile = existsSync(join(spec.cwd, "brand-new-file.ts"));
              seenMainCmdCalls.push({ command: spec.command, timeoutMs: spec.timeoutMs, hasNewFile });
              if (hasNewFile) {
                return { kind: "failed" as const, exitCode: 1, tail: "lint error in brand-new-file.ts", timedOut: false };
              }
              // On main (where brand-new-file.ts does NOT exist): fail if asked for brand-new-file.ts, pass on baseCommand!
              if (spec.command.includes("brand-new-file.ts")) {
                return { kind: "failed" as const, exitCode: 1, tail: "No such file: brand-new-file.ts", timedOut: false };
              }
              return { kind: "passed" as const };
            }),
        },
        cMainCmd.id,
      ),
    );
    expect(mainCmdRes.kind).toBe("check-failed");
    expect(seenMainCmdCalls).toEqual([
      { command: "heavy-check 'brand-new-file.ts'", timeoutMs: 42_000, hasNewFile: true },
      { command: "heavy-check .", timeoutMs: 42_000, hasNewFile: false },
    ]);

    // Item 9 (dedup with merge.checks preserves heavy timeoutMs!)
    const cDedupTimeout = await makeBranchCard(async (wt) => {
      await writeFile(join(wt, "item9.ts"), "export const x = 9;\n");
    });
    const dedupCalls: Array<{ command: string; timeoutMs: number | undefined }> = [];
    const dedupRes = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          checks: () => Effect.succeed(["shared-heavy-cmd"]),
          workflowHeavyChecks: () =>
            Effect.succeed({
              kind: "ok" as const,
              checks: [
                {
                  id: "h9",
                  label: "Shared heavy",
                  dir: "",
                  command: "shared-heavy-cmd",
                  baseCommand: "shared-heavy-cmd",
                  timeoutMs: 99_000,
                },
              ],
              skips: [],
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              dedupCalls.push({ command: spec.command, timeoutMs: spec.timeoutMs });
              return { kind: "passed" as const };
            }),
        },
        cDedupTimeout.id,
      ),
    );
    expect(dedupRes.kind).toBe("merged");
    expect(dedupCalls).toEqual([{ command: "shared-heavy-cmd", timeoutMs: 99_000 }]);

    // Item 10: missingHeavyCheckTarget ONLY skips targets that existed in pre-merge main (`targetSha`)
    // and are gone in the merged tree. Paths that NEVER existed in main (generated dist/smoke.js,
    // --prefix out/pkg, subshell `cd src && node tools/x.js`, or never-tracked dir) MUST still run!
    const nonDeletedRepo = freshDir("wf-nondeleted-");
    await git(nonDeletedRepo, "init", "-b", "main");
    await git(nonDeletedRepo, "config", "user.email", "test@aftermath.local");
    await git(nonDeletedRepo, "config", "user.name", "Test");
    await mkdir(join(nonDeletedRepo, "src", "tools"), { recursive: true });
    await writeFile(join(nonDeletedRepo, "src", "tools", "x.js"), "console.log('ok');\n");
    await writeFile(join(nonDeletedRepo, "src", "app.ts"), "export const a = 1;\n");
    await writeFile(
      join(nonDeletedRepo, WORKFLOW_CONFIG_FILE),
      workflowJson({
        merge: { maxBatchSize: 3, optimisticPostMerge: false, autoRevertOnMainRed: false, allowStackedDeps: true, conflictFixerMaxLines: 60 },
        checks: [
          { id: "smoke-build", label: "Build smoke", tier: "heavy", scope: "repo", command: "pnpm build && node dist/smoke.js", inputs: ["src/**"], runOn: ["normal", "strict"] },
          { id: "prefix-out", label: "Out pkg check", tier: "heavy", scope: "repo", command: "npm test --prefix out/pkg", inputs: ["src/**"], runOn: ["normal", "strict"] },
          { id: "cd-tools", label: "Subshell tools", tier: "heavy", scope: "repo", command: "cd src && node tools/x.js", inputs: ["src/**"], runOn: ["normal", "strict"] },
          { id: "untracked-dir", label: "Generated dir check", tier: "heavy", scope: "repo", dir: "out/generated", command: "echo ok", inputs: ["src/**"], runOn: ["normal", "strict"] },
        ],
      }),
    );
    await git(nonDeletedRepo, "add", ".");
    await git(nonDeletedRepo, "commit", "-m", "init non-deleted");
    const nonDeletedMainSha = (await git(nonDeletedRepo, "rev-parse", "HEAD")).stdout.trim();
    const nonDeletedRes = await Effect.runPromise(
      resolvePreMergeHeavyChecks({
        repoRoot: nonDeletedRepo,
        treePath: nonDeletedRepo,
        targetSha: nonDeletedMainSha,
        changedFiles: ["src/app.ts"],
        risk: "normal",
      }),
    );
    expect(nonDeletedRes.kind).toBe("ok");
    if (nonDeletedRes.kind === "ok") {
      expect(nonDeletedRes.skips).toEqual([]);
      expect(nonDeletedRes.checks.map((c) => c.id)).toEqual(["smoke-build", "prefix-out", "cd-tools", "untracked-dir"]);
    }

    // Genuinely deleted component (existed in targetSha, gone in merged tree): skipped with note and merges cleanly!
    const cDeleteComp = await makeBranchCard(async (wt) => {
      rmSync(join(wt, "apps", "old-comp"), { recursive: true, force: true });
      await writeFile(join(wt, WORKFLOW_CONFIG_FILE), workflowJson({ checks: [] }));
    });
    const item10Skips: string[] = [];
    const item10Ran: string[] = [];
    const item10Res = await Effect.runPromise(
      mergeOne(
        {
          ...mkBaseDeps(),
          workflowHeavyChecks: ({ treePath, targetSha, changedFiles, risk }) =>
            resolvePreMergeHeavyChecks({ repoRoot: repo, treePath, targetSha, changedFiles, risk }),
          checkSkipped: (_id, note) =>
            Effect.sync(() => {
              item10Skips.push(note);
            }),
          runCheck: (spec) =>
            Effect.sync(() => {
              item10Ran.push(spec.command);
              return { kind: "passed" as const };
            }),
        },
        cDeleteComp.id,
      ),
    );
    expect(item10Ran).toEqual([]);
    expect(item10Skips.some((s) => s.includes("Old component build") && s.includes("apps/old-comp"))).toBe(true);
    expect(item10Skips.some((s) => s.includes("Old component dir check") && s.includes("apps/old-comp"))).toBe(true);
    expect(item10Skips.some((s) => s.includes("Old component inputs-only check") && s.includes("apps/old-comp"))).toBe(true);
    expect(item10Res.kind).toBe("merged");
  }, 30_000);
});
