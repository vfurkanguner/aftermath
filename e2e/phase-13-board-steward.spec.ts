// Board steward (2026-12-11): stuck cards recover without the owner. This spec drives the real
// merge queue for the "red main" case: while main is red, a card waiting to merge holds instead of
// going back to work, and merges once main is green again. The review-without-a-verdict retry, the
// main-conflict resolve run and the test-folder rule are engine decisions with unit tests
// (retry.test.ts, main-conflict.test.ts, test-paths.test.ts, metrics.test.ts, merge-one.test.ts).
//
// How this can fail (written before the code):
// - a merge check that fails on main alone too still sends the card back to In progress (a round
//   spent, the owner asked) instead of holding it in Merge;
// - the hold does not name main's commit, so the queue never knows when main has moved;
// - once main is green (it moved, the check passes) the held card never merges;
// - the hold leaves no activity line, or Metrics counts no `main-red` stall, or counts it as the
//   owner's.
//
// The card's worktree and commit are seeded while the app is closed (no agent run), the card
// queued by the owner, the queue's worker on (`AFTERMATH_TEST_MERGE_QUEUE=on`).
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, column, git, rpcCard, rpcDetailed } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_ENV } from "./helpers/pipeline";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 60_000;
const QUEUE_ON = { AFTERMATH_TEST_MERGE_QUEUE: "on" };

type MergeView = { state: string; reason: string | null };
type Stall = { reason: string; clearedAt: string | null; ownerActed: boolean };

async function mergeOf(page: P13Env["page"], projectId: string, title: string): Promise<MergeView | null> {
  const board = await boardSnapshot(page, projectId);
  const found = board.cards.find((c) => c.title === title) as unknown as { merge: MergeView | null } | undefined;
  return found?.merge ?? null;
}

async function stallsOf(page: P13Env["page"], projectId: string, title: string): Promise<Stall[]> {
  const exit = await rpcDetailed(page, "BoardMetrics", { projectId });
  if (!exit.ok) throw new Error(`BoardMetrics failed: ${exit.tag}`);
  const cards = (exit.value as { cards: { title: string; stalls: Stall[] }[] }).cards;
  return cards.find((c) => c.title === title)?.stalls ?? [];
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

/**
 * The app closed: the card's worktree on `aftermath/<slug>` from the checkout's HEAD with `files`
 * committed, its row, the card in Merge queued by the owner, and the project's merge checks.
 */
function seedQueuedCard(e: P13Env, cardId: string, slug: string, files: Record<string, string>, checks: ReadonlyArray<string>) {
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
  return { base, worktree };
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("board-steward-red-main-holds-the-merge-then-merges-once-main-is-green", async () => {
  test.setTimeout(180_000);
  const title = "steward red main card";
  let e = await setupP13(tr, QUEUE_ON);
  const created = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // The check needs a file main does not have yet: it fails on the merged tree and on main alone.
  const check = "test -f src/green.ts";
  const s = seedQueuedCard(e, created.id, "steward-red-main", { "src/feature.ts": "export const feature = 1;\n" }, [check]);
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);

  // Held in Merge (waiting), its reason naming main's commit; never sent back to work.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("waiting");
  const held = (await mergeOf(e.page, e.projectId, title))!;
  expect(held.reason).toBe(`Main is red at ${s.base.slice(0, 12)} (${check} fails on main too: main's code is red): waiting for main to go green`);
  await expect(column(e.page, "merge").getByText(title)).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "in_progress").getByText(title)).toHaveCount(0);
  await expect(card(e.page, title).getByTestId("card-merge-badge")).toContainText("Main is red", { timeout: UI_MS });
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.base);
  expect(activityOf(e.dataDir, created.id)).toContain(`Merge held: main is red (${check} fails on main too: main's code is red) → waits, no round spent`);
  // Metrics: a main-red stall, still open, not the owner's.
  const open = (await stallsOf(e.page, e.projectId, title)).filter((st) => st.reason === "main-red");
  expect(open).toEqual([expect.objectContaining({ reason: "main-red", clearedAt: null, ownerActed: false })]);
  await screenshot(e.page, "board-steward-red-main-holds-the-merge-then-merges-once-main-is-green", "held");

  // Main goes green: the fix lands on main (main moves, the check passes there).
  writeFileSync(join(repo, "src/green.ts"), "export const green = true;\n");
  git(repo, "add", "src/green.ts");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main is green again");
  const green = git(repo, "rev-parse", "HEAD");
  // A pass that retries waiting cards (what the sync cycle does), without waiting for its timer.
  const unpause = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused: false });
  expect(unpause.ok).toBe(true);

  // The held card merges on top of the green main and lands in Done, with no owner action.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const head = git(repo, "rev-parse", "HEAD");
  expect(git(repo, "rev-list", "--parents", "-n", "1", head).split(" ")[1]).toBe(green);
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  const stalls = (await stallsOf(e.page, e.projectId, title)).filter((st) => st.reason === "main-red");
  expect(stalls).toHaveLength(1);
  expect(stalls[0]!.clearedAt).not.toBeNull();
  expect(stalls[0]!.ownerActed).toBe(false);
  await screenshot(e.page, "board-steward-red-main-holds-the-merge-then-merges-once-main-is-green", "merged");
  evidence("board-steward-red-main-holds-the-merge-then-merges-once-main-is-green", {
    held: held.state,
    heldAt: s.base.slice(0, 12),
    merged: true,
    stall: "main-red cleared, owner acted: no",
  });
});

test("board-steward-check-failing-only-with-the-card-still-sends-it-back", async () => {
  test.setTimeout(150_000);
  const title = "steward card fault card";
  let e = await setupP13(tr, QUEUE_ON);
  const created = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // Fails only with the card's change: main alone passes it, so main is green and the card is at fault.
  seedQueuedCard(e, created.id, "steward-card-fault", { "src/broken.ts": "export const broken = 1;\n" }, ["test ! -f src/broken.ts"]);
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("failed");
  await expect(column(e.page, "in_progress").getByText(title)).toBeVisible({ timeout: UI_MS });
  expect(activityOf(e.dataDir, created.id).some((line) => line.startsWith("Merge held"))).toBe(false);
  expect((await stallsOf(e.page, e.projectId, title)).some((st) => st.reason === "main-red")).toBe(false);
  await screenshot(e.page, "board-steward-check-failing-only-with-the-card-still-sends-it-back", "sent-back");
  evidence("board-steward-check-failing-only-with-the-card-still-sends-it-back", { sentBack: true, held: false });
});

/** The card's attention and automatic rounds, straight from the database (read-only). */
function attentionOf(dataDir: string, cardId: string): { attention: string | null; autoRounds: number } {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT attention, auto_rounds FROM cards WHERE id = ?").get(cardId) as { attention: string | null; auto_rounds: number };
    return { attention: row.attention, autoRounds: row.auto_rounds };
  } finally {
    db.close();
  }
}

/** Card activity lines written while the app is closed (oldest first, a second apart, in the past). */
function seedActivity(dataDir: string, cardId: string, lines: ReadonlyArray<string>): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const start = Date.now() - 60 * 60 * 1000;
    lines.forEach((text, i) =>
      db
        .prepare("INSERT INTO card_activity (id, card_id, at, text) VALUES (?, ?, ?, ?)")
        .run(`seed-${cardId}-${i}`, cardId, new Date(start + i * 1000).toISOString(), text),
    );
  } finally {
    db.close();
  }
}

// Follow-up 2026-12-14 (review finding ff8ae03b2): the merge queue's resolve runs for a conflict
// count per main commit. A card whose two earlier resolve runs (on an older main) worked, and that
// conflicts again on a newer main, still gets its resolve run (no round), never the owner.
//
// How this can fail: the tries count every resolve line since the owner acted (one fixed line), so
// this third conflict goes to the owner with a `failed` attention and no fix run.
test("board-steward-merge-conflict-on-a-newer-main-still-gets-its-resolve-run", async () => {
  test.setTimeout(180_000);
  const title = "pipe-approve steward merge conflict again";
  let e = await setupP13(tr, { ...QUEUE_ON, ...PIPELINE_ENV });
  const created = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, created.id, "steward-conflict-again", { "src/app.ts": "export const a = 2; // the card\n" }, []);
  // Two resolve runs on the older main (the card's base) that worked: the card came back to Merge.
  const olderLine = `Merge conflict on main ${s.base.slice(0, 7)} → automatic run to resolve it, no round spent`;
  seedActivity(e.dataDir, created.id, [olderLine, olderLine]);
  // Main moves on with a different change to the same line: merging the card conflicts again.
  const repo = realpathSync(e.repo);
  writeFileSync(join(repo, "src/app.ts"), "export const a = 3; // main\n");
  git(repo, "add", "src/app.ts");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main moves on");
  const newer = git(repo, "rev-parse", "HEAD");
  e = await relaunchP13(tr, e);

  // Sent back with the steward's resolve run for the newer main commit, no round spent.
  const newerLine = `Merge conflict on main ${newer.slice(0, 7)} → automatic run to resolve it, no round spent`;
  await expect.poll(() => activityOf(e.dataDir, created.id).includes(newerLine), { timeout: MERGE_MS, ...POLL }).toBe(true);
  const after = attentionOf(e.dataDir, created.id);
  expect(after.attention).not.toBe("failed");
  expect(after.autoRounds).toBe(0);
  expect(activityOf(e.dataDir, created.id).filter((line) => line === newerLine)).toHaveLength(1);
  expect(activityOf(e.dataDir, created.id)).not.toContain("Merge conflict → back to In progress");
  await expect(column(e.page, "merge").getByText(title)).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "board-steward-merge-conflict-on-a-newer-main-still-gets-its-resolve-run", "resolve-run");
  evidence("board-steward-merge-conflict-on-a-newer-main-still-gets-its-resolve-run", {
    olderResolveRuns: 2,
    newerMain: newer.slice(0, 7),
    resolveRun: true,
    autoRounds: after.autoRounds,
  });
});
