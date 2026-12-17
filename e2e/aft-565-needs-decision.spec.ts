// AFT-565: a card's agent can stop for the owner's decision. Seen on another project: an agent
// followed its card's rule and stopped to wait for the owner; its run ended with an empty diff, the
// card went to Review, the review could only say "changes" on the empty diff, two fix rounds were
// wasted, and the question never reached the owner.
//
// How this can fail (written before the test):
// - the run that asked (board_ask_owner) still goes to Review, and a review run starts;
// - the card stays in In progress but nothing tells the owner: no "Needs you" row, or a row
//   without the agent's question;
// - a run that ended with no change at all still goes to Review;
// - the owner's answer in the card's chat leaves the card waiting, or starts no run.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; no paid model:
// the scripted agent's fixtures (e2e/fixtures/agent/aft-565) are picked by the card's first word.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { sendRpc } from "./helpers/phase9";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13, sleep, START_UNDO_MS, UI_MS } from "./helpers/phase13";
import { pipelineDetail, runsOf, threadOfCard } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const RUN_MS = 60_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = {
  AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-565"),
  AFTERMATH_TEST_PIPELINE_DEFAULT: "on",
};
const QUESTION = "ASK-565: keep the old CSV columns, or switch to the new schema?";
const SILENT_NOTE = "No change: SILENT-565: the card says to wait for the owner, so I stopped here.";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const strip = (e: P13Env) => e.page.getByTestId("needs-you-strip");
const list = (e: P13Env) => e.page.getByTestId("needs-you-list");
const row = (e: P13Env, cardId: string) => list(e).locator(`[data-testid="needs-you-row"][data-card-id="${cardId}"]`);
const openList = async (e: P13Env): Promise<void> => {
  await expect(strip(e)).toBeVisible({ timeout: UI_MS });
  if ((await strip(e).getAttribute("data-open")) !== "true") await e.page.getByTestId("needs-you-toggle").click();
  await expect(list(e)).toBeVisible({ timeout: UI_MS });
};

/** Waits until the card's newest run ended and the card shows `badge`. */
const waitBadge = async (e: P13Env, title: string, badge: string): Promise<void> => {
  await expect(card(e.page, title)).toHaveAttribute("data-badge", badge, { timeout: RUN_MS });
};

test("aft-565-ask-owner-waits-in-needs-you-with-the-question-and-no-review", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const c = await rpcCard(e.page, e.projectId, "askowner export format");
  await rpcMove(e.page, c.id, "in_progress", 0);

  // The agent asked: the card waits in In progress with the question, no review run, no round.
  await waitBadge(e, "askowner export format", "needs-decision");
  // The card itself says so, with the attention mark and the question on hover.
  const badge = card(e.page, "askowner export format").getByTestId("card-badge");
  await expect(badge).toHaveText("Needs your decision");
  await expect(badge).toHaveAttribute("title", QUESTION);
  await expect(badge.getByTestId("card-attention-icon")).toHaveCount(1);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("in_progress");
  expect(d.autoRounds).toBe(0);
  // Past any review's undo window: still no review.
  await sleep(START_UNDO_MS + 1_500);
  const runs = await runsOf(e, c.id);
  expect(runs).toEqual(["first:completed"]);

  // "Needs you" names the card with the agent's question, and its action opens the card.
  await openList(e);
  await expect(row(e, c.id)).toHaveAttribute("data-kind", "needs-decision");
  await expect(row(e, c.id).getByTestId("needs-you-reason")).toHaveText(QUESTION);
  await expect(row(e, c.id).getByTestId("needs-you-action")).toHaveText("Answer");
  await screenshot(e.page, "aft-565-ask-owner-waits-in-needs-you-with-the-question-and-no-review", "needs-you-question");

  // The owner answers in the card's chat: the card no longer waits, and a run starts with the
  // answer as its message (the `silent` fixture: it changes nothing, so it waits again, quoting
  // its last message, and still never goes to Review).
  const threadId = await threadOfCard(e, c.id);
  await sendRpc(e.page, threadId, "silent keep the old CSV columns");
  await expect
    .poll(async () => (await runsOf(e, c.id)).filter((r) => r.startsWith("reply:")).length, { timeout: RUN_MS, ...POLL })
    .toBe(1);
  await expect
    .poll(async () => (await runsOf(e, c.id)).includes("reply:completed"), { timeout: RUN_MS, ...POLL })
    .toBe(true);
  await waitBadge(e, "askowner export format", "needs-decision");
  const after = await pipelineDetail(e, c.id);
  expect(after.card.column).toBe("in_progress");
  expect(after.activity.map((a) => a.text)).toContain("The owner answered: the card's agent runs with the answer");
  await expect(row(e, c.id).getByTestId("needs-you-reason")).toHaveText(SILENT_NOTE);
  expect((await runsOf(e, c.id)).some((r) => r.startsWith("review:"))).toBe(false);
  evidence("aft-565-ask-owner-waits-in-needs-you-with-the-question-and-no-review", { cardId: c.id, runs: await runsOf(e, c.id) });
});

test("aft-565-a-run-with-no-change-waits-for-the-owner-instead-of-review", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, ENV);
  const c = await rpcCard(e.page, e.projectId, "silent rule says wait");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitBadge(e, "silent rule says wait", "needs-decision");
  await sleep(START_UNDO_MS + 1_500);
  const d = await pipelineDetail(e, c.id);
  expect(d.card.column).toBe("in_progress");
  expect(d.autoRounds).toBe(0);
  expect(await runsOf(e, c.id)).toEqual(["first:completed"]);
  await openList(e);
  await expect(row(e, c.id).getByTestId("needs-you-reason")).toHaveText(SILENT_NOTE);
  await screenshot(e.page, "aft-565-a-run-with-no-change-waits-for-the-owner-instead-of-review", "needs-you-no-change");
  evidence("aft-565-a-run-with-no-change-waits-for-the-owner-instead-of-review", { cardId: c.id, runs: await runsOf(e, c.id) });
});
