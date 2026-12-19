// AFT-608: a card cannot hand in work its checks never ran. Seen on another project: ROV-2 reached
// Code Review with a test that had never run and had a trivial bug (200 vs 201). Now, before a
// card's implement or fix run hands it to Review, the harness itself runs the project's fast checks
// (the Merge stage's list) on the card's worktree; failed, the card stays in In progress and a fix
// run gets their output; after a capped number of refusals in a row it is handed in anyway, the
// failures shown to the reviewer.
//
// How this can fail (written before the test):
// - the card goes to Review although its checks fail (no check ran, or its failure was ignored);
// - the card stays in In progress but no fix run starts, or the fix run's prompt lacks the output;
// - a refusal spends a review round;
// - a check that can never pass loops: fix run after fix run, the card never reaches Review;
// - once the fix makes the checks pass, the card still does not go on to Review.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; no paid model:
// the scripted agent's fixtures (e2e/fixtures/agent/aft-608) are picked by the prompt's first word
// (`handin` for the card's run, `You` for a fix run: its prompt opens "You ended your turn…").
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, prompts, setupP13 } from "./helpers/phase13";
import { pipelineDetail, runsOf } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const RUN_MS = 120_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = {
  AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-608"),
  AFTERMATH_TEST_PIPELINE_DEFAULT: "on",
};
/** What the failing check prints: the agent and the reviewer must see it. */
const CHECK_OUTPUT = "expected 201, got 200";
/** Passes once the fix run committed `fixed.txt`. */
const FIXABLE_CHECK = `sh -c 'test -f fixed.txt || { echo "${CHECK_OUTPUT}"; exit 1; }'`;
/** Never passes. */
const BROKEN_CHECK = `sh -c 'echo "${CHECK_OUTPUT}"; exit 1'`;

const REFUSED = "Checks failed at hand-in";
const PASSED = "Checks passed at hand-in → Code Review";
const FAILING = "Handed in with failing checks";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** The project's merge checks: the list the hand-in runs too. */
const setChecks = async (e: P13Env, checks: string[]): Promise<void> => {
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, checks, auto: false })).ok).toBe(true);
};

const activity = async (e: P13Env, cardId: string): Promise<string[]> =>
  (await pipelineDetail(e, cardId)).activity.map((a) => a.text);

test("aft-608-failing-checks-keep-the-card-in-progress-until-its-fix-passes-them", async () => {
  test.setTimeout(300_000);
  const e = await setupP13(tr, ENV);
  await setChecks(e, [FIXABLE_CHECK]);
  const title = "handin the order total";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);

  // The card's run committed a change, but its checks failed: it stays in In progress, with the
  // refusal in its activity, and a fix run starts (no review run, no round).
  await expect.poll(async () => (await activity(e, c.id)).some((l) => l.startsWith(REFUSED)), { timeout: RUN_MS, ...POLL }).toBe(true);
  const refused = await pipelineDetail(e, c.id);
  expect(refused.card.column).toBe("in_progress");
  expect(refused.autoRounds).toBe(0);
  expect((await runsOf(e, c.id)).some((r) => r.startsWith("review:"))).toBe(false);
  await expect(card(e.page, title)).toHaveAttribute("data-column", "in_progress");

  // The fix run is told what failed, with the check's own output.
  await expect.poll(async () => (await runsOf(e, c.id)).some((r) => r.startsWith("fix:")), { timeout: RUN_MS, ...POLL }).toBe(true);
  const threadId = refused.card.threadId ?? "";
  await expect
    .poll(async () => (await prompts(e, threadId)).some((p) => p.includes(CHECK_OUTPUT) && p.includes("You ended your turn")), {
      timeout: RUN_MS,
      ...POLL,
    })
    .toBe(true);

  // Its fix makes the checks pass: the card is handed in to Code Review.
  await expect.poll(async () => (await activity(e, c.id)).includes(PASSED), { timeout: RUN_MS, ...POLL }).toBe(true);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: RUN_MS, ...POLL }).not.toBe("in_progress");
  await expect(card(e.page, title)).not.toHaveAttribute("data-column", "in_progress");
  const lines = await activity(e, c.id);
  expect(lines.filter((l) => l.startsWith(REFUSED))).toHaveLength(1);
  expect(lines.some((l) => l.startsWith(FAILING))).toBe(false);
  await screenshot(e.page, "aft-608-failing-checks-keep-the-card-in-progress-until-its-fix-passes-them", "handed-in");
  evidence("aft-608-failing-checks-keep-the-card-in-progress-until-its-fix-passes-them", { cardId: c.id, runs: await runsOf(e, c.id), lines });
});

test("aft-608-a-check-that-never-passes-is-capped-then-handed-in-with-its-failures", async () => {
  test.setTimeout(300_000);
  const e = await setupP13(tr, ENV);
  await setChecks(e, [BROKEN_CHECK]);
  const title = "handin the broken check";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);

  // Two refusals in a row (the card's run, then its fix run), then it is handed in anyway: no loop.
  await expect.poll(async () => (await activity(e, c.id)).some((l) => l.startsWith(FAILING)), { timeout: RUN_MS * 2, ...POLL }).toBe(true);
  const lines = await activity(e, c.id);
  expect(lines.filter((l) => l.startsWith(REFUSED))).toHaveLength(2);
  expect(lines.find((l) => l.startsWith(FAILING))).toContain("after 2 tries");
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: RUN_MS, ...POLL }).not.toBe("in_progress");
  await expect(card(e.page, title)).not.toHaveAttribute("data-column", "in_progress");
  // Exactly the capped fix runs: two refusals, two fix runs, never a third.
  const runs = await runsOf(e, c.id);
  expect(runs.filter((r) => r.startsWith("fix:"))).toHaveLength(2);
  await screenshot(e.page, "aft-608-a-check-that-never-passes-is-capped-then-handed-in-with-its-failures", "handed-in-failing");
  evidence("aft-608-a-check-that-never-passes-is-capped-then-handed-in-with-its-failures", { cardId: c.id, runs, lines });
});
