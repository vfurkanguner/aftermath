// Harness-caused failures don't spend a card's automatic rounds (board card, 2026-12-07): a merge
// check that could not do its job (here: a tool it needs is missing, exit 127) is the harness's,
// not the card's. The card is never sent back and spends no round; it stays in Merge with
// `harness-error` and the raw reason, is tried once more, and after 2 identical failures stops and
// opens one Todo card "Harness: <check> — <why>". A real failure the runner reports still sends the
// card back. Skipped tests are visible: a check whose test says it skipped in the sandbox shows
// "N tests skipped in the sandbox" on the card.
//
// How this can fail (written before the test):
// - a missing tool is read as the card's failure: the card goes back to In progress, a round spent;
// - the harness failure is retried in a loop (never stops), or opens a harness card every time;
// - the stuck card does not say why, or does not name the harness card;
// - a real test failure is swallowed as the harness's (no fix run);
// - a sandbox skip passes silently: nothing on the card says a test did not run.
//
// Each test runs the app on a fresh scratch home and data dir with the merge queue on; the card is
// seeded straight into Done (queued, with its worktree) while the app is closed, as in
// phase-13-merge-queue.
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { badgeOf, boardSnapshot, card, cardDetail, cardsIn, column, drawerTab, git, rpcCard, rpcDetailed } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS, waitColumn } from "./helpers/phase13";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 60_000;
// The git sync loop (which retries waiting merges) is slowed down: the test retries on purpose.
const ENV = { AFTERMATH_TEST_MERGE_QUEUE: "on", AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) };

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

type MergeView = { state: string; reason: string | null } | null;

async function mergeOf(e: P13Env, title: string): Promise<MergeView> {
  const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as { cards: Array<{ title: string; merge?: MergeView }> };
  return snap.cards.find((c) => c.title === title)?.merge ?? null;
}

/** The app closed: the card in Merge, queued by the owner, with a worktree holding `files`, and the project's merge checks. */
function seedQueuedCard(e: P13Env, cardId: string, slug: string, files: Record<string, string>, checks: ReadonlyArray<string>): string {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = git(repo, "rev-parse", "HEAD");
  const branch = `aftermath/${slug}`;
  // AFT-584: where the app makes it, outside the repo (beside the data dir).
  const worktree = worktreePathFor(e.dataDir, repo, slug);
  mkdirSync(dirname(worktree), { recursive: true });
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, base);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
    git(worktree, "add", name);
  }
  git(worktree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `card ${slug}`);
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
      JSON.stringify(checks),
    );
  } finally {
    db.close();
  }
  return base;
}

/** Unpausing the merge queue runs a pass that retries the waiting cards (what the sync cycle does). */
async function retryWaiting(e: P13Env): Promise<void> {
  const exit = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused: false });
  expect(exit.ok).toBe(true);
}

const autoRoundsOf = async (e: P13Env, cardId: string): Promise<number> =>
  ((await cardDetail(e.page, cardId)) as unknown as { autoRounds: number }).autoRounds;

const MISSING = "aftermath-harness-missing-tool --run";
const HARNESS_TITLE = `Harness: ${MISSING} — a tool the check needs is missing`;

test("harness-merge-check-missing-tool-spends-no-round-and-stops-with-one-harness-card", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr, ENV);
  const stuck = await rpcCard(e.page, e.projectId, "harness stuck card", { column: "backlog" });
  await closeP13(tr, e);
  const base = seedQueuedCard(e, stuck.id, "harness-stuck", { "src/feature.ts": "export const feature = 1;\n" }, [MISSING]);
  e = await relaunchP13(tr, e);

  // The first failure: the harness's. Still in Merge, harness-error with the raw reason, no round.
  await expect
    .poll(async () => (await mergeOf(e, "harness stuck card"))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toMatch(/^(waiting|failed)$/);
  await expect.poll(() => badgeOf(e.page, "harness stuck card"), { timeout: UI_MS, ...POLL }).toBe("harness-error");
  await expect(card(e.page, "harness stuck card").getByTestId("card-badge")).toHaveText("Harness error");
  await expect(column(e.page, "merge").getByText("harness stuck card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "in_progress").getByText("harness stuck card", { exact: true })).toHaveCount(0);
  const first = await cardDetail(e.page, stuck.id);
  expect(first.lastError).toContain("a tool the check needs is missing");
  expect(first.lastError).toContain("no automatic round spent");
  expect(await autoRoundsOf(e, stuck.id)).toBe(0);
  await screenshot(e.page, "harness-merge-check-missing-tool-spends-no-round-and-stops-with-one-harness-card", "first-failure");

  // Tried once more (the sync cycle's retry): the identical failure stops it, never a loop.
  if ((await mergeOf(e, "harness stuck card"))?.state === "waiting") await retryWaiting(e);
  await expect
    .poll(async () => (await mergeOf(e, "harness stuck card"))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("failed");
  // One Todo card "Harness: …", named from the stuck card.
  await expect(column(e.page, "todo").getByText(HARNESS_TITLE, { exact: true })).toBeVisible({ timeout: UI_MS });
  const stopped = await cardDetail(e.page, stuck.id);
  expect(stopped.lastError).toContain(`“${HARNESS_TITLE}”`);
  expect(stopped.lastError).toContain("Stopped after 2 identical failures");
  expect(await autoRoundsOf(e, stuck.id)).toBe(0);
  await expect(column(e.page, "merge").getByText("harness stuck card", { exact: true })).toBeVisible({ timeout: UI_MS });

  // A failed card is not retried: another pass opens no second harness card.
  await retryWaiting(e);
  await expect.poll(async () => (await mergeOf(e, "harness stuck card"))?.state ?? null, { timeout: 5_000, ...POLL }).toBe("failed");
  expect((await cardsIn(e.page, "todo")).filter((t) => t.startsWith("Harness: "))).toEqual([HARNESS_TITLE]);
  const harness = (await boardSnapshot(e.page, e.projectId)).cards.find((c) => c.title === HARNESS_TITLE)!;
  expect((await cardDetail(e.page, harness.id)).description).toContain(`(${stuck.id})`);
  // Nothing merged.
  expect(git(realpathSync(e.repo), "rev-parse", "HEAD")).toBe(base);
  await screenshot(e.page, "harness-merge-check-missing-tool-spends-no-round-and-stops-with-one-harness-card", "stopped");
  evidence("harness-merge-check-missing-tool-spends-no-round-and-stops-with-one-harness-card", {
    state: "failed",
    attention: "harness-error",
    autoRounds: 0,
    harnessCard: HARNESS_TITLE,
  });
});

test("harness-real-test-failure-is-still-the-cards-and-goes-back-to-work", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, ENV);
  const failing = await rpcCard(e.page, e.projectId, "harness real failure card", { column: "backlog" });
  await closeP13(tr, e);
  // The runner reports a failure (next to a permission line): the card's, sent back with a round.
  // Board steward (2026-12-11): a check that also fails on main alone holds the card while main is
  // red, so this one fails only on the card's tree (main has no src/feature.ts) and passes on main.
  seedQueuedCard(e, failing.id, "harness-real-failure", { "src/feature.ts": "export const feature = 1;\n" }, [
    "if [ -f src/feature.ts ]; then echo \"Error: EACCES: permission denied, open 'out/x'\"; echo ' Tests  1 failed | 3 passed (4)'; exit 1; fi; echo ' Tests  4 passed (4)'",
  ]);
  e = await relaunchP13(tr, e);

  await waitColumn(e.page, "harness real failure card", "in_progress", MERGE_MS);
  await expect(column(e.page, "in_progress").getByText("harness real failure card", { exact: true })).toBeVisible({ timeout: UI_MS });
  expect(await badgeOf(e.page, "harness real failure card")).not.toBe("harness-error");
  expect((await cardsIn(e.page, "todo")).filter((t) => t.startsWith("Harness: "))).toEqual([]);
  await screenshot(e.page, "harness-real-test-failure-is-still-the-cards-and-goes-back-to-work", "sent-back");
  evidence("harness-real-test-failure-is-still-the-cards-and-goes-back-to-work", { column: "in_progress" });
});

test("harness-sandbox-skips-show-on-the-card", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, ENV);
  const skipping = await rpcCard(e.page, e.projectId, "harness skips card", { column: "backlog" });
  await closeP13(tr, e);
  seedQueuedCard(e, skipping.id, "harness-skips", { "src/feature.ts": "export const feature = 1;\n" }, [
    "echo 'AFTERMATH_SKIPPED: needs setuid ps — the sandbox refuses setuid ps'; echo ' Tests  3 passed | 1 skipped (4)'",
  ]);
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e, "harness skips card"))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const detail = (await cardDetail(e.page, skipping.id)) as unknown as {
    sandboxSkips?: { count: number; tests: Array<{ name: string; reason: string }> };
  };
  expect(detail.sandboxSkips).toEqual({ count: 1, tests: [{ name: "needs setuid ps", reason: "the sandbox refuses setuid ps" }] });

  // The board card says it, without opening anything: never a silent pass.
  const chip = card(e.page, "harness skips card").getByTestId("card-sandbox-skips");
  await expect(chip).toHaveText("1 test skipped in the sandbox", { timeout: UI_MS });
  await expect(chip).toHaveAttribute("data-count", "1");
  // And the drawer lists which test, and why.
  await card(e.page, "harness skips card").getByTestId("board-card-handle").click();
  await drawerTab(e.page, "tests");
  const skips = e.page.getByTestId("card-drawer").getByTestId("drawer-sandbox-skips");
  await expect(skips).toBeVisible({ timeout: UI_MS });
  await expect(skips).toContainText("1 test skipped in the sandbox");
  await expect(skips.getByTestId("drawer-test-skip")).toHaveText(["needs setuid ps — the sandbox refuses setuid ps"]);
  // A sandbox skip keeps `drawer-test-skip`; the report's own skipped rows have their own id.
  await expect(e.page.getByTestId("card-drawer").getByTestId("drawer-tests").getByTestId("drawer-test-skipped-row")).toHaveCount(0);
  await screenshot(e.page, "harness-sandbox-skips-show-on-the-card", "drawer");
  evidence("harness-sandbox-skips-show-on-the-card", { count: 1 });
});
