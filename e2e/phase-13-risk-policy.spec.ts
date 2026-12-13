// Risk policy (2026-12-12): a card's risk level as the shipped app shows and uses it. The level is
// read by the engine at a review's start (git work the board spec does not run an agent for), so the
// spec writes what that read stores (`cards.risk`, migration 0062) while the app is closed, then
// drives the real app: the board chip, the drawer's Risk row and the owner's raise (the Select in
// the drawer, `SetCardRisk`), the needs-you row of a strict card held in Merge for the owner, and
// the metrics split by level (`BoardMetrics.aggregates.byRisk`).
//
// How this can fail (written before the code):
// - 0062 is not in the shipped database (the write fails, or the board does not decode the columns);
// - the board drops `risk` (no chip, no Risk row), or shows a normal card's chip (noise);
// - the drawer offers a raise below the policy's level, or the raise is refused for the owner / not
//   kept across a restart;
// - a strict card held in Merge (not queued) does not ask the owner for "Approve & merge";
// - Metrics does not split first-pass yield and cost by level, or loses the raise.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, column, rpcCard, rpcDetailed } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, p13, type P13Env, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

/** Spec copy (contracts `needs-you.ts`, web `card-drawer/risk-view.ts`). */
const COPY = {
  lightChip: "Light change",
  strictChip: "Strict change",
  strictReason: "Strict change: needs your approval to merge",
  approveAndMerge: "Approve & merge",
  raiseToStrict: "Raise to Strict",
} as const;

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

type ByRisk = { level: string; cards: number; merged: number; firstPassYieldPct: number | null }[];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("risk-policy-card-shows-its-level-and-why-the-owner-raises-it-strict-held-for-approval-metrics-by-level", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const light = await rpcCard(e.page, e.projectId, "risk light card", { column: "backlog" });
  const normal = await rpcCard(e.page, e.projectId, "risk normal card", { column: "backlog" });
  const held = await rpcCard(e.page, e.projectId, "risk held card", { column: "backlog" });
  await closeP13(tr, e);

  // What the engine's read at a review's start stores (`readCardRisk`), and a strict card whose
  // tests passed and that the policy holds in Merge, not queued (`placeHeadedDone` with hold).
  withDb(e, (db) => {
    const set = db.prepare("UPDATE cards SET column_id = ?, rank = ?, risk = ? WHERE id = ?");
    set.run("review", "r1", JSON.stringify({ level: "light", reasons: ["docs only: README.md"], ownerApproval: false }), light.id);
    set.run("review", "r2", JSON.stringify({ level: "normal", reasons: ["default: src/app.ts"], ownerApproval: false }), normal.id);
    set.run(
      "merge",
      "m1",
      JSON.stringify({ level: "strict", reasons: ["auth, credentials, billing, user data or security (auth): src/auth/x.ts"], ownerApproval: true }),
      held.id,
    );
  });
  e = await relaunchP13(tr, e);

  // The board: a light and a strict card say so; a normal one has no chip.
  const lightChip = card(e.page, "risk light card").getByTestId("card-risk");
  await expect(lightChip).toHaveText(COPY.lightChip, { timeout: UI_MS });
  await expect(lightChip).toHaveAttribute("data-level", "light");
  await expect(card(e.page, "risk held card").getByTestId("card-risk")).toHaveText(COPY.strictChip);
  await expect(card(e.page, "risk normal card").getByTestId("card-risk")).toHaveCount(0);
  await expect(column(e.page, "merge").getByText("risk held card")).toBeVisible();

  // The strict card held in Merge asks the owner for its approval.
  const strip = e.page.getByTestId("needs-you-strip");
  await expect(strip).toBeVisible({ timeout: UI_MS });
  if ((await strip.getAttribute("data-open")) !== "true") await e.page.getByTestId("needs-you-toggle").click();
  const row = e.page.getByTestId("needs-you-list").locator(`[data-testid="needs-you-row"][data-card-id="${held.id}"]`);
  await expect(row.getByTestId("needs-you-reason")).toHaveText(COPY.strictReason, { timeout: UI_MS });
  await expect(row.getByTestId("needs-you-action")).toHaveText(COPY.approveAndMerge);
  await screenshot(e.page, "risk-policy", "board");
  await e.page.keyboard.press("Escape");

  // The drawer: the level, what path it takes, and why.
  await card(e.page, "risk light card").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", light.id, { timeout: UI_MS });
  await drawer.locator('[data-testid="drawer-tab"][data-tab="overview"]').click();
  const level = drawer.getByTestId("drawer-risk-level");
  await expect(level).toHaveAttribute("data-level", "light");
  await expect(level).toHaveText("Light");
  await expect(drawer.getByTestId("drawer-risk-reasons")).toHaveText("docs only: README.md");
  await screenshot(e.page, "risk-policy", "drawer-light");

  // The owner raises it to Strict (never lower than the policy's: Light is not offered).
  await drawer.getByTestId("drawer-risk-raise").click();
  await expect(e.page.getByRole("option", { name: "Raise to Normal" })).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByRole("option", { name: "Raise to Light" })).toHaveCount(0);
  await e.page.getByRole("option", { name: COPY.raiseToStrict }).click();
  await expect(level).toHaveAttribute("data-level", "strict", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-risk-raised")).toHaveText("Raised by you");
  await expect(card(e.page, "risk light card").getByTestId("card-risk")).toHaveText(COPY.strictChip);
  // The policy's reasons stay: the raise is said on the card's activity.
  await expect(drawer.getByTestId("drawer-risk-reasons")).toHaveText("docs only: README.md");
  await screenshot(e.page, "risk-policy", "drawer-raised");

  // A refused raise: an unknown card.
  const missing = await rpcDetailed(e.page, "SetCardRisk", { cardId: "no-such-card", raised: "strict" });
  expect(!missing.ok && missing.tag).toBe("CardNotFound");

  // The raise is kept across a restart, and Metrics splits the cards by level (the raised light
  // card counts as strict; every level is listed).
  e = await relaunchP13(tr, e);
  await expect(card(e.page, "risk light card").getByTestId("card-risk")).toHaveText(COPY.strictChip, { timeout: UI_MS });
  const m = await rpcDetailed(e.page, "BoardMetrics", { projectId: e.projectId });
  if (!m.ok) throw new Error(`BoardMetrics failed: ${m.tag}`);
  const byRisk = (m.value as { aggregates: { byRisk: ByRisk } }).aggregates.byRisk;
  expect(byRisk.map((r) => r.level)).toEqual(["light", "normal", "strict"]);
  expect(byRisk.map((r) => r.cards)).toEqual([0, 1, 2]);
  const cards = (m.value as { cards: { title: string; risk?: string | null }[] }).cards;
  expect(cards.find((c) => c.title === "risk light card")?.risk).toBe("strict");
  expect(cards.find((c) => c.title === "risk normal card")?.risk).toBe("normal");

  evidence("risk-policy", {
    chips: { light: COPY.lightChip, held: COPY.strictChip },
    needsYou: COPY.strictReason,
    raised: "strict",
    byRisk,
  });
});
