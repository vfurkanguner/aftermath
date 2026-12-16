// Harness 2026-12-15 (card "the rule-file gate flags .github files that came from main, not from the
// card"): the rule-file gate and the secret scan judge only what the card itself changed. Files that
// reached the card's branch by merging main (workflows the owner committed there) are main's: the
// gate diffs from the card's merge base with the newest main commit the harness recorded
// (`git_ref_moves`), never from its original base, and never from the live `refs/heads/main` (a
// card turn can move that ref). A recorded base a history rewrite dropped falls back to that merge
// base instead of "could not be checked".
//
// How it could fail (written from the code): the card that merged main is stopped with `rule-file`
// naming main's workflow, and the owner's move to Done is refused; the card's own workflow is let
// through along with main's; or a missing base still reads "could not be checked".
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13 } from "./helpers/phase13";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, pipelineDetail, waitRuns } from "./helpers/pipeline";
import { worktreeRows } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const UI_MS = 15_000;
/** The pipeline off, the pipeline fixtures: owner moves only (`pipe-approve` writes card.txt). */
const NO_PIPELINE_ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR };
const MAIN_WORKFLOW = ".github/workflows/deploy-landing.yml";
const CARD_WORKFLOW = ".github/workflows/card.yml";
const CARD_RULE_COPY = `The card changes rule files, which only the owner may let through: ${CARD_WORKFLOW}.`;
const UNREAD_COPY = "The card's changes could not be checked for rule files and secrets.";
/** Follow-up f4166915e: the rule files main also changed in commits the harness has not recorded. */
const unrecordedHint = (paths: string) =>
  `${paths} also changed on main in commits Aftermath has not recorded (made outside the merge queue and sync), so they still count as the card's change. A card can move main too: check main's log for who changed them before letting them through, or update the card from main once a card merges or main syncs.`;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" })
    .toString()
    .trim();

const writeFile = (dir: string, rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

/** A direct write to the running app's database (WAL; the app keeps running). */
const withDb = <T>(e: P13Env, f: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return f(db);
  } finally {
    db.close();
  }
};

/** The card's active worktree path. */
const worktreeOf = (e: P13Env, cardId: string): string => {
  const w = worktreeRows(e.dataDir).find((r) => r.cardId === cardId && r.state === "active");
  if (w === undefined) throw new Error(`no active worktree for card ${cardId}`);
  return w.path;
};

/**
 * The owner commits a workflow on main (from the owner chat, in the project checkout), the harness
 * records main at that commit (as a landing or pull would, in `git_ref_moves`), and the card's
 * branch merges main.
 */
const ownerWorkflowOnMainThenCardMergesIt = (e: P13Env, tree: string) => {
  const branch = git(e.repo, "rev-parse", "--abbrev-ref", "HEAD");
  writeFile(e.repo, MAIN_WORKFLOW, "on: push\n");
  git(e.repo, "add", MAIN_WORKFLOW);
  const oldSha = git(e.repo, "rev-parse", "HEAD");
  git(e.repo, "commit", "-q", "-m", "owner: deploy workflow");
  const mainSha = git(e.repo, "rev-parse", "HEAD");
  withDb(e, (db) =>
    db
      .prepare("INSERT INTO git_ref_moves (project_id, ref, old_sha, new_sha, reason, at) VALUES (?, ?, ?, ?, 'pull', ?)")
      .run(e.projectId, `refs/heads/${branch}`, oldSha, mainSha, Date.now()),
  );
  git(tree, "merge", "-q", "--no-edit", branch);
  return mainSha;
};

/** A card the first run (pipeline off) parks in Review with only card.txt changed. */
const parkedCard = async (e: P13Env, title: string) => {
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"], PIPELINE_TURN_MS * 4);
  await expect
    .poll(async () => {
      const d = await pipelineDetail(e, c.id);
      return [d.card.column, d.card.badge];
    }, { timeout: UI_MS, ...POLL })
    .toEqual(["review", null]);
  return c;
};

/** Out to Backlog and back into Review: the pipeline-off review entry runs the gates again. */
const reenterReview = async (e: P13Env, cardId: string) => {
  await rpcMove(e.page, cardId, "backlog", 0);
  await rpcMove(e.page, cardId, "review", 0);
  return pipelineDetail(e, cardId);
};

test("gate-main-merge-not-the-cards-change", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  const e = await setupP13(tr, NO_PIPELINE_ENV);
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  const c = await parkedCard(e, "pipe-approve mainmerge");
  const tree = worktreeOf(e, c.id);
  ownerWorkflowOnMainThenCardMergesIt(e, tree);

  // Main's workflow is on the card's branch now, but not the card's change: no stop.
  const d = await reenterReview(e, c.id);
  expect([d.card.column, d.card.badge]).toEqual(["review", null]);
  expect(d.lastError ?? "").not.toContain(MAIN_WORKFLOW);
  await expect(card(e.page, "pipe-approve mainmerge")).not.toHaveAttribute("data-badge", "rule-file");
  await screenshot(e.page, "gate-main-merge", "review-clean");

  // The owner's move to Done is not refused for main's workflow (the 2026-12-15 refusal).
  const moved = await rawRpc(e.page, "MoveCard", { cardId: c.id, toColumn: "done", toIndex: 0 });
  expect(moved.ok).toBe(true);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS, ...POLL }).toBe("done");
  evidence("gate-main-merge-not-the-cards-change", { cardId: c.id, mainWorkflow: MAIN_WORKFLOW, column: "done" });
});

test("gate-main-merge-cards-own-workflow-still-held", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  const e = await setupP13(tr, NO_PIPELINE_ENV);
  const c = await parkedCard(e, "pipe-approve ownworkflow");
  const tree = worktreeOf(e, c.id);
  ownerWorkflowOnMainThenCardMergesIt(e, tree);
  // The card adds its own workflow, and moves the live main ref onto it (a card turn can): the gate
  // never reads that ref, so the card's workflow is still the card's.
  writeFile(tree, CARD_WORKFLOW, "on: push\n");
  git(tree, "add", CARD_WORKFLOW);
  git(tree, "commit", "-q", "-m", "card: workflow");
  git(tree, "update-ref", `refs/heads/${git(e.repo, "rev-parse", "--abbrev-ref", "HEAD")}`, "HEAD");

  const d = await reenterReview(e, c.id);
  expect([d.card.column, d.card.badge]).toEqual(["review", "rule-file"]);
  // Only the card's own workflow is named, never main's. The live main it moved now "changed" the
  // workflow too, so the hint is there, and it never vouches for the file: it sends the owner to
  // main's log first (review round 2).
  expect(d.lastError).toBe(`${CARD_RULE_COPY} ${unrecordedHint(CARD_WORKFLOW)}`);
  expect(d.lastError).not.toContain(": let them through");
  await expect(card(e.page, "pipe-approve ownworkflow")).toHaveAttribute("data-badge", "rule-file", { timeout: UI_MS });
  // The owner's own move to Done is held for the go-ahead.
  const moved = await rawRpc(e.page, "MoveCard", { cardId: c.id, toColumn: "done", toIndex: 0 });
  expect(moved.ok).toBe(false);
  expect((await pipelineDetail(e, c.id)).card.column).toBe("review");
  await screenshot(e.page, "gate-main-merge-own-workflow", "held");
  evidence("gate-main-merge-cards-own-workflow-still-held", { cardId: c.id, stopped: CARD_RULE_COPY });
});

test("gate-missing-base-falls-back-to-merge-base", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  const e = await setupP13(tr, NO_PIPELINE_ENV);
  const c = await parkedCard(e, "pipe-approve gonebase");
  const tree = worktreeOf(e, c.id);
  ownerWorkflowOnMainThenCardMergesIt(e, tree);
  // A history rewrite dropped the card's recorded base.
  const gone = "0123456789abcdef0123456789abcdef01234567";
  withDb(e, (db) => db.prepare("UPDATE worktrees SET base_sha = ? WHERE card_id = ? AND state = 'active'").run(gone, c.id));

  const d = await reenterReview(e, c.id);
  expect([d.card.column, d.card.badge]).toEqual(["review", null]);
  expect(d.lastError ?? "").not.toContain(UNREAD_COPY);
  expect(d.lastError ?? "").not.toContain(MAIN_WORKFLOW);
  await screenshot(e.page, "gate-missing-base", "review-clean");
  evidence("gate-missing-base-falls-back-to-merge-base", { cardId: c.id, recordedBase: gone, badge: d.card.badge });
});

// Follow-up f4166915e: an owner's own commit on main (the owner chat, straight onto main) gets no
// `git_ref_moves` entry. A card that merged it is still held (fail closed), and the refusal says
// why: main changed that workflow in commits Aftermath has not recorded. Once main is recorded (a
// landing or a sync), the same card passes.
test("gate-main-merge-unrecorded-owner-commit-is-named", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  const e = await setupP13(tr, NO_PIPELINE_ENV);
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  const c = await parkedCard(e, "pipe-approve unrecorded");
  const tree = worktreeOf(e, c.id);
  const branch = git(e.repo, "rev-parse", "--abbrev-ref", "HEAD");
  // The harness knows main where it is now (as a landing would have left it)...
  const recorded = git(e.repo, "rev-parse", "HEAD");
  withDb(e, (db) =>
    db
      .prepare("INSERT INTO git_ref_moves (project_id, ref, old_sha, new_sha, reason, at) VALUES (?, ?, ?, ?, 'pull', ?)")
      .run(e.projectId, `refs/heads/${branch}`, recorded, recorded, Date.now()),
  );
  // ...then the owner commits a workflow on main, unrecorded, and the card merges main.
  writeFile(e.repo, MAIN_WORKFLOW, "on: push\n");
  git(e.repo, "add", MAIN_WORKFLOW);
  git(e.repo, "commit", "-q", "-m", "owner: deploy workflow");
  const mainSha = git(e.repo, "rev-parse", "HEAD");
  git(tree, "merge", "-q", "--no-edit", branch);

  const held = await reenterReview(e, c.id);
  expect([held.card.column, held.card.badge]).toEqual(["review", "rule-file"]);
  const copy = `The card changes rule files, which only the owner may let through: ${MAIN_WORKFLOW}. ${unrecordedHint(MAIN_WORKFLOW)}`;
  expect(held.lastError).toBe(copy);
  await expect(card(e.page, "pipe-approve unrecorded")).toHaveAttribute("data-badge", "rule-file", { timeout: UI_MS });
  // The owner's move to Done is still refused (fail closed).
  expect((await rawRpc(e.page, "MoveCard", { cardId: c.id, toColumn: "done", toIndex: 0 })).ok).toBe(false);
  expect((await pipelineDetail(e, c.id)).card.column).toBe("review");
  await screenshot(e.page, "gate-main-merge-unrecorded", "held-with-hint");

  // Main is recorded at the owner's commit (a sync or a landing): the workflow is main's, not the card's.
  withDb(e, (db) =>
    db
      .prepare("INSERT INTO git_ref_moves (project_id, ref, old_sha, new_sha, reason, at) VALUES (?, ?, ?, ?, 'pull', ?)")
      .run(e.projectId, `refs/heads/${branch}`, recorded, mainSha, Date.now()),
  );
  const clean = await reenterReview(e, c.id);
  expect([clean.card.column, clean.card.badge]).toEqual(["review", null]);
  await expect(card(e.page, "pipe-approve unrecorded")).not.toHaveAttribute("data-badge", "rule-file", { timeout: UI_MS });
  expect((await rawRpc(e.page, "MoveCard", { cardId: c.id, toColumn: "done", toIndex: 0 })).ok).toBe(true);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS, ...POLL }).toBe("done");
  evidence("gate-main-merge-unrecorded-owner-commit-is-named", { cardId: c.id, mainWorkflow: MAIN_WORKFLOW, held: copy });
});
