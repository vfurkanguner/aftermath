import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { MERGE_DIR } from "../git/worktree.js";
import { harnessCwdSockets } from "./harness-policy.js";

/*
 * AFT-615 review: a harness check's cwd may hold unix sockets only when the app's own records say
 * it is a worktree the app made: a held card worktree, or the merge queue's worktree (which has no
 * row). The owner's checkout, or a folder holding a planted `.git` file, never.
 */

const dir = realpathSync(mkdtempSync(join(tmpdir(), "aft615-harness-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, "repo");
const card = join(dir, "worktrees", "card-1");
const merge = join(root, MERGE_DIR, "p1");
const planted = join(root, "planted");
for (const d of [root, card, merge, planted, join(card, "apps/web")]) mkdirSync(d, { recursive: true });
writeFileSync(join(planted, ".git"), "gitdir: x\n");

test("a held card worktree and the merge queue's worktree are socket dirs", () => {
  expect(harnessCwdSockets(root, card, [card])).toBe(true);
  expect(harnessCwdSockets(root, join(card, "apps/web"), [card])).toBe(true);
  // The merge worktree has no row, but the queue made it under `<root>/.aftermath/merge/`.
  expect(harnessCwdSockets(root, merge, [card])).toBe(true);
  expect(harnessCwdSockets(root, merge, [])).toBe(true);
});

test("the owner's checkout, or a folder with a planted .git file, is never one", () => {
  expect(harnessCwdSockets(root, root, [card])).toBe(false);
  expect(harnessCwdSockets(root, planted, [card])).toBe(false);
  // The merge dir itself (no project under it) and a sibling named like it do not count.
  expect(harnessCwdSockets(root, join(root, MERGE_DIR), [])).toBe(false);
  expect(harnessCwdSockets(root, `${card}-other`, [card])).toBe(false);
});
