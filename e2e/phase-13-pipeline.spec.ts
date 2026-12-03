// Kanban agent pipeline: per-column prompt presets appended to a run's system prompt.
//
// How this can fail (written before the code):
// - the owner's edited preset never reaches the run (the adapter's `systemPrompt` has no append),
//   or reaches it as the user message instead of the system prompt;
// - an empty preset sends nothing instead of the shipped default ("Reset to default" is a no-op);
// - a chat turn off any card thread gets a column preset;
// - an implement run is handed `disallowedTools` (only a review run's write tools are disallowed);
// - a preset past 8,000 characters is stored.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; the agent is the
// scripted one, whose `echo-options` fixture replies with the options the real Claude adapter
// handed `query()`. Evidence holds ids, states and flags only, never a preset's text.
//
// The review run (Task 3), how it can fail:
// - a completed In progress run parks in Review and no review starts, or the review runs on the
//   implementer's own thread (a self-review);
// - the reviewer's prompt has no diff to read, or its turn can still edit files;
// - a review that never calls `board_submit_review` passes silently instead of `review-error`;
// - the owner's move during the review's undo window does not cancel it;
// - the switch off still starts reviews; a never-run card moved to Review starts one;
// - a review takes a slot past `maxRunning`, or an agent's own move to Review starts none.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, dragCard, rpcCard, rpcDetailed, rpcMove, threadsOf, workspace } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { createThread, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, newP13Tracker, p13, setupP13, setWindowSize, sleep, START_UNDO_MS, UI_MS, WINDOW_WIDE } from "./helpers/phase13";
import {
  echoOf,
  getPresets,
  PIPELINE_ENV,
  PIPELINE_FIXTURES_DIR,
  PIPELINE_TURN_MS,
  pipelineDetail,
  prompts,
  runsOf,
  setBoardSettings,
  setPresets,
  threadOfCard,
  waitRuns,
} from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const PRESET_MAX_CHARS = 8_000;
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
const REVIEW_NO_VERDICT_COPY = "The review ended without a verdict.";
const REVIEW_DISALLOWED_SORTED = ["Edit", "MultiEdit", "NotebookEdit", "Write"];
const VERDICT_INSTRUCTION = "End by calling board_submit_review exactly once.";
/** Two runs (an implement run, then its review), each behind an undo window. */
const PIPELINE_MS = PIPELINE_TURN_MS * 3;

/** The title of a thread of the project, read from the workspace. */
const threadTitle = async (page: Parameters<typeof workspace>[0], projectId: string, threadId: string) =>
  (threadsOf(await workspace(page), projectId).find((t) => t.id === threadId) as { title?: string } | undefined)?.title;
const titlesOf = async (page: Parameters<typeof workspace>[0], projectId: string) =>
  threadsOf(await workspace(page), projectId).map((t) => (t as { title?: string }).title ?? "");

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("pipeline-preset-reaches-run", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 4);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await setWindowSize(e, WINDOW_WIDE);

  // The owner's Implement preset reaches the card's run as the system-prompt append.
  await setPresets(e.page, e.projectId, { implement: "PRESET-IMPLEMENT-7" });
  const c = await rpcCard(e.page, e.projectId, "echo-options preset");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  await waitTurnEnd(e.dataDir, threadId, undefined, PIPELINE_TURN_MS);
  const echo = echoOf(e, threadId);
  expect(echo.systemAppend).toBe("PRESET-IMPLEMENT-7");
  expect(echo.disallowedTools).toBeNull();

  const read = await getPresets(e.page, e.projectId);
  expect(read.implement).toBe("PRESET-IMPLEMENT-7");
  expect(read.review).toBe("");
  expect(read.test).toBe("");
  expect(read.defaults.implement).toContain("commit");
  expect(read.defaults.review).toContain("board_submit_review");

  // Too long: refused, nothing written.
  const tooLong = await rpcDetailed(e.page, "SetBoardPresets", { projectId: e.projectId, implement: "x".repeat(PRESET_MAX_CHARS + 1) });
  expect(tooLong.ok).toBe(false);
  expect(tooLong.ok ? null : tooLong.tag).toBe("CardInvalid");
  expect(tooLong.ok ? null : tooLong.error?.reason).toBe("preset");
  expect((await getPresets(e.page, e.projectId)).implement).toBe("PRESET-IMPLEMENT-7");

  // "Reset to default" (an empty preset): the next run gets the shipped default.
  const reset = await setPresets(e.page, e.projectId, { implement: "" });
  expect(reset.implement).toBe("");
  const d = await rpcCard(e.page, e.projectId, "echo-options reset");
  await rpcMove(e.page, d.id, "in_progress", 0);
  const resetThread = await threadOfCard(e, d.id);
  await waitTurnEnd(e.dataDir, resetThread, undefined, PIPELINE_TURN_MS);
  expect(echoOf(e, resetThread).systemAppend).toBe(reset.defaults.implement);

  // A chat turn off any card thread gets no preset.
  const chat = await createThread(e.page, e.projectId, "plain chat");
  const turn = await sendRpc(e.page, chat.id, "echo-options plain");
  await waitTurnEnd(e.dataDir, chat.id, turn, PIPELINE_TURN_MS);
  const plain = echoOf(e, chat.id);
  expect(plain.systemAppend).toBeNull();
  expect(plain.disallowedTools).toBeNull();

  await screenshot(e.page, "pipeline-preset-reaches-run", "board");
  evidence("pipeline-preset-reaches-run", {
    cardId: c.id,
    presetReachedRun: true,
    disallowedTools: echo.disallowedTools,
    tooLong: tooLong.ok ? "ok" : tooLong.tag,
    resetGetsDefault: true,
    plainChatAppend: plain.systemAppend,
  });
});

test("pipeline-review-starts-on-completion", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve one");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["review:completed", "first:completed"]);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.card.badge).toBeNull();
  expect(d.review?.report?.verdict).toBe("approve");
  expect(d.review?.report?.findings).toEqual([]);
  const reviewThread = d.review!.threadId!;
  expect(reviewThread).not.toBeNull();
  expect(reviewThread).not.toBe(d.card.threadId);
  expect(await threadTitle(e.page, e.projectId, reviewThread)).toBe("Review: pipe-approve one");
  const first = prompts(e, reviewThread)[0] ?? "";
  expect(first.startsWith("pipe-approve one")).toBe(true);
  expect(first).toContain(`git diff ${d.worktree!.baseSha}`);
  expect(first.endsWith(VERDICT_INSTRUCTION)).toBe(true);
  const lines = d.activity.map((a) => a.text);
  expect(lines).toContain("Review started");
  expect(lines).toContain("Review approved");
  await screenshot(e.page, "pipeline-review-starts-on-completion", "board");
  evidence("pipeline-review-starts-on-completion", {
    cardId: c.id,
    runs: await runsOf(e, c.id),
    verdict: d.review?.report?.verdict ?? null,
    ownThread: reviewThread !== d.card.threadId,
  });
});

test("pipeline-review-missing-verdict", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-silent one");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  await expect(card(e.page, "pipe-silent one")).toHaveAttribute("data-badge", "review-error", { timeout: UI_MS });
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.lastError).toBe(REVIEW_NO_VERDICT_COPY);
  expect(d.review?.state).toBe("failed");
  expect(d.review?.report).toBeNull();
  expect(d.review?.error).toBe(REVIEW_NO_VERDICT_COPY);
  evidence("pipeline-review-missing-verdict", { cardId: c.id, badge: "review-error", runs: await runsOf(e, c.id) });
});

test("pipeline-review-owner-override", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  await setWindowSize(e, WINDOW_WIDE);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve two");
  await dragCard(e.page, "pipe-approve two", "in_progress", 0);
  // Completed: in Review, its review in its undo window.
  await waitRuns(e, c.id, ["review:pending", "first:completed"]);
  await rpcMove(e.page, c.id, "todo", 0);
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, c.id)).toEqual(["review:cancelled", "first:completed"]);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("todo");
  expect(await titlesOf(e.page, e.projectId)).not.toContain("Review: pipe-approve two");
  evidence("pipeline-review-owner-override", { cardId: c.id, runs: await runsOf(e, c.id), reviewThread: false });
});

test("pipeline-review-reads-only", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "echo-options review");
  await rpcMove(e.page, c.id, "in_progress", 0);
  // The echo submits no verdict: the review fails, after its turn echoed its options.
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  const d = await pipelineDetail(e, c.id);
  const reviewEcho = echoOf(e, d.review!.threadId!);
  expect([...(reviewEcho.disallowedTools ?? [])].sort()).toEqual(REVIEW_DISALLOWED_SORTED);
  const presets = await getPresets(e.page, e.projectId);
  expect(reviewEcho.systemAppend).toBe(presets.defaults.review);
  // The implementer's own turn on the card's thread is never restricted.
  const implementEcho = echoOf(e, d.card.threadId!);
  expect(implementEcho.disallowedTools).toBeNull();
  expect(implementEcho.systemAppend).toBe(presets.defaults.implement);
  evidence("pipeline-review-reads-only", {
    cardId: c.id,
    reviewDisallowed: [...(reviewEcho.disallowedTools ?? [])].sort(),
    reviewPreset: "default",
    implementDisallowed: implementEcho.disallowedTools,
  });
});

test("pipeline-switch-off", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  const settings = await setBoardSettings(e.page, { autoPipeline: false });
  expect(settings.autoPipeline).toBe(false);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve three");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS }).toBe("review");
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, c.id)).toEqual(["first:completed"]);
  expect((await pipelineDetail(e, c.id)).review).toBeNull();
  evidence("pipeline-switch-off", { cardId: c.id, runs: await runsOf(e, c.id) });
});

test("pipeline-review-needs-a-run", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve four");
  await rpcMove(e.page, c.id, "review", 0);
  await sleep(PAST_WINDOW_MS);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.runs).toEqual([]);
  expect(d.worktree).toBeNull();
  expect(d.card.badge).toBeNull();
  expect(d.review).toBeNull();
  evidence("pipeline-review-needs-a-run", { cardId: c.id, runs: 0, worktree: null, badge: null });
});

test("pipeline-review-queues", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  await setBoardSettings(e.page, { maxRunning: 1 });
  const c = await rpcCard(e.page, e.projectId, "pipe-approve five");
  const hang = await rpcCard(e.page, e.projectId, "hang slot");
  // The approve card takes the one slot; the hang card queues behind it, and takes the slot as
  // soon as the approve card's run ends, so the review that run requests waits.
  await rpcMove(e.page, c.id, "in_progress", 0);
  await rpcMove(e.page, hang.id, "in_progress", 1);
  await waitRuns(e, hang.id, ["first:running"]);
  await expect
    .poll(
      async () => {
        const d = await pipelineDetail(e, c.id);
        return [d.card.column, d.card.badge, d.card.queuePosition, d.runs[0]?.kind ?? null];
      },
      { timeout: PIPELINE_TURN_MS * 2, intervals: [250] },
    )
    .toEqual(["review", "queued", 1, "review"]);
  await sleep(PAST_WINDOW_MS);
  expect((await runsOf(e, c.id))[0]).toBe("review:queued");
  const stopped = await rawRpc(e.page, "StopCard", { cardId: hang.id });
  expect(stopped.ok).toBe(true);
  await waitRuns(e, c.id, ["review:completed", "first:completed"]);
  evidence("pipeline-review-queues", { cardId: c.id, queuedBehindSlot: true, runs: await runsOf(e, c.id) });
});

test("pipeline-self-move-starts-review", async () => {
  test.setTimeout(PIPELINE_MS);
  const e = await setupP13(tr, PIPELINE_ENV);
  await setBoardSettings(e.page, { agentsManageCards: true });
  const c = await rpcCard(e.page, e.projectId, "pipe-selfmove one");
  await rpcMove(e.page, c.id, "in_progress", 0);
  // Its review runs the same fixture: a review turn gets no board tools (the reviewer only
  // reads), so both board calls fail there and no verdict comes: the review ends as an error.
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  await expect(card(e.page, "pipe-selfmove one")).toHaveAttribute("data-badge", "review-error", { timeout: UI_MS });
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.review?.threadId).not.toBe(d.card.threadId);
  const reviewResults = storedEvents(e.dataDir, d.review!.threadId!).filter((ev) => ev.type === "tool-result");
  expect(reviewResults.length).toBe(2);
  for (const r of reviewResults) {
    expect(r.body.isError).toBe(true);
    expect(String(r.body.output)).toBe("no aftermath-board server on this turn");
  }
  evidence("pipeline-self-move-starts-review", { cardId: c.id, runs: await runsOf(e, c.id), reviewBoardTools: false });
});

test("pipeline-retry-review", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-silent retry");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  const before = (await pipelineDetail(e, c.id)).review!.threadId!;
  const resumed = await rawRpc(e.page, "ResumeCard", { cardId: c.id });
  expect(resumed.ok).toBe(true);
  const start = (resumed.ok ? resumed.value : null) as { start: { undoMs: number } | null } | null;
  expect(start?.start?.undoMs).toBe(0);
  await waitRuns(e, c.id, ["review:failed", "review:failed", "first:completed"]);
  const d = await pipelineDetail(e, c.id);
  expect(d.review!.threadId).not.toBe(before);
  expect(d.review!.threadId).not.toBe(d.card.threadId);
  expect(d.card.badge).toBe("review-error");
  evidence("pipeline-retry-review", { cardId: c.id, runs: await runsOf(e, c.id), newThread: true, undoMs: 0 });
});

test("pipeline-review-start-fails", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve broken");
  await rpcMove(e.page, c.id, "in_progress", 0);
  // Completed, its review in its window: the worktree folder goes, so the review cannot start.
  await waitRuns(e, c.id, ["review:pending", "first:completed"]);
  rmSync((await pipelineDetail(e, c.id)).worktree!.path, { recursive: true, force: true });
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  await expect(card(e.page, "pipe-approve broken")).toHaveAttribute("data-badge", "review-error", { timeout: UI_MS });
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.lastError).toBe("The worktree folder is missing.");
  expect(d.review?.threadId).toBeNull();
  // Retry review is offered for it (it fails the same way while the folder is gone).
  const resumed = await rawRpc(e.page, "ResumeCard", { cardId: c.id });
  expect(resumed.ok).toBe(true);
  await waitRuns(e, c.id, ["review:failed", "review:failed", "first:completed"]);
  expect((await pipelineDetail(e, c.id)).card.badge).toBe("review-error");
  evidence("pipeline-review-start-fails", { cardId: c.id, badge: "review-error", retryAccepted: true });
});

test("pipeline-retry-after-undo", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  const c = await rpcCard(e.page, e.projectId, "pipe-approve undone");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["review:pending", "first:completed"]);
  const pending = (await pipelineDetail(e, c.id)).runs[0]!;
  expect((await rawRpc(e.page, "UndoStart", { cardId: c.id, runId: pending.id })).ok).toBe(true);
  await waitRuns(e, c.id, ["review:cancelled", "first:completed"]);
  const before = await pipelineDetail(e, c.id);
  expect(before.card.column).toBe("review");
  expect(before.card.badge).toBeNull();
  // No attention flag, but the review never ran: Retry review starts it.
  const resumed = await rawRpc(e.page, "ResumeCard", { cardId: c.id });
  expect(resumed.ok).toBe(true);
  await waitRuns(e, c.id, ["review:completed", "review:cancelled", "first:completed"]);
  expect((await pipelineDetail(e, c.id)).review?.report?.verdict).toBe("approve");
  evidence("pipeline-retry-after-undo", { cardId: c.id, runs: await runsOf(e, c.id) });
});

test("pipeline-review-changed-worktree", async () => {
  test.setTimeout(PIPELINE_MS * 2);
  const e = await setupP13(tr, PIPELINE_ENV);
  // The pipeline is off: the implement run ends in Review with no review.
  await setBoardSettings(e.page, { autoPipeline: false });
  const c = await rpcCard(e.page, e.projectId, "pipe-approve tamper");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS }).toBe("review");
  // Its title picks the tampering fixture for the review thread's first prompt.
  const renamed = await rawRpc(e.page, "UpdateCard", { cardId: c.id, title: "pipe-tamper tamper" });
  expect(renamed.ok).toBe(true);
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, c.id, "todo", 0);
  await rpcMove(e.page, c.id, "review", 0);
  await waitRuns(e, c.id, ["review:failed", "first:completed"]);
  await expect(card(e.page, "pipe-tamper tamper")).toHaveAttribute("data-badge", "review-error", { timeout: UI_MS });
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("review");
  expect(d.lastError).toBe("The reviewer changed the worktree.");
  expect(d.review?.state).toBe("failed");
  expect(d.review?.error).toBe("The reviewer changed the worktree.");
  // The verdict was submitted and stays stored; nothing was reverted.
  expect(d.review?.report?.verdict).toBe("approve");
  expect(existsSync(join(d.worktree!.path, "tamper.txt"))).toBe(true);
  evidence("pipeline-review-changed-worktree", {
    cardId: c.id,
    badge: "review-error",
    reportStored: true,
    reverted: false,
    runs: await runsOf(e, c.id),
  });
});
