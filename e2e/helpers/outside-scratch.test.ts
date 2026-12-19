/*
 * phase-9's "outside" dirs and live homes (accounts-config-dir-rules, accounts-live-second-account-flow,
 * sandbox-git-include-writable-refused) must sit outside both sandbox temp roots and the owner's
 * home wherever the checkout is: a card's worktree lives under the home, a test-run checkout may
 * live under a temp dir. Runs without the app: `node --test e2e/helpers/outside-scratch.test.ts`.
 */
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { test } from "node:test";
import { outsideScratchRoot, outsideTempAndHome } from "./outside-scratch.ts";

test("the home and both temp roots are refused, /Users/Shared is not", () => {
  assert.equal(outsideTempAndHome(`${homedir()}/Library/Application Support/Aftermath-worktrees/x/e2e/test-results`), false);
  assert.equal(outsideTempAndHome(`${tmpdir()}/checkout/e2e/test-results`), false);
  assert.equal(outsideTempAndHome("/private/tmp/checkout/e2e/test-results"), false);
  assert.equal(outsideTempAndHome("/Users/Shared/aftermath-e2e/phase-9-outside"), true);
});

test("the chosen root is outside the temp roots and the home from this checkout", () => {
  for (const name of ["phase-9-outside", "live-homes"]) {
    const root = outsideScratchRoot(name);
    assert.ok(root.endsWith(`/${name}`), root);
    assert.equal(outsideTempAndHome(root), true, root);
  }
});
