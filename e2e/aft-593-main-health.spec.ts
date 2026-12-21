// AFT-593: main's health is known before Merge. The merge queue runs the project's typecheck merge
// check on main's head at board start (and whenever main moves), records whether main is red, and
// names the failing errors (file:line and message, parsed from tsc-style output): on the Merge hold
// note and its activity line, and as a "main is red" notice on any card whose run starts while main
// is red. Once main is fixed (it moves, the typecheck passes), the held card merges.
//
// How this can fail (written from the code):
// - the hold note and its activity line give only the check's label, not the error's file:line and
//   message;
// - a card's run starts on a red main and nothing on the card says so (the red surfaces only at
//   Merge, as it did on Rovenue);
// - main is checked only once and never again after it moves, so the held card never merges.
//
// The project's typecheck is a shell script committed on main (`sh typecheck`, a static check by
// name) that prints one tsc error until `src/fixed.ts` exists. The queued card is seeded while the
// app is closed (no agent run); the second card runs the scripted agent (pipeline off).
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, column, drawerTab, git, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, waitRuns } from "./helpers/pipeline";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 90_000;
/** The merge queue's worker on; the pipeline off, the pipeline fixtures (owner moves only). */
const ENV = { AFTERMATH_TEST_MERGE_QUEUE: "on", AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR };

const CHECK = "sh typecheck";
const ERROR_LINE = "- src/a.ts:3 TS2322: Type 'string' is not assignable to type 'number'.";
const TYPECHECK_SCRIPT = [
  "if [ -f src/fixed.ts ]; then echo 'no errors'; exit 0; fi",
  `echo "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'."`,
  "echo 'Found 1 error.'",
  "exit 2",
  "",
].join("\n");

type MergeView = { state: string; reason: string | null };

async function mergeOf(page: P13Env["page"], projectId: string, title: string): Promise<MergeView | null> {
  const board = await boardSnapshot(page, projectId);
  const found = board.cards.find((c) => c.title === title) as unknown as { merge: MergeView | null } | undefined;
  return found?.merge ?? null;
}

/** The card's activity lines, oldest first (read-only; the app may be running). */
function activityOf(dataDir: string, cardId: string): string[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT text FROM card_activity WHERE card_id = ? ORDER BY rowid").all(cardId) as { text: string }[];
    return rows.map((r) => r.text);
  } finally {
    db.close();
  }
}

const commit = (repo: string, files: Record<string, string>, message: string) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
    git(repo, "add", name);
  }
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

/**
 * The app closed: main gets the typecheck script (red: no src/fixed.ts), the project's merge check
 * is that typecheck, and a card worktree from main with one commit is in Merge, queued by the owner.
 */
function seedRedMainAndQueuedCard(e: P13Env, cardId: string, slug: string) {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = commit(repo, { typecheck: TYPECHECK_SCRIPT }, "typecheck script (main is red)");
  const branch = `aftermath/${slug}`;
  const worktree = worktreePathFor(e.dataDir, repo, slug);
  mkdirSync(dirname(worktree), { recursive: true });
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, base);
  commit(worktree, { "src/feature.ts": "export const feature = 1;\n" }, `card ${slug}`);
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 'active', ?, NULL, 'card')`,
    ).run(`wt-${slug}`, e.projectId, cardId, worktree, branch, `refs/heads/${target}`, base, new Date().toISOString());
    db.prepare(
      `UPDATE cards SET column_id = 'merge', merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?,
         merge_queued_by = 'owner' WHERE id = ?`,
    ).run(Date.now(), cardId);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      `merge.checks.${e.projectId}`,
      JSON.stringify([CHECK]),
    );
  } finally {
    db.close();
  }
  return { base };
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 10);
  const heldTitle = "main health held card";
  const runTitle = "pipe-approve main health notice";
  let e = await setupP13(tr, ENV);
  const held = await rpcCard(e.page, e.projectId, heldTitle, { column: "backlog" });
  await closeP13(tr, e);
  const s = seedRedMainAndQueuedCard(e, held.id, "aft593-held");
  const short = s.base.slice(0, 12);
  // Board start: the queue's boot pass checks main first, then the queued card.
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);

  // 1. The Merge hold note names main's error (file:line and message), not only the check.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, heldTitle))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("waiting");
  const hold = (await mergeOf(e.page, e.projectId, heldTitle))!;
  expect(hold.reason).toBe(`Main is red at ${short} (${CHECK} fails on main too: main's code is red): waiting for main to go green\n\n${ERROR_LINE}`);
  await expect(column(e.page, "merge").getByText(heldTitle)).toBeVisible({ timeout: UI_MS });
  await expect(card(e.page, heldTitle).getByTestId("card-merge-badge")).toContainText("Main is red", { timeout: UI_MS });
  expect(activityOf(e.dataDir, held.id)).toContain(
    `Merge held: main is red (${CHECK} fails on main too: main's code is red) → waits, no round spent\n${ERROR_LINE}`,
  );
  await screenshot(e.page, "main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", "held");

  // 2. A card's run starting on the red main gets the "main is red" notice with the error, long
  //    before it could reach Merge.
  const runCard = await rpcCard(e.page, e.projectId, runTitle);
  await rpcMove(e.page, runCard.id, "in_progress", 0);
  await waitRuns(e, runCard.id, ["first:completed"], PIPELINE_TURN_MS * 4);
  const notice = `Main is red at ${short}: ${CHECK} fails on main (1 error), not this card's change:\n${ERROR_LINE}`;
  await expect.poll(() => activityOf(e.dataDir, runCard.id), { timeout: UI_MS, ...POLL }).toContain(notice);
  // Told once for this run, not on every step of it.
  expect(activityOf(e.dataDir, runCard.id).filter((line) => line.startsWith("Main is red at"))).toHaveLength(1);
  // The owner sees it on the card's Activity tab.
  await card(e.page, runTitle).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  const line = drawer.getByTestId("drawer-activity-line").filter({ hasText: `Main is red at ${short}` });
  await expect(line).toHaveCount(1, { timeout: UI_MS });
  await expect(line).toContainText(`${CHECK} fails on main (1 error)`);
  await expect(line).toContainText("src/a.ts:3 TS2322: Type 'string' is not assignable to type 'number'.");
  await screenshot(e.page, "main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", "start-notice");
  await e.page.keyboard.press("Escape");

  // 3. Main is fixed (it moves, the typecheck passes there): main is checked again and the held
  //    card merges on top of it, with no owner action on the card.
  const green = commit(repo, { "src/fixed.ts": "export const fixed = true;\n" }, "fix the typecheck on main");
  // A pass that retries waiting cards (what the sync cycle does), without waiting for its timer.
  const unpause = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused: false });
  expect(unpause.ok).toBe(true);
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, heldTitle))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const head = git(repo, "rev-parse", "HEAD");
  expect(git(repo, "rev-list", "--parents", "-n", "1", head).split(" ")[1]).toBe(green);
  await expect(column(e.page, "done").getByText(heldTitle)).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", "merged");

  // 4. AFT-613: main has moved past the red commit (the fix, then the merge whose own checks passed:
  //    main is green there). A card's run starting now is not told main is red with the old errors.
  const afterTitle = "pipe-approve after main is green";
  const after = await rpcCard(e.page, e.projectId, afterTitle);
  await rpcMove(e.page, after.id, "in_progress", 0);
  await waitRuns(e, after.id, ["first:completed"], PIPELINE_TURN_MS * 4);
  expect(activityOf(e.dataDir, after.id).filter((l) => l.startsWith("Main is red at"))).toEqual([]);
  await card(e.page, afterTitle).getByTestId("board-card-handle").click();
  const afterDrawer = e.page.getByTestId("card-drawer");
  await expect(afterDrawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(afterDrawer.getByTestId("drawer-activity-line").first()).toBeVisible({ timeout: UI_MS });
  await expect(afterDrawer.getByTestId("drawer-activity-line").filter({ hasText: "Main is red at" })).toHaveCount(0);
  await screenshot(e.page, "main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", "no-stale-notice");
  await e.page.keyboard.press("Escape");
  evidence("main-health-red-typecheck-is-named-at-merge-and-at-card-start-then-green-merges", {
    redAt: short,
    holdNamesError: true,
    startNotice: true,
    mergedOnGreen: true,
    noStaleNoticeAfterGreen: true,
  });
});
