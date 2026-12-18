// UI 5 (owner request 2026-12-08): the card drawer, readable. A header with the title and one
// status line ("Review · Rounds used up · rounds 3/3") and the one action for that state, the
// rest in a `…` menu; four tabs (Overview · Review · Tests · Activity) that open on the one the
// card's state calls for; findings as cards grouped by severity; failures as cards with their
// message folded to six lines; an Activity timeline whose long lines wrap. On the real built app.
//
// How this can fail (written before the code):
// - the drawer opens on Overview for a card stuck on its review, so the owner must hunt for why;
// - the status line shows a second action button, or none for a state that has one;
// - Delete card is loose in the drawer instead of in `…`;
// - findings come in the reviewer's order, not most severe first, or a long path or text makes
//   the drawer scroll sideways;
// - a 40-line failure message shows in full (a wall of text), or "Show all" does not bring it back;
// - a failure that fails on main too is dropped, or shown without saying so;
// - a long activity line runs off the drawer;
// - body text is smaller than the 13 px base.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import { card, drawerMenuItem, drawerTab, rpcCard } from "./helpers/board";
import { applyTheme, DS_THEMES, expectCssInEveryTheme } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

const LONG = "The total is computed twice, once in the cart and once in the summary, and the two drift apart. ".repeat(5).trim();
const LONG_PATH = "src/cart/a-really-long-directory-name/with-more-nesting/and-even-more/totals-computation-helpers.ts";
const REVIEW = {
  verdict: "changes",
  summary: `Two things block this change. ${LONG}`,
  findings: [
    { severity: "minor", file: "src/cart/summary.tsx", line: 88, text: `MINOR ${LONG}` },
    { severity: "blocker", file: LONG_PATH, line: 1204, text: `BLOCKER-A ${LONG}` },
    { severity: "nit", text: "NIT trailing whitespace" },
    { severity: "major", file: "src/cart/coupon.ts", line: 12, text: `MAJOR ${LONG}` },
    { severity: "blocker", file: "src/cart/totals.ts", line: 40, text: "BLOCKER-B rounding happens per line" },
  ],
  previous: [
    { finding: 1, status: "fixed" },
    { finding: 2, status: "not-fixed", note: "still rounds per line" },
  ],
};
/** The verdict before REVIEW: what REVIEW's `previous` checks number (1: fixed, 2: not fixed). */
const ANCHOR = {
  verdict: "changes",
  summary: "Two earlier findings.",
  findings: [
    { severity: "major", file: "src/cart/totals.ts", line: 12, text: "ANCHOR-ONE the total drifts on refresh" },
    { severity: "blocker", file: "src/cart/totals.ts", line: 40, text: "ANCHOR-TWO rounding happens per line" },
  ],
};
const MESSAGE_LINES = 40;
const MESSAGE = Array.from({ length: MESSAGE_LINES }, (_, i) => `line ${i + 1}: ${"x".repeat(i % 4 === 0 ? 160 : 24)}`).join("\n");
const REPORT = {
  passed: 3,
  failed: 1,
  durationMs: 12_400,
  slot: "whole-suite",
  failures: [{ name: `tests/checkout.e2e.ts › the cart › ${"keeps every line item when the page reloads ".repeat(3).trim()}`, message: MESSAGE }],
  preExisting: [{ name: "tests/menu.e2e.ts › the menu opens", message: "Timed out after 5000 ms" }],
};
const ACTIVITY_LONG = `Review requested changes: ${"the totals still drift when a coupon applies after the quantity changes; ".repeat(5).trim()}`;

/** No part of the drawer scrolls sideways, and every element of `items` stays inside it. */
const expectNoSidewaysOverflow = async (drawer: Locator, items: Locator, what: string): Promise<void> => {
  const overflow = await drawer.evaluate((el) => {
    const out: string[] = [];
    for (const node of [el, ...Array.from(el.querySelectorAll<HTMLElement>("*"))]) {
      if (!(node instanceof HTMLElement) || node.offsetParent === null) continue;
      const s = getComputedStyle(node);
      if (s.overflowX === "hidden" || s.textOverflow === "ellipsis") continue;
      if (node.scrollWidth > node.clientWidth + 1 && (s.overflowX === "auto" || s.overflowX === "scroll" || node === el)) {
        out.push(`${node.tagName.toLowerCase()}[${node.dataset.testid ?? node.className.toString().slice(0, 40)}] ${node.scrollWidth}>${node.clientWidth}`);
      }
    }
    return out;
  });
  expect(overflow, `${what}: nothing scrolls sideways`).toEqual([]);
  const box = (await drawer.boundingBox())!;
  for (const b of await items.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right))) {
    expect(b, `${what}: inside the drawer`).toBeLessThanOrEqual(box.x + box.width + 1);
  }
};

test("drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  const stuck = await rpcCard(e.page, e.projectId, "stuck review card", { column: "backlog" });
  const failed = await rpcCard(e.page, e.projectId, "failed tests card", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "idle card", { column: "todo" });
  await closeP13(tr, e);
  withDb(e, (db) => {
    const set = db.prepare("UPDATE cards SET column_id = ?, attention = ?, last_error = ?, auto_rounds = ? WHERE id = ?");
    set.run("in_progress", "rounds-exhausted", "Automatic rounds used up; waiting for the owner.", 3, stuck.id);
    set.run("in_progress", "tests-failed", "Tests failed", 0, failed.id);
    const now = Date.now();
    const at = new Date(now - 60_000).toISOString();
    // The verdict REVIEW's `previous` checks (seq 1), REVIEW itself (seq 2), then a review skipped on
    // unchanged content that stored REVIEW verbatim, `previous` included (seq 3): the drawer must
    // name the checks with seq 1's findings, not with REVIEW's own.
    const review = db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot, description_snapshot,
         content_rev, requested_at, started_at, ended_at, review_report)
       VALUES (?, ?, ?, 'review', 'completed', 'in_progress', 'a0', 'stuck review card', '', 0, ?, ?, ?, ?)`,
    );
    review.run("ui5-review-0", stuck.id, 1, at, at, at, JSON.stringify(ANCHOR));
    review.run("ui5-review-1", stuck.id, 2, at, at, at, JSON.stringify(REVIEW));
    review.run("ui5-review-reused", stuck.id, 3, at, at, at, JSON.stringify(REVIEW));
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot, description_snapshot,
         content_rev, requested_at, started_at, ended_at, test_report)
       VALUES (?, ?, 1, 'test', 'failed', 'test', 'a0', 'failed tests card', '', 0, ?, ?, ?, ?)`,
    ).run("ui5-test-1", failed.id, at, at, at, JSON.stringify(REPORT));
    const activity = db.prepare("INSERT INTO card_activity (id, card_id, at, text, actor) VALUES (?, ?, ?, ?, NULL)");
    activity.run("ui5-a1", stuck.id, new Date(now - 3_600_000).toISOString(), "Created in To do");
    activity.run("ui5-a2", stuck.id, new Date(now - 1_800_000).toISOString(), "Moved to In progress");
    activity.run("ui5-a3", stuck.id, new Date(now - 600_000).toISOString(), ACTIVITY_LONG);
  });
  e = await relaunchP13(tr, e);
  const drawer = e.page.getByTestId("card-drawer");

  // The stuck card: its drawer opens on Review; one status line and one action.
  await card(e.page, "stuck review card").getByTestId("board-card-handle").click();
  await expect(drawer).toHaveAttribute("data-tab", "review", { timeout: UI_MS });
  const status = drawer.getByTestId("drawer-status");
  await expect(status.getByTestId("drawer-meta-column")).toHaveText("In progress");
  await expect(status.getByTestId("drawer-meta-status")).toHaveText("Rounds used up");
  await expect(status.getByTestId("drawer-status-extra")).toHaveText("· rounds 3/3");
  await expect(status).toHaveAttribute("data-tone", "warning");
  await expect(status.locator('[data-primary="true"]')).toHaveCount(1);
  await expect(status.getByTestId("drawer-resume")).toBeVisible();
  // UI v2 audit detail pass (CardDrawer.dc.html): the primary action is 30 high at 12 px, in every theme.
  await expectCssInEveryTheme(e.page, [
    [status.locator('[data-primary="true"]'), "height", "30px"],
    [status.locator('[data-primary="true"]'), "font-size", "12px"],
    // The 30 px button keeps a 16 px icon (main's `compact` draws 14).
    [status.locator('[data-primary="true"] svg').first(), "width", "16px"],
  ]);
  // Delete card is in `…`, not loose in the drawer.
  await expect(drawer.getByTestId("drawer-delete")).toHaveCount(0);
  await expect(await drawerMenuItem(e.page, "drawer-delete")).toHaveText("Delete card");
  await e.page.keyboard.press("Escape");
  await expect(e.page.getByTestId("drawer-more-menu")).toHaveCount(0);
  await expect(drawer, "Escape closed the menu, not the drawer").toBeVisible();

  // UI v2: the verdict with its round, then the findings in one list, most severe first, each with
  // its severity chip; the long path and text stay inside.
  await expect(drawer.getByTestId("drawer-review-result")).toHaveText("Changes requested");
  await expect(drawer.getByTestId("drawer-review-rounds")).toHaveText("Round 3 of 3");
  await expect(drawer.getByTestId("drawer-review-tally")).toHaveText("2 blocker · 1 major · 1 minor · 1 nit");
  const findings = drawer.getByTestId("drawer-review-finding");
  await expect(findings).toHaveCount(5);
  expect(await findings.evaluateAll((els) => els.map((el) => el.getAttribute("data-severity")))).toEqual(["blocker", "blocker", "major", "minor", "nit"]);
  await expect(findings.nth(2).getByTestId("drawer-review-severity")).toHaveText("Major");
  await expect(findings.nth(0).getByTestId("drawer-review-finding-text")).toContainText("BLOCKER-A");
  await expect(findings.nth(1).getByTestId("drawer-review-finding-text")).toContainText("BLOCKER-B");
  await expect(findings.nth(0).getByTestId("drawer-review-finding-loc")).toHaveText(`${LONG_PATH}:1204`);
  await expect(findings.nth(0).getByTestId("drawer-review-finding-round")).toHaveText(/^(new|still not fixed)$/);
  await expectNoSidewaysOverflow(drawer, findings, "long findings");
  const fontPx = await findings.nth(0).getByTestId("drawer-review-finding-text").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(fontPx, "finding text at the 13 px base").toBeGreaterThanOrEqual(13);
  // The previous round, as this review checked it: its tally, then each check named by the
  // anchor's finding (past the reused copy of this verdict), the fixed one struck through.
  await expect(drawer.getByTestId("drawer-review-previous")).toBeVisible();
  await expect(drawer.getByTestId("drawer-review-previous-tally")).toHaveText("1 fixed · 1 not fixed");
  const checks = drawer.getByTestId("drawer-review-previous-check");
  await expect(checks).toHaveCount(2);
  await expect(checks.first()).toBeVisible();
  await expect(checks.nth(0)).toHaveAttribute("data-status", "fixed");
  const fixedText = checks.nth(0).getByTestId("drawer-review-previous-text");
  await expect(fixedText).toContainText("ANCHOR-ONE the total drifts on refresh");
  await expect(fixedText).toHaveCSS("text-decoration-line", "line-through");
  await expect(checks.nth(0).getByTestId("drawer-review-severity")).toHaveText("Major");
  await expect(checks.nth(0)).toContainText("src/cart/totals.ts:12");
  await expect(checks.nth(1)).toHaveAttribute("data-status", "not-fixed");
  const openText = checks.nth(1).getByTestId("drawer-review-previous-text");
  await expect(openText).toContainText("ANCHOR-TWO rounding happens per line");
  await expect(openText).not.toHaveCSS("text-decoration-line", "line-through");
  await expect(checks.nth(1).getByTestId("drawer-review-previous-status")).toHaveText("not fixed (still open)");
  await expect(checks.nth(1)).toContainText("still rounds per line");
  await expect(drawer.getByTestId("drawer-review-previous")).not.toContainText("Finding 1");
  // Automatic rounds: the pipeline's switch, once the setting is read, with the design's hint.
  const auto = drawer.getByTestId("drawer-review-auto");
  const autoSwitch = auto.getByRole("switch", { name: "Automatic rounds" });
  await expect(autoSwitch).toBeEnabled({ timeout: UI_MS });
  await expect(autoSwitch).toHaveAttribute("aria-checked", /^(true|false)$/);
  await expect(auto).toContainText("The agent fixes findings and asks for review again, up to 3 rounds");
  // It is the board-wide pipeline switch, and the row says so where it can be seen (and to a
  // screen reader, as the switch's description).
  const scope = auto.getByTestId("drawer-review-auto-scope");
  await expect(scope).toBeVisible();
  await expect(scope).toHaveText("Turns the automatic pipeline (reviews, tests, fixes) on or off for this board, not only this card.");
  await expect(autoSwitch).toHaveAccessibleDescription(/for this board, not only this card/);
  await screenshot(e.page, "drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", "review");

  // Activity: a timeline, newest first (UI v2); the long line wraps inside the drawer.
  await drawerTab(e.page, "activity");
  const lines = drawer.getByTestId("drawer-activity-line");
  await expect(lines).toHaveText([ACTIVITY_LONG, "Moved to In progress", "Created in To do"]);
  const lineBox = (await lines.nth(0).boundingBox())!;
  expect(lineBox.height, "the long line wraps onto several lines").toBeGreaterThan(30);
  await expectNoSidewaysOverflow(drawer, lines, "long activity");
  await screenshot(e.page, "drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", "activity");
  // A picked tab stays picked.
  await drawerTab(e.page, "overview");
  // An empty description opens in its editor.
  await expect(drawer.getByTestId("drawer-tab-overview")).toBeVisible();
  await expect(drawer.getByTestId("drawer-description")).toBeVisible();
  await drawer.getByTestId("drawer-close").click();

  // The failed card: Tests; passed of total over a bar; the 40-line message folded to six lines until asked.
  await card(e.page, "failed tests card").getByTestId("board-card-handle").click();
  await expect(drawer).toHaveAttribute("data-tab", "tests", { timeout: UI_MS });
  // UI v2: the header's state says how many specs failed.
  await expect(drawer.getByTestId("drawer-meta-status")).toHaveText("1 of 4 specs failed");
  await expect(drawer.getByTestId("drawer-tests-counts")).toHaveText("3 / 4 passed");
  // UI v2 audit detail pass: the pass count 22 px; the Tests tab ends 28 above the drawer's bottom.
  await expectCssInEveryTheme(e.page, [
    [drawer.getByTestId("drawer-tests-counts"), "font-size", "22px"],
    [drawer.getByTestId("drawer-tab-tests"), "padding-bottom", "28px"],
  ]);
  await expect(drawer.getByTestId("drawer-tests-bar").locator('[data-status="passed"]')).toHaveCount(3);
  await expect(drawer.getByTestId("drawer-tests-bar").locator('[data-status="failed"]')).toHaveCount(1);
  await expect(drawer.getByTestId("drawer-tests-meta")).toContainText("whole suite");
  const failure = drawer.getByTestId("drawer-test-failure");
  await expect(failure).toHaveCount(1);
  const message = failure.getByTestId("drawer-test-message");
  const folded = ((await message.textContent()) ?? "").split("\n").length;
  expect(folded, "folded to six lines").toBeLessThanOrEqual(6);
  await failure.getByTestId("drawer-test-message-more").click();
  await expect.poll(async () => ((await message.textContent()) ?? "").split("\n").length, { timeout: UI_MS }).toBe(MESSAGE_LINES);
  // A failure that fails on main too is listed apart, saying so.
  const pre = drawer.getByTestId("drawer-test-preexisting");
  await expect(pre).toHaveCount(1);
  await expect(pre.getByTestId("drawer-test-preexisting-badge")).toHaveText("Pre-existing on main");
  await expectNoSidewaysOverflow(drawer, drawer.locator('[data-testid="drawer-test-failure"], [data-testid="drawer-test-preexisting"]'), "long failure");
  await screenshot(e.page, "drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", "tests");
  await drawer.getByTestId("drawer-close").click();

  // An idle card: Overview, "To do · Idle", no action button.
  await card(e.page, "idle card").getByTestId("board-card-handle").click();
  await expect(drawer).toHaveAttribute("data-tab", "overview", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-meta-column")).toHaveText("To do");
  await expect(drawer.getByTestId("drawer-meta-status")).toHaveText("Idle");
  await expect(drawer.getByTestId("drawer-status").locator('[data-primary="true"]')).toHaveCount(0);
  await expect(drawer.getByTestId("drawer-meta-agent")).toBeVisible();
  // UI v2 Overview: the owner and the machine have their own rows.
  await expect(drawer.getByTestId("drawer-meta-owner")).toContainText("You");
  await expect(drawer.getByTestId("drawer-meta-machine")).toContainText("This Mac");
  await expect(drawer.getByTestId("drawer-meta-rounds")).toHaveText("0/3");
  // UI v2 audit detail pass: a detail row is one 18 px line, a picker row too (its 28 px picker
  // overhangs the line), in every theme.
  await expectCssInEveryTheme(e.page, [
    [drawer.getByTestId("drawer-meta-machine"), "height", "18px"],
    [drawer.getByTestId("drawer-meta-priority"), "height", "18px"],
    [drawer.getByTestId("drawer-priority"), "height", "28px"],
  ]);
  // UI v2 header: the project and board, who works the card, five tabs.
  await expect(drawer.getByTestId("drawer-place")).toContainText("Local board");
  await expect(drawer.getByTestId("drawer-agent-owner")).toBeVisible();
  await expect(drawer.getByTestId("drawer-tab")).toHaveText(["Overview", "Comments", "Review", "Tests", "Activity"]);
  await screenshot(e.page, "drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", "overview");

  evidence("drawer-opens-on-the-tab-the-state-calls-for-with-one-action-and-the-rest-in-the-menu", {
    stuck: stuck.id,
    failed: failed.id,
    findingsOrder: ["blocker", "blocker", "major", "minor", "nit"],
    foldedLines: folded,
  });
});

/**
 * Each Details value's text: its scroll and client widths, its text, and the tooltip of the
 * nearest element that has one (the value's own, or its picker's).
 */
const detailValues = (drawer: Locator) =>
  drawer.getByTestId("drawer-details").evaluate((root) => {
    const ids = ["drawer-agent", "drawer-model", "card-account", "drawer-priority", "drawer-type"];
    return ids.map((id) => {
      const trigger = root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (trigger === null) return { id, text: "", clipped: true, title: null };
      // The value's own text box: the SelectValue's span (or what it holds), the widest that clips.
      const boxes = [trigger, ...Array.from(trigger.querySelectorAll<HTMLElement>("span"))];
      const clipped = boxes.some((b) => b.scrollWidth > b.clientWidth + 1);
      const title = trigger.closest<HTMLElement>("[title]")?.getAttribute("title") ?? null;
      // The value alone (the account's avatar initial is not part of it).
      const value = trigger.querySelector<HTMLElement>('[data-slot="select-value"], [data-slot="combobox-value"]') ?? trigger;
      return { id, text: (value.textContent ?? "").trim(), clipped, title };
    });
  });

test("drawer-details-values-read-in-full-and-long-ones-truncate-with-a-tooltip", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const c = await rpcCard(e.page, e.projectId, "details card", { column: "todo" });
  for (const fields of [{ priority: "high" }, { type: "feature" }]) {
    const set = await rawRpc(e.page, "SetCardFields", { cardId: c.id, ...fields });
    expect(set.ok, `SetCardFields ${JSON.stringify(set)}`).toBe(true);
  }
  const drawer = e.page.getByTestId("card-drawer");
  await card(e.page, "details card").getByTestId("board-card-handle").click();
  await expect(drawer).toHaveAttribute("data-tab", "overview", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-priority")).toHaveText("High", { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-type")).toHaveText("Feature");
  await expect(drawer.getByTestId("drawer-agent")).toHaveText("Claude");
  await expect(drawer.getByTestId("drawer-model")).toHaveText("Default");
  // The account's avatar initials sit beside its name: the name itself, in full.
  await expect(drawer.getByTestId("card-account").locator('[data-slot="select-value"], [data-slot="combobox-value"]')).toHaveText("Claude (default)");

  // 2026-12-15 (owner): "Cla…", "Def…", "Muhas…", "Hig", "Featur" at the default width. Every
  // value reads in full, in every theme, and each picker's tooltip names it.
  for (const theme of DS_THEMES.filter((t) => t.id === "graphite" || t.id === "daylight")) {
    await applyTheme(e.page, theme);
    const values = await detailValues(drawer);
    for (const v of values) {
      expect(v.text, `${theme.id}: ${v.id} has a value`).not.toBe("");
      expect(v.clipped, `${theme.id}: ${v.id} "${v.text}" reads in full`).toBe(false);
      expect(v.title ?? "", `${theme.id}: ${v.id}'s tooltip names it`).toContain(v.text);
    }
    // Priority and Type are below the fold: the shot shows every Details value.
    await drawer.getByTestId("drawer-meta-type").scrollIntoViewIfNeeded();
    await screenshot(e.page, "drawer-details-values-read-in-full-and-long-ones-truncate-with-a-tooltip", theme.scheme);
  }

  // A narrow drawer: nothing spills out of it; what is cut keeps a tooltip with the whole value.
  await drawer.evaluate((el) => {
    el.style.width = "360px";
  });
  await expectNoSidewaysOverflow(drawer, drawer.getByTestId("drawer-details").locator("[data-slot=detail-row]"), "narrow drawer");
  for (const v of await detailValues(drawer)) {
    expect(v.title ?? "", `narrow: ${v.id}'s tooltip names it`).toContain(v.text.replace(/…$/, ""));
  }
  await drawer.getByTestId("drawer-meta-type").scrollIntoViewIfNeeded();
  await screenshot(e.page, "drawer-details-values-read-in-full-and-long-ones-truncate-with-a-tooltip", "narrow");
});
