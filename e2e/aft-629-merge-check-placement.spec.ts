// AFT-629 Merge checks run on a runner machine; the merge itself stays on the project's machine.
//
// How this can fail (written before the code):
// - the board settings do not list the project's merge checks under Runner machines;
// - a check cannot be placed on its own, or its placement is not stored (gone once the sheet opens again);
// - a check's requirement no machine meets is not shown as such;
// - putting a check back to "Follows Merge checks" does not clear its own placement.
// The runs themselves (a check on a runner passing, failing, and its link lost) are covered by
// packages/server/src/kanban/merge-runner.test.ts and machines/runner-checks.test.ts.
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const TITLE = "merge-check-placed-on-its-own-is-stored-and-cleared";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  // The fixture project has no merge checks of its own: two, so the list shows them.
  expect((await rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, checks: ["pnpm typecheck", "node scripts/package.mjs"] })).ok).toBe(true);
  const sheet = await openBoardSettings(e.page, "advanced");
  const group = sheet.getByTestId("board-runner-machines");
  await group.scrollIntoViewIfNeeded();
  const checks = group.getByTestId("runner-merge-checks");
  await expect(checks).toBeVisible({ timeout: UI_MS });
  const scope = checks.getByTestId("runner-check-scope").first();
  const check = await scope.getAttribute("data-check");
  expect(check).not.toBeNull();
  // Every check follows the Merge column by default.
  await expect(scope).toHaveValue("follow", { timeout: UI_MS });
  await expect(checks.getByTestId("runner-unmet-check-0")).toHaveCount(0);

  // Placed on its own, needing Linux: this Mac is macOS and no other machine is known.
  await scope.selectOption("any");
  const linux = checks.locator('[data-testid="runner-os-check-0"][data-value="linux"]');
  await linux.check();
  await expect(checks.getByTestId("runner-unmet-check-0")).toBeVisible({ timeout: UI_MS });
  await expect(checks.locator('[data-testid="runner-qualification-check-0"][data-qualifies="false"]')).toContainText("needs Linux", { timeout: UI_MS });
  // The Merge column itself is unchanged.
  await expect(group.getByTestId("runner-scope-merge")).toHaveValue("this-mac");
  await expect(group.getByTestId("runner-unmet-merge")).toHaveCount(0);
  await screenshot(e.page, TITLE, "placed");

  // Stored: it reads the same once the sheet opens again.
  await closeBoardSettings(e.page);
  const again = (await openBoardSettings(e.page, "advanced")).getByTestId("runner-merge-checks");
  await again.scrollIntoViewIfNeeded();
  await expect(again.locator(`[data-testid="runner-check-scope"][data-check="${check}"]`)).toHaveValue("any", { timeout: UI_MS });
  await expect(again.locator('[data-testid="runner-os-check-0"][data-value="linux"]')).toBeChecked();

  // Back to following the Merge column: its own placement goes.
  await again.locator(`[data-testid="runner-check-scope"][data-check="${check}"]`).selectOption("follow");
  await expect(again.getByTestId("runner-os-check-0")).toHaveCount(0, { timeout: UI_MS });
  await closeBoardSettings(e.page);
  const third = (await openBoardSettings(e.page, "advanced")).getByTestId("runner-merge-checks");
  await expect(third.locator(`[data-testid="runner-check-scope"][data-check="${check}"]`)).toHaveValue("follow", { timeout: UI_MS });
  await screenshot(e.page, TITLE, "follows-again");
});
