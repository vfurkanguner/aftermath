// node --test scripts/vite-config.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/*
 * Harness 2026-12-14: card worktrees live inside the project checkout
 * (`<checkout>/.aftermath/worktrees/<card>`). When the nearest `vite.config.ts` has no `lint`
 * field, `vp lint` keeps walking up and loads every ancestor's Vite config, the checkout's
 * included. Loading it bundles it into `<checkout>/node_modules/.vite-temp`, which a card's
 * sandbox may not write, so `vp lint` failed in every card worktree ("Failed to load config:
 * …/vite.config.ts — EPERM … .vite-temp"). The repo's config must stop the walk itself.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "vite-config-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

test("vp lint in a worktree nested in another checkout never loads the outer checkout's config", () => {
  // The outer checkout: a config that fails loudly if anything loads it.
  const outer = join(scratch, "checkout");
  mkdirSync(outer);
  writeFileSync(join(outer, "vite.config.mjs"), 'throw new Error("ANCESTOR_CONFIG_LOADED");\n');
  // The card worktree inside it, with this repo's own root config.
  const worktree = join(outer, ".aftermath", "worktrees", "card");
  mkdirSync(worktree, { recursive: true });
  copyFileSync(join(repo, "vite.config.ts"), join(worktree, "vite.config.ts"));
  writeFileSync(
    join(worktree, "package.json"),
    '{ "name": "card", "private": true, "type": "module" }\n',
  );
  writeFileSync(join(worktree, "pnpm-workspace.yaml"), "packages: []\n");
  symlinkSync(join(repo, "node_modules"), join(worktree, "node_modules"));
  writeFileSync(join(worktree, "a.ts"), "export const a = 1;\n");

  const run = spawnSync(join(repo, "node_modules", ".bin", "vp"), ["lint", "a.ts"], {
    cwd: worktree,
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${run.stdout}${run.stderr}`;
  assert.doesNotMatch(output, /ANCESTOR_CONFIG_LOADED|Failed to load config/, output);
  assert.equal(run.status, 0, output);
});
