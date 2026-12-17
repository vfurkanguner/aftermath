import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { mainCheckoutOf } from "./index.js";

// AFT-584: `{{saved.mainCheckout}}` reaches the project root from a worktree outside it.

const base = mkdtempSync(join(tmpdir(), "main-checkout-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("a worktree's main checkout is read from its .git pointer; any other cwd is itself", () => {
  const root = join(base, "repo");
  mkdirSync(join(root, ".git", "worktrees", "card-a"), { recursive: true });
  const wt = join(base, "Aftermath-worktrees", "repo-1234", "card-a");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(root, ".git", "worktrees", "card-a")}\n`);
  expect(mainCheckoutOf(wt)).toBe(root);
  expect(mainCheckoutOf(root)).toBe(root);
  expect(mainCheckoutOf(join(base, "nowhere"))).toBe(join(base, "nowhere"));
});
