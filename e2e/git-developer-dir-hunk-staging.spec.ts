// Card "main is red (unit): thread-move … patch-select …" (2026-12-09): the server no longer runs
// git through Apple's `/usr/bin/git` shim (shim, xcrun, git: three execs a call) but the active
// developer dir's git itself (`git/binary.ts`). Every Source Control action goes through that
// resolved git; partial staging is the path patch-select's property test covers (`selectPatch`
// round-tripped through `git apply --cached`), which now skips in sandboxed merge checks. This
// drives it on the real built app instead.
//
// How this can fail (written before the code):
// - the resolved git does not run (a wrong developer-dir path): the panel never reaches "ok";
// - staging one hunk stages the whole file, or none of it (the patch is built or applied wrong);
// - unstaging that hunk from the staged side leaves something staged, or touches the worktree.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { openScmFromSidebar, pickScmMenu } from "./helpers/scm";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
/** No sync loop pass after boot. */
const ENV = { AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) };

const BASE = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
/** Two changes far apart: two hunks. */
const EDITED = BASE.map((l, i) => (i === 1 ? "line 2 (first change)" : i === 37 ? "line 38 (second change)" : l));
const text = (lines: string[]) => `${lines.join("\n")}\n`;

function makeRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-hunks-"));
  const repo = join(parent, "proj");
  git(parent, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "f.txt"), text(BASE));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  writeFileSync(join(repo, "f.txt"), text(EDITED));
  return repo;
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("git-developer-dir-stage-and-unstage-one-hunk", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeRepo);
  const page = e.page;
  const panel = await openScmFromSidebar(page, e.projectId, UI_MS);

  // The modified file, its working-tree diff with two hunks.
  const changed = panel.locator('[data-testid="scm-row"][data-group~="changes"][data-path="f.txt"]');
  await expect(changed).toBeVisible({ timeout: UI_MS });
  // The row's path (its box stages it).
  await changed.getByTestId("scm-row-open").click();
  const diff = panel.locator('[data-testid="scm-diff"][data-path="f.txt"]');
  await expect(diff).toBeVisible({ timeout: UI_MS });
  await pickScmMenu(page, "scm-parts");
  await expect(diff.getByTestId("scm-hunk")).toHaveCount(2, { timeout: UI_MS });
  await expect(diff.getByTestId("scm-hunk-stage")).toHaveCount(2);
  await screenshot(page, "git-developer-dir-stage-and-unstage-one-hunk", "two-hunks");

  // Stage the first hunk only: the file is both staged and changed (one row, its box a dash).
  await diff.locator('[data-testid="scm-hunk"][data-index="0"]').getByTestId("scm-hunk-stage").click();
  const staged = panel.locator('[data-testid="scm-row"][data-group~="staged"][data-path="f.txt"]');
  await expect(staged).toBeVisible({ timeout: UI_MS });
  await expect(changed).toBeVisible({ timeout: UI_MS });
  await expect(changed).toHaveAttribute("data-staged", "some");
  const index = text(BASE.map((l, i) => (i === 1 ? "line 2 (first change)" : l)));
  await expect.poll(() => git(e.repo, "show", ":f.txt") + "\n", { timeout: UI_MS }).toBe(index);
  expect(readFileSync(join(e.repo, "f.txt"), "utf8")).toBe(text(EDITED));

  // From the staged side, unstage that hunk: nothing staged, the worktree untouched.
  await panel.getByTestId("scm-diff-sides").getByRole("radio", { name: "In the commit", exact: true }).click();
  await expect(diff.getByTestId("scm-hunk")).toHaveCount(1, { timeout: UI_MS });
  await diff.getByTestId("scm-hunk-unstage").click();
  await expect(staged).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(() => git(e.repo, "diff", "--cached", "--name-only"), { timeout: UI_MS }).toBe("");
  expect(readFileSync(join(e.repo, "f.txt"), "utf8")).toBe(text(EDITED));
  await expect(changed).toBeVisible();
  await screenshot(page, "git-developer-dir-stage-and-unstage-one-hunk", "unstaged");
});
