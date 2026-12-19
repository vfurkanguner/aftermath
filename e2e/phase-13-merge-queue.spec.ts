// C3 merge queue, Task 1 (2026-12-07: the Merge column): a card moved to Done goes to Merge and
// joins its project's merge queue (`merge_state = queued`, in `merge_queued_at` order); leaving
// Merge takes it out; `merge.auto.<projectId>` off passes Merge through (Done as before, unqueued).
// Done means "on main": only the queue moves a card there, once its merge landed. (Merging itself
// is Task 2, revert Task 3, the board's badges, buttons and settings Task 4, at the end.)
//
// How this can fail (written before the code):
// - a card moved to Done lands in Done (not on main), is not queued, or is queued with the wrong
//   `queuedBy` (the owner's own move must read `owner`: it later skips only the approval check);
// - queue positions do not follow the order cards entered Merge;
// - a card moved out of Merge keeps a stale merge state, or the rest of the queue keeps its gap;
// - a card coming back into Merge is not queued afresh (behind the others);
// - `merge.auto` off still queues (or leaves the card stuck in Merge), or the board loses the merge
//   field across a restart.
//
// Each test runs the app on a fresh scratch home and data dir; the cards never ran (no worktree),
// so the owner's moves into Merge pass the gates and the commit-before-Done at once. The queue's
// worker runs paused in Task 1 (a card with no worktree has nothing to merge and would go straight
// on to Done). The agent's and the pipeline's routes into Done (`queuedBy: pipeline`) are covered in
// phase-13-agent-tools (`agent-move-to-done`) and phase-13-merge-column.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeBoardSettings, commitField, openBoardSettings } from "./helpers/board-settings";
import { boardSnapshot, card, cardDetail, column, dragCard, drawerTab, git, makeBoardRepo, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { pipelineDetail } from "./helpers/pipeline";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, sleep, UI_MS, waitColumn } from "./helpers/phase13";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

type MergeView = { state: string; reason: string | null; queuedBy: string | null; mergedSha: string | null; position: number | null };

/** Each card's `BoardCard.merge` by title, from a `WatchBoard` snapshot. */
async function mergeOf(page: Parameters<typeof boardSnapshot>[0], projectId: string): Promise<Map<string, MergeView | null>> {
  const board = await boardSnapshot(page, projectId);
  return new Map(board.cards.map((c) => [c.title, (c as unknown as { merge: MergeView | null }).merge]));
}

/** A compact read of one card's merge state for the evidence: `state:queuedBy:position`, or null. */
const brief = (m: MergeView | null | undefined): string | null =>
  m === null || m === undefined ? null : `${m.state}:${m.queuedBy}:${m.position}`;

/** Writes `merge.auto.<projectId>` straight into the database (no setting UI until Task 4); the app must be closed. */
function setMergeAuto(dataDir: string, projectId: string, on: boolean): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(`merge.auto.${projectId}`, on ? "true" : "false");
  } finally {
    db.close();
  }
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("merge-queue-owner-moves-into-done-queue-in-order", async () => {
  test.setTimeout(120_000);
  // The worker on, paused: cards with nothing to merge stay queued in Merge.
  let e = await setupP13(tr, QUEUE_ON);
  await closeP13(tr, e);
  writeSetting(e.dataDir, `merge.paused.${e.projectId}`, "true");
  e = await relaunchP13(tr, e);
  const first = await rpcCard(e.page, e.projectId, "merge first card");
  const second = await rpcCard(e.page, e.projectId, "merge second card");
  await rpcCard(e.page, e.projectId, "merge todo card");

  // Nothing is queued before a card reaches Merge.
  const before = await mergeOf(e.page, e.projectId);
  expect([...before.values()]).toEqual([null, null, null]);

  // The owner moves two cards to Done, one after the other: both land in Merge (not on main yet),
  // queued by the owner, in that order.
  await rpcMove(e.page, first.id, "done", 0);
  // Apart in time (the queue's order is `merge_queued_at`, in ms).
  await sleep(50);
  await rpcMove(e.page, second.id, "done", 0);
  await waitColumn(e.page, "merge first card", "merge");
  await waitColumn(e.page, "merge second card", "merge");
  await expect(column(e.page, "merge").getByText("merge first card")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "merge").getByText("merge second card")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "done").getByText("merge first card")).toHaveCount(0);
  const queued = await mergeOf(e.page, e.projectId);
  expect(queued.get("merge first card")).toEqual({ state: "queued", reason: null, queuedBy: "owner", mergedSha: null, position: 1 });
  expect(queued.get("merge second card")).toEqual({ state: "queued", reason: null, queuedBy: "owner", mergedSha: null, position: 2 });
  expect(queued.get("merge todo card")).toBeNull();
  // A reorder within Merge keeps both places (the queue follows the time they entered, not the rank).
  await rpcMove(e.page, first.id, "merge", 1);
  const reordered = await mergeOf(e.page, e.projectId);
  expect([brief(reordered.get("merge first card")), brief(reordered.get("merge second card"))]).toEqual([
    "queued:owner:1",
    "queued:owner:2",
  ]);
  await screenshot(e.page, "merge-queue-owner-moves-into-done-queue-in-order", "queued");

  // The first leaves Merge: out of the queue (no stale state), and the second moves up.
  await rpcMove(e.page, first.id, "todo", 0);
  await waitColumn(e.page, "merge first card", "todo");
  await expect
    .poll(async () => brief((await mergeOf(e.page, e.projectId)).get("merge first card")), { timeout: UI_MS, ...POLL })
    .toBeNull();
  const left = await mergeOf(e.page, e.projectId);
  expect(brief(left.get("merge second card"))).toBe("queued:owner:1");

  // Back toward Done: into Merge, queued afresh, behind the card already waiting.
  await rpcMove(e.page, first.id, "done", 0);
  await waitColumn(e.page, "merge first card", "merge");
  const back = await mergeOf(e.page, e.projectId);
  expect([brief(back.get("merge second card")), brief(back.get("merge first card"))]).toEqual([
    "queued:owner:1",
    "queued:owner:2",
  ]);
  await screenshot(e.page, "merge-queue-owner-moves-into-done-queue-in-order", "requeued");
  evidence("merge-queue-owner-moves-into-done-queue-in-order", {
    queued: { first: brief(queued.get("merge first card")), second: brief(queued.get("merge second card")) },
    afterLeaving: { first: null, second: brief(left.get("merge second card")) },
    afterReturning: { second: brief(back.get("merge second card")), first: brief(back.get("merge first card")) },
  });
});

test("merge-queue-auto-off-leaves-done-cards-unqueued", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  await closeP13(tr, e);
  writeSetting(e.dataDir, `merge.paused.${e.projectId}`, "true");
  e = await relaunchP13(tr, e);
  const kept = await rpcCard(e.page, e.projectId, "merge kept card");
  await rpcMove(e.page, kept.id, "done", 0);
  await waitColumn(e.page, "merge kept card", "merge");
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge kept card"))).toBe("queued:owner:1");

  // `merge.auto` off (written while the app is closed). The queued card keeps its place across the
  // restart; Merge is passed through now: a card moved to Done (or to Merge) lands in Done, unqueued.
  await closeP13(tr, e);
  setMergeAuto(e.dataDir, e.projectId, false);
  e = await relaunchP13(tr, e);
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge kept card"))).toBe("queued:owner:1");
  await expect(e.page.getByTestId("board-merge-passed-through")).toBeVisible({ timeout: UI_MS });
  const manual = await rpcCard(e.page, e.projectId, "merge manual card");
  await rpcMove(e.page, manual.id, "done", 0);
  await waitColumn(e.page, "merge manual card", "done");
  await expect(column(e.page, "done").getByText("merge manual card")).toBeVisible({ timeout: UI_MS });
  const through = await rpcCard(e.page, e.projectId, "merge through card");
  await rpcMove(e.page, through.id, "merge", 0);
  await waitColumn(e.page, "merge through card", "done");
  const off = await mergeOf(e.page, e.projectId);
  expect(off.get("merge manual card")).toBeNull();
  expect(off.get("merge through card")).toBeNull();
  expect(brief(off.get("merge kept card"))).toBe("queued:owner:1");
  await screenshot(e.page, "merge-queue-auto-off-leaves-done-cards-unqueued", "auto-off");
  evidence("merge-queue-auto-off-leaves-done-cards-unqueued", {
    kept: brief(off.get("merge kept card")),
    enteredWithAutoOff: null,
  });
});

// ---------------------------------------------------------------------------------------------
// Task 2: the worker merges (`mergeOne`). The queue's worker is on here (`AFTERMATH_TEST_MERGE_QUEUE=on`;
// every other e2e launch keeps it off, `AFTERMATH_TEST_PIPELINE_DEFAULT=off`). The card's worktree and its
// commit are seeded while the app is closed (no agent run needed), the card queued by the owner
// (no approval check) with `merge.checks` = [] (no install/typecheck in the fixture). The relaunch
// runs the boot pass.
//
// How this can fail (written before the code):
// - the queue never picks the card up at boot, or merges the branch name instead of the pinned head;
// - the branch is moved some other way than a fast-forward to the merge commit (parents M, H), or
//   the move is not logged as `merge:<cardId>`;
// - the card's worktree and branch stay after the merge;
// - a conflict moves the branch, or does not send the card back with the markers and base_sha = M;
// - a checkout on another branch is merged into anyway.
// ---------------------------------------------------------------------------------------------

const QUEUE_ON = { AFTERMATH_TEST_MERGE_QUEUE: "on" };

type Seeded = { cardId: string; worktree: string; branch: string; base: string; head: string; target: string };

/**
 * The app closed: a card worktree at `<repo>/.aftermath/worktrees/<slug>` on `aftermath/<slug>`
 * from the checkout's HEAD with `files` committed, its row, the card in Merge queued by the owner,
 * and `merge.checks.<projectId>` = `checks` ([] by default).
 */
function seedQueuedCard(
  e: P13Env,
  cardId: string,
  slug: string,
  files: Record<string, string>,
  checks: ReadonlyArray<string> = [],
  /**
   * 2026-12-07: `review` leaves the card in Code Review, not queued (the owner moves it on).
   * AFT-605: `in_progress` or `test` leaves it there (a card hand-merged before review or test).
   */
  at: "merge" | "review" | "in_progress" | "test" = "merge",
): Seeded {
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
  const head = git(worktree, "rev-parse", "HEAD");
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 'active', ?, NULL, 'card')`,
    ).run(`wt-${slug}`, e.projectId, cardId, worktree, branch, `refs/heads/${target}`, base, new Date().toISOString());
    if (at === "merge") {
      db.prepare(
        `UPDATE cards SET column_id = 'merge', merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?,
           merge_queued_by = 'owner' WHERE id = ?`,
      ).run(Date.now(), cardId);
    } else {
      db.prepare("UPDATE cards SET column_id = ? WHERE id = ?").run(at, cardId);
    }
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(`merge.checks.${e.projectId}`, JSON.stringify(checks));
  } finally {
    db.close();
  }
  return { cardId, worktree, branch, base, head, target };
}

/** The project's logged ref moves, oldest first. */
function refMoves(dataDir: string, projectId: string): Array<{ ref: string; old_sha: string; new_sha: string; reason: string }> {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT ref, old_sha, new_sha, reason FROM git_ref_moves WHERE project_id = ? ORDER BY id")
      .all(projectId) as Array<{ ref: string; old_sha: string; new_sha: string; reason: string }>;
  } finally {
    db.close();
  }
}

function worktreeBaseSha(dataDir: string, cardId: string): string | null {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT base_sha FROM worktrees WHERE card_id = ?").get(cardId) as { base_sha: string } | undefined;
    return row?.base_sha ?? null;
  } finally {
    db.close();
  }
}

const MERGE_MS = 30_000;

test("merge-queue-merges-a-queued-card-fast-forward-and-cleans-up", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge clean card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, card.id, "merge-clean", { "src/feature.ts": "export const feature = 1;\n" });
  e = await relaunchP13(tr, e);

  // The boot pass merges it: merged, with the merge commit that is now the checkout's HEAD.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("merge clean card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const merged = (await mergeOf(e.page, e.projectId)).get("merge clean card")!;
  const repo = realpathSync(e.repo);
  const head = git(repo, "rev-parse", "HEAD");
  expect(merged.mergedSha).toBe(head);
  // A real merge of the pinned head into the target (parents M then H), reached by a fast-forward:
  // the branch is still checked out, the card's file is in the checkout, nothing left changed.
  expect(git(repo, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([s.base, s.head]);
  expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe(s.target);
  expect(readFileSync(join(repo, "src/feature.ts"), "utf8")).toBe("export const feature = 1;\n");
  expect(git(repo, "status", "--porcelain")).toBe("");
  // Logged before the move as the card's merge (never offered as "Undo last sync").
  expect(refMoves(e.dataDir, e.projectId)).toEqual([
    { ref: `refs/heads/${s.target}`, old_sha: s.base, new_sha: head, reason: `merge:${s.cardId}` },
  ]);
  // On main, so the queue moved the card from Merge into Done; its worktree and branch are gone.
  await expect(column(e.page, "done").getByText("merge clean card")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "merge").getByText("merge clean card")).toHaveCount(0);
  await expect.poll(() => existsSync(s.worktree), { timeout: MERGE_MS, ...POLL }).toBe(false);
  await expect
    .poll(() => git(repo, "branch", "--list", s.branch), { timeout: MERGE_MS, ...POLL })
    .toBe("");
  await screenshot(e.page, "merge-queue-merges-a-queued-card-fast-forward-and-cleans-up", "merged");
  evidence("merge-queue-merges-a-queued-card-fast-forward-and-cleans-up", {
    state: merged.state,
    parents: "base,card-head",
    logged: `merge:${s.cardId}`,
    worktreeRemoved: true,
  });
});

// AFT-562: `affected-e2e-tests` configured on a project without scripts/board-e2e.mjs (any project
// but Aftermath) was an always-failing check, so no card of that project could merge. It is now
// skipped with a note on the card, and the merge lands.
// How this can fail: the check still runs (`exit 2`) and the card goes back to work, or it is
// dropped silently (no note in the card's activity).
test("merge-queue-missing-board-e2e-skips-the-affected-e2e-check-and-merges", async () => {
  test.setTimeout(150_000);
  const title = "merge skip e2e card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // The fixture repo has no scripts/board-e2e.mjs.
  expect(existsSync(join(e.repo, "scripts", "board-e2e.mjs"))).toBe(false);
  seedQueuedCard(e, c.id, "merge-skip-e2e", { "src/feature.ts": "export const feature = 2;\n" }, ["affected-e2e-tests"]);
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  expect(readFileSync(join(realpathSync(e.repo), "src/feature.ts"), "utf8")).toBe("export const feature = 2;\n");

  // What the owner sees: the card in Done, never sent back, its activity saying why the check was skipped.
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merge check skipped: / })).toHaveText(
    ["Merge check skipped: affected-e2e-tests (this project has no scripts/board-e2e.mjs)"],
    { timeout: UI_MS },
  );
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merged$/ })).toHaveCount(1);
  await screenshot(e.page, "merge-queue-missing-board-e2e-skips-the-affected-e2e-check-and-merges", "activity");
  evidence("merge-queue-missing-board-e2e-skips-the-affected-e2e-check-and-merges", {
    state: "merged",
    note: "Merge check skipped: affected-e2e-tests (this project has no scripts/board-e2e.mjs)",
  });
});

// Harness 2026-12-15 (review): a "Flaky: <spec › test>" fix card's proof (its newest test run
// repeated its test N times, every one passing first time) counts toward the quarantine release
// only once the card merges: the merge queue reads the card's stored report and the project's
// settings, and leaves the test one clean main run short of release.
//
// How this can fail: the merged callback never reads the report (or reads an older one), its
// `repeated` counts are lost on the way, the project's release setting is ignored, or a failure in
// that step is swallowed and nothing is counted.
const FLAKY_NAME = "flaky.spec.ts › the drag lands";

/** The app closed: a quarantine row for `name` (no clean runs yet) and the card's `flaky-fix:` key. */
function seedFlakyFix(dataDir: string, projectId: string, cardId: string, name: string): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO test_quarantine (project_id, name, reason, source, run_ids, since, clean_on_main) VALUES (?, ?, ?, ?, ?, ?, 0)")
      .run(projectId, name, "failed on main, passed when re-run", "main", JSON.stringify(["n1"]), new Date(Date.now() - 60_000).toISOString());
    db.prepare("UPDATE cards SET follow_up_keys = ? WHERE id = ?").run(JSON.stringify([`flaky-fix:${name}`]), cardId);
  } finally {
    db.close();
  }
}

/** The app closed: a finished test run of the card with `report` stored, as the Test stage leaves it. */
function seedTestRun(dataDir: string, cardId: string, runId: string, seq: number, report: unknown): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot, description_snapshot, content_rev,
         requested_at, started_at, ended_at, test_report)
       VALUES (?, ?, ?, 'test', 'completed', 'test', NULL, 't', '', 0, ?, ?, ?, ?)`,
    ).run(runId, cardId, seq, now, now, now, JSON.stringify(report));
  } finally {
    db.close();
  }
}

function cleanOnMain(dataDir: string, name: string): number | null {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT clean_on_main FROM test_quarantine WHERE name = ?").get(name) as { clean_on_main: number } | undefined;
    return row?.clean_on_main ?? null;
  } finally {
    db.close();
  }
}

test("merge-queue-merged-flaky-fix-card-counts-its-proof", async () => {
  test.setTimeout(150_000);
  const title = "Flaky: flaky.spec.ts › the drag lands";
  let e = await setupP13(tr, QUEUE_ON);
  const fix = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  seedQueuedCard(e, fix.id, "merge-flaky-fix", { "src/drag.ts": "export const settle = true;\n" });
  seedFlakyFix(e.dataDir, e.projectId, fix.id, FLAKY_NAME);
  // The project's settings, not the defaults (20 repeats, release after 5): 10 repeats, release after 3.
  writeSetting(e.dataDir, `board.flakyRepeat.${e.projectId}`, "10");
  writeSetting(e.dataDir, `board.quarantineReleaseAfter.${e.projectId}`, "3");
  // An older run whose repeat failed, then the newest: its test ran 10 times, every one passing.
  seedTestRun(e.dataDir, fix.id, "run-flaky-old", 1, { passed: 9, failed: 1, durationMs: 1, failures: [{ name: FLAKY_NAME, message: "timeout" }], repeated: [{ name: FLAKY_NAME, runs: 10, passed: 9 }] });
  seedTestRun(e.dataDir, fix.id, "run-flaky-new", 2, { passed: 11, failed: 0, durationMs: 1, failures: [], repeated: [{ name: FLAKY_NAME, runs: 10, passed: 10 }] });
  expect(cleanOnMain(e.dataDir, FLAKY_NAME)).toBe(0);
  e = await relaunchP13(tr, e);

  // The boot pass merges it, and the merge counts the proof: one clean run on main short of 3.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  await expect.poll(() => cleanOnMain(e.dataDir, FLAKY_NAME), { timeout: MERGE_MS, ...POLL }).toBe(2);
  // Still quarantined until that clean run on main.
  expect(cleanOnMain(e.dataDir, FLAKY_NAME)).not.toBeNull();

  // What the owner sees: the card in Done, its activity saying the fix was merged with its proof.
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Flaky test fix merged: / })).toHaveText(
    [`Flaky test fix merged: ${FLAKY_NAME} passed 10 times in a row here; it leaves quarantine after its next clean run on main`],
    { timeout: UI_MS },
  );
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merged$/ })).toHaveCount(1);
  await screenshot(e.page, "merge-queue-merged-flaky-fix-card-counts-its-proof", "activity");
  evidence("merge-queue-merged-flaky-fix-card-counts-its-proof", { state: "merged", cleanOnMain: 2, releaseAfter: 3, repeats: 10 });
});

test("merge-queue-conflict-sends-the-card-back-with-markers", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge conflict card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, card.id, "merge-conflict", { "src/app.ts": "export const a = 2; // the card\n" });
  // The target moves on with a different change to the same line.
  const repo = realpathSync(e.repo);
  writeFileSync(join(repo, "src/app.ts"), "export const a = 3; // main\n");
  git(repo, "add", "src/app.ts");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main moves on");
  const target = git(repo, "rev-parse", "HEAD");
  e = await relaunchP13(tr, e);

  // Back to work: In progress, the conflict note on the card, nothing merged into the target.
  await waitColumn(e.page, "merge conflict card", "in_progress", MERGE_MS);
  await expect(column(e.page, "in_progress").getByText("merge conflict card")).toBeVisible({ timeout: UI_MS });
  const back = (await mergeOf(e.page, e.projectId)).get("merge conflict card")!;
  expect(back.state).toBe("conflict");
  expect(back.reason).toBe(`Conflict with ${s.target} in: src/app.ts. Resolve the markers and commit the merge.`);
  expect(git(repo, "rev-parse", "HEAD")).toBe(target);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  // The card's worktree holds the target merged in, markers left; its base is the target now.
  const text = readFileSync(join(s.worktree, "src/app.ts"), "utf8");
  expect(text).toContain("<<<<<<<");
  expect(text).toContain(">>>>>>>");
  expect(git(s.worktree, "rev-parse", "MERGE_HEAD")).toBe(target);
  expect(git(s.worktree, "rev-parse", "HEAD")).toBe(s.head);
  expect(worktreeBaseSha(e.dataDir, s.cardId)).toBe(target);
  await screenshot(e.page, "merge-queue-conflict-sends-the-card-back-with-markers", "sent-back");
  evidence("merge-queue-conflict-sends-the-card-back-with-markers", {
    column: "in_progress",
    state: back.state,
    baseShaIsTarget: true,
    targetMoved: false,
  });
});

test("merge-queue-waits-while-the-checkout-is-on-another-branch", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge waiting card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, card.id, "merge-waiting", { "src/feature.ts": "export const feature = 1;\n" });
  const repo = realpathSync(e.repo);
  git(repo, "checkout", "-q", "-b", "elsewhere");
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("merge waiting card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("waiting");
  const waiting = (await mergeOf(e.page, e.projectId)).get("merge waiting card")!;
  expect(waiting.reason).toBe(`the checkout is on elsewhere, not ${s.target}`);
  // Nothing moved: neither the target nor the branch the checkout is on; the card stays in Merge.
  expect(git(repo, "rev-parse", s.target)).toBe(s.base);
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.base);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  expect(existsSync(s.worktree)).toBe(true);
  await expect(column(e.page, "merge").getByText("merge waiting card")).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "merge-queue-waits-while-the-checkout-is-on-another-branch", "waiting");
  evidence("merge-queue-waits-while-the-checkout-is-on-another-branch", { state: waiting.state, reason: waiting.reason });
});

// ---------------------------------------------------------------------------------------------
// Task 3: Revert in one click (`RevertCardMerge`, owner only) and the fix card. A card is merged
// by the boot pass as above, a later commit lands on the target, then the owner reverts.
//
// How this can fail (written before the e2e):
// - the revert moves the branch some other way than a fast-forward onto one revert commit on top
//   of the later commit, or is not logged as `revert:<cardId>`;
// - the card does not read `reverted`, or no "Fix: <title>" card opens in Todo with the reason;
// - a revert that does not apply cleanly moves the branch, or leaves the card without
//   "Revert needs a card" and a fix card to revert by hand;
// - the Merge/Revert/Pause RPCs act where they must refuse (`MergeRefused` with the reason).
// ---------------------------------------------------------------------------------------------

type RevertOutcome = { outcome: string; revertSha: string | null; fixCardId: string | null };

/** Commits `content` to `name` on the checkout's branch (the app running: as the owner would). */
function commitOnTarget(repo: string, name: string, content: string, message: string): string {
  mkdirSync(dirname(join(repo, name)), { recursive: true });
  writeFileSync(join(repo, name), content);
  git(repo, "add", name);
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** The card seeded, queued and merged by the boot pass; the merge commit. */
async function mergedCard(
  title: string,
  slug: string,
): Promise<{ e: P13Env; s: Seeded; merged: string; repo: string; key: string }> {
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  // The card's key (PTU-1): the merge commit's subject carries it (migration 0081).
  const key = (card as typeof card & { key?: string }).key ?? "";
  expect(key).not.toBe("");
  await closeP13(tr, e);
  const s = seedQueuedCard(e, card.id, slug, { "src/feature.ts": "export const feature = 1;\n" });
  e = await relaunchP13(tr, e);
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const merged = (await mergeOf(e.page, e.projectId)).get(title)!.mergedSha!;
  return { e, s, merged, repo: realpathSync(e.repo), key };
}

test("merge-queue-revert-lands-a-revert-commit-and-opens-a-fix-card", async () => {
  test.setTimeout(180_000);
  const title = "merge revert card";
  const { e, s, merged, repo, key } = await mergedCard(title, "merge-revert");
  expect(git(repo, "rev-parse", "HEAD")).toBe(merged);
  // A later commit elsewhere on the target: the revert goes on top of it.
  const later = commitOnTarget(repo, "src/later.ts", "export const later = 1;\n", "later work");

  const exit = await rpcDetailed(e.page, "RevertCardMerge", { cardId: s.cardId, reason: "broke the build" });
  expect(exit.ok ? null : `${exit.tag}: ${String(exit.error?.reason)}`).toBeNull();
  const result = (exit.ok ? exit.value : null) as RevertOutcome;
  expect(result.outcome).toBe("reverted");
  expect(result.fixCardId).not.toBeNull();

  // One revert commit on top of the later one, reached by a fast-forward of the checked-out branch.
  const head = git(repo, "rev-parse", "HEAD");
  expect(result.revertSha).toBe(head);
  expect(git(repo, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([later]);
  expect(git(repo, "log", "-1", "--format=%s")).toBe(`Revert "Merge ${s.branch}: ${key} ${title}"`);
  expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe(s.target);
  expect(existsSync(join(repo, "src/feature.ts"))).toBe(false);
  expect(readFileSync(join(repo, "src/later.ts"), "utf8")).toBe("export const later = 1;\n");
  expect(git(repo, "status", "--porcelain")).toBe("");
  // Logged before the move, after the card's merge.
  expect(refMoves(e.dataDir, e.projectId).at(-1)).toEqual({
    ref: `refs/heads/${s.target}`,
    old_sha: later,
    new_sha: head,
    reason: `revert:${s.cardId}`,
  });

  // The card reads reverted and is no longer in Done (2026-12-07: Backlog, its fix card carrying the
  // work); the fix card is in Todo with the reason and the merge sha.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: UI_MS, ...POLL })
    .toBe("reverted");
  await expect(column(e.page, "backlog").getByText(title, { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "done").getByText(title, { exact: true })).toHaveCount(0);
  await expect(column(e.page, "todo").getByText(`Fix: ${title}`, { exact: true })).toBeVisible({ timeout: UI_MS });
  const fix = await cardDetail(e.page, result.fixCardId!);
  expect(fix.card.title).toBe(`Fix: ${title}`);
  expect(fix.card.column).toBe("todo");
  expect(fix.description).toContain("Reason: broke the build");
  expect(fix.description).toContain(merged);

  // A second Revert of the same card is refused: it is no longer merged.
  const again = await rpcDetailed(e.page, "RevertCardMerge", { cardId: s.cardId });
  expect(again.ok ? null : again.tag).toBe("MergeRefused");
  expect(again.ok ? null : again.error?.reason).toBe("the card is not merged");
  expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  await screenshot(e.page, "merge-queue-revert-lands-a-revert-commit-and-opens-a-fix-card", "reverted");
  evidence("merge-queue-revert-lands-a-revert-commit-and-opens-a-fix-card", {
    outcome: result.outcome,
    parent: "later-commit",
    logged: `revert:${s.cardId}`,
    fixCard: `Fix: ${title}`,
  });
});

test("merge-queue-conflicting-revert-moves-nothing-and-opens-a-fix-card", async () => {
  test.setTimeout(180_000);
  const title = "merge stuck revert card";
  const { e, s, merged, repo } = await mergedCard(title, "merge-stuck-revert");
  // A later commit rewrites the card's line: the revert no longer applies.
  const later = commitOnTarget(repo, "src/feature.ts", "export const feature = 2; // later\n", "rewrite feature");
  const movesBefore = refMoves(e.dataDir, e.projectId);

  const exit = await rpcDetailed(e.page, "RevertCardMerge", { cardId: s.cardId, reason: "wrong approach" });
  expect(exit.ok ? null : `${exit.tag}: ${String(exit.error?.reason)}`).toBeNull();
  const result = (exit.ok ? exit.value : null) as RevertOutcome;
  expect(result.outcome).toBe("needs-card");
  expect(result.revertSha).toBeNull();
  expect(result.fixCardId).not.toBeNull();

  // Nothing moved or changed in the checkout; nothing logged.
  expect(git(repo, "rev-parse", "HEAD")).toBe(later);
  expect(readFileSync(join(repo, "src/feature.ts"), "utf8")).toBe("export const feature = 2; // later\n");
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(refMoves(e.dataDir, e.projectId)).toEqual(movesBefore);

  // The card stays merged, reading "Revert needs a card"; the fix card says to revert by hand.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.reason ?? null, { timeout: UI_MS, ...POLL })
    .toBe("Revert needs a card");
  expect((await mergeOf(e.page, e.projectId)).get(title)?.state).toBe("merged");
  await expect(column(e.page, "todo").getByText(`Fix: ${title}`, { exact: true })).toBeVisible({ timeout: UI_MS });
  const fix = await cardDetail(e.page, result.fixCardId!);
  expect(fix.card.column).toBe("todo");
  expect(fix.description).toContain(`git revert -m 1 ${merged}`);
  expect(fix.description).toContain("Reason: wrong approach");
  await screenshot(e.page, "merge-queue-conflicting-revert-moves-nothing-and-opens-a-fix-card", "needs-card");
  evidence("merge-queue-conflicting-revert-moves-nothing-and-opens-a-fix-card", {
    outcome: result.outcome,
    targetMoved: false,
    reason: "Revert needs a card",
    fixCard: `Fix: ${title}`,
  });
});

test("merge-queue-merge-revert-and-pause-rpcs-refuse-with-a-reason", async () => {
  test.setTimeout(90_000);
  // The queue's worker is off here (the default e2e launch): Merge is passed through.
  const e = await setupP13(tr);
  const todo = await rpcCard(e.page, e.projectId, "merge rpc todo card");
  const done = await rpcCard(e.page, e.projectId, "merge rpc done card");
  await rpcMove(e.page, done.id, "done", 0);
  await waitColumn(e.page, "merge rpc done card", "done");
  expect((await mergeOf(e.page, e.projectId)).get("merge rpc done card")).toBeNull();

  // Merge: only a card in Merge (or one that passed it into Done) not already queued, merged or
  // reverted. The Done card goes back into Merge, queued.
  const notDone = await rpcDetailed(e.page, "MergeCard", { cardId: todo.id });
  expect(notDone.ok ? null : [notDone.tag, notDone.error?.reason]).toEqual(["MergeRefused", "the card is not in Merge or Done"]);
  const first = await rpcDetailed(e.page, "MergeCard", { cardId: done.id });
  expect(first.ok ? null : first.tag).toBeNull();
  await waitColumn(e.page, "merge rpc done card", "merge");
  const queued = await rpcDetailed(e.page, "MergeCard", { cardId: done.id });
  expect(queued.ok ? null : [queued.tag, queued.error?.reason]).toEqual(["MergeRefused", "the card is already in the merge queue"]);
  const missing = await rpcDetailed(e.page, "MergeCard", { cardId: "no-such-card" });
  expect(missing.ok ? null : missing.tag).toBe("CardNotFound");

  // Revert: with the queue off nothing can revert.
  const revert = await rpcDetailed(e.page, "RevertCardMerge", { cardId: done.id, reason: "x" });
  expect(revert.ok ? null : [revert.tag, revert.error?.reason]).toEqual(["MergeRefused", "the merge queue is off"]);

  // Pause: written and read back; the queued card keeps its place either way.
  const paused = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused: true });
  expect(paused.ok ? paused.value : paused.tag).toEqual({ projectId: e.projectId, paused: true });
  const resumed = await rpcDetailed(e.page, "SetMergeQueuePaused", { projectId: e.projectId, paused: false });
  expect(resumed.ok ? resumed.value : resumed.tag).toEqual({ projectId: e.projectId, paused: false });
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge rpc done card"))).toBe("queued:owner:1");
  await expect(column(e.page, "todo").getByText("merge rpc todo card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "merge").getByText("merge rpc done card", { exact: true })).toBeVisible({ timeout: UI_MS });
  evidence("merge-queue-merge-revert-and-pause-rpcs-refuse-with-a-reason", {
    mergeNotDone: "MergeRefused",
    mergeQueued: "MergeRefused",
    revertQueueOff: "MergeRefused",
    pauseRoundTrip: true,
  });
});

// ---------------------------------------------------------------------------------------------
// Hotfix (2026-12-06): the dependency install is the harness's step before the checks, outside
// the check sandbox and running no card code; the checks stay sandboxed. The fixture checkout is
// a pnpm project with an install of its own (`node_modules`, ignored, and pnpm's record of that
// install, `node_modules/.pnpm/lock.yaml`), committed on the target before the card is seeded.
//
// How this can fail (written before the code):
// - a saved `pnpm install` entry still runs as a (sandboxed, failing) check;
// - the merge worktree has no node_modules when the checks run, or a symlink to the checkout's;
// - a failed install sends the card back / counts a round instead of leaving it waiting in Merge;
// - a card that changes the pnpm config gets pnpm run with its own `.npmrc`, or waits forever.
// ---------------------------------------------------------------------------------------------

const LOCKFILE = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";

/** The app closed: the checkout becomes a pnpm project with a current install (a cloneable one). */
function makePnpmCheckout(e: P13Env): void {
  const repo = realpathSync(e.repo);
  writeFileSync(join(repo, "package.json"), '{"name":"p13-merge","version":"1.0.0","private":true}\n');
  writeFileSync(join(repo, "pnpm-lock.yaml"), LOCKFILE);
  git(repo, "add", "package.json", "pnpm-lock.yaml");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pnpm project");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(repo, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), LOCKFILE);
}

const mergeDirOf = (e: P13Env) => join(realpathSync(e.repo), ".aftermath", "merge", e.projectId);

test("merge-queue-clones-dependencies-before-sandboxed-checks", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge deps clone card", { column: "backlog" });
  await closeP13(tr, e);
  makePnpmCheckout(e);
  // A leftover install entry (saved before the hotfix) is the harness's step, never a check; the
  // real check (sandboxed) needs the dependencies in the merge worktree as a real folder.
  const s = seedQueuedCard(e, card.id, "merge-deps-clone", { "src/feature.ts": "export const feature = 1;\n" }, [
    "pnpm install --prefer-offline",
    "test -f node_modules/dep/index.js && test ! -L node_modules",
  ]);
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("merge deps clone card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  const repo = realpathSync(e.repo);
  expect(git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([s.base, s.head]);
  expect(git(repo, "status", "--porcelain")).toBe("");
  // The merge worktree got the checkout's install as a real folder (a clone, never a symlink).
  const nm = join(mergeDirOf(e), "node_modules");
  expect(lstatSync(nm).isSymbolicLink()).toBe(false);
  expect(lstatSync(nm).isDirectory()).toBe(true);
  expect(readFileSync(join(nm, "dep", "index.js"), "utf8")).toBe("module.exports = 1;\n");
  await expect(column(e.page, "done").getByText("merge deps clone card")).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "merge-queue-clones-dependencies-before-sandboxed-checks", "merged");
  evidence("merge-queue-clones-dependencies-before-sandboxed-checks", { state: "merged", nodeModules: "cloned dir" });
});

test("merge-queue-failed-dependency-install-waits-in-done", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge deps broken card", { column: "backlog" });
  await closeP13(tr, e);
  makePnpmCheckout(e);
  // The card's lockfile differs (and cannot be read): the harness's frozen install runs and fails.
  const s = seedQueuedCard(
    e,
    card.id,
    "merge-deps-broken",
    { "src/feature.ts": "export const feature = 1;\n", "pnpm-lock.yaml": "lockfileVersion: [unterminated\n" },
    ["test -f src/feature.ts"],
  );
  e = await relaunchP13(tr, e);

  // AFT-576: a failed install is the owner's at once (failed, with a needs-you), never a silent
  // `waiting` retry; the reason names the install command and the manager, then pnpm's own tail.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("merge deps broken card")?.state ?? null, { timeout: 120_000, ...POLL })
    .toBe("failed");
  const waiting = (await mergeOf(e.page, e.projectId)).get("merge deps broken card")!;
  expect(waiting.reason?.startsWith("Dependency install failed (exit 1)\n\nCommand: pnpm")).toBe(true);
  expect(waiting.reason).toContain("ERR_PNPM_BROKEN_LOCKFILE");
  expect((await cardDetail(e.page, s.cardId)).lastError).toContain("Not merged: Dependency install failed");
  // Not the card's fault: never sent back (still in Merge, its worktree and base untouched), nothing merged.
  await expect(column(e.page, "merge").getByText("merge deps broken card")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "in_progress").getByText("merge deps broken card")).toHaveCount(0);
  const repo = realpathSync(e.repo);
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.base);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  expect(existsSync(s.worktree)).toBe(true);
  expect(worktreeBaseSha(e.dataDir, s.cardId)).toBe(s.base);
  await screenshot(e.page, "merge-queue-failed-dependency-install-waits-in-done", "waiting");
  evidence("merge-queue-failed-dependency-install-waits-in-done", { state: waiting.state, reason: waiting.reason?.split("\n")[0] ?? null });
});

// AFT-598: a merge check that fails names a board Node far from the project's: the merged tree's
// `.nvmrc` asks for Node 1 (no board runs it), so the note the card goes back with says which Node
// ran, what the project asks for and that it is a likely cause.
// How this can fail: the hint is not added (the note is the check's output alone), it names the
// wrong source, or it lands on a check that fails on main too (that one holds for main instead).
test("merge-queue-failing-check-names-a-node-far-from-the-project-s", async () => {
  test.setTimeout(150_000);
  const title = "merge node hint card";
  let e = await setupP13(tr, QUEUE_ON);
  const created = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // Fails only with the card's change (main alone passes it): the card's own failure, sent back.
  const s = seedQueuedCard(
    e,
    created.id,
    "merge-node-hint",
    { "src/feature.ts": "export const feature = 1;\n", ".nvmrc": "1\n" },
    ["test ! -f src/feature.ts"],
  );
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: 120_000, ...POLL })
    .toBe("failed");
  await expect(column(e.page, "in_progress").getByText(title)).toBeVisible({ timeout: UI_MS });
  const note = (await cardDetail(e.page, s.cardId)).lastError ?? "";
  expect(note.startsWith("Merge check failed: test ! -f src/feature.ts")).toBe(true);
  expect(note).toMatch(/Hint: the board ran Node \d+\.\d+\.\d+, and the project asks for 1 \(\.nvmrc\)\./);
  expect(note).toContain("likely cause");
  // Nothing merged.
  expect(git(realpathSync(e.repo), "rev-parse", "HEAD")).toBe(s.base);
  await screenshot(e.page, "merge-queue-failing-check-names-a-node-far-from-the-project-s", "sent-back");
  evidence("merge-queue-failing-check-names-a-node-far-from-the-project-s", { hint: note.split("\n").find((l) => l.startsWith("Hint:")) ?? null });
});

test("merge-queue-pnpm-config-change-fails-for-the-owner", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const card = await rpcCard(e.page, e.projectId, "merge npmrc card", { column: "backlog" });
  await closeP13(tr, e);
  makePnpmCheckout(e);
  // The card brings its own `.npmrc`: pnpm never runs with it; no retry clears it.
  const s = seedQueuedCard(
    e,
    card.id,
    "merge-npmrc",
    { "src/feature.ts": "export const feature = 1;\n", ".npmrc": "store-dir=/tmp/elsewhere\n" },
    ["test -f src/feature.ts"],
  );
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("merge npmrc card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("failed");
  const failed = (await mergeOf(e.page, e.projectId)).get("merge npmrc card")!;
  expect(failed.reason).toContain("the merge changes the pnpm config");
  await expect(column(e.page, "merge").getByText("merge npmrc card")).toBeVisible({ timeout: UI_MS });
  expect(git(realpathSync(e.repo), "rev-parse", "HEAD")).toBe(s.base);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  await screenshot(e.page, "merge-queue-pnpm-config-change-fails-for-the-owner", "failed");
  evidence("merge-queue-pnpm-config-change-fails-for-the-owner", { state: failed.state });
});

// AFT-580 (bug): `affected-unit-tests` ran Aftermath's own `npx vp test --run` in every touched
// package of every project; on a project without vp, npx tried to download vp in the merge
// sandbox (`npm error ENOTFOUND`) and the failure was retried as a network blip. Now each touched
// package runs its own test script through the project's package manager, a package with no test
// script is skipped with a note, and a sandboxed check that tries to download is the owner's.
//
// How this can fail: the check still runs `npx vp` (no vp here: the merge never lands), the
// package's own script is not the one run (no marker in the merge worktree), the package without a
// test script fails the merge or is dropped silently (no note), or a lookup failure in the sandbox
// waits as transient (no "tried to download" for the owner).

/** The app closed: a committed pnpm workspace (no vp) with `packages/a` (a test script) and `packages/b` (none). */
function makePnpmWorkspace(e: P13Env): void {
  const repo = realpathSync(e.repo);
  const files: Record<string, string> = {
    "package.json": '{"name":"p13-ws","version":"1.0.0","private":true}\n',
    "pnpm-lock.yaml": LOCKFILE,
    "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
    "packages/a/package.json": '{"name":"@p13/a","version":"1.0.0","scripts":{"test":"node test.js"}}\n',
    // The package's own test: proves it ran (a marker in the merge worktree), in its own folder.
    "packages/a/test.js": "require('fs').writeFileSync('ran-by-merge-check.txt', 'ran in ' + require('path').basename(process.cwd()));\n",
    "packages/b/package.json": '{"name":"@p13/b","version":"1.0.0","scripts":{"build":"node -e 0"}}\n',
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
    git(repo, "add", name);
  }
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pnpm workspace");
  mkdirSync(join(repo, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), LOCKFILE);
}

test("merge-queue-affected-unit-tests-run-each-package-s-own-test-script", async () => {
  test.setTimeout(150_000);
  const title = "merge affected unit tests card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  makePnpmWorkspace(e);
  // No vp anywhere in the project: `npx vp` would have to download it.
  expect(existsSync(join(realpathSync(e.repo), "node_modules", ".bin", "vp"))).toBe(false);
  seedQueuedCard(
    e,
    c.id,
    "merge-affected-unit",
    { "packages/a/src/feature.js": "module.exports = 2;\n", "packages/b/src/other.js": "module.exports = 3;\n" },
    ["affected-unit-tests"],
  );
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  expect(readFileSync(join(realpathSync(e.repo), "packages/a/src/feature.js"), "utf8")).toBe("module.exports = 2;\n");
  // packages/a's own test script ran (`pnpm -C packages/a run test`), in its own folder.
  expect(readFileSync(join(mergeDirOf(e), "packages", "a", "ran-by-merge-check.txt"), "utf8")).toBe("ran in a");

  // What the owner sees: the card in Done, its activity saying packages/b had no test script.
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merge check skipped: / })).toHaveText(
    ["Merge check skipped: unit tests: packages/b (packages/b/package.json has no test script)"],
    { timeout: UI_MS },
  );
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merged$/ })).toHaveCount(1);
  await screenshot(e.page, "merge-queue-affected-unit-tests-run-each-package-s-own-test-script", "activity");
  evidence("merge-queue-affected-unit-tests-run-each-package-s-own-test-script", {
    state: "merged",
    ran: "packages/a",
    skipped: "packages/b",
  });
});

test("merge-queue-sandboxed-check-that-tries-to-download-fails-for-the-owner", async () => {
  test.setTimeout(150_000);
  const title = "merge download attempt card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // A check that fails as npx does in the network-less sandbox (a registry lookup that fails).
  const check = "echo 'npm error code ENOTFOUND' >&2; exit 1";
  const s = seedQueuedCard(e, c.id, "merge-download", { "src/feature.ts": "export const feature = 1;\n" }, [check]);
  e = await relaunchP13(tr, e);

  // The owner's at once (failed), never a transient wait the queue retries.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get(title)?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("failed");
  const failed = (await mergeOf(e.page, e.projectId)).get(title)!;
  const reason = `${check}: the merge check tried to download something: ${check} (npm error code ENOTFOUND)`;
  expect(failed.reason).toBe(reason);
  expect(failed.reason).not.toContain("the network failed");
  // Never sent back, nothing merged.
  await expect(column(e.page, "merge").getByText(title)).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "in_progress").getByText(title)).toHaveCount(0);
  expect(git(realpathSync(e.repo), "rev-parse", "HEAD")).toBe(s.base);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);

  // What the owner sees: the refusal naming the download attempt and its command.
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /tried to download something/ })).toHaveText(
    [`Merge refused: ${reason}`],
    { timeout: UI_MS },
  );
  await screenshot(e.page, "merge-queue-sandboxed-check-that-tries-to-download-fails-for-the-owner", "activity");
  evidence("merge-queue-sandboxed-check-that-tries-to-download-fails-for-the-owner", { state: failed.state, reason });
});

// ---------------------------------------------------------------------------------------------
// Task 4: the board shows the queue and acts on it. Badges on the cards ("Queued for merge (2nd)",
// "Merged as <sha7>", "Conflict — back to work", "Reverted"), the header's `merge queue N` with
// Pause/Resume, Merge and Revert on the card, and the Merge settings dialog.
//
// How this can fail (written before the code):
// - two queued cards merge out of order, or the second is merged onto the old target (not on top
//   of the first's merge commit);
// - a Todo card that depends on a merged card never starts (the dispatcher's reachability is not
//   refreshed after the merge), or starts before it is merged;
// - the badges or the header count do not follow the snapshot, or Resume does not run a pass;
// - Revert on the card does nothing, or opens no "Fix: …" card in Todo;
// - the settings dialog does not write `merge.auto`/`merge.checks`, Merge is offered while auto
//   merge is on, or pressing it does not queue the card.
// ---------------------------------------------------------------------------------------------

/** The app closed: writes a project setting straight into the database. */
function writeSetting(dataDir: string, key: string, value: string): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  } finally {
    db.close();
  }
}

const mergeBadge = (page: P13Env["page"], title: string) => card(page, title).getByTestId("card-merge-badge");
const runsOf = async (e: P13Env, id: string) => (await pipelineDetail(e, id)).runs.map((r) => `${r.kind}:${r.state}`);

test("merge-queue-board-merges-two-cards-in-order-and-the-dependent-starts", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr, QUEUE_ON);
  const one = await rpcCard(e.page, e.projectId, "merge one card", { column: "backlog" });
  const two = await rpcCard(e.page, e.projectId, "merge two card", { column: "backlog" });
  const dep = await rpcCard(e.page, e.projectId, "echo after one", { column: "todo", dependsOn: [one.id] });
  await closeP13(tr, e);
  const sOne = seedQueuedCard(e, one.id, "merge-one", { "src/one.ts": "export const one = 1;\n" });
  await sleep(20);
  const sTwo = seedQueuedCard(e, two.id, "merge-two", { "src/two.ts": "export const two = 2;\n" });
  // Paused: the boot pass leaves both queued, so the board shows the queue first.
  writeSetting(e.dataDir, `merge.paused.${e.projectId}`, "true");
  e = await relaunchP13(tr, e);

  await expect(mergeBadge(e.page, "merge one card")).toHaveText("Queued for merge (1st)", { timeout: UI_MS });
  await expect(mergeBadge(e.page, "merge two card")).toHaveText("Queued for merge (2nd)", { timeout: UI_MS });
  // UI 7: the queue's length and its pause are on the toolbar's merge queue chip; Pause in its popover.
  await expect(e.page.getByTestId("board-merge-queue")).toHaveText("· 2", { timeout: UI_MS });
  await expect(e.page.getByTestId("board-merge-paused")).toHaveText("Merge queue paused");
  await e.page.getByTestId("board-merge-chip").click();
  const pause = e.page.getByTestId("board-merge-pause");
  await expect(pause).toHaveText("Resume merge queue");
  // Auto-pull on: the dependent card waits for "merge one card" to reach the branch.
  const autoPull = await rpcDetailed(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true });
  expect(autoPull.ok).toBe(true);
  await expect(card(e.page, "echo after one").getByTestId("card-todo-waiting")).toContainText("merge one card", {
    timeout: UI_MS,
  });
  expect(await runsOf(e, dep.id)).toEqual([]);
  await screenshot(e.page, "merge-queue-board-merges-two-cards-in-order-and-the-dependent-starts", "queued");

  // Resume from the merge queue chip's popover: both merge, the first first; the second lands on top of it.
  await pause.click();
  await expect(pause).toHaveText("Pause merge queue", { timeout: UI_MS });
  await expect
    .poll(async () => {
      const m = await mergeOf(e.page, e.projectId);
      return [m.get("merge one card")?.state, m.get("merge two card")?.state];
    }, { timeout: MERGE_MS * 2, ...POLL })
    .toEqual(["merged", "merged"]);
  const m = await mergeOf(e.page, e.projectId);
  const oneSha = m.get("merge one card")!.mergedSha!;
  const twoSha = m.get("merge two card")!.mergedSha!;
  const repo = realpathSync(e.repo);
  expect(git(repo, "rev-list", "--parents", "-n", "1", oneSha).split(" ").slice(1)).toEqual([sOne.base, sOne.head]);
  expect(git(repo, "rev-list", "--parents", "-n", "1", twoSha).split(" ").slice(1)).toEqual([oneSha, sTwo.head]);
  expect(git(repo, "rev-parse", "HEAD")).toBe(twoSha);
  // The two merges, in order. The dependent card may already be starting (it waits only for "merge
  // one card"): its branch taking main is logged as `card-sync:<dep>`, and nothing else may be.
  const reasons = refMoves(e.dataDir, e.projectId).map((r) => r.reason);
  expect(reasons.filter((r) => r.startsWith("merge:"))).toEqual([`merge:${one.id}`, `merge:${two.id}`]);
  expect(reasons.filter((r) => !r.startsWith("merge:")).every((r) => r === `card-sync:${dep.id}`)).toBe(true);
  await expect(mergeBadge(e.page, "merge one card")).toHaveText(`Merged as ${oneSha.slice(0, 7)}`, { timeout: UI_MS });
  await expect(mergeBadge(e.page, "merge two card")).toHaveText(`Merged as ${twoSha.slice(0, 7)}`, { timeout: UI_MS });
  // Merged: both moved from Merge into Done (on main).
  await expect(column(e.page, "done").getByText("merge one card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "done").getByText("merge two card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("board-merge-queue")).toHaveCount(0, { timeout: UI_MS });
  // Merged cards offer Revert, not Merge.
  await expect(card(e.page, "merge one card").getByTestId("card-revert")).toBeVisible();
  await expect(card(e.page, "merge one card").getByTestId("card-merge")).toHaveCount(0);

  // The dependent card starts now that "merge one card" is on the branch.
  await expect.poll(async () => (await runsOf(e, dep.id))[0] ?? null, { timeout: MERGE_MS, ...POLL }).toMatch(/^first:/);
  await screenshot(e.page, "merge-queue-board-merges-two-cards-in-order-and-the-dependent-starts", "merged");
  evidence("merge-queue-board-merges-two-cards-in-order-and-the-dependent-starts", {
    order: ["merge one card", "merge two card"],
    secondOnFirst: true,
    dependentStarted: true,
  });
});

test("merge-queue-board-conflict-badge-on-the-card-back-at-work", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "merge badge conflict card", { column: "backlog" });
  await closeP13(tr, e);
  seedQueuedCard(e, c.id, "merge-badge-conflict", { "src/app.ts": "export const a = 2; // the card\n" });
  commitOnTarget(realpathSync(e.repo), "src/app.ts", "export const a = 3; // main\n", "main moves on");
  e = await relaunchP13(tr, e);

  await waitColumn(e.page, "merge badge conflict card", "in_progress", MERGE_MS);
  const badge = column(e.page, "in_progress").getByTestId("card-merge-badge");
  await expect(badge).toHaveText("Conflict — back to work", { timeout: UI_MS });
  await expect(badge).toHaveAttribute("title", /^Conflict with .+ in: src\/app\.ts\. Resolve the markers and commit the merge\.$/);
  await screenshot(e.page, "merge-queue-board-conflict-badge-on-the-card-back-at-work", "conflict");
  evidence("merge-queue-board-conflict-badge-on-the-card-back-at-work", { badge: "Conflict — back to work" });
});

test("merge-queue-board-revert-from-the-card-opens-a-fix-card", async () => {
  test.setTimeout(180_000);
  const title = "merge ui revert card";
  const { e, merged, repo } = await mergedCard(title, "merge-ui-revert");
  await expect(mergeBadge(e.page, title)).toHaveText(`Merged as ${merged.slice(0, 7)}`, { timeout: UI_MS });

  await card(e.page, title).getByTestId("card-revert").click();
  const dialog = e.page.getByTestId("card-revert-confirm");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("card-revert-confirm-text")).toContainText(merged.slice(0, 7));
  await e.page.getByTestId("card-revert-reason").fill("broke the login page");
  await screenshot(e.page, "merge-queue-board-revert-from-the-card-opens-a-fix-card", "confirm");
  await e.page.getByTestId("card-revert-confirm-confirm").click();
  await expect(dialog).toBeHidden({ timeout: MERGE_MS });

  await expect(mergeBadge(e.page, title)).toHaveText("Reverted", { timeout: UI_MS });
  await expect(card(e.page, title).getByTestId("card-revert")).toHaveCount(0);
  // Never left in Done: Backlog, the fix card carrying the work.
  await expect(column(e.page, "backlog").getByText(title, { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "todo").getByText(`Fix: ${title}`, { exact: true })).toBeVisible({ timeout: UI_MS });
  expect(git(repo, "log", "-1", "--format=%s")).toMatch(/^Revert "Merge /);
  expect(existsSync(join(repo, "src/feature.ts"))).toBe(false);
  const fixId = (await boardSnapshot(e.page, e.projectId)).cards.find((c) => c.title === `Fix: ${title}`)!.id;
  expect((await cardDetail(e.page, fixId)).description).toContain("Reason: broke the login page");
  await screenshot(e.page, "merge-queue-board-revert-from-the-card-opens-a-fix-card", "reverted");
  evidence("merge-queue-board-revert-from-the-card-opens-a-fix-card", { badge: "Reverted", fixCard: `Fix: ${title}` });
});

/** AFT-576: the same pnpm project, pinned to pnpm@10.18.2 by its package.json `packageManager`. */
function makePinnedPnpmRepo(): string {
  const repo = makeBoardRepo();
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify(
      { name: "fixture", private: true, packageManager: "pnpm@10.18.2", scripts: { typecheck: "tsc --noEmit", test: "vitest run" } },
      null,
      2,
    ),
  );
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pinned pnpm project");
  return repo;
}

/** AFT-562: a committed pnpm project (no vp): root typecheck and test scripts, a pnpm lockfile. */
function makePnpmRepo(): string {
  const repo = makeBoardRepo();
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "fixture", private: true, scripts: { typecheck: "tsc --noEmit", test: "vitest run", dev: "vite" } }, null, 2),
  );
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pnpm project");
  return repo;
}

// AFT-562: the Merge settings show the project profile detected from the checkout, and the default
// checks come from it: the project's own scripts through its package manager, never `npx vp`.
// An edited profile is kept (and its defaults follow it) until "Use detected".
// How this can fail: the defaults are still Aftermath's (`npx vp …`), the profile is not shown or
// not saved, or "Use detected" leaves the edit stored.
test("merge-queue-board-settings-project-profile-and-its-default-checks", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, {}, makePnpmRepo);
  // Board settings › Advanced › Before merging › Project profile (2026-12-19): each pick saves at once.
  const open = async () => {
    await openBoardSettings(e.page, "advanced", { more: "merge-settings-more" });
    await expect(e.page.getByTestId("board-merge-settings")).toBeVisible({ timeout: UI_MS });
    await expect(e.page.getByTestId("merge-settings-profile")).toBeVisible({ timeout: UI_MS });
  };
  const checks = e.page.getByTestId("merge-settings-checks");
  const pm = e.page.getByTestId("merge-settings-package-manager");
  const source = e.page.getByTestId("merge-settings-profile-source");

  // Detected: pnpm, no task runner, the root scripts; the default checks are the project's own.
  await open();
  await expect(pm).toHaveValue("pnpm");
  await expect(e.page.getByTestId("merge-settings-task-runner")).toHaveValue("none");
  await expect(e.page.getByTestId("merge-settings-workspaces")).not.toBeChecked();
  await expect(e.page.getByTestId("merge-settings-scripts")).toHaveValue("test, typecheck");
  await expect(source).toHaveText("(Detected)");
  await expect(checks).toHaveValue("pnpm run typecheck\npnpm run test");
  expect(await checks.inputValue()).not.toMatch(/npx/);
  await screenshot(e.page, "merge-queue-board-settings-project-profile-and-its-default-checks", "detected");

  // Edited: npm, saved at once; it is the profile in use, and the default checks follow it.
  await pm.selectOption("npm");
  await expect(source).toHaveText("(Edited)", { timeout: UI_MS });
  await closeBoardSettings(e.page);
  const edited = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
  const view = (r: typeof edited) => {
    if (!r.ok) return r.tag;
    const v = r.value as { defaultChecks: string[]; profileEdited: boolean; profile: { packageManager: string }; detectedProfile: { packageManager: string } };
    return { defaultChecks: v.defaultChecks, edited: v.profileEdited, pm: v.profile.packageManager, detected: v.detectedProfile.packageManager };
  };
  expect(view(edited)).toEqual({ defaultChecks: ["npm run typecheck", "npm run test"], edited: true, pm: "npm", detected: "pnpm" });
  await open();
  await expect(source).toHaveText("(Edited)");
  await expect(pm).toHaveValue("npm");
  // The checks are the defaults (nothing of the owner's stored): no Reset.
  await expect(checks).toHaveValue("npm run typecheck\nnpm run test");
  await expect(e.page.getByTestId("merge-settings-reset")).toHaveCount(0);
  await screenshot(e.page, "merge-queue-board-settings-project-profile-and-its-default-checks", "edited");

  // Use detected: back to pnpm, the edit forgotten at once.
  await e.page.getByTestId("merge-settings-profile-detected").click();
  await expect(pm).toHaveValue("pnpm", { timeout: UI_MS });
  await expect(source).toHaveText("(Detected)");
  await closeBoardSettings(e.page);
  const back = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
  expect(view(back)).toEqual({ defaultChecks: ["pnpm run typecheck", "pnpm run test"], edited: false, pm: "pnpm", detected: "pnpm" });

  // A script name with a space is refused, nothing written.
  const bad = await rpcDetailed(e.page, "SetMergeSettings", {
    projectId: e.projectId,
    profile: { packageManager: "npm", taskRunner: "none", workspaces: false, scripts: ["a b"], workspaceScripts: [] },
  });
  expect(bad.ok ? null : [bad.tag, bad.error?.reason]).toEqual(["CardInvalid", "merge-checks"]);
  evidence("merge-queue-board-settings-project-profile-and-its-default-checks", {
    detected: "pnpm",
    defaults: ["pnpm run typecheck", "pnpm run test"],
    editedDefaults: ["npm run typecheck", "npm run test"],
  });
});

// AFT-576: the Merge settings show the package manager and version the board installs with: the
// project's package.json `packageManager` pin, where it was read, and how the board runs it
// (corepack; the PATH's when that is exactly the version; else the installs fail, named). A project
// with no pin says the PATH's manager runs.
// How this can fail: the pin is not read (no `pinnedPackageManager`), the Settings line is missing,
// or an unpinned project claims a version.
test("merge-queue-board-settings-shows-the-pinned-package-manager", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, {}, makePinnedPnpmRepo);
  await openBoardSettings(e.page, "advanced", { more: "merge-settings-more" });
  await expect(e.page.getByTestId("board-merge-settings")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("merge-settings-profile")).toBeVisible({ timeout: UI_MS });
  const line = e.page.getByTestId("merge-settings-pinned-manager");
  await expect(line).toBeVisible({ timeout: UI_MS });
  await expect(line).toContainText("pnpm@10.18.2");
  await expect(line).toContainText('"packageManager"');
  await expect(e.page.getByTestId("merge-settings-package-manager")).toHaveValue("pnpm");
  await screenshot(e.page, "merge-queue-board-settings-shows-the-pinned-package-manager", "pinned");

  const settings = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
  const pinned = settings.ok
    ? (settings.value as { pinnedPackageManager?: { name: string; version: string; source: string; runner: string } | null }).pinnedPackageManager
    : undefined;
  expect(pinned === undefined || pinned === null ? pinned : { name: pinned.name, version: pinned.version, source: pinned.source }).toEqual({
    name: "pnpm",
    version: "10.18.2",
    source: "packageManager",
  });
  // How it runs depends on the machine (corepack installed or not); the line says the same.
  expect(["corepack", "path", "unavailable"]).toContain(pinned?.runner);
  await expect(line).toContainText(
    pinned?.runner === "corepack" ? "through corepack" : pinned?.runner === "path" ? "from PATH" : "installs fail until it is",
  );
  evidence("merge-queue-board-settings-shows-the-pinned-package-manager", { pinned });
});

test("merge-queue-board-settings-unpinned-project-runs-the-path-manager", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, {}, makePnpmRepo);
  await openBoardSettings(e.page, "advanced", { more: "merge-settings-more" });
  await expect(e.page.getByTestId("board-merge-settings")).toBeVisible({ timeout: UI_MS });
  const line = e.page.getByTestId("merge-settings-pinned-manager");
  await expect(line).toHaveText("No packageManager field: installs run the package manager on PATH.", { timeout: UI_MS });
  const settings = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
  expect(settings.ok ? (settings.value as { pinnedPackageManager?: unknown }).pinnedPackageManager : "error").toBeNull();
  await screenshot(e.page, "merge-queue-board-settings-unpinned-project-runs-the-path-manager", "unpinned");
});

test("merge-queue-board-settings-merge-button-and-pause", async () => {
  test.setTimeout(120_000);
  // The worker is off (the default e2e launch): a queued card stays queued.
  const e = await setupP13(tr);

  // The Merge settings: auto merge on and the default checks, until changed here.
  // Board settings › Advanced › Before merging (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "advanced");
  const dialog = e.page.getByTestId("board-merge-settings");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  const auto = e.page.getByTestId("merge-settings-auto");
  const checks = e.page.getByTestId("merge-settings-checks");
  await expect(auto).toBeChecked({ timeout: UI_MS });
  // AFT-562: the fixture repo has no package.json: its profile gives no checks (never Aftermath's npx vp ones).
  await expect(checks).toHaveValue("");
  await auto.uncheck();
  await checks.fill("  make check  \n\nnpm test\n");
  await commitField(checks);
  await expect
    .poll(async () => {
      const r = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
      return r.ok ? (r.value as { checks: string[] }).checks : null;
    }, { timeout: UI_MS })
    .toEqual(["make check", "npm test"]);
  await screenshot(e.page, "merge-queue-board-settings-merge-button-and-pause", "settings");
  await closeBoardSettings(e.page);
  await expect(dialog).toBeHidden({ timeout: UI_MS });
  const stored = await rpcDetailed(e.page, "GetMergeSettings", { projectId: e.projectId });
  expect(stored.ok ? { auto: (stored.value as { auto: boolean }).auto, checks: (stored.value as { checks: string[] }).checks } : stored.tag).toEqual({
    auto: false,
    checks: ["make check", "npm test"],
  });
  const tooMany = await rpcDetailed(e.page, "SetMergeSettings", {
    projectId: e.projectId,
    checks: Array.from({ length: 21 }, (_, i) => `c${i}`),
  });
  expect(tooMany.ok ? null : [tooMany.tag, tooMany.error?.reason]).toEqual(["CardInvalid", "merge-checks"]);

  // Auto merge off: a card moved to Done passes Merge, is not queued and offers Merge; Merge puts
  // it back into Merge, queued.
  const c = await rpcCard(e.page, e.projectId, "merge button card");
  await rpcMove(e.page, c.id, "done", 0);
  await waitColumn(e.page, "merge button card", "done");
  const merge = card(e.page, "merge button card").getByTestId("card-merge");
  await expect(merge).toHaveText("Merge", { timeout: UI_MS });
  await expect(mergeBadge(e.page, "merge button card")).toHaveCount(0);
  await merge.click();
  await waitColumn(e.page, "merge button card", "merge");
  await expect(mergeBadge(e.page, "merge button card")).toHaveText("Queued for merge (1st)", { timeout: UI_MS });
  await expect(merge).toHaveCount(0);
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge button card"))).toBe("queued:owner:1");
  await expect(e.page.getByTestId("board-merge-queue")).toHaveText("· 1", { timeout: UI_MS });

  // Pause and resume from the merge queue chip's popover (UI 7); the snapshot carries it.
  await e.page.getByTestId("board-merge-chip").click();
  const pause = e.page.getByTestId("board-merge-pause");
  await expect(pause).toHaveText("Pause merge queue");
  await pause.click();
  await expect(pause).toHaveText("Resume merge queue", { timeout: UI_MS });
  await expect(e.page.getByTestId("board-merge-paused")).toBeVisible();
  expect((await boardSnapshot(e.page, e.projectId) as unknown as { mergePaused: boolean }).mergePaused).toBe(true);
  await screenshot(e.page, "merge-queue-board-settings-merge-button-and-pause", "paused");
  await pause.click();
  await expect(pause).toHaveText("Pause merge queue", { timeout: UI_MS });
  await expect(e.page.getByTestId("board-merge-paused")).toHaveCount(0);
  evidence("merge-queue-board-settings-merge-button-and-pause", {
    autoOff: true,
    checks: ["make check", "npm test"],
    mergeButtonQueued: true,
    pauseRoundTrip: true,
  });
});

// ---------------------------------------------------------------------------------------------
// Owner decision 2026-12-07: the Merge column on the board. Dragging a card to Done puts it in
// Merge (in the queue); the column's header holds Pause/Resume; the queue moves it into Done only
// once its merge landed (Done = on main), and a Todo card depending on it waits until then.
//
// How this can fail (written before the code):
// - the drop lands in Done before the merge (Done not on main), or in Merge without a queue place;
// - the dependent starts while its dependency is only in Merge;
// - the merged card stays in Merge, or reaches Done without `Merged as <sha7>`.
// ---------------------------------------------------------------------------------------------

test("merge-column-board-drag-to-done-waits-in-merge-then-lands-in-done", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "merge column card", { column: "backlog" });
  const dep = await rpcCard(e.page, e.projectId, "echo after merge column", { column: "todo", dependsOn: [c.id] });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, c.id, "merge-column", { "src/column.ts": "export const column = 1;\n" }, [], "review");
  writeSetting(e.dataDir, `merge.paused.${e.projectId}`, "true");
  e = await relaunchP13(tr, e);
  const autoPull = await rpcDetailed(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true });
  expect(autoPull.ok).toBe(true);

  // The owner drags the card from Code Review onto Done: it lands in Merge, queued as the owner's.
  await expect(e.page.getByTestId("board-merge-paused")).toHaveText("Merge queue paused", { timeout: UI_MS });
  await dragCard(e.page, "merge column card", "done", 0);
  await waitColumn(e.page, "merge column card", "merge");
  await expect(column(e.page, "merge").getByText("merge column card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "done").getByText("merge column card", { exact: true })).toHaveCount(0);
  await expect(mergeBadge(e.page, "merge column card")).toHaveText("Queued for merge (1st)", { timeout: UI_MS });
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge column card"))).toBe("queued:owner:1");
  // In Merge is not on main: the dependent waits.
  await expect(card(e.page, "echo after merge column").getByTestId("card-todo-waiting")).toContainText("merge column card", {
    timeout: UI_MS,
  });
  expect(await runsOf(e, dep.id)).toEqual([]);
  await screenshot(e.page, "merge-column-board-drag-to-done-waits-in-merge-then-lands-in-done", "in-merge");

  // Resume from the merge queue chip (UI 7): merged, then moved into Done by the queue.
  await e.page.getByTestId("board-merge-chip").click();
  await e.page.getByTestId("board-merge-pause").click();
  await e.page.keyboard.press("Escape");
  await waitColumn(e.page, "merge column card", "done", MERGE_MS);
  const merged = (await mergeOf(e.page, e.projectId)).get("merge column card")!;
  expect(merged.state).toBe("merged");
  const repo = realpathSync(e.repo);
  expect(merged.mergedSha).toBe(git(repo, "rev-parse", "HEAD"));
  expect(git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([s.base, s.head]);
  await expect(mergeBadge(e.page, "merge column card")).toHaveText(`Merged as ${merged.mergedSha!.slice(0, 7)}`, { timeout: UI_MS });
  await expect(column(e.page, "merge").getByText("merge column card", { exact: true })).toHaveCount(0);
  // Done: the dependent starts.
  await expect.poll(async () => (await runsOf(e, dep.id))[0] ?? null, { timeout: MERGE_MS, ...POLL }).toMatch(/^first:/);
  // A reorder within Done keeps it there, merged: never pulled back into the queue.
  await rpcMove(e.page, c.id, "done", 1);
  await sleep(1_000);
  expect((await mergeOf(e.page, e.projectId)).get("merge column card")?.state).toBe("merged");
  await expect(column(e.page, "done").getByText("merge column card", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(card(e.page, "merge column card").getByTestId("card-revert")).toBeVisible();
  await screenshot(e.page, "merge-column-board-drag-to-done-waits-in-merge-then-lands-in-done", "in-done");
  evidence("merge-column-board-drag-to-done-waits-in-merge-then-lands-in-done", {
    droppedOnDone: "merge",
    queued: "queued:owner:1",
    dependentWaitedInMerge: true,
    afterMerge: "done",
    dependentStarted: true,
  });
});

// ---------------------------------------------------------------------------------------------
// AFT-561: the merge queue on another project. A branch already on the base (merged by a pull
// request or by hand) is closed without a merge; a card in Merge can be taken out ("Remove from
// merge queue") or closed ("Mark merged and close", only once its branch is on the base); saving
// the merge settings retries the waiting cards at once (not at the next 5-minute sync).
//
// How this can fail:
// - the queue merges an already-merged branch again (a merge commit, a `merge:` ref move), or
//   leaves it in Merge, or keeps a merged sha (Revert offered for a merge it never made);
// - "Mark merged and close" closes a card whose branch is not on the base, or says nothing;
// - "Remove from merge queue" leaves the card queued, or in Merge;
// - SetMergeSettings writes the settings but the waiting card sits until the next sync cycle.
// ---------------------------------------------------------------------------------------------

/** Merges the card's branch into the checkout's branch by hand, as a pull request would. */
function mergeByHand(repo: string, branch: string): string {
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", `merged ${branch} by hand`, branch);
  return git(repo, "rev-parse", "HEAD");
}

test("merge-queue-branch-already-on-main-closes-without-a-merge", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "already merged card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, c.id, "already-merged", { "src/feature.ts": "export const feature = 1;\n" });
  const repo = realpathSync(e.repo);
  const mainHead = mergeByHand(repo, s.branch);
  e = await relaunchP13(tr, e);

  // The boot pass sees the card's head on the base: into Done, no merge made.
  await waitColumn(e.page, "already merged card", "done", MERGE_MS);
  await expect(column(e.page, "merge").getByText("already merged card", { exact: true })).toHaveCount(0);
  expect(git(repo, "rev-parse", "HEAD")).toBe(mainHead);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  // No merge state kept (the queue made no merge commit): no badge, no Revert.
  expect((await mergeOf(e.page, e.projectId)).get("already merged card") ?? null).toBeNull();
  await expect(card(e.page, "already merged card").getByTestId("card-revert")).toHaveCount(0);
  // Cleaned up as after a merge: the worktree and the (merged) branch are gone.
  await expect.poll(() => existsSync(s.worktree), { timeout: MERGE_MS, ...POLL }).toBe(false);
  await expect.poll(() => git(repo, "branch", "--list", s.branch), { timeout: MERGE_MS, ...POLL }).toBe("");
  await screenshot(e.page, "merge-queue-branch-already-on-main-closes-without-a-merge", "in-done");
  evidence("merge-queue-branch-already-on-main-closes-without-a-merge", { column: "done", refMoves: 0, mergeState: null });
});

test("merge-queue-card-buttons-remove-from-queue-and-mark-merged-and-close", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, QUEUE_ON);
  const closing = await rpcCard(e.page, e.projectId, "close merged card", { column: "backlog" });
  const removing = await rpcCard(e.page, e.projectId, "unqueue card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, closing.id, "close-merged", { "src/close.ts": "export const close = 1;\n" });
  seedQueuedCard(e, removing.id, "unqueue", { "src/unqueue.ts": "export const unqueue = 1;\n" });
  // Paused: the queue holds both cards in Merge (it never merges them itself here).
  writeSetting(e.dataDir, `merge.paused.${e.projectId}`, "true");
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);
  await expect(column(e.page, "merge").getByText("close merged card", { exact: true })).toBeVisible({ timeout: UI_MS });

  // "Mark merged and close" while the branch is not on the base: refused, saying what to do.
  const closeButton = card(e.page, "close merged card").getByTestId("card-close-merged");
  await expect(closeButton).toHaveText("Mark merged and close");
  await closeButton.click();
  await expect(e.page.getByTestId("toast-host")).toContainText(`Couldn't close it as merged: its branch is not on ${s.target} yet`, {
    timeout: UI_MS,
  });
  await expect(column(e.page, "merge").getByText("close merged card", { exact: true })).toBeVisible();
  await screenshot(e.page, "merge-queue-card-buttons-remove-from-queue-and-mark-merged-and-close", "refused");

  // Merged by hand (a pull request): now it closes, into Done, with no merge made by the queue.
  const mainHead = mergeByHand(repo, s.branch);
  await card(e.page, "close merged card").getByTestId("card-close-merged").click();
  await waitColumn(e.page, "close merged card", "done", MERGE_MS);
  expect(git(repo, "rev-parse", "HEAD")).toBe(mainHead);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  await expect(card(e.page, "close merged card").getByTestId("card-revert")).toHaveCount(0);
  await expect.poll(() => existsSync(s.worktree), { timeout: MERGE_MS, ...POLL }).toBe(false);

  // "Remove from merge queue": back to Code Review, out of the queue.
  const unqueue = card(e.page, "unqueue card").getByTestId("card-unqueue");
  await expect(unqueue).toHaveText("Remove from merge queue");
  await unqueue.click();
  await waitColumn(e.page, "unqueue card", "review", UI_MS);
  await expect(column(e.page, "merge").getByText("unqueue card", { exact: true })).toHaveCount(0);
  // The board shows the move at once (optimistic); the server's snapshot follows: polled.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("unqueue card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBeNull();
  await waitColumn(e.page, "unqueue card", "review", UI_MS);
  await screenshot(e.page, "merge-queue-card-buttons-remove-from-queue-and-mark-merged-and-close", "after");
  evidence("merge-queue-card-buttons-remove-from-queue-and-mark-merged-and-close", {
    closeRefusedBeforeMerge: true,
    closedAfterHandMerge: "done",
    removed: "review",
  });
});

// AFT-581: a card in Code Review whose branch was merged by hand locked there (no review approves
// an empty diff, and Done needs an approval). The card's menu offers "Mark merged and close": refused
// while its work is not in the base, then (merged by hand) it closes into Done with no review run, no
// merge by the queue, and the activity naming the base commit that holds it.
test("review-card-menu-mark-merged-and-close-after-a-hand-merge", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "hand merged review card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, c.id, "hand-merged-review", { "src/review.ts": "export const review = 1;\n" }, [], "review");
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);
  await waitColumn(e.page, "hand merged review card", "review", UI_MS);

  // Not in the base yet: refused, saying why; the card stays in Code Review.
  await card(e.page, "hand merged review card").getByTestId("card-menu-button").click();
  const item = e.page.getByTestId("card-menu-close-merged");
  await expect(item).toHaveText("Mark merged and close");
  await item.click();
  await expect(e.page.getByTestId("toast-host")).toContainText(`Couldn't close it as merged: its work is not in ${s.target} yet`, {
    timeout: UI_MS,
  });
  await waitColumn(e.page, "hand merged review card", "review", UI_MS);
  await screenshot(e.page, "review-card-menu-mark-merged-and-close-after-a-hand-merge", "refused");

  // Merged by hand: now it closes into Done, no merge made by the queue, no merge state.
  const mainHead = mergeByHand(repo, s.branch);
  await card(e.page, "hand merged review card").getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-menu-close-merged").click();
  await waitColumn(e.page, "hand merged review card", "done", MERGE_MS);
  expect(git(repo, "rev-parse", "HEAD")).toBe(mainHead);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  expect((await mergeOf(e.page, e.projectId)).get("hand merged review card") ?? null).toBeNull();
  await expect(card(e.page, "hand merged review card").getByTestId("card-revert")).toHaveCount(0);
  await screenshot(e.page, "review-card-menu-mark-merged-and-close-after-a-hand-merge", "in-done");
  evidence("review-card-menu-mark-merged-and-close-after-a-hand-merge", { refusedBeforeMerge: true, afterHandMerge: "done", holder: mainHead.slice(0, 9) });
});

/** AFT-581: the card's activity line once it closed as already merged, naming the base commit. */
const alreadyMergedActivity = (target: string, holder: string) =>
  `Already on ${target} in ${holder.slice(0, 9)}: closed as merged, no merge made`;

/** Opens the card's drawer on its activity and expects the "Already on …" line. */
async function expectAlreadyMergedLine(page: P13Env["page"], title: string, line: string): Promise<void> {
  await card(page, title).getByTestId("board-card-handle").click();
  const drawer = page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Already on / })).toHaveText([line], { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0, { timeout: UI_MS });
}

/** "Mark merged and close" from the card's … menu. */
async function markMergedFromMenu(page: P13Env["page"], title: string): Promise<void> {
  await card(page, title).getByTestId("card-menu-button").click();
  const item = page.getByTestId("card-menu-close-merged");
  await expect(item).toHaveText("Mark merged and close");
  await item.click();
}

// AFT-581 (review): the card the owner reported, as it sits today. Its branch was merged by hand,
// then an update from main merged main into the branch (the review saw an empty diff and the card
// locked in Code Review). A cherry-picked card (patch-identical commit on main) is the same. Both
// close from the card's menu, into Done with no review run, no merge by the queue, no merge state,
// and the activity naming the base commit that holds the work.
test("review-card-locked-after-a-hand-merge-or-a-cherry-pick-closes-from-the-menu", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, QUEUE_ON);
  const lockedCard = await rpcCard(e.page, e.projectId, "locked review card", { column: "backlog" });
  const pickedCard = await rpcCard(e.page, e.projectId, "cherry picked review card", { column: "backlog" });
  await closeP13(tr, e);
  const locked = seedQueuedCard(e, lockedCard.id, "locked-review", { "src/locked.ts": "export const locked = 1;\n" }, [], "review");
  const picked = seedQueuedCard(e, pickedCard.id, "picked-review", { "src/picked.ts": "export const picked = 1;\n" }, [], "review");
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);
  await waitColumn(e.page, "locked review card", "review", UI_MS);
  await waitColumn(e.page, "cherry picked review card", "review", UI_MS);

  // Main moves on, the locked card's branch is merged by hand, and main is merged back into the
  // branch (the update from main a review start makes): the branch's diff against main is empty.
  commitOnTarget(repo, "src/unrelated.ts", "export const unrelated = 1;\n", "unrelated work on main");
  const handMerge = mergeByHand(repo, locked.branch);
  git(locked.worktree, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge main into the card", locked.target);
  expect(git(locked.worktree, "diff", "--stat", locked.target)).toBe("");

  await markMergedFromMenu(e.page, "locked review card");
  await waitColumn(e.page, "locked review card", "done", MERGE_MS);
  expect(git(repo, "rev-parse", "HEAD")).toBe(handMerge);
  expect((await mergeOf(e.page, e.projectId)).get("locked review card") ?? null).toBeNull();
  await expect(card(e.page, "locked review card").getByTestId("card-revert")).toHaveCount(0);
  await expectAlreadyMergedLine(e.page, "locked review card", alreadyMergedActivity(locked.target, handMerge));
  await screenshot(e.page, "review-card-locked-after-a-hand-merge-or-a-cherry-pick-closes-from-the-menu", "locked-in-done");

  // The other card's commit is cherry-picked onto main (a new commit, the same patch).
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "cherry-pick", picked.head);
  const pickedOnMain = git(repo, "rev-parse", "HEAD");
  expect(pickedOnMain).not.toBe(picked.head);
  await markMergedFromMenu(e.page, "cherry picked review card");
  await waitColumn(e.page, "cherry picked review card", "done", MERGE_MS);
  expect(git(repo, "rev-parse", "HEAD")).toBe(pickedOnMain);
  expect((await mergeOf(e.page, e.projectId)).get("cherry picked review card") ?? null).toBeNull();
  await expectAlreadyMergedLine(e.page, "cherry picked review card", alreadyMergedActivity(picked.target, pickedOnMain));
  // Neither closed through the queue: no ref move was made by a merge.
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  await screenshot(e.page, "review-card-locked-after-a-hand-merge-or-a-cherry-pick-closes-from-the-menu", "both-in-done");
  evidence("review-card-locked-after-a-hand-merge-or-a-cherry-pick-closes-from-the-menu", {
    locked: "done",
    lockedHolder: handMerge.slice(0, 9),
    cherryPicked: "done",
    cherryHolder: pickedOnMain.slice(0, 9),
  });
});

// AFT-581: the owner's drag of a Code Review card to Done closes it as already merged when its work
// is in the base, here merged by hand with git's default fast-forward (main moved onto the card's
// own commit): no approval needed, never queued for a merge, the activity naming that commit.
test("review-card-dragged-to-done-after-a-fast-forward-hand-merge-closes-as-merged", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "fast forwarded review card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, c.id, "ff-review", { "src/ff.ts": "export const ff = 1;\n" }, [], "review");
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);
  await waitColumn(e.page, "fast forwarded review card", "review", UI_MS);

  git(repo, "merge", "-q", "--ff-only", s.branch);
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.head);

  await dragCard(e.page, "fast forwarded review card", "done", 0);
  await waitColumn(e.page, "fast forwarded review card", "done", MERGE_MS);
  // Closed, not queued: no merge state, nothing in Merge, main untouched.
  await expect(column(e.page, "merge").getByText("fast forwarded review card", { exact: true })).toHaveCount(0);
  expect((await mergeOf(e.page, e.projectId)).get("fast forwarded review card") ?? null).toBeNull();
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.head);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  await expectAlreadyMergedLine(e.page, "fast forwarded review card", alreadyMergedActivity(s.target, s.head));
  await screenshot(e.page, "review-card-dragged-to-done-after-a-fast-forward-hand-merge-closes-as-merged", "in-done");
  evidence("review-card-dragged-to-done-after-a-fast-forward-hand-merge-closes-as-merged", { column: "done", holder: s.head.slice(0, 9) });
});

// AFT-605 (broworks BRO-6, BRO-15): cards merged by hand while in In progress or Test could not be
// closed: Done was refused for want of an approved review, and the card's menu offered "Mark merged
// and close" only in Code Review and Test. Now the In progress card's menu offers it, and the owner's
// drag of the Test card to Done closes it as merged: both into Done with the Merge column's own
// "Already on main" line, no review or test run, no merge by the queue.
test("in-progress-and-test-cards-merged-by-hand-close-as-merged", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, QUEUE_ON);
  const progressCard = await rpcCard(e.page, e.projectId, "hand merged progress card", { column: "backlog" });
  const testCard = await rpcCard(e.page, e.projectId, "hand merged test card", { column: "backlog" });
  await closeP13(tr, e);
  const progress = seedQueuedCard(e, progressCard.id, "hand-merged-progress", { "src/progress.ts": "export const progress = 1;\n" }, [], "in_progress");
  const tested = seedQueuedCard(e, testCard.id, "hand-merged-test", { "src/tested.ts": "export const tested = 1;\n" }, [], "test");
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);
  await waitColumn(e.page, "hand merged progress card", "in_progress", UI_MS);
  await waitColumn(e.page, "hand merged test card", "test", UI_MS);

  // In progress, not in the base yet: the menu offers it, and refuses, saying why.
  await markMergedFromMenu(e.page, "hand merged progress card");
  await expect(e.page.getByTestId("toast-host")).toContainText(`Couldn't close it as merged: its work is not in ${progress.target} yet`, {
    timeout: UI_MS,
  });
  await waitColumn(e.page, "hand merged progress card", "in_progress", UI_MS);
  await screenshot(e.page, "in-progress-and-test-cards-merged-by-hand-close-as-merged", "progress-refused");

  // Merged by hand: the In progress card closes from its menu.
  const progressMerge = mergeByHand(repo, progress.branch);
  await markMergedFromMenu(e.page, "hand merged progress card");
  await waitColumn(e.page, "hand merged progress card", "done", MERGE_MS);
  expect((await mergeOf(e.page, e.projectId)).get("hand merged progress card") ?? null).toBeNull();
  await expectAlreadyMergedLine(e.page, "hand merged progress card", alreadyMergedActivity(progress.target, progressMerge));
  await screenshot(e.page, "in-progress-and-test-cards-merged-by-hand-close-as-merged", "progress-in-done");

  // The Test card, merged by hand, dragged to Done by the owner: closed, never queued.
  const testMerge = mergeByHand(repo, tested.branch);
  await dragCard(e.page, "hand merged test card", "done", 0);
  await waitColumn(e.page, "hand merged test card", "done", MERGE_MS);
  await expect(column(e.page, "merge").getByText("hand merged test card", { exact: true })).toHaveCount(0);
  expect((await mergeOf(e.page, e.projectId)).get("hand merged test card") ?? null).toBeNull();
  await expectAlreadyMergedLine(e.page, "hand merged test card", alreadyMergedActivity(tested.target, testMerge));
  // Neither closed through the queue: main is the second hand merge, no ref move by a merge.
  expect(git(repo, "rev-parse", "HEAD")).toBe(testMerge);
  expect(refMoves(e.dataDir, e.projectId)).toEqual([]);
  await screenshot(e.page, "in-progress-and-test-cards-merged-by-hand-close-as-merged", "both-in-done");
  evidence("in-progress-and-test-cards-merged-by-hand-close-as-merged", {
    progress: "done",
    progressHolder: progressMerge.slice(0, 9),
    test: "done",
    testHolder: testMerge.slice(0, 9),
  });
});

test("merge-queue-saving-merge-settings-retries-a-waiting-card", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, "settings retry card", { column: "backlog" });
  await closeP13(tr, e);
  const s = seedQueuedCard(e, c.id, "settings-retry", { "src/feature.ts": "export const feature = 1;\n" });
  const repo = realpathSync(e.repo);
  git(repo, "checkout", "-q", "-b", "elsewhere");
  e = await relaunchP13(tr, e);

  // Waiting: the checkout is on another branch.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("settings retry card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("waiting");
  // The owner puts the checkout back; nothing retries a waiting card until the next sync cycle
  // (5 minutes)... unless the merge settings are saved: that runs a pass retrying waiting cards.
  git(repo, "checkout", "-q", s.target);
  const saved = await rpcDetailed(e.page, "SetMergeSettings", { projectId: e.projectId, checks: [] });
  expect(saved.ok ? null : saved.tag).toBeNull();
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId)).get("settings retry card")?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  await waitColumn(e.page, "settings retry card", "done", MERGE_MS);
  expect(git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([s.base, s.head]);
  await screenshot(e.page, "merge-queue-saving-merge-settings-retries-a-waiting-card", "merged");
  evidence("merge-queue-saving-merge-settings-retries-a-waiting-card", { before: "waiting", after: "merged" });
});
