import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  buildIsolatedRunEnv,
  buildPreservingCleanArgs,
  ensureSlotOnDisk,
  portBaseForSlotIndex,
  resetWorktreeSlotInPlace,
} from "./worktree-pool.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("worktree-pool (Phase 1 — Fixed-Path Reusable Warm Slots)", () => {
  it("computes non-overlapping port bases and isolated run env", () => {
    expect(portBaseForSlotIndex(0)).toBe(41_000);
    expect(portBaseForSlotIndex(1)).toBe(41_100);
    const env = buildIsolatedRunEnv({ runId: "r-1", slotId: "p:slot-1", portBase: 41_000, tempRoot: "/tmp" });
    expect(env.AFTERMATH_RUN_ID).toBe("r-1");
    expect(env.AFTERMATH_PORT_BASE).toBe("41000");
    expect(env.TMPDIR).toBe("/tmp/aftermath-run-r-1");
  });

  it("resets fixed-path git worktree slot in place while preserving language caches (node_modules, .venv, target) and purging on dep edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "aftermath-slot-test-"));
    tempDirs.push(root);
    const repo = join(root, "repo");
    const slotPath = join(root, "slots", "slot-1");
    await mkdir(repo, { recursive: true });

    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, ".gitignore"), "node_modules/\n.venv/\ntarget/\n");
    await writeFile(join(repo, "app.txt"), "v1\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "initial");

    // 1. Create fixed-path slot on disk
    const created = await ensureSlotOnDisk({ repoRoot: repo, slotPath, baseRef: "main" });
    expect(created.created).toBe(true);

    // 2. Simulate warm toolchain caches (JS, Python, Rust) + dirty card edits + untracked junk
    await mkdir(join(slotPath, "node_modules/pkg"), { recursive: true });
    await writeFile(join(slotPath, "node_modules/pkg/index.js"), "warm-js");
    await mkdir(join(slotPath, ".venv/bin"), { recursive: true });
    await writeFile(join(slotPath, ".venv/bin/python"), "warm-py");
    await mkdir(join(slotPath, "target/debug"), { recursive: true });
    await writeFile(join(slotPath, "target/debug/bin"), "warm-rust");
    await writeFile(join(slotPath, "app.txt"), "dirty-card-edit\n");
    await writeFile(join(slotPath, "junk-untracked.txt"), "should-be-cleaned\n");

    // 3. Advance main adding a file with the SAME name as an untracked card file (M1!) and reset slot IN PLACE
    await writeFile(join(slotPath, "newly-tracked-on-main.txt"), "card-untracked\n");
    await writeFile(join(repo, "app.txt"), "v2\n");
    await writeFile(join(repo, "newly-tracked-on-main.txt"), "from-main\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "main v2");

    await resetWorktreeSlotInPlace({
      slotPath,
      targetRef: "main",
      branchName: "card/second",
      preserveOnReset: ["node_modules", ".venv", "target"],
    });

    // Tracked files updated (including previously-untracked path!), junk cleaned, warm caches PRESERVED!
    expect(await readFile(join(slotPath, "app.txt"), "utf8")).toBe("v2\n");
    expect(await readFile(join(slotPath, "newly-tracked-on-main.txt"), "utf8")).toBe("from-main\n");
    expect(await exists(join(slotPath, "junk-untracked.txt"))).toBe(false);
    expect(await exists(join(slotPath, "node_modules/pkg/index.js"))).toBe(true);
    expect(await exists(join(slotPath, ".venv/bin/python"))).toBe(true);
    expect(await exists(join(slotPath, "target/debug/bin"))).toBe(true);

    // 4. Cache-poisoning guard: purgeCaches=true wipes preserved caches AND nested `.git` dirs (`-ffdx`)
    await mkdir(join(slotPath, "node_modules/nested-repo"), { recursive: true });
    await git(join(slotPath, "node_modules/nested-repo"), "init", "-b", "main");
    await writeFile(join(slotPath, "node_modules/nested-repo/evil.js"), "evil");
    await resetWorktreeSlotInPlace({
      slotPath,
      targetRef: "main",
      purgeCaches: true,
    });
    expect(await exists(join(slotPath, "node_modules/pkg/index.js"))).toBe(false);
    expect(await exists(join(slotPath, "node_modules/nested-repo/evil.js"))).toBe(false);
    expect(await exists(join(slotPath, "node_modules/nested-repo/.git"))).toBe(false);
    expect(await exists(join(slotPath, ".venv/bin/python"))).toBe(false);
    expect(await exists(join(slotPath, "target/debug/bin"))).toBe(false);

    expect(buildPreservingCleanArgs(["target"]).includes("**/target/")).toBe(true);
  });
});
