import type {
  AgentId,
  ReviewFinding,
  RiskLevel,
  RolePolicy,
  WorkflowReviewConfig,
  WorkflowRole,
} from "@aftermath/contracts";

/*
 * Board Workflow v2.1 — Phase 3: Adaptive, Agent-Agnostic Review Swarm & Deterministic Pre-Review Packet.
 *
 * Design invariants:
 *   1. Agent-independent: works cleanly with 1 agent or N agents via abstract role policies
 *      (`default`, `different-from-author`, `fast`, `explicit`).
 *   2. Adaptive depth (prevents token/slot blowup on small diffs):
 *      - `light` or <=50 lines → 1 fast single-pass review (no multi-lane overhead).
 *      - `normal` (51–300 lines) → 1 focused pass (cross-model when available); Skeptic runs ONLY
 *        when blocking findings exist.
 *      - `strict` or >300 lines → parallel Bug Hunter + Spec Auditor + Skeptic + selective PoC
 *        verification for uncertain logic blockers.
 *   3. TanStack Source ergonomics: domain-grouped file reading order, language-agnostic public API
 *      impact summary, and round-delta focus so reviewers never re-read stale rounds.
 */

export interface RoleBinding {
  readonly role: WorkflowRole;
  readonly policy: RolePolicy;
  readonly explicitAgent?: AgentId;
}

export interface ResolvedRoleAgent {
  readonly role: WorkflowRole;
  readonly agent: AgentId;
  /** True when only 1 provider exists for `different-from-author`, requiring a fresh zero-history adversarial turn. */
  readonly freshAdversarialSession: boolean;
  readonly reason: string;
}

/**
 * Resolves an abstract workflow role to a concrete registered agent without hardcoding any vendor.
 */
export const resolveRoleAgent = (p: {
  readonly role: WorkflowRole;
  readonly policy: RolePolicy;
  readonly authorAgent: AgentId;
  readonly defaultAgent: AgentId;
  readonly registeredAgents: ReadonlyArray<AgentId>;
  readonly fastAgent?: AgentId;
  readonly explicitAgent?: AgentId;
}): ResolvedRoleAgent => {
  const registered = p.registeredAgents.length > 0 ? p.registeredAgents : [p.defaultAgent];

  if (p.policy === "explicit" && p.explicitAgent !== undefined && registered.includes(p.explicitAgent)) {
    return {
      role: p.role,
      agent: p.explicitAgent,
      freshAdversarialSession: p.explicitAgent === p.authorAgent,
      reason: "explicit role binding",
    };
  }

  if (p.policy === "fast" && p.fastAgent !== undefined && registered.includes(p.fastAgent)) {
    return {
      role: p.role,
      agent: p.fastAgent,
      freshAdversarialSession: p.fastAgent === p.authorAgent,
      reason: "fast agent policy",
    };
  }

  if (p.policy === "different-from-author") {
    const other = registered.find((id) => id !== p.authorAgent);
    if (other !== undefined) {
      return {
        role: p.role,
        agent: other,
        freshAdversarialSession: false,
        reason: `cross-model (${other} reviews ${p.authorAgent})`,
      };
    }
    return {
      role: p.role,
      agent: p.authorAgent,
      freshAdversarialSession: true,
      reason: "single registered agent; using fresh zero-history adversarial session",
    };
  }

  const chosen = registered.includes(p.defaultAgent) ? p.defaultAgent : registered[0]!;
  return {
    role: p.role,
    agent: chosen,
    freshAdversarialSession: chosen === p.authorAgent,
    reason: "default board agent",
  };
};

// ------------------------------------------------------------------------------------- Adaptive Review Plan

export type ReviewDepthTier = "fast-single" | "focused" | "multi-lane";

export interface AdaptiveReviewPlan {
  readonly depth: ReviewDepthTier;
  readonly lanes: ReadonlyArray<{
    readonly id: "bug-hunter" | "spec-auditor" | "single-pass";
    readonly role: WorkflowRole;
    readonly policy: RolePolicy;
  }>;
  readonly runSkepticOnBlockers: boolean;
  readonly allowSelectivePoc: boolean;
  readonly allowInPlaceSteward: boolean;
}

export const SMALL_DIFF_LINES = 50;
export const LARGE_DIFF_LINES = 300;

export const planAdaptiveReview = (p: {
  readonly risk: RiskLevel;
  readonly diffLines: number;
  readonly config: WorkflowReviewConfig;
}): AdaptiveReviewPlan => {
  const bugPolicy: RolePolicy = p.config.crossModel ? "different-from-author" : "default";

  if (!p.config.adaptiveDepth || p.risk === "strict" || p.diffLines > LARGE_DIFF_LINES) {
    return {
      depth: "multi-lane",
      lanes: [
        { id: "bug-hunter", role: "review-bug", policy: bugPolicy },
        { id: "spec-auditor", role: "review-spec", policy: "fast" },
      ],
      runSkepticOnBlockers: true,
      allowSelectivePoc: true,
      allowInPlaceSteward: p.risk !== "strict" && p.config.stewardMaxLines > 0,
    };
  }

  if (p.risk === "light" || p.diffLines <= SMALL_DIFF_LINES) {
    // Honor `crossModel` on normal-risk small diffs; only `light` risk uses the cheap `fast` lane (m3).
    const lanePolicy: RolePolicy = p.risk === "light" ? "fast" : bugPolicy;
    return {
      depth: "fast-single",
      lanes: [{ id: "single-pass", role: "review-bug", policy: lanePolicy }],
      runSkepticOnBlockers: false,
      allowSelectivePoc: false,
      allowInPlaceSteward: p.config.stewardMaxLines > 0,
    };
  }

  return {
    depth: "focused",
    lanes: [{ id: "single-pass", role: "review-bug", policy: bugPolicy }],
    runSkepticOnBlockers: true,
    allowSelectivePoc: true,
    allowInPlaceSteward: p.config.stewardMaxLines > 0,
  };
};

// ------------------------------------------------------------------------------------- Pre-Review Packet

export type DiffDomain = "contracts-and-schemas" | "core-and-backend" | "ui-and-clients" | "tests" | "config-and-docs";

const DOMAIN_ORDER: ReadonlyArray<DiffDomain> = [
  "contracts-and-schemas",
  "core-and-backend",
  "ui-and-clients",
  "tests",
  "config-and-docs",
];

/** Classifies a repo-relative file path into a reading-order domain (language-agnostic). */
export const classifyDiffDomain = (relPath: string): DiffDomain => {
  const p = relPath.replace(/\\/g, "/").toLowerCase();
  if (/(?:^|\/)(?:__tests__|tests?|spec|e2e)\/|\.(?:test|spec)\.[^/]+$|_test\.go$|_test\.py$/.test(p)) {
    return "tests";
  }
  if (/(?:^|\/)(?:docs?|readme|changelog|\.github)\b|\.(?:md|mdx|json|ya?ml|toml|lock|ini|cfg)$/.test(p)) {
    return "config-and-docs";
  }
  if (/(?:^|\/)(?:contracts?|schemas?|proto|graphql|migrations?|models?|types?)\b|schema\./.test(p)) {
    return "contracts-and-schemas";
  }
  if (/(?:^|\/)(?:web|ui|frontend|components?|views?|pages?|ios|android|mobile|desktop)\b|\.(?:tsx|jsx|vue|svelte|css|scss|swift|kt)$/.test(p)) {
    return "ui-and-clients";
  }
  return "core-and-backend";
};

export interface DomainFileGroup {
  readonly domain: DiffDomain;
  readonly files: ReadonlyArray<string>;
}

/** Language-agnostic public API/export signature extractor from unified diff added/removed lines. */
const EXPORT_LINE_PATTERNS: ReadonlyArray<RegExp> = [
  /^[+-]\s*export\s+(?:async\s+)?(?:function|const|class|interface|type|enum)\s+([A-Za-z_]\w*)/, // JS/TS
  /^[+-]\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const)\s+([A-Za-z_]\w*)/, // Rust
  /^[+-]\s*func\s+(?:\([^)]+\)\s+)?([A-Z]\w*)\s*\(/, // Go exported func
  /^[+-]\s*type\s+([A-Z]\w*)\s+(?:struct|interface)\b/, // Go exported type
  /^[+-]\s*(?:async\s+)?def\s+([a-zA-Z]\w*)\s*\(/, // Python public def (excludes _private)
  /^[+-]\s*public\s+(?:final\s+|static\s+|async\s+)?(?:func|struct|class|enum|protocol|interface|void|[A-Za-z_]\w*)\s+([A-Za-z_]\w*)/, // Swift/Java/C#
];

export interface PublicApiImpact {
  readonly addedOrModified: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export const extractPublicApiImpact = (unifiedDiff: string): PublicApiImpact => {
  const added = new Set<string>();
  const removed = new Set<string>();
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    for (const re of EXPORT_LINE_PATTERNS) {
      const m = re.exec(line);
      if (m === null) continue;
      const sym = m[1]!;
      if (sym.startsWith("_")) continue;
      if (line.startsWith("+")) added.add(sym);
      else if (line.startsWith("-")) removed.add(sym);
      break;
    }
  }
  const strictlyRemoved = [...removed].filter((s) => !added.has(s)).sort();
  return { addedOrModified: [...added].sort(), removed: strictlyRemoved };
};

export interface PreReviewPacket {
  readonly round: number;
  readonly isDeltaReview: boolean;
  readonly totalFiles: number;
  readonly domainGroups: ReadonlyArray<DomainFileGroup>;
  readonly apiImpact: PublicApiImpact;
  readonly mutationAdvisory: string | null;
  readonly attestationSummary: ReadonlyArray<string>;
}

/** Builds a zero-token deterministic briefing packet shown to reviewers before they read the diff. */
export const buildPreReviewPacket = (p: {
  readonly round: number;
  readonly changedFiles: ReadonlyArray<string>;
  readonly unifiedDiff: string;
  readonly mutationAdvisory?: string | null;
  readonly attestationSummary?: ReadonlyArray<string>;
}): PreReviewPacket => {
  const buckets = new Map<DiffDomain, string[]>();
  for (const file of [...new Set(p.changedFiles)].sort()) {
    const domain = classifyDiffDomain(file);
    const list = buckets.get(domain) ?? [];
    list.push(file);
    buckets.set(domain, list);
  }
  const domainGroups: DomainFileGroup[] = [];
  for (const domain of DOMAIN_ORDER) {
    const files = buckets.get(domain);
    if (files !== undefined && files.length > 0) domainGroups.push({ domain, files });
  }
  return {
    round: p.round,
    isDeltaReview: p.round > 1,
    totalFiles: p.changedFiles.length,
    domainGroups,
    apiImpact: extractPublicApiImpact(p.unifiedDiff),
    mutationAdvisory: p.mutationAdvisory ?? null,
    attestationSummary: p.attestationSummary ?? [],
  };
};

export const formatPreReviewPacketPrompt = (packet: PreReviewPacket): string => {
  const lines: string[] = [
    `Pre-review briefing (round ${packet.round}${packet.isDeltaReview ? " — delta since last review" : ""}, ${packet.totalFiles} files):`,
  ];
  if (packet.domainGroups.length > 0) {
    lines.push("Reading order by domain:");
    for (const g of packet.domainGroups) {
      lines.push(`- ${g.domain}: ${g.files.join(", ")}`);
    }
  }
  if (packet.apiImpact.addedOrModified.length > 0 || packet.apiImpact.removed.length > 0) {
    lines.push("Public API surface impact:");
    if (packet.apiImpact.addedOrModified.length > 0) {
      lines.push(`- Added/modified symbols: ${packet.apiImpact.addedOrModified.join(", ")}`);
    }
    if (packet.apiImpact.removed.length > 0) {
      lines.push(`- Removed symbols (check callers): ${packet.apiImpact.removed.join(", ")}`);
    }
  }
  if (packet.attestationSummary.length > 0) {
    lines.push(`Verified deterministic checks: ${packet.attestationSummary.join("; ")}`);
  }
  if (packet.mutationAdvisory !== null) {
    lines.push(`Micro-mutation advisory: ${packet.mutationAdvisory}`);
  }
  return lines.join("\n");
};

// ------------------------------------------------------------------------------------- Selective PoC & Skeptic Filter

export type FindingCategory =
  | "security"
  | "trust-boundary"
  | "migration"
  | "concurrency"
  | "spec-omission"
  | "logic"
  | "style";

export interface CandidateFinding extends ReviewFinding {
  readonly lane: string;
  readonly category: FindingCategory;
  readonly confidence: "high" | "medium" | "low";
  /** True when a scratch-slot reproduction test proved the bug exists. */
  readonly pocVerified?: boolean;
  /** True when the Skeptic explicitly disproved the candidate. */
  readonly disprovedBySkeptic?: boolean;
}

/** Categories that cannot reliably be reduced to a 10-line unit PoC and therefore block on concrete trace alone. */
const DIRECT_BLOCK_CATEGORIES: ReadonlySet<FindingCategory> = new Set([
  "security",
  "trust-boundary",
  "migration",
  "concurrency",
  "spec-omission",
]);

/** Whether a candidate blocking finding should trigger selective scratch-slot PoC verification. */
export const needsSelectivePocVerification = (f: CandidateFinding): boolean =>
  (f.severity === "blocker" || f.severity === "major") &&
  f.category === "logic" &&
  f.confidence !== "high" &&
  f.pocVerified !== true;

const SEVERITY_RANK: Readonly<Record<ReviewFinding["severity"], number>> = {
  blocker: 4,
  major: 3,
  minor: 2,
  nit: 1,
};

const CONFIDENCE_RANK: Readonly<Record<CandidateFinding["confidence"], number>> = {
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * Merges findings across parallel review lanes, drops Skeptic-disproved and pure style noise,
 * sorts by severity/PoC/confidence descending BEFORE deduplicating (so a `blocker` is NEVER
 * dropped behind an earlier `minor`/`nit`, M5), and applies selective PoC filtering.
 */
export const filterAndMergeFindings = (
  candidates: ReadonlyArray<CandidateFinding>,
  opts: { readonly enforceSelectivePoc?: boolean } = {},
): {
  readonly kept: ReadonlyArray<CandidateFinding>;
  readonly dropped: ReadonlyArray<{ readonly finding: CandidateFinding; readonly reason: string }>;
} => {
  const kept: CandidateFinding[] = [];
  const dropped: Array<{ readonly finding: CandidateFinding; readonly reason: string }> = [];

  const prioritized = [...candidates].sort((a, b) => {
    const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sev !== 0) return sev;
    const poc = (b.pocVerified === true ? 1 : 0) - (a.pocVerified === true ? 1 : 0);
    if (poc !== 0) return poc;
    return CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
  });

  for (const f of prioritized) {
    if (f.disprovedBySkeptic === true) {
      dropped.push({ finding: f, reason: "disproved by skeptic verifier" });
      continue;
    }
    if (f.category === "style" && (f.severity === "nit" || f.severity === "minor")) {
      dropped.push({ finding: f, reason: "low-value style noise suppressed" });
      continue;
    }
    if (
      opts.enforceSelectivePoc === true &&
      (f.severity === "blocker" || f.severity === "major") &&
      !DIRECT_BLOCK_CATEGORIES.has(f.category) &&
      f.confidence === "low" &&
      f.pocVerified !== true
    ) {
      dropped.push({ finding: f, reason: "low-confidence logic blocker lacked PoC verification" });
      continue;
    }

    const dup = kept.find(
      (k) =>
        k.file === f.file &&
        k.file !== undefined &&
        k.line !== undefined &&
        f.line !== undefined &&
        Math.abs(k.line - f.line) <= 3 &&
        k.category === f.category &&
        (k.lane !== f.lane || k.text.trim().toLowerCase() === f.text.trim().toLowerCase()),
    );
    if (dup !== undefined) {
      dropped.push({ finding: f, reason: `duplicate of finding from ${dup.lane}` });
      continue;
    }
    kept.push(f);
  }

  return { kept, dropped };
};
