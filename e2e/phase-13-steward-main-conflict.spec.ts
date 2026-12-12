// Steward (2026-12-12): a conflict with main that appears while a card is in Review starts the
// steward's resolve run (no fix round spent), and the agent's uncommitted leftovers are saved as a
// commit before the update instead of the run going on with the old base. The steward makes at most
// two resolve runs per main commit; when they do not resolve it, the card waits for the owner.
//
// How this can fail (written before the code):
// - the Review run's update from main skips the worktree with "uncommitted changes, uses the old
//   base" (the scripted implement run leaves card.txt uncommitted), so no conflict is ever seen;
// - the conflict leaves the card on `main-conflict` in Review with no resolve run;
// - the resolve run counts a fix round (`autoRounds` > 0);
// - the steward never stops (a third resolve run on the same main commit);
// - Metrics counts the main-conflict stall as the owner's.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13 as setupP13Base } from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, setBoardSettings, waitRuns } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const STEWARD_MS = PIPELINE_TURN_MS * 12;
const SAVE_SUBJECT = "Aftermath: save uncommitted changes before updating from main";

type Stall = { reason: string; clearedAt: string | null; ownerActed: boolean };

/** Normal risk, so an approve would go to Test (the fixtures change only card.txt). */
const withNormalRisk = (e: P13Env): P13Env => {
  writeFileSync(join(e.repo, ".aftermath-risk.json"), `${JSON.stringify({ default: "normal" })}\n`);
  execFileSync("git", ["add", ".aftermath-risk.json"], { cwd: e.repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "risk policy"], { cwd: e.repo });
  return e;
};

async function stallsOf(e: P13Env, title: string): Promise<Stall[]> {
  const exit = await rpcDetailed(e.page, "BoardMetrics", { projectId: e.projectId });
  if (!exit.ok) throw new Error(`BoardMetrics failed: ${exit.tag}`);
  const cards = (exit.value as { cards: { title: string; stalls: Stall[] }[] }).cards;
  return cards.find((c) => c.title === title)?.stalls ?? [];
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("steward-conflict-in-review-resolve-run-no-round", async () => {
  test.setTimeout(STEWARD_MS);
  const e = withNormalRisk(await setupP13Base(tr, PIPELINE_ENV));
  const title = "pipe-approve steward conflict";
  // The pipeline off: the implement run ends in Review with no review run (the card waits there).
  await setBoardSettings(e.page, { autoPipeline: false });
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: PIPELINE_TURN_MS, ...POLL }).toBe("review");

  // While the card sits in Review, main takes a card.txt of its own: merging main now conflicts.
  writeFileSync(join(e.repo, "card.txt"), "main's own card.txt\n");
  git(e.repo, "add", "card.txt");
  git(e.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main changes card.txt");
  const mainSha = git(e.repo, "rev-parse", "HEAD");

  // The pipeline on; the owner sends the card through Review again (Backlog, then Review): its
  // review run updates from main first.
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, c.id, "backlog", 0);
  await rpcMove(e.page, c.id, "review", 0);

  const stewardLine = `Merging ${git(e.repo, "symbolic-ref", "--short", "HEAD")} (${mainSha.slice(0, 7)}) conflicts → automatic run to resolve it`;
  // The resolve run: the card to In progress with a fix run, no round counted.
  await expect
    .poll(async () => (await pipelineDetail(e, c.id)).activity.map((a) => a.text).includes(stewardLine), { timeout: PIPELINE_TURN_MS * 2, ...POLL })
    .toBe(true);
  const first = await pipelineDetail(e, c.id);
  expect(first.autoRounds).toBe(0);
  expect(first.runs.some((r) => r.kind === "fix")).toBe(true);
  // The implement run's uncommitted card.txt was saved as a commit before the update, never left behind.
  const activity = first.activity.map((a) => a.text);
  expect(activity.some((t) => t.startsWith("Saved the worktree's uncommitted changes"))).toBe(true);
  expect(activity.some((t) => t.includes("the run uses the old base"))).toBe(false);
  const worktree = (first.worktree as { path: string } | null)?.path ?? "";
  expect(worktree).not.toBe("");
  expect(git(worktree, "log", "--format=%s").split("\n")).toContain(SAVE_SUBJECT);
  await screenshot(e.page, "steward-conflict-in-review-resolve-run-no-round", "resolve-run");

  // The scripted agent never resolves it: after two resolve runs on this main commit the card
  // waits for the owner with `main-conflict`, still with no round spent.
  await expect
    .poll(
      async () => {
        const d = await pipelineDetail(e, c.id);
        return [d.card.column, d.card.badge, d.activity.filter((a) => a.text === stewardLine).length];
      },
      { timeout: STEWARD_MS - PIPELINE_TURN_MS * 4, ...POLL },
    )
    .toEqual(["review", "main-conflict", 2]);
  const last = await pipelineDetail(e, c.id);
  expect(last.autoRounds).toBe(0);
  expect(last.runs.filter((r) => r.kind === "fix")).toHaveLength(2);
  // Metrics: the steward's stalls cleared with no owner action; the last one is the owner's to clear.
  const stalls = (await stallsOf(e, title)).filter((s) => s.reason === "main-conflict");
  expect(stalls.length).toBeGreaterThanOrEqual(2);
  for (const s of stalls.filter((st) => st.clearedAt !== null)) expect(s.ownerActed).toBe(false);
  await screenshot(e.page, "steward-conflict-in-review-resolve-run-no-round", "owner");
  evidence("steward-conflict-in-review-resolve-run-no-round", {
    cardId: c.id,
    mainSha,
    resolveRuns: 2,
    autoRounds: last.autoRounds,
    saved: true,
  });
});
