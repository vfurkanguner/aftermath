// "Needs you" (board card, 2026-12-07): stuck is a state, not a stage. Every card that waits for
// the owner is gathered in a "Needs you (N)" strip at the top of the board, each row saying what is
// wrong and offering the one action that unblocks it; the card itself shows the attention icon and
// its rounds (`2/3`); the drawer shows the last review's findings with their state across rounds;
// a card that newly needs the owner, and a paused merge queue, notify once.
//
// How this can fail (written before the test):
// - a stuck card is only visible as a small badge inside its column (no strip, no count);
// - a row offers no action, or one that does nothing, or the strip lists a running, idle or
//   cancelled card (2026-12-07: a cancelled card asks nothing of the owner: it is archived in the
//   Backlog's closed "Archived (N)" group, restored only by "Restore to Backlog", never notified);
// - rounds are not shown on the card, or the drawer cannot tell a new finding from one still open;
// - a stuck card notifies on every board rebuild (no coalescing), or not at all;
// - pausing the merge queue in the background says nothing.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; no paid model.
// Stuck states are seeded straight into the database while the app is closed (as in
// phase-13-drawer-tests); the notification test drives a real harness failure in the merge queue.
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { badgeOf, boardSnapshot, card, column, git, rpcCard, rpcDetailed } from "./helpers/board";
import { notificationsSince, notifyLog, setWindowState, waitForNotification } from "./helpers/notify-sink";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 60_000;
const ENV = { AFTERMATH_TEST_MERGE_QUEUE: "on", AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) };

/** Spec copy (contracts `needs-you.ts`, server `notify/copy.ts`). */
const COPY = {
  rounds: "Automatic rounds used up (3/3)",
  ruleFile: "Changes rule files: needs your go-ahead",
  retryReview: "Retry review",
  letThrough: "Let through & review",
  restore: "Restore to Backlog",
  needsYouTitle: "A card needs you",
  queuePaused: "Merge queue paused",
} as const;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const strip = (e: P13Env) => e.page.getByTestId("needs-you-strip");
/** UI 7: the rows are in the banner's popover (`needs-you-list`), opened by the banner. */
const list = (e: P13Env) => e.page.getByTestId("needs-you-list");
const row = (e: P13Env, cardId: string) => list(e).locator(`[data-testid="needs-you-row"][data-card-id="${cardId}"]`);
const openList = async (e: P13Env): Promise<void> => {
  await expect(strip(e)).toBeVisible({ timeout: UI_MS });
  if ((await strip(e).getAttribute("data-open")) !== "true") await e.page.getByTestId("needs-you-toggle").click();
  await expect(list(e)).toBeVisible({ timeout: UI_MS });
};

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

test("needs-you-strip-lists-stuck-cards-with-their-action-rounds-and-findings", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const rounds = await rpcCard(e.page, e.projectId, "rounds card", { column: "backlog" });
  const rule = await rpcCard(e.page, e.projectId, "rule card", { column: "backlog" });
  const cancelled = await rpcCard(e.page, e.projectId, "cancelled card", { column: "backlog" });
  const idle = await rpcCard(e.page, e.projectId, "idle card", { column: "backlog" });
  await closeP13(tr, e);

  const report = {
    verdict: "changes",
    summary: "One new problem; one from the last round is still open.",
    findings: [
      { severity: "major", file: "src/new.ts", line: 3, text: "new finding" },
      { severity: "blocker", file: "src/old.ts", line: 9, text: "old finding" },
    ],
    previous: [
      { finding: 1, status: "fixed" },
      { finding: 2, status: "not-fixed", note: "still there" },
    ],
  };
  withDb(e, (db) => {
    const set = db.prepare("UPDATE cards SET column_id = ?, attention = ?, last_error = ?, auto_rounds = ? WHERE id = ?");
    set.run("review", "rounds-exhausted", "Automatic rounds used up; waiting for the owner.", 3, rounds.id);
    set.run("review", "rule-file", "The card changes CLAUDE.md.", 0, rule.id);
    set.run("backlog", "cancelled", null, 0, cancelled.id);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot, description_snapshot,
         content_rev, requested_at, started_at, ended_at, review_report)
       VALUES (?, ?, 1, 'review', 'completed', 'in_progress', 'a0', 'rounds card', '', 0, ?, ?, ?, ?)`,
    ).run("run-review-1", rounds.id, now, now, now, JSON.stringify(report));
  });
  e = await relaunchP13(tr, e);

  // The strip: two stuck cards, in board order, each with its reason and action; the idle and the
  // cancelled ones are not there (the count leaves the cancelled one out).
  await expect(strip(e)).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("needs-you-title")).toHaveText("2 cards need you");
  await openList(e);
  await expect(row(e, rounds.id)).toHaveAttribute("data-kind", "rounds-exhausted");
  await expect(row(e, rounds.id).getByTestId("needs-you-reason")).toHaveText(COPY.rounds);
  await expect(row(e, rounds.id).getByTestId("needs-you-action")).toHaveText(COPY.retryReview);
  await expect(row(e, rule.id).getByTestId("needs-you-reason")).toHaveText(COPY.ruleFile);
  await expect(row(e, rule.id).getByTestId("needs-you-action")).toHaveText(COPY.letThrough);
  await expect(row(e, rule.id).getByTestId("needs-you-note")).toHaveText("The card changes CLAUDE.md.");
  await expect(row(e, cancelled.id)).toHaveCount(0);
  await expect(row(e, idle.id)).toHaveCount(0);

  // The card: the attention icon and its rounds.
  await expect(card(e.page, "rounds card").getByTestId("card-attention-icon")).toBeVisible();
  const chip = card(e.page, "rounds card").getByTestId("card-rounds");
  await expect(chip).toHaveText("3/3");
  await expect(chip).toHaveAttribute("data-max", "3");
  await expect(card(e.page, "idle card").getByTestId("card-rounds")).toHaveCount(0);
  await screenshot(e.page, "needs-you-strip-lists-stuck-cards-with-their-action-rounds-and-findings", "strip");

  // A row's title opens the drawer: the findings say which are new and which are still not fixed.
  await row(e, rounds.id).getByTestId("needs-you-open").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", rounds.id, { timeout: UI_MS });
  // UI 5: the drawer opens on its Review tab; findings are grouped by severity, most severe first
  // (the blocker that is still not fixed, then the new major).
  await expect(drawer).toHaveAttribute("data-tab", "review");
  const findings = drawer.getByTestId("drawer-review-finding");
  await expect(findings).toHaveCount(2);
  await expect(findings.nth(0)).toHaveAttribute("data-severity", "blocker");
  await expect(findings.nth(0)).toHaveAttribute("data-round", "not-fixed");
  await expect(findings.nth(1)).toHaveAttribute("data-round", "new");
  await expect(findings.nth(0).getByTestId("drawer-review-finding-round")).toHaveText("still not fixed");
  await expect(findings.nth(1).getByTestId("drawer-review-finding-loc")).toHaveText("src/new.ts:3");
  await expect(findings.nth(1)).toBeVisible();
  await expect(drawer.getByTestId("drawer-review-rounds")).toHaveText("Round 3 of 3");
  // UI v2: the round is said on the verdict's line, under "Changes requested".
  await expect(drawer.getByTestId("drawer-review-verdict").getByTestId("drawer-review-sub")).toContainText("Round 3 of 3");
  await expect(drawer.getByTestId("drawer-review-previous-check")).toHaveCount(2);
  await screenshot(e.page, "needs-you-strip-lists-stuck-cards-with-their-action-rounds-and-findings", "drawer");
  await drawer.getByTestId("drawer-close").click();

  // The cancelled card is archived: out of the Backlog's list, in its closed "Archived (1)" group.
  const backlog = column(e.page, "backlog");
  const archived = backlog.getByTestId("board-archived");
  await expect(archived).toHaveAttribute("data-open", "false");
  await expect(archived.getByTestId("board-archived-title")).toHaveText("Archived (1)");
  await expect(backlog.getByTestId("board-card").filter({ hasText: "cancelled card" })).toHaveCount(0);
  await expect(backlog.getByTestId("board-column-count")).toHaveText("1");
  await archived.getByTestId("board-archived-toggle").click();
  const archivedRow = archived.locator(`[data-testid="board-archived-row"][data-card-id="${cancelled.id}"]`);
  await expect(archivedRow.getByTestId("board-archived-restore")).toHaveText(COPY.restore);
  await screenshot(e.page, "needs-you-strip-lists-stuck-cards-with-their-action-rounds-and-findings", "archived");

  // Restore to Backlog: back in the Backlog list, not started, still not in the strip.
  await archivedRow.getByTestId("board-archived-restore").click();
  await expect(card(e.page, "cancelled card")).toBeVisible({ timeout: UI_MS });
  await expect(backlog.getByTestId("board-archived")).toHaveCount(0, { timeout: UI_MS });
  await expect(e.page.getByTestId("needs-you-title")).toHaveText("2 cards need you");
  const snap = await boardSnapshot(e.page, e.projectId);
  const restored = snap.cards.find((c) => c.id === cancelled.id);
  expect(restored?.column).toBe("backlog");
  expect(restored?.badge ?? null).toBeNull();
  evidence("needs-you-strip", { rows: 2, archived: 1, afterRestore: "backlog", findingRounds: ["new", "not-fixed"] });
});

// 2026-12-07: the owner archives a Backlog card by hand (card menu → Archive); a cancelled or
// archived card never notifies; only "Restore to Backlog" takes it back, and it starts nothing.
test("needs-you-archive-from-the-card-menu-and-restore-without-a-notification", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const stale = await rpcCard(e.page, e.projectId, "stale card", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "kept card", { column: "backlog" });
  const app = e.launched.app;
  const backlog = column(e.page, "backlog");
  await expect(card(e.page, "stale card")).toBeVisible({ timeout: UI_MS });
  // In the background (the notification sink's window state): a card that needed the owner would
  // be told now. An archived one must not be.
  await setWindowState(app, { focused: false, visible: false });
  const from = (await notifyLog(app)).length;

  await card(e.page, "stale card").getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-menu-archive").click();
  await expect(backlog.getByTestId("board-archived-title")).toHaveText("Archived (1)", { timeout: UI_MS });
  await expect(backlog.getByTestId("board-card").filter({ hasText: "stale card" })).toHaveCount(0);
  await expect(backlog.getByTestId("board-column-count")).toHaveText("1");
  await expect(e.page.getByTestId("needs-you-strip")).toHaveCount(0);
  const archivedSnap = await boardSnapshot(e.page, e.projectId);
  expect(archivedSnap.cards.find((c) => c.id === stale.id)?.badge).toBe("cancelled");

  // No "A card needs you" for it (`board_stop_card` with `cancel` writes the same state).
  await e.page.waitForTimeout(2_500);
  expect((await notificationsSince(app, from)).filter((n) => n.title === COPY.needsYouTitle)).toEqual([]);
  await setWindowState(app, { focused: true, visible: true });

  // Restore: back in Backlog, nothing started.
  await backlog.getByTestId("board-archived-toggle").click();
  await backlog.getByTestId("board-archived-restore").click();
  await expect(card(e.page, "stale card")).toBeVisible({ timeout: UI_MS });
  await expect(backlog.getByTestId("board-column-count")).toHaveText("2");
  const snap = await boardSnapshot(e.page, e.projectId);
  const restored = snap.cards.find((c) => c.id === stale.id);
  expect(restored?.column).toBe("backlog");
  expect(restored?.badge ?? null).toBeNull();
  evidence("needs-you-archive", { archivedBadge: "cancelled", restored: "backlog", notifications: 0 });
});

// UI 7: "Needs you" is one slim banner under the toolbar ("1 card needs you · Review"); its rows open
// in a popover, so the banner never pushes the board down, whatever the list's length or the
// board's height (a bottom panel, a compact window). The board's height is set on its root.
test("needs-you-strip-is-one-slim-banner-whose-list-opens-in-a-popover", async () => {
  test.setTimeout(120_000);
  let e = await setupP13(tr);
  const parked = await rpcCard(e.page, e.projectId, "parked card", { column: "backlog" });
  const second = await rpcCard(e.page, e.projectId, "second parked card", { column: "backlog" });
  await closeP13(tr, e);
  withDb(e, (db) => {
    // Backlog cards with a stored stop (a cancelled card would be archived, not listed).
    db.prepare("UPDATE cards SET attention = 'interrupted' WHERE id IN (?, ?)").run(parked.id, second.id);
  });
  e = await relaunchP13(tr, e);
  const toggle = e.page.getByTestId("needs-you-toggle");
  const boardHeight = (px: number | null) =>
    e.page.evaluate((h) => {
      const root = document.querySelector<HTMLElement>(".board-root");
      if (root === null) throw new Error("no board root");
      root.style.flex = h === null ? "" : "none";
      root.style.height = h === null ? "" : `${h}px`;
      return root.getBoundingClientRect().height;
    }, px);
  const columnsTop = () => e.page.getByTestId("board-columns").evaluate((el) => el.getBoundingClientRect().top);

  // Closed: one line with the count and "Review"; no rows on the page.
  await expect(strip(e)).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("needs-you-title")).toHaveText("2 cards need you");
  await expect(toggle).toContainText("Review");
  await expect(strip(e)).toHaveAttribute("data-open", "false");
  await expect(e.page.getByTestId("needs-you-row")).toHaveCount(0);
  const bannerHeight = await toggle.evaluate((el) => el.getBoundingClientRect().height);
  expect(bannerHeight, "the banner is one slim line").toBeLessThanOrEqual(36);
  const top = await columnsTop();

  // Open: the rows are in a popover over the board; the columns do not move.
  await toggle.click();
  await expect(strip(e)).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect(row(e, parked.id)).toHaveCount(1);
  await expect(row(e, second.id)).toHaveCount(1);
  expect(await columnsTop()).toBe(top);
  await screenshot(e.page, "needs-you-strip-is-one-slim-banner-whose-list-opens-in-a-popover", "open");

  // A short board: still one line, still the same list.
  expect(await boardHeight(400)).toBeLessThan(520);
  await e.page.keyboard.press("Escape");
  await expect(strip(e)).toHaveAttribute("data-open", "false", { timeout: UI_MS });
  expect(await toggle.evaluate((el) => el.getBoundingClientRect().height)).toBe(bannerHeight);
  await toggle.click();
  await expect(row(e, parked.id)).toHaveCount(1);
  await e.page.keyboard.press("Escape");
  await boardHeight(null);

  // Nothing needs the owner: no banner at all.
  await closeP13(tr, e);
  withDb(e, (db) => db.prepare("UPDATE cards SET attention = NULL WHERE id IN (?, ?)").run(parked.id, second.id));
  e = await relaunchP13(tr, e);
  await expect(card(e.page, "parked card")).toBeVisible({ timeout: UI_MS });
  await expect(strip(e)).toHaveCount(0);
  evidence("needs-you-banner", { bannerHeight, columnsMoved: false, short: 400 });
});

/** The app closed: the card in Merge, queued by the owner, with a worktree, the project's merge checks, the queue paused. */
function seedQueuedCard(e: P13Env, cardId: string, slug: string, checks: ReadonlyArray<string>): void {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = git(repo, "rev-parse", "HEAD");
  const branch = `aftermath/${slug}`;
  // AFT-584: where the app makes it, outside the repo (beside the data dir).
  const worktree = worktreePathFor(e.dataDir, repo, slug);
  mkdirSync(dirname(worktree), { recursive: true });
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, base);
  mkdirSync(dirname(join(worktree, "src/feature.ts")), { recursive: true });
  writeFileSync(join(worktree, "src/feature.ts"), "export const feature = 1;\n");
  git(worktree, "add", "src/feature.ts");
  git(worktree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `card ${slug}`);
  withDb(e, (db) => {
    db.prepare(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 'active', ?, NULL, 'card')`,
    ).run(`wt-${slug}`, e.projectId, cardId, worktree, branch, `refs/heads/${target}`, base, new Date().toISOString());
    db.prepare(
      `UPDATE cards SET column_id = 'merge', merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?,
         merge_queued_by = 'owner' WHERE id = ?`,
    ).run(Date.now(), cardId);
    const setting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    setting.run(`merge.checks.${e.projectId}`, JSON.stringify(checks));
    setting.run(`merge.paused.${e.projectId}`, "true");
  });
}

const setPaused = async (e: P13Env, paused: boolean): Promise<void> => {
  const exit = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused });
  expect(exit.ok).toBe(true);
};

test("needs-you-a-stuck-card-notifies-once-and-a-paused-queue-notifies", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr, ENV);
  const stuck = await rpcCard(e.page, e.projectId, "notify stuck card", { column: "backlog" });
  await closeP13(tr, e);
  seedQueuedCard(e, stuck.id, "notify-stuck", ["aftermath-needs-you-missing-tool --run"]);
  e = await relaunchP13(tr, e);
  const app = e.launched.app;
  // In the background: what the owner would not see on the board.
  await setWindowState(app, { focused: false, visible: false });
  // The boot's first look is silent: nothing was stuck yet.
  await expect.poll(() => badgeOf(e.page, "notify stuck card"), { timeout: UI_MS, ...POLL }).toBe("");
  const from = (await notifyLog(app)).length;

  // Unpaused, the queue runs the check: a tool it needs is missing → harness-error, the card stuck.
  await setPaused(e, false);
  await expect.poll(() => badgeOf(e.page, "notify stuck card"), { timeout: MERGE_MS, ...POLL }).toBe("harness-error");
  const told = await waitForNotification(app, (n) => n.title === COPY.needsYouTitle, { from });
  expect(told.body).toContain("notify stuck card");
  await openList(e);
  await expect(row(e, stuck.id)).toBeVisible({ timeout: UI_MS });

  // Tried again (the identical failure stops it, a harness card opens): the same state, no second notice.
  await setPaused(e, false);
  await expect
    .poll(async () => {
      const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as { cards: Array<{ id: string; merge?: { state: string } | null }> };
      return snap.cards.find((c) => c.id === stuck.id)?.merge?.state ?? null;
    }, { timeout: MERGE_MS, ...POLL })
    .toBe("failed");
  // The stopped card's one action opens the harness card it names.
  await expect(row(e, stuck.id).getByTestId("needs-you-action")).toHaveText("Open the harness card", { timeout: UI_MS });
  await e.page.waitForTimeout(2_500);
  const needsYou = (await notificationsSince(app, from)).filter((n) => n.title === COPY.needsYouTitle);
  expect(needsYou.map((n) => n.body)).toEqual([told.body]);

  // Pausing the queue while the app is in the background: told once.
  const beforePause = (await notifyLog(app)).length;
  await setPaused(e, true);
  const paused = await waitForNotification(app, (n) => n.title === COPY.queuePaused, { from: beforePause });
  expect(paused.body.length).toBeGreaterThan(0);
  await setPaused(e, true);
  await e.page.waitForTimeout(2_500);
  expect((await notificationsSince(app, beforePause)).filter((n) => n.title === COPY.queuePaused)).toHaveLength(1);
  evidence("needs-you-notify", { needsYou: needsYou.length, queuePaused: 1 });
});
