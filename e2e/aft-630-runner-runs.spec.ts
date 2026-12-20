// AFT-630 Implement, fix and review runs can run on a runner machine. A project's column placement
// (AFT-627) now decides where a card's run goes: right before its turn is sent, the board picks a
// machine that qualifies; a runner gets the card's branch and runs the turn there (covered on real
// repositories in packages/server/src/runner-runs/runner-runs.test.ts, the engine's side in
// packages/server/src/kanban/runner-runs-engine.test.ts). End to end, with no second host here, this
// checks what the owner sees when the column's placement names machines that cannot run it now.
//
// How this can fail (written before the test):
// - the placement is ignored and the run starts on this Mac anyway (a turn on the card's chat);
// - the run waits silently: the card shows no failure, or a failure without the reason;
// - the reason does not say which column cannot run, or why this Mac does not qualify;
// - the default (this Mac only) is broken by the hook: a card no longer starts at all.
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { detailOf, disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const RUN_MS = 60_000;
const POLL = { intervals: [250] };

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const TITLE = "aft-630-implement-placed-on-a-linux-runner-none-connected-the-card-says-why";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);

  // Board settings › Runner machines: Implement on any machine that qualifies, Linux only.
  const sheet = await openBoardSettings(e.page, "advanced");
  const group = sheet.getByTestId("board-runner-machines");
  await group.scrollIntoViewIfNeeded();
  await group.getByTestId("runner-scope-implement").selectOption("any");
  await expect(group.getByTestId("runner-scope-implement")).toHaveValue("any", { timeout: UI_MS });
  await group.locator('[data-testid="runner-os-implement"][data-value="linux"]').check();
  // This Mac (macOS) does not qualify, and no runner is paired: Settings says no machine meets it.
  await expect(group.getByTestId("runner-unmet-implement")).toBeVisible({ timeout: UI_MS });
  // Review keeps the default.
  await expect(group.getByTestId("runner-scope-review")).toHaveValue("this-mac");
  await screenshot(e.page, TITLE, "placement");
  await closeBoardSettings(e.page);
  // Stored before the card starts: the sheet reads the same once opened again.
  const again = (await openBoardSettings(e.page, "advanced")).getByTestId("board-runner-machines");
  await again.scrollIntoViewIfNeeded();
  await expect(again.getByTestId("runner-scope-implement")).toHaveValue("any", { timeout: UI_MS });
  await expect(again.locator('[data-testid="runner-os-implement"][data-value="linux"]')).toBeChecked({ timeout: UI_MS });
  await closeBoardSettings(e.page);

  // A card started now cannot run anywhere: it fails to start, saying why, and never runs here.
  const title = "runner placed implement run";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "failed", { timeout: RUN_MS });
  await expect
    .poll(async () => (await detailOf(e, c.id)).lastError ?? "", { timeout: UI_MS, ...POLL })
    .toContain("No machine can run the Implement column now");
  const d = await detailOf(e, c.id);
  expect(d.runs.map((r) => `${r.kind}:${r.state}`)).toEqual(["first:failed"]);
  // The run never started a turn: no turn id on it.
  expect(d.runs[0]?.turnId ?? null).toBeNull();
  await screenshot(e.page, TITLE, "card-failed-with-reason");
  evidence(TITLE, { cardId: c.id, lastError: d.lastError, runs: d.runs.map((r) => `${r.kind}:${r.state}`) });
});
