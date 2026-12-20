// AFT-632 (2026-12-19: a 24 GB Mac ran 5 Electron suites while swapping, some hung, cards queued
// 3+ hours). The test slots now follow the machine: while the owner has set no "Test runs at once",
// the limit is the machine's own default (one per 8 GB of memory), and the owner's setting overrides
// it until reset. The machine's memory pressure and load check is the server's own (an e2e server,
// run with the scripted agent, reads no machine: its default stays MAX_TEST_RUNS_DEFAULT, 3), so here
// the owner's side: Board settings › Advanced › Tests shows the limit, the owner raises it, and a
// reset brings the machine's default back, in the settings and in what `GetBoardSettings` reports.
//
// How it could fail (written before the code): the reset is refused or ignored (the stored 5 stays,
// as on the incident's Mac); the settings show the old value after a reset; `machineTestRuns` is
// missing, so nothing can say what the default is.
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13E2e, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TEST_MS = 120_000;
/** An e2e server has no machine reading: its default is `MAX_TEST_RUNS_DEFAULT`. */
const MACHINE_DEFAULT = 3;

type Settings = { readonly maxTestRuns?: number; readonly machineTestRuns?: number };
const settingsOf = (r: { ok: boolean; value?: unknown }): Settings => {
  expect(r.ok).toBe(true);
  return r.value as Settings;
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("test-runs-follow-the-machine-default-until-the-owner-sets-them-and-reset-brings-it-back", async () => {
  test.setTimeout(TEST_MS);
  const t = "test-runs-follow-the-machine-default-until-the-owner-sets-them-and-reset-brings-it-back";
  const e = await setupP13E2e(tr);

  // Nothing set: the limit is the machine's default, and the board says what that default is.
  const fresh = settingsOf(await rawRpc(e.page, "GetBoardSettings", {}));
  expect(fresh).toMatchObject({ maxTestRuns: MACHINE_DEFAULT, machineTestRuns: MACHINE_DEFAULT });

  // Board settings › Advanced › Tests: "Test runs at once" shows it; the owner raises it to 5.
  let sheet = await openBoardSettings(e.page, "advanced", { more: "test-settings-more" });
  const runs = sheet.getByTestId("test-settings-test-runs");
  await expect(runs).toHaveText(String(MACHINE_DEFAULT), { timeout: UI_MS });
  await sheet.getByTestId("test-settings-test-runs-inc").click();
  await expect(runs).toHaveText(String(MACHINE_DEFAULT + 1), { timeout: UI_MS });
  await sheet.getByTestId("test-settings-test-runs-inc").click();
  await expect(runs).toHaveText("5", { timeout: UI_MS });
  await screenshot(e.page, t, "owner-override");
  await closeBoardSettings(e.page);

  // The owner's value wins over the machine's default.
  const raised = settingsOf(await rawRpc(e.page, "GetBoardSettings", {}));
  expect(raised).toMatchObject({ maxTestRuns: 5, machineTestRuns: MACHINE_DEFAULT });

  // A reset drops the owner's value: the machine's default applies again.
  const reset = settingsOf(await rawRpc(e.page, "SetBoardSettings", { resetMaxTestRuns: true }));
  expect(reset).toMatchObject({ maxTestRuns: MACHINE_DEFAULT, machineTestRuns: MACHINE_DEFAULT });
  sheet = await openBoardSettings(e.page, "advanced", { more: "test-settings-more" });
  await expect(sheet.getByTestId("test-settings-test-runs")).toHaveText(String(MACHINE_DEFAULT), { timeout: UI_MS });
  await screenshot(e.page, t, "after-reset");
  await closeBoardSettings(e.page);

  // A value given with the reset wins (the reset is ignored then).
  const both = settingsOf(await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 2, resetMaxTestRuns: true }));
  expect(both.maxTestRuns).toBe(2);
  evidence(t, { fresh, raised, reset, both });
});
