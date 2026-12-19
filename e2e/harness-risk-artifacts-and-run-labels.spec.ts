// AFT-595 (Rovenue): a screenshot named `billing-….png` made a card strict, because the risk
// policy's sensitive floor matched every path segment, artifacts included. Separately, a bug
// card's run with its fix undone, meant to fail, was read as the card's final result because
// nothing said which run it was.
//
// Here, the real app:
// - a card whose change is only run artifacts with sensitive names (a billing screenshot, an
//   auth-flow report) is read as light ("images and run artifacts"), and its board chip says so;
// - a bug card's `board_run_e2e` calls say what each run was (a control run without the fix,
//   then the card's run), in the tool's answer and on the drawer's activity lines.
//
// How it could fail (written before the code): the risk read still hits the billing/auth floor
// (the card shows "Strict change" and its Risk line says "auth, credentials, billing…"); or the
// activity and the answer say only "Ran its affected e2e tests", so the two runs read the same.
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { PIPELINE_ENV } from "./helpers/pipeline";
import { storedEvents, waitTurnEnd } from "./helpers/phase9";
import { detailOf, disposeP13, newP13Tracker, p13, setupP13, setupP13E2e, TEST_RUN_MS, UI_MS, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const TOOL = "mcp__aftermath-board__board_run_e2e";

/** The server's own copy (risk-policy.ts `riskLine`, precheck.ts `PRECHECK_RUN_LABEL_COPY`) and the web's chip. */
const COPY = {
  riskLine: "Risk: light — images and run artifacts (2 files)",
  lightChip: "Light change",
  controlRun: "Control run without the fix",
  cardsRun: "Card's run",
  ranSuffix: ": ran its affected e2e tests before review (asked by Claude): ",
} as const;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const activityOf = async (e: P13Env, cardId: string): Promise<string[]> =>
  ((await detailOf(e, cardId)) as unknown as { activity: { text: string }[] }).activity.map((a) => a.text);

test("risk-tier-ignores-sensitive-named-artifacts", async () => {
  const t = "risk-tier-ignores-sensitive-named-artifacts";
  test.setTimeout(TEST_RUN_MS * 2);
  // No `.aftermath-risk.json`: the built-in default and its always-strict floor decide. The
  // fixture (`pipe-artshot`) writes `screenshots/billing-paywall.png` and
  // `playwright-report/auth-flow/report.json`, outside the repo-root `e2e/` folder, which the
  // built-in default would read as tests: only the artifact rule decides these two paths.
  const e = await setupP13(tr, PIPELINE_ENV);
  // The merge queue would take the card on; this test is about the level read at review.
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, auto: false })).ok).toBe(true);
  const title = "pipe-artshot billing screenshot";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);

  // The review reads the change's level: light, from the artifacts, not strict from their names.
  await expect.poll(() => activityOf(e, c.id), { timeout: TEST_RUN_MS, ...POLL }).toContain(COPY.riskLine);
  const lines = await activityOf(e, c.id);
  expect(lines.filter((l) => l.startsWith("Risk: strict")), lines.join("\n")).toEqual([]);
  expect(lines.join("\n")).not.toContain("auth, credentials, billing");

  // What the owner sees: the board chip says light, the drawer's activity says why.
  const chip = card(e.page, title).getByTestId("card-risk");
  await expect(chip).toHaveText(COPY.lightChip, { timeout: UI_MS });
  await expect(chip).toHaveAttribute("data-level", "light");
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Risk: / }).first()).toHaveText(COPY.riskLine, {
    timeout: UI_MS,
  });
  await screenshot(e.page, t, "light-from-artifacts");
  evidence(t, { card: c.id, level: "light" });
});

test("bug-card-e2e-runs-say-which-run-they-were", async () => {
  const t = "bug-card-e2e-runs-say-which-run-they-were";
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  // An E2E command that ends at once: each run errors without judging the change (not counted),
  // which is enough to see what each run says it was.
  expect(
    (await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, suiteUnsandboxed: true, e2eCommand: "node -e 'process.exit(3)'" })).ok,
  ).toBe(true);
  const title = "precheck-labelled a bug fix";
  const c = await rpcCard(e.page, e.projectId, title);
  expect((await rawRpc(e.page, "SetCardFields", { cardId: c.id, type: "bug" })).ok).toBe(true);
  await rpcMove(e.page, c.id, "in_progress", 0);
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await detailOf(e, c.id)).card.threadId;
        return threadId !== null;
      },
      { timeout: TEST_RUN_MS, ...POLL },
    )
    .toBe(true);
  await waitTurnEnd(e.dataDir, threadId!, undefined, TEST_RUN_MS);

  // The tool's answers say which run each was, first.
  const events = storedEvents(e.dataDir, threadId!);
  const calls = events.filter((ev) => ev.type === "tool-call" && ev.body.name === TOOL);
  expect(calls, "the card's turn called board_run_e2e twice").toHaveLength(2);
  const runs = calls.map((call) => {
    const result = events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call.body.toolCallId);
    expect(result, "board_run_e2e answered").toBeDefined();
    return (JSON.parse(String(result!.body.output)) as { run?: string }).run;
  });
  expect(runs).toEqual([COPY.controlRun, COPY.cardsRun]);

  // The drawer's activity says it too, so the control run is never read as the card's result.
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  const ran = drawer.getByTestId("drawer-activity-line").filter({ hasText: "ran its affected e2e tests before review" });
  await expect(ran.filter({ hasText: `${COPY.controlRun}${COPY.ranSuffix}` })).toHaveCount(1, { timeout: UI_MS });
  await expect(ran.filter({ hasText: `${COPY.cardsRun}${COPY.ranSuffix}` })).toHaveCount(1);
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Ran its affected e2e tests/ })).toHaveCount(0);
  await screenshot(e.page, t, "labelled-runs");
  evidence(t, { card: c.id, runs });
});
