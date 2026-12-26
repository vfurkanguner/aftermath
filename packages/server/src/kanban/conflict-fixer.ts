import type { RiskLevel, WorkflowMergeConfig } from "@aftermath/contracts";
import {
  diffWeakensTests,
  isForbiddenAutoEditPath,
  isUniversalTestPath,
  normalizeRepoPath,
  normalizeStrictPathSet,
} from "./steward.js";

/*
 * Board Workflow v2.1 — Phase 4: Bounded In-Queue Mechanical Conflict Fixer.
 *
 * Security invariants (hardened against B5):
 *   1. NEVER runs on `strict`-risk cards, C0 rule files (`isRuleFile`), security/auth/billing floor
 *      paths (`strictFloorOf`), or normalized/case-folded `strictPaths`.
 *   2. NEVER edits or deletes test files (`isUniversalTestPath`, C0-4).
 *   3. May edit ONLY the conflicted file set, within `config.conflictFixerMaxLines`.
 *   4. Requires `resolvedContents` to cover EVERY modified file and checks for all git conflict
 *      markers including diff3/zdiff3 ancestor markers (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`).
 */

const CONFLICT_MARKER_LINE = /^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/m;

export interface ConflictEligibility {
  readonly eligible: boolean;
  readonly reason: string;
}

export const canAutoResolveConflict = (p: {
  readonly risk: RiskLevel;
  readonly config: WorkflowMergeConfig;
  readonly conflictedFiles: ReadonlyArray<string>;
  readonly strictPaths?: ReadonlySet<string>;
}): ConflictEligibility => {
  if (p.config.conflictFixerMaxLines <= 0) {
    return { eligible: false, reason: "in-queue conflict fixer is disabled" };
  }
  if (p.risk === "strict") {
    return { eligible: false, reason: "strict-risk card conflicts require full review" };
  }
  if (p.conflictedFiles.length === 0) {
    return { eligible: false, reason: "no conflicted files reported" };
  }
  const strictSet = normalizeStrictPathSet(p.strictPaths);
  for (const rawFile of p.conflictedFiles) {
    const file = normalizeRepoPath(rawFile);
    const forbidden = isForbiddenAutoEditPath(file, strictSet);
    if (forbidden !== null) {
      return { eligible: false, reason: `conflict touches ${forbidden}` };
    }
    if (isUniversalTestPath(file)) {
      return { eligible: false, reason: `conflict touches test file (C0-4): ${file}` };
    }
  }
  return { eligible: true, reason: "eligible for bounded mechanical conflict resolution" };
};

export interface ConflictResolutionStats {
  readonly conflictedFiles: ReadonlyArray<string>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly resolvedContents: ReadonlyMap<string, string>;
  readonly unifiedDiff: string;
  readonly diffGatesPassed: boolean;
  readonly checksPassed: boolean;
}

export type ConflictVerification =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly ejectToReview: true; readonly reason: string };

/** Verifies an in-queue conflict resolution deterministically before allowing merge (B5). */
export const verifyConflictResolution = (p: {
  readonly stats: ConflictResolutionStats;
  readonly maxLines: number;
  readonly strictPaths?: ReadonlySet<string>;
}): ConflictVerification => {
  const reject = (reason: string): ConflictVerification => ({ accepted: false, ejectToReview: true, reason });
  const allowed = new Set(p.stats.conflictedFiles.map((f) => normalizeRepoPath(f).toLowerCase()));
  const strictSet = normalizeStrictPathSet(p.strictPaths);
  const normalizedContents = new Map<string, string>();
  for (const [k, v] of p.stats.resolvedContents) {
    normalizedContents.set(normalizeRepoPath(k).toLowerCase(), v);
  }

  if (p.stats.modifiedFiles.length === 0) {
    return reject("conflict fixer modified no files");
  }
  for (const rawFile of p.stats.conflictedFiles) {
    const file = normalizeRepoPath(rawFile);
    const content = normalizedContents.get(file.toLowerCase());
    if (content === undefined) {
      return reject(`missing resolved file content verification for conflicted file ${file}`);
    }
    if (CONFLICT_MARKER_LINE.test(content)) {
      return reject(`unresolved git conflict markers remain in ${file}`);
    }
  }
  for (const rawFile of p.stats.modifiedFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!allowed.has(file.toLowerCase())) {
      return reject(`conflict fixer edited unconflicted file: ${file}`);
    }
    const forbidden = isForbiddenAutoEditPath(file, strictSet);
    if (forbidden !== null) {
      return reject(`conflict fixer touched ${forbidden}`);
    }
    if (isUniversalTestPath(file)) {
      return reject(`conflict fixer touched test file (C0-4): ${file}`);
    }
  }
  const totalLines = p.stats.addedLines + p.stats.removedLines;
  if (totalLines > p.maxLines) {
    return reject(`conflict resolution (${totalLines} lines) exceeds limit (${p.maxLines})`);
  }
  if (diffWeakensTests(p.stats.modifiedFiles, p.stats.unifiedDiff)) {
    return reject("conflict resolution weakens or skips tests (C0-4)");
  }
  if (!p.stats.diffGatesPassed) {
    return reject("conflict resolution failed diff gates");
  }
  if (!p.stats.checksPassed) {
    return reject("conflict resolution failed post-merge checks");
  }
  return { accepted: true };
};
