import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Cards from "../db/cards.js";
import { runHandInChecks } from "./hand-in-checks.js";
import {
  WorkflowWakeBus,
  acquireWorktreeSlot,
  computeEnvFingerprint,
  computeInputsHash,
  createAttestedVerifyRunner,
  executeMergeTrainBatch,
  executeVerifyDag,
  formatMutationAdvisory,
  lookupReusablePass,
  planMergeBatch,
  planVerification,
  prepareCardReviewPlan,
  readCardTimingReport,
  readGitTreeBlobs,
  readGitTreeSha,
  releaseWorktreeSlot,
  resolveCardChecks,
  runMicroMutationAdvisory,
  saveCheckAttestation,
} from "./workflow-v2.js";

const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);

const tempDirs: string[] = [];
const freshDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Board Workflow v2.1 — Full 5-Phase In-Process Integration", () => {
  it("runs Warm Slot → Hand-in Attestation → Micro-Mutation + Adaptive Review → Zero-Redundancy Verify DAG → Speculative Merge Train → Telemetry & Wake Bus", async () => {
    const dataDir = freshDir("wfv2-db-");
    const root = freshDir("wfv2-repo-");
    const repo = join(root, "repo");
    const slotsRoot = join(root, "slots");
    await mkdir(repo, { recursive: true });

    // 1. Initialize a real multi-language (Go + declarative workflow) repository
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "go.mod"), "module example.com/demo\n\ngo 1.23\n");
    await mkdir(join(repo, "pkg/calc"), { recursive: true });
    await writeFile(join(repo, "pkg/calc/calc.go"), "package calc\n\nfunc Allow(n int) bool { return n >= 1 }\n");
    await writeFile(
      join(repo, "aftermath.workflow.json"),
      JSON.stringify({
        version: 1,
        preserveOnReset: [".cache", "vendor"],
        checks: [
          {
            id: "go:unit",
            tier: "fast",
            scope: "affected-unit",
            command: "go test ./...",
            affectedCommand: "go test {dirs}",
            inputs: ["**/*.go", "go.mod"],
          },
          {
            id: "api:contract",
            tier: "integration",
            scope: "repo",
            command: "echo contract-ok",
            inputs: ["**/*.go"],
          },
        ],
      }),
    );
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init repo");
    const baseSha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

    await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "proj-go", path: repo });
        const card1 = yield* Cards.insert({
          id: "card-go-1",
          projectId: project.id,
          column: "in_progress",
          rank: "a0",
          title: "Tighten allow bounds",
          description: "bounds",
          agent: "claude",
          model: "claude-sonnet",
          permissionMode: "auto",
          accountId: "default",
        });
        const wakeBus = new WorkflowWakeBus();
        const wakeLog: string[] = [];
        wakeBus.subscribe((n) => wakeLog.push(`${n.kind}:${n.cardId}`));

        // Phase 1: Acquire reusable fixed-path warm slot
        const slot = yield* acquireWorktreeSlot({
          projectId: project.id,
          repoRoot: repo,
          slotsRoot,
          cardId: card1.id,
          baseRef: "main",
          branchName: "card/1",
          preserveOnReset: [".cache", "vendor"],
        });
        expect(slot).not.toBeNull();
        const worktree = slot!.path;

        // Implementer commits a change in the warm slot
        yield* Effect.promise(async () => {
          await writeFile(join(worktree, "pkg/calc/calc.go"), "package calc\n\nfunc Allow(n int) bool { return n >= 10 && n <= 100 }\n");
          await git(worktree, "add", ".");
          await git(worktree, "commit", "-m", "tighten allow bounds");
        });

        const resolved = yield* resolveCardChecks({
          trustedRepoRoot: repo,
          worktree,
          changedFiles: ["pkg/calc/calc.go"],
          risk: "normal",
          stage: "verify",
          probe: {
            platform: "linux",
            fileExists: async () => true,
            tcpListening: async () => true,
            hasCommand: async () => true,
          },
        });
        expect(resolved.ok).toBe(true);
        if (!resolved.ok) return;

        // Phase 1: Hand-in runs fast check ONCE and persists attestation
        const envFp = computeEnvFingerprint({ platform: "linux", arch: "x64" });
        const blobs = yield* Effect.promise(() => readGitTreeBlobs(worktree, resolved.treeSha));
        const unitCheck = resolved.checks.find((c) => c.def.id === "go:unit")!;
        const unitInputsHash = computeInputsHash({
          command: unitCheck.command,
          dir: unitCheck.dir,
          inputs: unitCheck.def.inputs,
          blobs,
        });

        let handInExecs = 0;
        const handInOut = yield* runHandInChecks({
          worktree,
          checks: [{ label: unitCheck.label, dir: unitCheck.dir, command: unitCheck.command }],
          run: () => {
            handInExecs += 1;
            return Effect.succeed({ kind: "passed" as const, exitCode: 0, tail: "", timedOut: false });
          },
          attestations: {
            hasValidPass: () =>
              lookupReusablePass({
                projectId: project.id,
                cardId: card1.id,
                targetTreeSha: resolved.treeSha,
                check: unitCheck.def,
                inputsHash: unitInputsHash,
                envFingerprint: envFp,
              }).pipe(Effect.map((r) => r.reuse)),
            recordOutcome: (_c, passed, durationMs) =>
              saveCheckAttestation({
                projectId: project.id,
                cardId: card1.id,
                treeSha: resolved.treeSha,
                baseSha,
                checkId: unitCheck.def.id,
                inputsHash: unitInputsHash,
                envFingerprint: envFp,
                status: passed ? "passed" : "failed",
                durationMs,
              }).pipe(Effect.asVoid),
          },
        });
        expect(handInOut.kind).toBe("passed");
        expect(handInExecs).toBe(1);

        // Phase 5 + Phase 3: Micro-Mutation advisory + Adaptive Review briefing (works with 1 or N agents!)
        const diff = "+++ b/pkg/calc/calc.go\n@@ -1,1 +1,1 @@\n+func Allow(n int) bool { return n >= 10 && n <= 100 }\n";
        const mutReport = yield* runMicroMutationAdvisory({
          unifiedDiff: diff,
          baselineUnitDurationMs: 250,
          testMutantKilled: () => Effect.succeed(true),
        });
        const reviewSetup = prepareCardReviewPlan({
          config: resolved.config,
          risk: "normal",
          round: 1,
          diffLines: 120,
          changedFiles: ["pkg/calc/calc.go"],
          unifiedDiff: diff,
          authorAgent: "claude",
          defaultAgent: "claude",
          registeredAgents: ["claude", "codex"],
          mutationAdvisory: formatMutationAdvisory(mutReport),
          attestationSummary: ["go:unit passed (attested)"],
        });
        expect(reviewSetup.lanes[0]?.resolved.agent).toBe("codex");
        expect(reviewSetup.briefingPrompt).toContain("diff mutants killed (100%)");

        // Phase 2: Verify DAG reuses `go:unit` attestation (0ms!) while running `api:contract` in parallel with Review!
        let unitReranInVerify = false;
        const verifyPlan = planVerification({
          config: resolved.config,
          risk: "normal",
          checks: resolved.checks,
          changedFiles: ["pkg/calc/calc.go"],
        });
        const dagRunner = createAttestedVerifyRunner({
          projectId: project.id,
          cardId: card1.id,
          worktree,
          baseSha,
          envFingerprint: envFp,
          runCommand: (check) => {
            if (check.def.id === "go:unit") unitReranInVerify = true;
            return Effect.succeed({ passed: true, durationMs: 35, detail: null });
          },
          runReview: (tree) =>
            Effect.succeed({ verdict: "approve", settledTreeSha: tree, stewardEdited: false, summary: "clean" }),
        });
        const dagOut = yield* executeVerifyDag({
          treeSha: resolved.treeSha,
          envFingerprint: envFp,
          plan: verifyPlan,
          runner: dagRunner,
        });
        expect(dagOut.verdict).toBe("passed");
        expect(unitReranInVerify).toBe(false);
        expect(dagOut.results.find((r) => r.checkId === "go:unit")?.status).toBe("reused");
        expect(dagOut.results.find((r) => r.checkId === "api:contract")?.status).toBe("passed");

        // Phase 4: Merge Train lands batch with Pass Reuse (fast-forward!) and emits wake notice
        const mergeSelection = planMergeBatch({
          queued: [{ id: card1.id, branchSha: yield* Effect.promise(() => readGitTreeSha(worktree, "HEAD")), touchedFiles: ["pkg/calc/calc.go"] }],
          config: resolved.config.merge,
        });
        const mergeOut = yield* executeMergeTrainBatch({
          batch: mergeSelection.batch,
          executor: {
            verifyBatch: () => Effect.succeed({ kind: "passed", mergedSha: "merged-1" }),
            landBatch: () =>
              Effect.sync(() => {
                wakeBus.emit({
                  kind: "card-merged",
                  projectId: project.id,
                  cardId: card1.id,
                  title: "Tighten allow bounds",
                  summary: "Merged via fast-path pass reuse",
                });
              }),
          },
        });
        expect(mergeOut.landed).toEqual([card1.id]);
        expect(wakeLog).toEqual([`card-merged:${card1.id}`]);

        // Phase 5: Timing report readable by agents
        const timing = yield* readCardTimingReport(project.id, card1.id);
        expect(timing).toContain("step api:contract:");

        // Phase 1: Release warm slot back to idle pool cleanly
        const released = yield* releaseWorktreeSlot({
          slot: slot!,
          mainRef: "main",
          cardTouchedDeps: false,
          preserveOnReset: resolved.config.preserveOnReset,
        });
        expect(released.ok).toBe(true);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );
  });
});
