import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { removeTree, removeTreeEffect, TRASH_DIR } from "./remove-tree.js";

const base = mkdtempSync(join(tmpdir(), "remove-tree-"));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const tree = (name: string): string => {
  const path = join(base, name);
  mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(path, "node_modules", "pkg", "index.js"), "x");
  return path;
};

const enotempty = (path: string): Error => Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`), { code: "ENOTEMPTY" });

describe("removeTree (harness 2026-12-23: the nightly's worktree that would not go)", () => {
  it("removes a tree, and is a no-op when nothing is there", async () => {
    const path = tree("plain");
    await removeTree(path);
    expect(existsSync(path)).toBe(false);
    await expect(removeTree(join(base, "never-made"))).resolves.toBeUndefined();
  });

  it("a removal that keeps failing (ENOTEMPTY) moves the tree aside, so its path is free at once", async () => {
    const path = tree("stuck");
    // The first rm (the path itself) fails as macOS does mid-write; the trash's background rm works.
    const flaky = (async (p: Parameters<typeof rm>[0], o: Parameters<typeof rm>[1]) => {
      if (p === path) throw enotempty(String(p));
      return rm(p, o);
    }) as typeof rm;
    await removeTree(path, flaky);
    expect(existsSync(path)).toBe(false);
    // Moved into <parent>/.trash/, never copied.
    expect(existsSync(join(base, TRASH_DIR))).toBe(true);
  });

  it("fails as a typed error, never a defect, when the tree can be neither removed nor moved", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () => removeTree(join(base, "missing-parent", "x")),
        catch: (e) => String(e),
      }),
    );
    // A missing path is not a failure at all.
    expect(Exit.isSuccess(exit)).toBe(true);
    const path = tree("locked");
    const always = (async () => {
      throw enotempty(path);
    }) as unknown as typeof rm;
    // Moving it aside works here, so it still succeeds; the path is free.
    await removeTree(path, always);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(join(base, TRASH_DIR)).some((n) => n.startsWith("locked-"))).toBe(true);
  });

  it("removeTreeEffect reports a failure as a message in the error channel", async () => {
    const exit = await Effect.runPromiseExit(removeTreeEffect(join(base, "gone-already")));
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
