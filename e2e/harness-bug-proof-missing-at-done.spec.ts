// Follow-up 2026-12-16 (review finding on "while main is red, the main is red card gets the next e2e
// slot first"): a red main's tests-only bug fix is approved without a recorded regression test, and
// its passed Test run is meant to record one. When that run cannot (its change could not be read, or
// the card is no longer the red main's), the card used to go on to Done with no proof and nothing
// said so.
//
// Here, a bug card with no recorded proof (and not the "main is red" card, so the Test stage
// writes none) passes its Test stage: it still reaches Done, and its drawer's activity now says
// that no regression test is recorded.
//
// How it could fail (written before the code): the card reaches Done silently (no line); or the
// line is written for a card whose proof was recorded; or the missing proof holds the card in Test.
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { detailOf, disposeP13, newP13Tracker, p13, setupP13E2e, TEST_RUN_MS, UI_MS, waitColumn } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

/** The server's own copy (packages/server/src/kanban/card-fields.ts, BUG_PROOF_MISSING_AT_DONE_LINE). */
const BUG_PROOF_MISSING_AT_DONE_LINE =
  "No regression test recorded: this bug card passed its Test stage, but no proof was written for it. Record one with board_record_bug_test, or check the fix before relying on it.";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("bug-card-passing-test-with-no-proof-is-flagged", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const t = "bug-card-passing-test-with-no-proof-is-flagged";
  const e = await setupP13E2e(tr);
  const title = "e2e-pass bug with no proof";
  const c = await rpcCard(e.page, e.projectId, title);
  expect((await rawRpc(e.page, "SetCardFields", { cardId: c.id, type: "bug" })).ok).toBe(true);
  await expect(card(e.page, title)).toBeVisible({ timeout: UI_MS });

  // Into Test: its suite passes, and the card goes on to Done (the missing proof does not hold it).
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["test:completed"]);
  expect(d.testReport).toMatchObject({ failed: 0 });

  // The drawer says the bug went on with no regression test recorded.
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^No regression test recorded: / }).first()).toHaveText(
    BUG_PROOF_MISSING_AT_DONE_LINE,
    { timeout: UI_MS },
  );
  // No proof was written by the run: no "Regression test recorded" line beside it.
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Regression test recorded: / })).toHaveCount(0);
  await screenshot(e.page, t, "flagged-in-done");
  evidence(t, { card: c.id, column: "done", flagged: true });
});
