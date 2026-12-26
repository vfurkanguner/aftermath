import type { ReviewFinding, RiskLevel, WorkflowReviewConfig } from "@aftermath/contracts";
import { isRuleFile } from "../sandbox/policy.js";
import { strictFloorOf } from "./risk-policy.js";
import { isTestPath } from "./test-paths.js";

/*
 * Board Workflow v2.1 — Phase 3: Pre-Approval Bounded In-Place Steward.
 *
 * Security invariants (hardened against B5):
 *   1. Runs ONLY BEFORE final review approval — never mutates code silently after approval.
 *   2. NEVER edits `strict`-risk cards, C0 rule files (`isRuleFile`), security/auth/billing floor
 *      paths (`strictFloorOf`), normalized/case-folded `strictPaths`, or test files.
 *   3. `verifyStewardPatch` constrains edits strictly to `allowedFiles` (the files anchored by the
 *      review findings) and within `config.stewardMaxLines`.
 *   4. Language-agnostic `diffWeakensTests` catches skip/disable directives AND deleted assertions
 *      or test cases across JS/TS, Go, Python, Rust (including inline `#[cfg(test)]`), Swift, JVM.
 */

export const normalizeRepoPath = (relPath: string): string =>
  relPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");

export const normalizeStrictPathSet = (paths?: ReadonlySet<string> | ReadonlyArray<string>): ReadonlySet<string> => {
  const out = new Set<string>();
  if (paths === undefined) return out;
  for (const p of paths) out.add(normalizeRepoPath(p).toLowerCase());
  return out;
};

export const isForbiddenAutoEditPath = (relPath: string, normalizedStrictPaths: ReadonlySet<string>): string | null => {
  const norm = normalizeRepoPath(relPath);
  if (norm === "") return "empty path";
  if (isRuleFile(norm)) return `C0 rule file: ${norm}`;
  const floor = strictFloorOf(norm);
  if (floor !== null) return `strict security floor path (${floor}): ${norm}`;
  if (normalizedStrictPaths.has(norm.toLowerCase())) return `strict policy path: ${norm}`;
  return null;
};

export interface StewardEligibility {
  readonly eligible: boolean;
  readonly reason: string;
  readonly targetFindings: ReadonlyArray<ReviewFinding>;
  readonly allowedFiles: ReadonlyArray<string>;
}

/** Determines whether blocking review findings are safe & small enough for a pre-approval Steward fix. */
export const evaluateStewardEligibility = (p: {
  readonly risk: RiskLevel;
  readonly config: WorkflowReviewConfig;
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly strictPaths?: ReadonlySet<string>;
}): StewardEligibility => {
  const deny = (reason: string): StewardEligibility => ({
    eligible: false,
    reason,
    targetFindings: [],
    allowedFiles: [],
  });

  if (p.config.stewardMaxLines <= 0) return deny("in-place steward is disabled (stewardMaxLines = 0)");
  if (p.risk === "strict") return deny("strict-risk cards require full author fix round + re-review");

  const blocking = p.findings.filter((f) => f.severity === "blocker" || f.severity === "major");
  if (blocking.length === 0) return deny("no blocking findings to fix");
  if (blocking.length > 3) return deny(`too many blocking findings (${blocking.length} > 3) for mechanical in-place fix`);

  const strictSet = normalizeStrictPathSet(p.strictPaths);
  const allowedFiles = new Set<string>();
  for (const f of blocking) {
    if (f.file === undefined || f.file.trim() === "") return deny("blocking finding has no concrete file anchor");
    const norm = normalizeRepoPath(f.file);
    const forbidden = isForbiddenAutoEditPath(norm, strictSet);
    if (forbidden !== null) return deny(`steward may never edit ${forbidden}`);
    if (isUniversalTestPath(norm)) return deny(`steward may not weaken or rewrite test file: ${norm}`);
    allowedFiles.add(norm);
  }
  return {
    eligible: true,
    reason: "eligible for bounded pre-approval steward fix",
    targetFindings: blocking,
    allowedFiles: [...allowedFiles].sort(),
  };
};

export interface StewardPatchStats {
  readonly changedFiles: ReadonlyArray<string>;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly deletedTestFiles: ReadonlyArray<string>;
  readonly weakenedTests: boolean;
  readonly diffGatesPassed: boolean;
  readonly tier0Passed: boolean;
  readonly reviewerDeltaApproved: boolean;
}

export type StewardVerification =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly mustRollback: true; readonly reason: string };

/**
 * Deterministic post-edit gate for any In-Place Steward patch. Any violation forces rollback so
 * unreviewed or out-of-bounds edits can NEVER land (B5).
 */
export const verifyStewardPatch = (p: {
  readonly stats: StewardPatchStats;
  readonly maxLines: number;
  /** Files anchored by the target review findings; when supplied, Steward may edit ONLY these. */
  readonly allowedFiles?: ReadonlyArray<string>;
  readonly strictPaths?: ReadonlySet<string>;
}): StewardVerification => {
  const fail = (reason: string): StewardVerification => ({ accepted: false, mustRollback: true, reason });

  if (p.stats.changedFiles.length === 0) return fail("steward made no edits");

  const totalLines = p.stats.addedLines + p.stats.removedLines;
  if (totalLines > p.maxLines) {
    return fail(`steward diff (${totalLines} lines) exceeds limit (${p.maxLines})`);
  }

  const strictSet = normalizeStrictPathSet(p.strictPaths);
  const allowedSet =
    p.allowedFiles !== undefined ? new Set(p.allowedFiles.map((f) => normalizeRepoPath(f).toLowerCase())) : null;

  for (const rawFile of p.stats.changedFiles) {
    const file = normalizeRepoPath(rawFile);
    const forbidden = isForbiddenAutoEditPath(file, strictSet);
    if (forbidden !== null) return fail(`steward touched ${forbidden}`);
    if (isUniversalTestPath(file)) return fail(`steward touched test file (C0-4): ${file}`);
    if (allowedSet !== null && !allowedSet.has(file.toLowerCase())) {
      return fail(`steward edited file outside target findings: ${file}`);
    }
  }
  if (p.stats.deletedTestFiles.length > 0 || p.stats.weakenedTests) {
    return fail("steward may never delete or weaken tests (C0-4)");
  }
  if (!p.stats.diffGatesPassed) return fail("steward patch failed diff gates (secrets or rule files)");
  if (!p.stats.tier0Passed) return fail("steward patch failed Tier 0 fast checks");
  if (!p.stats.reviewerDeltaApproved) return fail("reviewer delta check did not confirm steward fix");
  return { accepted: true };
};

/** Language-agnostic test file predicate (JS/TS, Go, Python, Rust, Swift, JVM, Ruby). */
export const isUniversalTestPath = (relPath: string): boolean => {
  const p = normalizeRepoPath(relPath);
  if (isTestPath(p)) return true;
  return (
    p.endsWith("_test.go") ||
    /(?:^|\/)test_[^/]+\.py$/.test(p) ||
    p.endsWith("_test.py") ||
    /(?:^|\/)tests\/.*\.rs$/.test(p) ||
    /Tests?\.swift$/.test(p) ||
    /Tests?\.(?:java|kt)$/.test(p) ||
    p.endsWith("_spec.rb")
  );
};

/** Checks unified diff lines for forbidden test skipping/disabling or removed test assertions (B5). */
const WEAKEN_TEST_ADD_PATTERNS: ReadonlyArray<RegExp> = [
  /^\+.*\b(?:it|test|describe)\.(?:skip|todo|skipIf)\s*\(/,
  /^\+.*\b(?:xit|xtest|xdescribe)\s*\(/,
  /^\+.*@pytest\.mark\.skip\b/,
  /^\+.*\bpytest\.skip\s*\(/,
  /^\+.*@unittest\.skip\b/,
  /^\+.*\bt\.Skip(?:f|Now)?\s*\(/,
  /^\+.*#\[ignore\b/,
  /^\+.*\bXCTSkip\b/,
  /^\+.*@Disabled\b/,
];

const WEAKEN_TEST_REMOVE_PATTERNS: ReadonlyArray<RegExp> = [
  /^-(?!-).*\b(?:expect|assert|assertEquals|assertEqual|assertTrue|assertFalse|assert_eq!|assert_ne!|XCTAssert\w*)\s*\(/,
  /^-(?!-).*\b(?:it|test)\s*\(/,
  /^-(?!-).*\bfunc\s+Test[A-Z]\w*\s*\(/,
  /^-(?!-).*\bdef\s+test_\w+\s*\(/,
  /^-(?!-).*#\[test\]/,
];

export const diffWeakensTests = (changedFiles: ReadonlyArray<string>, unifiedDiff: string): boolean => {
  const normalized = changedFiles.map(normalizeRepoPath);
  const touchesTestFile = normalized.some((f) => isUniversalTestPath(f));
  const touchesRustInlineTests =
    normalized.some((f) => f.endsWith(".rs")) && /#\[(?:cfg\(test\)|test|ignore)\b/.test(unifiedDiff);

  if (!touchesTestFile && !touchesRustInlineTests) return false;

  const lines = unifiedDiff.split("\n");
  if (lines.some((line) => WEAKEN_TEST_ADD_PATTERNS.some((re) => re.test(line)))) return true;
  // Removing test cases or assertions without replacing them indicates test weakening.
  const removedAssertions = lines.filter((line) => WEAKEN_TEST_REMOVE_PATTERNS.some((re) => re.test(line))).length;
  if (removedAssertions > 0) {
    const addedAssertions = lines.filter((line) =>
      line.startsWith("+") &&
      !line.startsWith("+++") &&
      /\b(?:expect|assert|assertEquals|assertEqual|assertTrue|assertFalse|assert_eq!|assert_ne!|XCTAssert\w*|it|test|func\s+Test|def\s+test_)\b|#\[test\]/.test(
        line,
      ),
    ).length;
    if (addedAssertions < removedAssertions) return true;
  }
  return false;
};
