// Settings › Accounts › "Keep agent CLIs up to date": on as shipped, and the owner's choice is kept.
//
// How this can fail: the switch shows a state the server did not store, so the CLIs keep being
// updated after the owner turned it off. (The updates themselves run in the packaged app only:
// packages/server/src/agents/cli-update.test.ts.)
import { expect, test } from "@playwright/test";
import { closeSettings, openSettings } from "./helpers/phase9";
import { disposeP13, newP13Tracker, setupP13, UI_MS } from "./helpers/phase13";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("agent-cli-updates");
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("agent-cli-updates-switch-is-kept", async () => {
  const e = await setupP13(tr);
  const toggle = (await openSettings(e.page, "accounts")).getByTestId("agent-cli-auto-update");
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  await toggle.scrollIntoViewIfNeeded();
  await screenshot(e.page, "agent-cli-updates-switch-is-kept", "on");
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await closeSettings(e.page);
  await e.page.reload();
  const again = (await openSettings(e.page, "accounts")).getByTestId("agent-cli-auto-update");
  await expect(again).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
});
