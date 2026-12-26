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
 * A design, on the real app with the scripted agent: `/design` stays as typed in the chat while the
 * agent gets Aftermath's prompt for it; the closed column opens on the canvas with every screen
 * named; each is drawn in its place without reloading the others, with no network; the canvas zooms,
 * moves and fits; an older version can be picked.
 */

const { screenshot, record, writeReport } = createReporter("side-design");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/design");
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

const screenOf = (page: Page, id: string) => page.locator(`[data-testid="design-screen"][data-screen="${id}"]`);
const inScreen = (page: Page, id: string) => page.frameLocator(`[data-screen="${id}"] [data-testid="design-frame"]`);

test("design-drawn-on-the-canvas", async () => {
  test.setTimeout(150_000);
  const t = "design-drawn-on-the-canvas";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Design");
  await openThreadPanel(page, thread);
  const panel = page.getByTestId("side-panel");
  if ((await panel.getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
  const turn = async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);

  await turn("/design Checkout in three steps");
  await expect(panel).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect(page.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  await expect(page.getByTestId("design-screen").first()).toContainText("Not drawn yet");
  await expect(page.getByTestId("message-user").last()).toContainText("/design");
  await expect(page.getByTestId("message-user").last()).not.toContainText("design_create");
  await screenshot(page, t, "planned");

  const id = await page.getByTestId("artifact-view").getAttribute("data-artifact-id");
  await turn(`draw ${id}`);
  await expect(inScreen(page, "cart").locator("#v")).toHaveText("Your cart", { timeout: UI_MS });
  await expect(inScreen(page, "cart").locator("#net")).toHaveText("blocked", { timeout: UI_MS });
  await expect(inScreen(page, "payment").locator("#v")).toHaveText("Payment", { timeout: UI_MS });
  await expect(screenOf(page, "done")).toHaveAttribute("data-drawn", "false");
  await expect(page.getByTestId("artifact-card").last()).toContainText("Design · 2 of 3 screens");
  await expect(page.getByTestId("artifact-card")).toHaveCount(2);
  await screenshot(page, t, "drawn");

  // Zoom, move with the wheel, then fit again.
  const zoom = page.getByTestId("design-zoom");
  const fitted = await zoom.textContent();
  const left = async () => (await screenOf(page, "cart").boundingBox())!.x;
  const start = await left();
  // The panel is narrow here: the plus and minus buttons give way to Share and Build, which fit whole; the keys zoom.
  await expect(page.getByTestId("design-zoom-in")).toBeHidden();
  const [build, view] = await Promise.all([page.getByTestId("design-build").boundingBox(), page.getByTestId("design-canvas").boundingBox()]);
  expect(build!.x + build!.width).toBeLessThanOrEqual(view!.x + view!.width);
  await page.getByTestId("design-canvas").press("+");
  await expect(zoom).not.toHaveText(fitted!);
  await page.getByTestId("design-canvas").hover();
  await page.mouse.wheel(-120, 0);
  await expect.poll(left).toBeGreaterThan(start);
  await zoom.click();
  await expect(zoom).toHaveText(fitted!);
  await expect.poll(left).toBeCloseTo(start, 0);

  // Changing one screen leaves the other's frame as it is.
  const payment = await screenOf(page, "payment").locator("iframe").getAttribute("src");
  await turn(`change ${id}`);
  await expect(inScreen(page, "cart").locator("#v")).toHaveText("Cart", { timeout: UI_MS });
  expect(await screenOf(page, "payment").locator("iframe").getAttribute("src")).toBe(payment);

  await page.getByTestId("artifact-version").click();
  await screenshot(page, t, "versions");
  await page.getByTestId("artifact-version-item").nth(1).click();
  await expect(inScreen(page, "cart").locator("#v")).toHaveText("Your cart", { timeout: UI_MS });
});
