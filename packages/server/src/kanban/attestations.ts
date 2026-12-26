import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { AttestationStatus, CheckAttestation, WorkflowCheckDef } from "@aftermath/contracts";
import { Effect } from "effect";
import * as AttestationDb from "../db/check-attestations.js";
import { matchesAnyGlob } from "./toolchain-profile.js";

/*
 * Board Workflow v2.1: Proof-Carrying Diffs / Content-Addressed Check Attestations.
 *
 * Soundness & security invariants (hardened against B3 + m2):
 *   1. Exact `(tree_sha, check_id, inputs_hash, env_fingerprint)` match on a CLEAN worktree → reuse.
 *   2. Dirty worktree guard: never look up or record attestations when uncommitted/untracked edits
 *      exist in the worktree (prevents `HEAD^{tree}` poisoning).
 *   3. Merge-time Pass Reuse when `main` moved:
 *      - Fast-forward (`mainHeadSha === a.baseSha`): requires `a.treeSha === p.targetTreeSha`
 *        (never cross-tree partial-inputs reuse across untested non-matching runtime files!).
 *      - `main` moved: sound ONLY when `provenTransitiveInputs` is non-empty AND ZERO files in
 *        `mainChangedSinceBase` are global/manifest invalidators OR match `provenTransitiveInputs`.
 *        Otherwise FAILS CLOSED and re-runs!
 *   4. Includes git file mode (e.g. `100644` vs `100755` vs `120000`) in `inputsHash` (m2).
 */

/** Root-level files whose change invalidates cross-package pass reuse (language-agnostic). */
const GLOBAL_INVALIDATING_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "tsconfig.json",
  "tsconfig.base.json",
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vite.config.ts",
  "jest.config.ts",
  "jest.config.js",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements.txt",
  "go.mod",
  "go.sum",
  "go.work",
  "Cargo.toml",
  "Cargo.lock",
  "Package.swift",
  "Package.resolved",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "pom.xml",
  "Makefile",
  "justfile",
  "aftermath.workflow.json",
  "aftermath.merge.json",
  ".aftermath-risk.json",
]);

/** Nested manifest filenames that can alter workspace/crate dependency graphs (m2). */
const NESTED_MANIFEST_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "tsconfig.json",
  "build.gradle",
  "build.gradle.kts",
  "pom.xml",
]);

export const isGlobalOrManifestInvalidator = (relPath: string): boolean => {
  const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return GLOBAL_INVALIDATING_FILES.has(clean) || NESTED_MANIFEST_BASENAMES.has(basename(clean));
};

export interface TreeBlobEntry {
  readonly path: string;
  readonly blobSha: string;
  /** Git object mode (`100644`, `100755`, `120000`, etc.); optional for synthetic tests. */
  readonly mode?: string;
}

/** Reads `git ls-tree -r` for `treeSha` (returns sorted `(mode, path, blobSha)` entries). */
const SAFE_ATTEST_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const;

const SAFE_ATTEST_GIT_ENV = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
});

export const readGitTreeBlobs = (repoRoot: string, treeSha: string): Promise<ReadonlyArray<TreeBlobEntry>> =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repoRoot, ...SAFE_ATTEST_GIT_ARGS, "ls-tree", "-r", "-z", treeSha],
      { env: SAFE_ATTEST_GIT_ENV(), maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
      (err, stdout) => {
        if (err !== null) return reject(err);
        const entries: TreeBlobEntry[] = [];
        for (const record of stdout.split("\0")) {
          if (record === "") continue;
          const tab = record.indexOf("\t");
          if (tab === -1) continue;
          const meta = record.slice(0, tab).split(" ");
          const mode = meta[0];
          const blobSha = meta[2];
          const path = record.slice(tab + 1);
          if (blobSha !== undefined && path !== "") {
            entries.push({ path, blobSha, ...(mode !== undefined ? { mode } : {}) });
          }
        }
        entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        resolve(entries);
      },
    );
  });

/** Resolves `git rev-parse <ref>^{tree}` for content-addressed tree identity. */
export const readGitTreeSha = (repoRoot: string, ref = "HEAD"): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repoRoot, ...SAFE_ATTEST_GIT_ARGS, "rev-parse", `${ref}^{tree}`],
      { env: SAFE_ATTEST_GIT_ENV(), timeout: 10_000 },
      (err, stdout) => (err !== null ? reject(err) : resolve(stdout.trim())),
    );
  });

/**
 * Returns `true` ONLY when the worktree has zero staged, unstaged, or untracked edits (B3).
 * Uses `--ignore-submodules=dirty` + `core.fsmonitor=false` + `core.hooksPath=/dev/null` so an
 * agent-planted nested git repo can NEVER execute `core.fsmonitor` outside the sandbox.
 */
export const isGitWorktreeClean = (repoRoot: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", repoRoot, ...SAFE_ATTEST_GIT_ARGS, "status", "--porcelain", "--ignore-submodules=dirty"],
      { env: SAFE_ATTEST_GIT_ENV(), timeout: 10_000 },
      (err, stdout) => resolve(err === null && stdout.trim() === ""),
    );
  });

/** Pure deterministic hash of a check's command, cwd, and all matching git tree blobs + modes. */
export const computeInputsHash = (p: {
  readonly command: string;
  readonly dir: string;
  readonly inputs: ReadonlyArray<string> | undefined;
  readonly blobs: ReadonlyArray<TreeBlobEntry>;
}): string => {
  const h = createHash("sha256");
  h.update(`cmd:${p.command}\0dir:${p.dir}\0`);
  for (const b of p.blobs) {
    if (matchesAnyGlob(b.path, p.inputs) || isGlobalOrManifestInvalidator(b.path)) {
      h.update(`${b.mode ?? "100644"}:${b.path}:${b.blobSha}\0`);
    }
  }
  return h.digest("hex");
};

/** Fingerprint of the execution environment (platform, arch, runtime version, optional tool/env hashes). */
export const computeEnvFingerprint = (p: {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly nodeVersion?: string;
  readonly extra?: Readonly<Record<string, string>>;
} = {}): string => {
  const h = createHash("sha256");
  h.update(`os:${p.platform ?? process.platform}\0arch:${p.arch ?? process.arch}\0node:${p.nodeVersion ?? process.version}\0`);
  if (p.extra !== undefined) {
    for (const key of Object.keys(p.extra).sort()) {
      h.update(`${key}=${p.extra[key]}\0`);
    }
  }
  return h.digest("hex").slice(0, 24);
};

export type ReuseDecision =
  | { readonly reuse: true; readonly reason: "exact-tree" | "fast-forward" | "disjoint-inputs"; readonly attestation: CheckAttestation }
  | { readonly reuse: false; readonly reason: string };

/**
 * Soundness-verified pass reuse decision (hardened for B3):
 *   1. Exact `treeSha` + `inputsHash` + `envFingerprint` match:
 *      - When `mainHeadSha === a.baseSha` → `fast-forward` (exact same tree landing cleanly on unchanged main).
 *      - Otherwise → `exact-tree` (Precheck → Hand-in → Verify reuse).
 *   2. Different `treeSha` (merge commit after `main` moved):
 *      - NEVER reuses on `mainHeadSha === a.baseSha` (if the tree changed while main didn't move,
 *        the card itself changed non-matching runtime files like `.sql`/`.json` → MUST re-run!).
 *      - ONLY reuses when `mainHeadSha !== a.baseSha` AND `provenTransitiveInputs` is non-empty AND
 *        ZERO files in `mainChangedSinceBase` are global/manifest invalidators OR match
 *        `provenTransitiveInputs`, AND `a.inputsHash === p.inputsHash`.
 *   3. Every other case FAILS CLOSED (`reuse: false`).
 */
export const canReuseAttestation = (p: {
  readonly attestation: CheckAttestation | null;
  readonly targetTreeSha: string;
  readonly inputsHash: string;
  readonly envFingerprint: string;
  readonly check: Pick<WorkflowCheckDef, "id" | "inputs">;
  /** Set `false` if worktree has uncommitted edits (fails closed immediately, B3). */
  readonly worktreeClean?: boolean;
  /** When deciding merge-time reuse against `main`. */
  readonly mainHeadSha?: string;
  /** Files changed on `main` between `attestation.baseSha` and `mainHeadSha`. */
  readonly mainChangedSinceBase?: ReadonlyArray<string>;
  /**
   * Explicit transitive input globs proven to cover everything this check reads (including
   * upstream workspace libraries). When omitted/empty, moving `main` NEVER reuses!
   */
  readonly provenTransitiveInputs?: ReadonlyArray<string>;
}): ReuseDecision => {
  if (p.worktreeClean === false) {
    return { reuse: false, reason: "worktree is dirty (uncommitted/untracked edits prevent attestation reuse)" };
  }
  const a = p.attestation;
  if (a === null) return { reuse: false, reason: "no prior passing attestation" };
  if (a.status !== "passed") return { reuse: false, reason: `prior attestation status is ${a.status}` };
  if (a.checkId !== p.check.id) return { reuse: false, reason: "check id mismatch" };
  if (a.envFingerprint !== p.envFingerprint) return { reuse: false, reason: "environment fingerprint changed" };

  // Same exact tree + inputs: fast-forward when landing onto unchanged main, else exact-tree stage reuse.
  if (a.treeSha === p.targetTreeSha && a.inputsHash === p.inputsHash) {
    const reason = p.mainHeadSha !== undefined && p.mainHeadSha === a.baseSha ? "fast-forward" : "exact-tree";
    return { reuse: true, reason, attestation: a };
  }

  if (p.mainHeadSha === undefined) {
    return { reuse: false, reason: "tree or inputs hash changed" };
  }

  // If main has NOT moved, a different treeSha means the card itself modified files outside `inputs` (e.g. .sql/.json) → MUST re-run (B3)!
  if (p.mainHeadSha === a.baseSha) {
    return { reuse: false, reason: "target tree differs from attested card tree while main did not move (fail closed)" };
  }

  // Main moved — ONLY sound if we have proven transitive inputs AND zero overlap & zero manifest/global edits.
  const mainFiles = p.mainChangedSinceBase;
  const transitive = p.provenTransitiveInputs;
  if (mainFiles === undefined || transitive === undefined || transitive.length === 0) {
    return { reuse: false, reason: "main moved without proven transitive dependency graph (fail closed)" };
  }
  for (const mf of mainFiles) {
    const clean = mf.replace(/\\/g, "/").replace(/^\.\//, "");
    if (isGlobalOrManifestInvalidator(clean)) {
      return { reuse: false, reason: `main changed global config/lockfile/manifest: ${clean}` };
    }
    if (matchesAnyGlob(clean, transitive)) {
      return { reuse: false, reason: `main changed overlapping input: ${clean}` };
    }
  }
  if (a.inputsHash !== p.inputsHash) {
    return { reuse: false, reason: "merged inputs hash differs from attested inputs hash" };
  }
  return { reuse: true, reason: "disjoint-inputs", attestation: a };
};

/** Persists a check outcome as a content-addressed attestation row. */
export const saveCheckAttestation = (p: {
  readonly projectId: string;
  readonly cardId: string | null;
  readonly treeSha: string;
  readonly baseSha: string;
  readonly checkId: string;
  readonly inputsHash: string;
  readonly envFingerprint: string;
  readonly status: AttestationStatus;
  readonly durationMs: number;
  readonly summary?: string | null;
  readonly now?: Date;
}) => {
  const row: CheckAttestation = {
    id: randomUUID(),
    projectId: p.projectId,
    cardId: p.cardId,
    treeSha: p.treeSha,
    baseSha: p.baseSha,
    checkId: p.checkId,
    inputsHash: p.inputsHash,
    envFingerprint: p.envFingerprint,
    status: p.status,
    durationMs: Math.max(0, Math.round(p.durationMs)),
    summary: p.summary ?? null,
    createdAt: (p.now ?? new Date()).toISOString(),
  };
  return AttestationDb.recordAttestation(row).pipe(Effect.as(row));
};

/** Looks up whether a check can skip execution via an existing passing attestation in SQLite. */
export const lookupReusablePass = (p: {
  readonly projectId: string;
  readonly cardId?: string | null;
  readonly targetTreeSha: string;
  readonly check: Pick<WorkflowCheckDef, "id" | "inputs">;
  readonly inputsHash: string;
  readonly envFingerprint: string;
  readonly worktreeClean?: boolean;
  readonly mainHeadSha?: string;
  readonly mainChangedSinceBase?: ReadonlyArray<string>;
  readonly provenTransitiveInputs?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    if (p.worktreeClean === false) {
      return { reuse: false, reason: "worktree is dirty (uncommitted/untracked edits prevent attestation reuse)" } satisfies ReuseDecision;
    }
    const exact = yield* AttestationDb.findMatchingPass({
      projectId: p.projectId,
      treeSha: p.targetTreeSha,
      checkId: p.check.id,
      inputsHash: p.inputsHash,
      envFingerprint: p.envFingerprint,
    });
    if (exact !== null) {
      return canReuseAttestation({ ...p, attestation: exact });
    }
    if (p.mainHeadSha === undefined) {
      return { reuse: false, reason: "no prior passing attestation" } satisfies ReuseDecision;
    }
    const byInputs = yield* AttestationDb.findPassByInputs({
      projectId: p.projectId,
      ...(p.cardId !== undefined ? { cardId: p.cardId } : {}),
      checkId: p.check.id,
      inputsHash: p.inputsHash,
      envFingerprint: p.envFingerprint,
    });
    return canReuseAttestation({ ...p, attestation: byInputs });
  });
