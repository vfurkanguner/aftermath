// AFT-614 (review of AFT-602): Settings › Chat › "Report finished jobs" now also governs the short
// turn a creating chat gets when one of its cards merges, stalls or needs the owner. Off: the chat
// only shows the line. The owner reads that in the setting's hint.
//
// How this can fail: the hint still speaks of board_run_job only, so an owner who turns it off to
// stop automatic turns does not learn that card notices follow it too.
import { expect, test } from "@playwright/test";
import { closeSettings, openSettings } from "./helpers/phase9";
import { disposeP13, newP13Tracker, setupP13, UI_MS } from "./helpers/phase13";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("aft-614-report-jobs-hint");
const tr = newP13Tracker();
/** `REPORT_JOBS_HINT` (apps/web/src/settings/chat-section.tsx). */
const HINT =
  "When a long job the agent ran with board_run_job ends, or a card the thread created merges, stalls or needs you, and the thread is idle, the agent gets a short turn to report it. Off: the thread only shows the line.";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("aft-614-report-finished-jobs-hint-names-card-notices", async () => {
  const e = await setupP13(tr);
  const settings = await openSettings(e.page, "chat");
  await expect(settings.getByText("Report finished jobs", { exact: true })).toBeVisible({ timeout: UI_MS });
  await expect(settings.getByText(HINT, { exact: true })).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "aft-614-report-finished-jobs-hint-names-card-notices", "settings-chat");
  await closeSettings(e.page);
});
