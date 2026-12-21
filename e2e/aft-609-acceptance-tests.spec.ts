// AFT-609: acceptance tests first. A feature card's agent records short acceptance tests on the card
// (board_record_acceptance_tests) before the code change; the owner sees them in the card's drawer;
// with the owner's gate on ("Wait for my OK first", for strict cards) the run stops for the owner's
// OK instead of going to Review, and "Approve tests" resumes the agent.
//
// How this can fail (written before the test):
// - 0089 is not in the shipped database, or the board drops `acceptance` / `acceptanceGate` (nothing
//   in the drawer, the switch does not stay on);
// - the agent's tool is not on the card turn, is refused for a feature card, or the record is lost;
// - with the gate on, the run still goes to Review (a review run starts) or waits with no question;
// - "Approve tests" does not record the OK, or does not resume the waiting agent;
// - with the gate off, "Approve tests" resumes a card that waits on something else.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; no paid model:
// the scripted agent's fixtures (e2e/fixtures/agent/aft-609) are picked by the card's first word.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13, sleep, START_UNDO_MS, UI_MS } from "./helpers/phase13";
import { pipelineDetail, runsOf } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const RUN_MS = 60_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = {
  AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-609"),
  AFTERMATH_TEST_PIPELINE_DEFAULT: "on",
};
const TEST_NAMES = ["ACC-609 exports the new CSV columns", "ACC-609 old exports still open"];
/** `acceptanceGateQuestion` (packages/server/src/kanban/card-fields.ts) for the fixture's two tests. */
const GATE_QUESTION = `Approve the 2 acceptance tests on this card before the code change: ${TEST_NAMES.join("; ")}`;
const APPROVED_LINE = "Acceptance tests approved by the owner";
const GATE_ON_LINE = "Acceptance tests: the agent waits for the owner's OK (set by the owner)";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A feature card in To do (its agent may record acceptance tests only on a feature or bug card). */
const featureCard = async (e: P13Env, title: string) => {
  const c = await rpcCard(e.page, e.projectId, title);
  const set = await rawRpc(e.page, "SetCardFields", { cardId: c.id, type: "feature" });
  expect(set.ok).toBe(true);
  return c;
};

/** Opens the card's drawer on its overview; returns the drawer. */
const openDrawer = async (e: P13Env, title: string, cardId: string) => {
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", cardId, { timeout: UI_MS });
  await drawer.locator('[data-testid="drawer-tab"][data-tab="overview"]').click();
  return drawer;
};

const activityOf = async (e: P13Env, cardId: string) => (await pipelineDetail(e, cardId)).activity.map((a) => a.text);

test("aft-609-gate-on-the-agent-records-tests-the-card-waits-and-approve-resumes-it", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const title = "accept export format";
  const c = await featureCard(e, title);

  // The owner turns the gate on from the drawer, before the run: no tests yet, the switch says so.
  let drawer = await openDrawer(e, title, c.id);
  const row = drawer.getByTestId("drawer-meta-acceptance");
  await expect(row.getByTestId("drawer-acceptance-none")).toBeVisible({ timeout: UI_MS });
  const gate = row.getByTestId("drawer-acceptance-gate");
  await expect(gate).toHaveAttribute("data-state", "unchecked");
  await gate.click();
  await expect(gate).toHaveAttribute("data-state", "checked", { timeout: UI_MS });
  await expect.poll(() => activityOf(e, c.id), { timeout: UI_MS, ...POLL }).toContain(GATE_ON_LINE);
  await e.page.keyboard.press("Escape");

  // The run records its acceptance tests and changes nothing else: with the gate on, the card waits
  // in In progress with the gate's question, and no review starts.
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "needs-decision", { timeout: RUN_MS });
  await expect(card(e.page, title).getByTestId("card-badge")).toHaveAttribute("title", GATE_QUESTION);
  await sleep(START_UNDO_MS + 1_500);
  expect(await runsOf(e, c.id)).toEqual(["first:completed"]);
  expect((await pipelineDetail(e, c.id)).card.column).toBe("in_progress");
  expect((await activityOf(e, c.id)).some((t) => t.startsWith("Acceptance tests recorded (2): ACC-609 exports the new CSV columns"))).toBe(true);

  // The drawer shows the tests at a glance (name, what each checks, kind and file), waiting for the OK.
  drawer = await openDrawer(e, title, c.id);
  const tests = drawer.getByTestId("drawer-acceptance-test");
  await expect(tests).toHaveCount(2, { timeout: UI_MS });
  await expect(tests.nth(0)).toContainText(TEST_NAMES[0]!);
  await expect(tests.nth(0)).toContainText("the downloaded file starts with the new header");
  await expect(tests.nth(0)).toContainText("e2e · e2e/export.spec.ts");
  await expect(tests.nth(1)).toContainText("differential · e2e/export.spec.ts");
  const state = drawer.getByTestId("drawer-acceptance-state");
  await expect(state).toHaveText("Waiting for your OK");
  await expect(state).toHaveAttribute("data-approved", "false");
  await screenshot(e.page, "aft-609-gate-on-the-agent-records-tests-the-card-waits-and-approve-resumes-it", "waiting-for-ok");

  // "Approve tests": the OK is recorded and the agent resumes (a `resume` run starts).
  await drawer.getByTestId("drawer-acceptance-approve").click();
  await expect.poll(() => activityOf(e, c.id), { timeout: UI_MS, ...POLL }).toContain(APPROVED_LINE);
  await expect
    .poll(async () => (await runsOf(e, c.id)).some((r) => r.startsWith("resume:")), { timeout: RUN_MS, ...POLL })
    .toBe(true);
  // The resumed run never reaches Review on its own word: it ends back in In progress (its fixture
  // records the tests again, which needs a new OK, or changes nothing).
  await expect
    .poll(async () => (await runsOf(e, c.id)).some((r) => r === "resume:completed"), { timeout: RUN_MS, ...POLL })
    .toBe(true);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "needs-decision", { timeout: RUN_MS });
  expect((await runsOf(e, c.id)).some((r) => r.startsWith("review:"))).toBe(false);
  evidence("aft-609-gate-on-the-agent-records-tests-the-card-waits-and-approve-resumes-it", { cardId: c.id, runs: await runsOf(e, c.id) });
});

// AFT-613: the owner turns the gate off while the card waits on the gate's question, then approves:
// the wait is still the gate's, so the OK resumes the agent (before, nothing started and the card
// stayed on the gate's question with nothing telling the owner to press Resume).
test("aft-613-gate-turned-off-while-waiting-then-approve-still-resumes-the-agent", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const title = "accept report columns";
  const c = await featureCard(e, title);

  let drawer = await openDrawer(e, title, c.id);
  const gate = drawer.getByTestId("drawer-meta-acceptance").getByTestId("drawer-acceptance-gate");
  await gate.click();
  await expect(gate).toHaveAttribute("data-state", "checked", { timeout: UI_MS });
  await e.page.keyboard.press("Escape");

  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "needs-decision", { timeout: RUN_MS });
  await expect(card(e.page, title).getByTestId("card-badge")).toHaveAttribute("title", GATE_QUESTION);

  // The owner turns the gate off: the card still waits on the gate's question.
  drawer = await openDrawer(e, title, c.id);
  const off = drawer.getByTestId("drawer-meta-acceptance").getByTestId("drawer-acceptance-gate");
  await off.click();
  await expect(off).toHaveAttribute("data-state", "unchecked", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-acceptance-test")).toHaveCount(2, { timeout: UI_MS });

  // "Approve tests": recorded, and the agent resumes.
  await drawer.getByTestId("drawer-acceptance-approve").click();
  await expect(drawer.getByTestId("drawer-acceptance-state")).toHaveText("Approved", { timeout: UI_MS });
  await expect.poll(() => activityOf(e, c.id), { timeout: UI_MS, ...POLL }).toContain(APPROVED_LINE);
  await expect
    .poll(async () => (await runsOf(e, c.id)).some((r) => r.startsWith("resume:")), { timeout: RUN_MS, ...POLL })
    .toBe(true);
  await screenshot(e.page, "aft-613-gate-turned-off-while-waiting-then-approve-still-resumes-the-agent", "resumed");
  evidence("aft-613-gate-turned-off-while-waiting-then-approve-still-resumes-the-agent", { cardId: c.id, runs: await runsOf(e, c.id) });
});

test("aft-609-gate-off-the-tests-show-and-approve-only-records-the-ok", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, ENV);
  const title = "accept import format";
  const c = await featureCard(e, title);

  // Gate off: the run records its tests and, with no code change, waits on its empty diff (not on the gate).
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "needs-decision", { timeout: RUN_MS });
  await expect(card(e.page, title).getByTestId("card-badge")).not.toHaveAttribute("title", GATE_QUESTION);
  await sleep(START_UNDO_MS + 1_500);
  expect(await runsOf(e, c.id)).toEqual(["first:completed"]);

  const drawer = await openDrawer(e, title, c.id);
  await expect(drawer.getByTestId("drawer-acceptance-test")).toHaveCount(2, { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-acceptance-state")).toHaveText("Recorded");
  await expect(drawer.getByTestId("drawer-acceptance-gate")).toHaveAttribute("data-state", "unchecked");

  // "Approve tests" records the OK; the card's wait is not the gate's, so nothing resumes.
  await drawer.getByTestId("drawer-acceptance-approve").click();
  await expect(drawer.getByTestId("drawer-acceptance-state")).toHaveText("Approved", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-acceptance-state")).toHaveAttribute("data-approved", "true");
  await expect(drawer.getByTestId("drawer-acceptance-approve")).toHaveCount(0);
  expect(await activityOf(e, c.id)).toContain(APPROVED_LINE);
  await sleep(START_UNDO_MS + 1_500);
  expect(await runsOf(e, c.id)).toEqual(["first:completed"]);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "needs-decision");
  await screenshot(e.page, "aft-609-gate-off-the-tests-show-and-approve-only-records-the-ok", "approved");
  evidence("aft-609-gate-off-the-tests-show-and-approve-only-records-the-ok", { cardId: c.id, runs: await runsOf(e, c.id) });
});
