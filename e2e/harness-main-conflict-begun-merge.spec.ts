// Harness 2026-12-15 (card "agents report the sandbox blocked something the task needs"): when merging
// main into a card's branch conflicts, the In progress (resolve) run used to be told to run
// `git merge <main>` itself, inside the sandbox. The sandbox denies writes to the worktree's
// `.github/workflows`, so once main added a workflow the agent's merge died with "fatal: cannot create
// directory at '.github': Operation not permitted" and left main's changes half applied. The harness
// now begins that merge itself, outside the sandbox (`git merge --no-commit`): main's files, its
// workflows included, are on disk, MERGE_HEAD is main's commit, and the run's note says to resolve the
// conflicts and commit, never to merge again. A later run finds the merge still in progress and picks
// it up again: nothing is saved over it.
// Follow-up (card "Steward's resolve-run text still tells the agent to run `git merge` in the
// sandbox"): the steward's own resolve-run body, sent after that note, said "Run `git merge <sha>`"
// too; it now says to finish the merge Aftermath began (`git status`, `git add`, `git commit --no-edit`).
//
// How it could fail (written from the code): the harness's note on the resolve run still says "Run `git merge`";
// the worktree has no MERGE_HEAD and no `.github/workflows` from main; a later update saves the
// half-merged tree as "the agent's uncommitted changes"; the card never reaches `main-conflict`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, git, rpcCard, rpcMove } from "./helpers/board";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13 } from "./helpers/phase13";
import { storedEvents } from "./helpers/phase9";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, setBoardSettings, waitRuns } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const RUN_MS = PIPELINE_TURN_MS * 12;
const UI_MS = 15_000;
const MAIN_WORKFLOW = ".github/workflows/release-mac.yml";
const STARTED_NOTE = "Aftermath has already started that merge in this worktree";
const OLD_NOTE = "Run `git merge";
/** The steward's resolve-run body when its update began the merge (`resolveRunReport`). */
const STEWARD_BODY = "Aftermath has already begun that merge";
const SAVED_LINE = "Saved the worktree's uncommitted changes";

/** Normal risk, so the card goes through the pipeline as the steward's own spec does. */
const withNormalRisk = (e: P13Env): P13Env => {
  writeFileSync(join(e.repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", ".aftermath-risk.json"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "risk policy"], { cwd: e.repo });
  return e;
};

/** The user messages the card's thread holds (what each run was sent). */
const sentTexts = (e: P13Env, threadId: string | null): string[] =>
  threadId === null
    ? []
    : storedEvents(e.dataDir, threadId)
        .filter((ev) => ev.type === "user-message")
        .map((ev) => String(ev.body.text ?? ""));

/** Whether the worktree is in the middle of merging `sha` (MERGE_HEAD), read without failing. */
const mergeHeadIs = (tree: string, sha: string): boolean => {
  try {
    return git(tree, "rev-parse", "-q", "--verify", "MERGE_HEAD") === sha;
  } catch {
    return false;
  }
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("main-conflict-harness-begins-the-merge-with-mains-workflows", async () => {
  test.setTimeout(RUN_MS);
  const e = withNormalRisk(await setupP13(tr, PIPELINE_ENV));
  const title = "pipe-approve begun merge";
  // The pipeline off: the implement run ends in Review with no review run (the card waits there).
  await setBoardSettings(e.page, { autoPipeline: false });
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: PIPELINE_TURN_MS, ...POLL }).toBe("review");

  // Meanwhile main adds a workflow (a path the sandbox guards) and a card.txt of its own: merging
  // main now conflicts, and the merge has to write .github/workflows.
  mkdirSync(join(e.repo, ".github/workflows"), { recursive: true });
  writeFileSync(join(e.repo, MAIN_WORKFLOW), "on: push\n");
  writeFileSync(join(e.repo, "card.txt"), "main's own card.txt\n");
  git(e.repo, "add", ".github", "card.txt");
  git(e.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main: release workflow, card.txt");
  const mainSha = git(e.repo, "rev-parse", "HEAD");
  const mainBranch = git(e.repo, "symbolic-ref", "--short", "HEAD");

  // The pipeline on; the owner sends the card through Review again: its review run updates from
  // main first, conflicts, and the steward starts an In progress resolve run.
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, c.id, "backlog", 0);
  await rpcMove(e.page, c.id, "review", 0);

  // The resolve run was sent the note that the merge is already begun, never "Run `git merge`"
  // (neither in the note nor in the steward's body after it).
  await expect
    .poll(async () => sentTexts(e, (await pipelineDetail(e, c.id)).card.threadId).some((t) => t.includes(STARTED_NOTE)), {
      timeout: PIPELINE_TURN_MS * 3,
      ...POLL,
    })
    .toBe(true);
  const sent = sentTexts(e, (await pipelineDetail(e, c.id)).card.threadId).filter((t) => t.includes(STARTED_NOTE));
  for (const t of sent) {
    // The harness's note is the message's first paragraph; the steward's own body follows it.
    expect(t.startsWith("Before anything else:")).toBe(true);
    const note = t.slice(0, t.indexOf("\n\n") < 0 ? t.length : t.indexOf("\n\n"));
    expect(note).toContain(STARTED_NOTE);
    expect(note).not.toContain(OLD_NOTE);
    expect(note).toContain(mainSha);
    // Card "Steward's resolve-run text still tells the agent to run `git merge`": the steward's
    // body after the note agrees with it. Nowhere in the message is the agent told to merge.
    expect(t).not.toContain(OLD_NOTE);
  }
  // The steward's resolve run (its fix body) says to finish the merge Aftermath began.
  const steward = sent.filter((t) => t.includes(STEWARD_BODY));
  expect(steward.length).toBeGreaterThan(0);
  for (const t of steward) {
    expect(t).toContain("`git status`");
    expect(t).toContain("`git add`");
    expect(t).toContain("`git commit --no-edit`");
    expect(t).toContain(mainSha.slice(0, 7));
  }

  // The worktree is mid-merge with main: MERGE_HEAD is main's commit, main's workflow is on disk
  // (written outside the sandbox), and the card's branch itself did not move onto main.
  const tree = ((await pipelineDetail(e, c.id)).worktree as { path: string } | null)?.path ?? "";
  expect(tree).not.toBe("");
  expect(mergeHeadIs(tree, mainSha)).toBe(true);
  expect(existsSync(join(tree, MAIN_WORKFLOW))).toBe(true);
  expect(readFileSync(join(tree, MAIN_WORKFLOW), "utf8")).toBe("on: push\n");
  expect(() => git(e.repo, "merge-base", "--is-ancestor", mainSha, git(tree, "rev-parse", "HEAD"))).toThrow();
  await screenshot(e.page, "main-conflict-begun-merge", "resolve-run");

  // The scripted agent never resolves it: the steward gives up and the card waits for the owner on
  // `main-conflict`. The merge in progress was picked up again each time, never saved over: the
  // implement run's leftovers were saved once, before the merge began, and never again.
  await expect
    .poll(
      async () => {
        const d = await pipelineDetail(e, c.id);
        return [d.card.column, d.card.badge];
      },
      { timeout: RUN_MS - PIPELINE_TURN_MS * 5, ...POLL },
    )
    .toEqual(["review", "main-conflict"]);
  const last = await pipelineDetail(e, c.id);
  const activity = last.activity.map((a) => a.text);
  expect(activity.filter((t) => t.startsWith(SAVED_LINE))).toHaveLength(1);
  expect(activity.some((t) => t.includes(`Merging ${mainBranch} (${mainSha.slice(0, 7)}) conflicts`))).toBe(true);
  expect(mergeHeadIs(tree, mainSha)).toBe(true);
  expect(existsSync(join(tree, MAIN_WORKFLOW))).toBe(true);
  expect(last.autoRounds).toBe(0);
  // What the owner sees: the card on the board with its main-conflict badge.
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "main-conflict", { timeout: UI_MS });
  await screenshot(e.page, "main-conflict-begun-merge", "owner");
  evidence("main-conflict-harness-begins-the-merge-with-mains-workflows", {
    cardId: c.id,
    mainSha,
    worktree: tree,
    mainWorkflowOnDisk: true,
    notesSent: sent.length,
  });
});
