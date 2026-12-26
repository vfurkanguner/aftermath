import { DEFAULT_WORKFLOW_REVIEW_CONFIG, type ReviewFinding } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPreReviewPacket,
  classifyDiffDomain,
  extractPublicApiImpact,
  filterAndMergeFindings,
  formatPreReviewPacketPrompt,
  needsSelectivePocVerification,
  planAdaptiveReview,
  resolveRoleAgent,
  type CandidateFinding,
} from "./review-swarm.js";
import { diffWeakensTests, evaluateStewardEligibility, verifyStewardPatch } from "./steward.js";

describe("review-swarm (Phase 3 — Adaptive, Agent-Agnostic Review)", () => {
  it("routes roles cleanly with multiple agents OR degrades gracefully with a single agent", () => {
    const cross = resolveRoleAgent({
      role: "review-bug",
      policy: "different-from-author",
      authorAgent: "claude",
      defaultAgent: "claude",
      registeredAgents: ["claude", "codex"],
    });
    expect(cross.agent).toBe("codex");
    expect(cross.freshAdversarialSession).toBe(false);

    const single = resolveRoleAgent({
      role: "review-bug",
      policy: "different-from-author",
      authorAgent: "claude",
      defaultAgent: "claude",
      registeredAgents: ["claude"],
    });
    expect(single.agent).toBe("claude");
    expect(single.freshAdversarialSession).toBe(true);
  });

  it("scales review depth adaptively by diff size and risk level", () => {
    const small = planAdaptiveReview({ risk: "normal", diffLines: 25, config: DEFAULT_WORKFLOW_REVIEW_CONFIG });
    expect(small.depth).toBe("fast-single");
    expect(small.lanes).toHaveLength(1);
    expect(small.runSkepticOnBlockers).toBe(false);

    const medium = planAdaptiveReview({ risk: "normal", diffLines: 140, config: DEFAULT_WORKFLOW_REVIEW_CONFIG });
    expect(medium.depth).toBe("focused");
    expect(medium.runSkepticOnBlockers).toBe(true);
    expect(medium.allowInPlaceSteward).toBe(true);

    const strict = planAdaptiveReview({ risk: "strict", diffLines: 40, config: DEFAULT_WORKFLOW_REVIEW_CONFIG });
    expect(strict.depth).toBe("multi-lane");
    expect(strict.lanes).toHaveLength(2);
    expect(strict.allowInPlaceSteward).toBe(false);
  });

  it("groups files by domain in reading order and extracts public API impact across languages", () => {
    expect(classifyDiffDomain("packages/contracts/src/workflow.ts")).toBe("contracts-and-schemas");
    expect(classifyDiffDomain("apps/web/src/Button.tsx")).toBe("ui-and-clients");
    expect(classifyDiffDomain("pkg/auth/token_test.go")).toBe("tests");

    const diff = [
      "+++ b/src/api.ts",
      "+export function createBatch() {}",
      "-export function oldMerge() {}",
      "+++ b/pkg/queue.go",
      "+func EnqueueStack() {}",
      "+++ b/crates/core/src/lib.rs",
      "+pub fn verify_tree() {}",
    ].join("\n");
    const impact = extractPublicApiImpact(diff);
    expect(impact.addedOrModified).toEqual(["EnqueueStack", "createBatch", "verify_tree"]);
    expect(impact.removed).toEqual(["oldMerge"]);

    const packet = buildPreReviewPacket({
      round: 2,
      changedFiles: ["README.md", "apps/web/src/App.tsx", "packages/contracts/src/workflow.ts"],
      unifiedDiff: diff,
      mutationAdvisory: "2/8 mutants survived on line 42",
    });
    expect(packet.isDeltaReview).toBe(true);
    expect(packet.domainGroups[0]?.domain).toBe("contracts-and-schemas");
    const prompt = formatPreReviewPacketPrompt(packet);
    expect(prompt).toContain("delta since last review");
    expect(prompt).toContain("Removed symbols (check callers): oldMerge");
    expect(prompt).toContain("2/8 mutants survived");
  });

  it("suppresses Skeptic-disproved findings, style noise, duplicates, and enforces selective PoC only on uncertain logic blockers", () => {
    const secBlocker: CandidateFinding = {
      severity: "blocker",
      file: "src/auth.ts",
      line: 12,
      text: "Missing signature verification",
      lane: "bug-hunter",
      category: "security",
      confidence: "medium",
    };
    const uncertainLogic: CandidateFinding = {
      severity: "major",
      file: "src/calc.ts",
      line: 40,
      text: "Might overflow",
      lane: "bug-hunter",
      category: "logic",
      confidence: "low",
    };
    const dupSec: CandidateFinding = { ...secBlocker, line: 13, lane: "spec-auditor" };
    const styleNit: CandidateFinding = {
      severity: "nit",
      file: "src/a.ts",
      line: 5,
      text: "Prefer const",
      lane: "bug-hunter",
      category: "style",
      confidence: "high",
    };

    expect(needsSelectivePocVerification(secBlocker)).toBe(false);
    expect(needsSelectivePocVerification(uncertainLogic)).toBe(true);

    const merged = filterAndMergeFindings([secBlocker, dupSec, uncertainLogic, styleNit], { enforceSelectivePoc: true });
    expect(merged.kept).toHaveLength(1);
    expect(merged.kept[0]?.text).toBe("Missing signature verification");
    expect(merged.dropped).toHaveLength(3);

    // M6: Two distinct findings from the SAME lane within 3 lines must BOTH be kept!
    const sameLaneA: CandidateFinding = {
      severity: "blocker",
      file: "src/api.ts",
      line: 40,
      text: "Auth bypass on missing header",
      lane: "review",
      category: "logic",
      confidence: "high",
    };
    const sameLaneB: CandidateFinding = {
      severity: "major",
      file: "src/api.ts",
      line: 42,
      text: "Race condition on concurrent update",
      lane: "review",
      category: "logic",
      confidence: "high",
    };
    const sameLaneMerged = filterAndMergeFindings([sameLaneA, sameLaneB]);
    expect(sameLaneMerged.kept).toHaveLength(2);

    // M5: An earlier minor finding must NEVER drop a higher-severity blocker at a nearby line!
    const earlyMinor: CandidateFinding = {
      severity: "minor",
      file: "src/auth.ts",
      line: 10,
      text: "Weak error message",
      lane: "spec-auditor",
      category: "security",
      confidence: "medium",
    };
    const laterBlocker: CandidateFinding = {
      severity: "blocker",
      file: "src/auth.ts",
      line: 12,
      text: "Auth bypass",
      lane: "bug-hunter",
      category: "security",
      confidence: "high",
    };
    const m5 = filterAndMergeFindings([earlyMinor, laterBlocker]);
    expect(m5.kept).toHaveLength(1);
    expect(m5.kept[0]?.severity).toBe("blocker");
    expect(m5.kept[0]?.text).toBe("Auth bypass");
  });
});

describe("steward (Phase 3 — Bounded Pre-Approval In-Place Steward)", () => {
  const mkFinding = (file: string, severity: ReviewFinding["severity"] = "major"): ReviewFinding => ({
    severity,
    file,
    line: 10,
    text: "Handle null case",
  });

  it("blocks Steward on strict cards, rule files, and strict paths", () => {
    expect(
      evaluateStewardEligibility({
        risk: "strict",
        config: DEFAULT_WORKFLOW_REVIEW_CONFIG,
        findings: [mkFinding("src/a.ts")],
      }).eligible,
    ).toBe(false);

    expect(
      evaluateStewardEligibility({
        risk: "normal",
        config: DEFAULT_WORKFLOW_REVIEW_CONFIG,
        findings: [mkFinding("aftermath.workflow.json")],
      }).eligible,
    ).toBe(false);

    expect(
      evaluateStewardEligibility({
        risk: "normal",
        config: DEFAULT_WORKFLOW_REVIEW_CONFIG,
        findings: [mkFinding("apps/web/src/view.tsx")],
      }).eligible,
    ).toBe(true);
  });

  it("enforces line caps, C0-4 test protection, Diff Gates, Tier 0, and reviewer delta sign-off", () => {
    const ok = verifyStewardPatch({
      maxLines: 30,
      stats: {
        changedFiles: ["apps/web/src/view.tsx"],
        addedLines: 4,
        removedLines: 1,
        deletedTestFiles: [],
        weakenedTests: false,
        diffGatesPassed: true,
        tier0Passed: true,
        reviewerDeltaApproved: true,
      },
    });
    expect(ok.accepted).toBe(true);

    const tooBig = verifyStewardPatch({
      maxLines: 30,
      stats: {
        changedFiles: ["apps/web/src/view.tsx"],
        addedLines: 35,
        removedLines: 2,
        deletedTestFiles: [],
        weakenedTests: false,
        diffGatesPassed: true,
        tier0Passed: true,
        reviewerDeltaApproved: true,
      },
    });
    expect(tooBig.accepted).toBe(false);

    const noDelta = verifyStewardPatch({
      maxLines: 30,
      stats: {
        changedFiles: ["apps/web/src/view.tsx"],
        addedLines: 3,
        removedLines: 0,
        deletedTestFiles: [],
        weakenedTests: false,
        diffGatesPassed: true,
        tier0Passed: true,
        reviewerDeltaApproved: false,
      },
    });
    expect(noDelta.accepted).toBe(false);

    expect(diffWeakensTests(["src/foo.test.ts"], "+it.skip('broken', () => {})")).toBe(true);
    expect(diffWeakensTests(["pkg/a_test.go"], '+  t.Skip("flaky")')).toBe(true);
    // B5: Rust inline #[cfg(test)] + deleted assertions + security floor paths blocked!
    expect(diffWeakensTests(["crates/core/src/lib.rs"], "#[cfg(test)]\n+#[ignore]\nfn test_x() {}")).toBe(true);
    expect(diffWeakensTests(["src/foo.test.ts"], "-expect(result).toBe(42);")).toBe(true);
    expect(diffWeakensTests(["src/foo.ts"], "+const x = 1;")).toBe(false);

    // B5: strictFloorOf blocks auth/security paths even if strictPaths wasn't supplied
    expect(
      evaluateStewardEligibility({
        risk: "normal",
        config: DEFAULT_WORKFLOW_REVIEW_CONFIG,
        findings: [mkFinding("src/auth/verify.ts")],
      }).eligible,
    ).toBe(false);
    // B5: verifyStewardPatch rejects edits outside target finding files
    expect(
      verifyStewardPatch({
        maxLines: 30,
        allowedFiles: ["apps/web/src/view.tsx"],
        stats: {
          changedFiles: ["apps/web/src/view.tsx", "apps/web/src/sneaky.tsx"],
          addedLines: 2,
          removedLines: 0,
          deletedTestFiles: [],
          weakenedTests: false,
          diffGatesPassed: true,
          tier0Passed: true,
          reviewerDeltaApproved: true,
        },
      }).accepted,
    ).toBe(false);
  });
});
