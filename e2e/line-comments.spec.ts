// Comments on changed lines, on the real built app: written under lines of the diff, sent to the
// agent together, answered one by one.
//
// How this can fail (written before the code):
// - the "+" does not show, or its comment lands under another line;
// - a comment is lost by a restart, or by another one being started;
// - the message goes without the comments, or cannot be sent with them alone;
// - an answer shows under another comment, or not at all;
// - comments sent while a turn runs are not in the queue, or cannot be taken back out of it;
// - a comment on a line that changed since says nothing about it;
// - a card's comments do not reach its agent, or leave the card in Review.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { card, git, rpcCard, rpcMove } from "./helpers/board";
import { setBoardSettings } from "./helpers/pipeline";
import { disposeTracker, newTracker, openColumn, openThreadPanel, p11, relaunchP10, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW, type P10Env } from "./helpers/phase11";
import { openBoardIn } from "./helpers/project";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/line-comments") };

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const TOTAL = ["export function total(cart: Cart) {", "  const sum = addPrices(cart.items);", "  return sum;", "}", ""];
const TOTAL_NOW = ["export function total(cart: Cart) {", "  const sum = subtotal(cart.items);", "  const discount = sum * 0.1;", "  return sum - discount;", "}", ""];

async function openChanges(page: Page): Promise<void> {
  await openColumn(page);
  const tab = page.locator('[data-testid="side-tab"][data-kind="changes"]');
  if ((await tab.count()) > 0) await tab.first().click();
  else {
    if ((await page.getByTestId("side-kind-card").count()) === 0) await page.getByTestId("side-new-tab").click();
    await page.locator('[data-testid="side-kind-card"][data-kind="changes"]').click();
  }
  await expect(page.getByTestId("changes-tab")).toBeVisible({ timeout: UI_MS });
}

/** A project with two changed files, a thread on it, its Changes tab open. */
async function setup(title: string): Promise<{ e: P10Env; panel: Locator; thread: { id: string; title: string } }> {
  const e = await setupP10(tr, ENV);
  mkdirSync(join(e.repo, "src"), { recursive: true });
  writeFileSync(join(e.repo, "src/total.ts"), TOTAL.join("\n"));
  writeFileSync(join(e.repo, "src/prices.ts"), "export const prices = {\n};\n");
  git(e.repo, "add", ".");
  git(e.repo, "commit", "-q", "-m", "line comments");
  writeFileSync(join(e.repo, "src/total.ts"), TOTAL_NOW.join("\n"));
  writeFileSync(join(e.repo, "src/prices.ts"), "export const prices = {\n  member: 0.9,\n};\n");
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, title);
  const panel = await openThreadPanel(e.page, thread);
  await openChanges(e.page);
  return { e, panel, thread };
}

const lineOf = (root: Locator, n: number): Locator => root.locator(`[data-line="${n}"][data-line-type="change-addition"]`);

/** Hovers a line and presses its "+". */
async function comment(page: Page, root: Locator, line: number, text: string): Promise<void> {
  await lineOf(root, line).hover();
  await root.locator("[data-utility-button]").click();
  await page.getByTestId("line-comment-input").fill(text);
  await page.getByTestId("line-comment-save").click();
  await expect(page.getByTestId("line-comment-editor")).toHaveCount(0);
}
const note = (page: Page, text: string): Locator => page.getByTestId("line-comment").filter({ hasText: text });
const openFile = (page: Page, path: string): Promise<void> => page.locator(`[data-testid="changes-row"][data-path="${path}"]`).getByTestId("changes-row-open").click();

test("line-comments-are-written-sent-together-and-answered", async () => {
  test.setTimeout(120_000);
  const NAME = "line-comments-are-written-sent-together-and-answered";
  let { e, thread } = await setup("Checkout refactor");
  let page = e.page;
  const file = () => page.getByTestId("changes-file");
  await openFile(page, "src/total.ts");
  await comment(page, file(), 3, "Read this from the price list.");
  await comment(page, file(), 4, "Never go below zero.");
  await openFile(page, "src/prices.ts");
  await comment(page, file(), 2, "Name this memberRate.");
  const chip = () => page.getByTestId("composer-comments");
  await expect(chip()).toHaveAttribute("data-count", "3");
  await expect(page.getByTestId("composer-input")).toHaveAttribute("placeholder", "Add a message, or just send");

  // A restart keeps them, under the same lines.
  e = await relaunchP10(tr, e, ENV);
  page = e.page;
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await openThreadPanel(page, thread);
  await openChanges(page);
  await expect(chip()).toHaveAttribute("data-count", "3", { timeout: UI_MS });
  await openFile(page, "src/total.ts");
  await expect(page.getByTestId("line-comment")).toHaveCount(2, { timeout: UI_MS });

  // Changed in place; the list says where each is, and deleting all of them asks first.
  await note(page, "Never go below zero.").hover();
  await note(page, "Never go below zero.").getByTestId("line-comment-edit").click();
  await page.getByTestId("line-comment-input").fill("Never go below zero, even with a coupon.");
  await screenshot(page, NAME, "edit");
  await page.keyboard.press("Control+Enter");
  await page.getByTestId("composer-comments-open").click();
  await expect(page.getByTestId("composer-comments-row")).toHaveText([/price list.*total\.ts, line 3/, /coupon.*total\.ts, line 4/, /memberRate.*prices\.ts, line 2/]);
  await screenshot(page, NAME, "list");
  await page.getByTestId("composer-comments-delete").click();
  const asked = page.getByTestId("line-comments-delete-confirm");
  await expect(asked).toContainText("Delete 3 comments?");
  await asked.getByRole("button", { name: "Keep them" }).click();
  await page.getByTestId("composer-comments-open").click();

  // Sent with no words of their own; each shows what became of it.
  await page.getByTestId("composer-send").click();
  await expect(chip()).toHaveCount(0);
  await expect(page.getByTestId("message-comments")).toContainText("total.ts:4");
  await expect(page.getByTestId("turn-activity")).toContainText("Working on your comments");
  await expect(note(page, "price list")).toHaveAttribute("data-state", "done", { timeout: UI_MS });
  await expect(note(page, "price list").getByTestId("line-comment-answer")).toHaveText("Uses the price list now");
  await expect(note(page, "coupon")).toHaveAttribute("data-state", "working");
  await expect(page.getByTestId("turn-activity")).toContainText("1 of 3 done");
  await screenshot(page, NAME, "working");
  await expect(note(page, "coupon")).toHaveAttribute("data-state", "done", { timeout: UI_MS });
  await expect(file().getByTestId("changes-comments")).toHaveAttribute("data-done", "true");
  await openFile(page, "src/prices.ts");
  const question = note(page, "Name this memberRate.");
  await expect(question).toHaveAttribute("data-state", "question", { timeout: UI_MS });
  await screenshot(page, NAME, "question");

  // The answer goes at once, on the same line, and takes the question's place.
  await question.getByTestId("line-comment-choice").first().click();
  await expect(page.getByTestId("line-comment").filter({ hasText: "Use that one" })).toHaveAttribute("data-state", "done", { timeout: UI_MS });
  await expect(page.getByTestId("line-comment")).toHaveCount(1);
  await screenshot(page, NAME, "answered");
});

test("line-comments-wait-in-the-queue-and-notice-a-changed-line", async () => {
  test.setTimeout(90_000);
  const NAME = "line-comments-wait-in-the-queue-and-notice-a-changed-line";
  const { e, panel } = await setup("Queue comments");
  const page = e.page;
  const file = page.getByTestId("changes-file");
  await openFile(page, "src/total.ts");

  // Two lines at once: dragged from the first one's "+".
  await lineOf(file, 2).hover();
  const plus = (await file.locator("[data-utility-button]").boundingBox())!;
  const last = (await lineOf(file, 3).boundingBox())!;
  await page.mouse.move(plus.x + 6, plus.y + 6);
  await page.mouse.down();
  await page.mouse.move(last.x + 6, last.y + last.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId("line-comment-editor")).toContainText("Lines 2 to 3");
  await page.getByTestId("line-comment-input").fill("Keep these in one place.");
  await screenshot(page, NAME, "range");
  await page.getByTestId("line-comment-save").click();

  await panel.getByTestId("composer-input").fill("queue-slow first");
  await page.getByTestId("composer-comments-delete").click();
  await page.getByTestId("line-comments-delete-confirm").getByRole("button", { name: "Delete" }).click();
  await panel.getByTestId("composer-send").click();
  await expect(page.getByTestId("turn-running")).toBeVisible({ timeout: UI_MS });
  await comment(page, file, 4, "Never go below zero.");
  await panel.getByTestId("composer-send").click();
  await expect(page.getByTestId("queued-message-text")).toHaveText("1 comment", { timeout: UI_MS });
  await expect(note(page, "Never go below zero.")).toHaveAttribute("data-state", "queued");
  await screenshot(page, NAME, "queued");
  // Taken back out of the queue, it is a comment to change again.
  await page.getByTestId("queued-message").getByRole("button", { name: /edit/i }).click();
  await expect(note(page, "Never go below zero.")).toHaveAttribute("data-state", "draft", { timeout: UI_MS });
  await expect(panel.getByTestId("composer-input")).toHaveValue("");

  // The line it is on is written over.
  writeFileSync(join(e.repo, "src/total.ts"), TOTAL_NOW.join("\n").replace("return sum - discount", "return applyCoupons(sum - discount)"));
  await page.getByTestId("changes-refresh").click();
  const changed = note(page, "Never go below zero.");
  await expect(changed).toHaveAttribute("data-state", "changed", { timeout: UI_MS });
  await screenshot(page, NAME, "changed");
  await changed.getByTestId("line-comment-keep").click();
  await expect(changed).toHaveAttribute("data-state", "draft");
});

test("a-card-is-reviewed-line-by-line-and-sent-back", async () => {
  test.setTimeout(120_000);
  const NAME = "a-card-is-reviewed-line-by-line-and-sent-back";
  const e = await setupP10(tr, ENV);
  const page = e.page;
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await setBoardSettings(page, { autoPipeline: false });
  await openBoardIn(page, e.projectId);
  const c = await rpcCard(page, e.projectId, "build the total");
  await rpcMove(page, c.id, "in_progress", 0);
  await expect(page.locator(`[data-testid="board-column"][data-column="review"]`).locator('[data-testid="card-title"]')).toHaveText("build the total", { timeout: 40_000 });
  await card(page, "build the total").getByTestId("card-title").click();
  const drawer = page.getByTestId("card-drawer");
  await drawer.locator('[data-testid="drawer-tab"][data-tab="review"]').click();
  await expect(drawer.getByTestId("drawer-ready")).toBeVisible({ timeout: UI_MS });
  const file = drawer.locator('[data-testid="drawer-changes-file"][data-path="total.ts"]');
  await comment(page, file, 2, "Name this memberRate.");
  await expect(drawer.getByTestId("drawer-send-back")).toContainText("1 comment");
  await screenshot(page, NAME, "commented");
  await drawer.getByTestId("drawer-send-back-go").click();
  await expect(note(page, "Name this memberRate.")).toHaveAttribute("data-state", "done", { timeout: 20_000 });
  await expect(drawer.getByTestId("drawer-send-back")).toHaveCount(0);
});
