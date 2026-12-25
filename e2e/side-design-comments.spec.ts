import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { setWindowSize, WIDE_WINDOW } from "./helpers/phase11";
import { addProjectRpc, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Saying something on a design's canvas, on the real app with the scripted agent: a comment pinned
 * to an element reaches the design's chat, the agent changes the design, and its last words and the
 * version it made come back under the comment; with nobody following it only stays; the owner
 * resolves; an element picked with Select carries a request; an earlier version is restored.
 */

const { screenshot, record, writeReport } = createReporter("side-design-comments");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/design-comments");
const UI_MS = 15_000;
let launched: Launched | undefined;
let root: string | undefined;
let repo: string | undefined;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (launched !== undefined && info.status !== "passed") await screenshot(launched.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await launched?.cleanup().catch(() => undefined);
  if (repo !== undefined) rmSync(dirname(repo), { recursive: true, force: true });
  if (root !== undefined) removeTempRoot(root);
});
test.afterAll(() => writeReport());

const payment = (page: Page) => page.frameLocator('[data-screen="payment"] [data-testid="design-frame"]');
/** Clicks a place of the Payment screen, as parts of its size. */
const clickScreen = async (page: Page, x: number, y: number) => {
  const screen = page.locator('[data-screen="payment"] iframe');
  // The canvas fits itself again when the comments open below it: the whole screen is on it then.
  const foot = async () => {
    const [inner, outer] = [await screen.boundingBox(), await page.getByTestId("design-canvas").boundingBox()];
    return inner!.y + inner!.height < outer!.y + outer!.height;
  };
  await expect.poll(foot).toBe(true);
  const box = (await screen.boundingBox())!;
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
};

test("design-comments-are-followed", async () => {
  test.setTimeout(150_000);
  const t = "design-comments-are-followed";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Design");
  await openThreadPanel(page, thread);
  const turn = async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);
  await turn("plan a checkout");
  await expect(page.getByTestId("artifact-view")).toBeVisible({ timeout: UI_MS });
  await turn(`draw ${await page.getByTestId("artifact-view").getAttribute("data-artifact-id")}`);
  await expect(payment(page).locator("button")).toHaveText("Pay $84", { timeout: UI_MS });

  // A comment on the button, near the foot of the screen.
  await page.getByTestId("design-mode-comment").click();
  await expect(page.getByTestId("design-comments")).toBeVisible();
  await clickScreen(page, 0.5, 0.935);
  const box = page.getByTestId("design-comment-box").getByRole("textbox");
  await expect(box).toHaveAttribute("placeholder", "Comment on “Pay $84” button");
  await expect(page.getByTestId("design-picked")).toBeVisible();
  await box.fill("Say what happens next, not the price.");
  await screenshot(page, t, "writing");
  await box.press("Enter");

  const comment = page.getByTestId("design-comment");
  await expect(comment.getByTestId("design-comment-message")).toHaveCount(2, { timeout: 30_000 });
  await expect(comment.getByTestId("design-comment-message").last()).toContainText("The button says Pay now.");
  await expect(comment.getByTestId("design-comment-version")).toHaveText("See version 3");
  await expect(payment(page).locator("button")).toHaveText("Pay now", { timeout: UI_MS });
  await expect(page.getByTestId("message-design-note").last()).toHaveText("Comment 1 on Payment, “Pay $84” button");
  await expect(page.getByTestId("message-user").last()).toContainText("Say what happens next, not the price.");
  await expect(page.getByTestId("message-user").last()).not.toContainText("design-comment");
  await screenshot(page, t, "answered");

  // Nobody follows: the next one stays where it is, and nothing is sent.
  await page.getByTestId("design-follower").click();
  await page.getByRole("menuitemradio", { name: "Nobody" }).click();
  await expect(page.getByTestId("design-follower")).toHaveText("Nobody");
  await clickScreen(page, 0.3, 0.12);
  await page.getByTestId("design-comment-box").getByRole("textbox").fill("For later");
  await page.getByTestId("design-comment-box").getByRole("button", { name: "Comment" }).click();
  await expect(comment).toHaveCount(2);
  await expect(page.getByTestId("design-pin")).toHaveCount(2);
  await expect(page.getByTestId("design-comment-working")).toHaveCount(0);
  await expect(page.getByTestId("message-user")).toHaveCount(3);

  // Resolved: off the canvas, kept in the panel.
  await page.locator('[data-testid="design-comment"][data-number="1"]').getByTestId("design-comment-resolve").click();
  await expect(page.getByTestId("design-pin")).toHaveCount(1);
  await expect(page.getByTestId("design-resolved")).toHaveText("1 resolved");
  await screenshot(page, t, "resolved");

  // An earlier version: only looked at, and restored as the newest.
  await page.getByTestId("artifact-version").click();
  await page.getByTestId("artifact-version-item").nth(1).click();
  await expect(payment(page).locator("button")).toHaveText("Pay $84", { timeout: UI_MS });
  await expect(page.getByTestId("design-mode-comment")).toHaveCount(0);
  await page.getByTestId("artifact-restore").click();
  await expect(page.getByTestId("artifact-version")).toContainText("Version 4", { timeout: UI_MS });
  await expect(payment(page).locator("button")).toHaveText("Pay $84", { timeout: UI_MS });

  // Select: the picked element goes with the request.
  await page.getByTestId("design-mode-select").click();
  await clickScreen(page, 0.5, 0.935);
  await expect(page.getByTestId("design-request-target")).toHaveText("Pay $84 button in Payment");
  await screenshot(page, t, "select");
  await page.getByTestId("design-request-box").getByRole("textbox").fill("Shorter");
  await page.getByTestId("design-request-box").getByRole("button", { name: "Send" }).click();
  await expect(payment(page).locator("button")).toHaveText("Pay now", { timeout: 30_000 });
  await expect(page.getByTestId("message-design-note").last()).toHaveText("“Pay $84” button in Payment");
});
