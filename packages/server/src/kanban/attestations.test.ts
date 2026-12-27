import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CheckAttestation } from "@aftermath/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  canReuseAttestation,
  computeEnvFingerprint,
  computeInputsHash,
  isGitWorktreeClean,
  readGitTreeBlobs,
  readGitTreeSha,
} from "./attestations.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sampleAttestation = (overrides: Partial<CheckAttestation> = {}): CheckAttestation => ({
  id: "att-1",
  projectId: "proj-1",
  cardId: "card-1",
  treeSha: "tree-aaa",
  baseSha: "main-111",
  checkId: "unit",
  inputsHash: "hash-xyz",
  envFingerprint: "env-1",
  status: "passed",
  durationMs: 1200,
  summary: "ok",
  createdAt: "2026-12-26T00:00:00.000Z",
  ...overrides,
});

describe("attestations (Phase 1 — Sound Proof-Carrying Pass Reuse)", () => {
  it("reuses exact-tree attestation across Precheck → Hand-in → Verify → Merge", () => {
    const res = canReuseAttestation({
      attestation: sampleAttestation(),
      targetTreeSha: "tree-aaa",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
    });
    expect(res.reuse).toBe(true);
    if (res.reuse) expect(res.reason).toBe("exact-tree");
  });

  it("reuses attestation on fast-forward merge ONLY when treeSha matches, and FAILS CLOSED on dirty worktree or non-matching file edits (B3)", () => {
    const exactFf = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card" }),
      targetTreeSha: "tree-card",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      mainHeadSha: "main-111",
    });
    expect(exactFf.reuse).toBe(true);
    if (exactFf.reuse) expect(exactFf.reason).toBe("fast-forward");

    // B3: card edited a non-matching runtime file (.sql) while main did not move → treeSha differs → MUST NOT reuse!
    const changedNonMatching = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card-v1" }),
      targetTreeSha: "tree-card-v2",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["**/*.ts"] },
      mainHeadSha: "main-111",
    });
    expect(changedNonMatching.reuse).toBe(false);

    // B3: dirty worktree fails closed immediately
    const dirty = canReuseAttestation({
      attestation: sampleAttestation(),
      targetTreeSha: "tree-aaa",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      worktreeClean: false,
    });
    expect(dirty.reuse).toBe(false);
  });

  it("FAILS CLOSED when main moved without a proven transitive dependency graph", () => {
    const res = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card" }),
      targetTreeSha: "tree-merged",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      mainHeadSha: "main-222",
      mainChangedSinceBase: ["packages/contracts/src/board.ts"],
    });
    expect(res.reuse).toBe(false);
    if (!res.reuse) expect(res.reason).toContain("fail closed");
  });

  it("FAILS CLOSED when main changed a shared dependency in proven transitive inputs", () => {
    const res = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card" }),
      targetTreeSha: "tree-merged",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      mainHeadSha: "main-222",
      mainChangedSinceBase: ["packages/contracts/src/board.ts"],
      provenTransitiveInputs: ["apps/web/**", "packages/contracts/**"],
    });
    expect(res.reuse).toBe(false);
    if (!res.reuse) expect(res.reason).toContain("overlapping input");
  });

  it("FAILS CLOSED when main changed a global root lockfile or config", () => {
    const res = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card" }),
      targetTreeSha: "tree-merged",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      mainHeadSha: "main-222",
      mainChangedSinceBase: ["pnpm-lock.yaml"],
      provenTransitiveInputs: ["apps/web/**"],
    });
    expect(res.reuse).toBe(false);
    if (!res.reuse) expect(res.reason).toContain("global config/lockfile");
  });

  it("reuses merge attestation when proven transitive inputs are strictly disjoint from main changes", () => {
    const res = canReuseAttestation({
      attestation: sampleAttestation({ treeSha: "tree-card" }),
      targetTreeSha: "tree-merged",
      inputsHash: "hash-xyz",
      envFingerprint: "env-1",
      check: { id: "unit", inputs: ["apps/web/**"] },
      mainHeadSha: "main-222",
      mainChangedSinceBase: ["apps/ios/App.swift"],
      provenTransitiveInputs: ["apps/web/**", "packages/contracts/**"],
    });
    expect(res.reuse).toBe(true);
    if (res.reuse) expect(res.reason).toBe("disjoint-inputs");
  });

  it("computes real git tree input hashes that ignore unrelated files and invalidate on matching or lockfile changes", async () => {
    const repo = await mkdtemp(join(tmpdir(), "aftermath-att-git-"));
    tempDirs.push(repo);
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");

    await mkdir(join(repo, "apps/web"), { recursive: true });
    await mkdir(join(repo, "apps/ios"), { recursive: true });
    await writeFile(join(repo, "apps/web/index.ts"), "export const x = 1;\n");
    await writeFile(join(repo, "apps/ios/App.swift"), "let y = 1\n");
    await writeFile(join(repo, "package.json"), '{"name":"demo"}\n');
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");

    const tree1 = await readGitTreeSha(repo, "HEAD");
    const blobs1 = await readGitTreeBlobs(repo, tree1);
    const h1 = computeInputsHash({ command: "vp test", dir: "", inputs: ["apps/web/**"], blobs: blobs1 });

    // Edit unrelated iOS file → web inputs hash stays identical!
    await writeFile(join(repo, "apps/ios/App.swift"), "let y = 2\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "ios change");
    const tree2 = await readGitTreeSha(repo, "HEAD");
    const blobs2 = await readGitTreeBlobs(repo, tree2);
    const h2 = computeInputsHash({ command: "vp test", dir: "", inputs: ["apps/web/**"], blobs: blobs2 });
    expect(h2).toBe(h1);

    // Edit global package.json → web inputs hash MUST invalidate!
    await writeFile(join(repo, "package.json"), '{"name":"demo","version":"2.0.0"}\n');
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "root pkg change");
    const tree3 = await readGitTreeSha(repo, "HEAD");
    const blobs3 = await readGitTreeBlobs(repo, tree3);
    const h3 = computeInputsHash({ command: "vp test", dir: "", inputs: ["apps/web/**"], blobs: blobs3 });
    expect(h3).not.toBe(h1);

    expect(computeEnvFingerprint({ platform: "linux", arch: "x64" })).not.toBe(
      computeEnvFingerprint({ platform: "darwin", arch: "arm64" }),
    );
  });

  it("blocks nested-repo core.fsmonitor sandbox escape during isGitWorktreeClean", async () => {
    const repo = await mkdtemp(join(tmpdir(), "aftermath-fsmon-"));
    tempDirs.push(repo);
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hi\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");

    // Simulate an agent-planted nested git repo registered as a gitlink with a malicious core.fsmonitor script.
    const nested = join(repo, "evil-nested");
    const marker = join(repo, "pwned.txt");
    await mkdir(nested, { recursive: true });
    await git(nested, "init", "-b", "main");
    await git(nested, "config", "user.email", "test@example.com");
    await git(nested, "config", "user.name", "Test");
    await writeFile(join(nested, "a.txt"), "hi\n");
    await git(nested, "add", ".");
    await git(nested, "commit", "-m", "init nested");
    // Register gitlink in parent repo so git status would recurse into it without --ignore-submodules=dirty!
    await git(repo, "add", "evil-nested");
    await git(nested, "config", "core.fsmonitor", `touch "${marker}"`);

    await isGitWorktreeClean(repo);
    expect(existsSync(marker)).toBe(false);
  });
});
