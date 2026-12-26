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
 * What the owner does with a design themselves, on the real app with the scripted agent: its pages,
 * its tweaks (every screen follows, no turn runs), Layers (closed until asked for), a screen moved,
 * renamed, hidden and brought back with the keys, new words for a title, and Play, which follows the
 * screens' own links.
 */

const { screenshot, record, writeReport } = createReporter("side-design-play");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/design-play");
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
const colorOf = (page: Page, id: string, selector: string) =>
  inScreen(page, id).locator(selector).evaluate((el) => (globalThis as unknown as { getComputedStyle: (e: unknown) => { backgroundColor: string } }).getComputedStyle(el).backgroundColor);

test("design-used-by-hand", async () => {
  test.setTimeout(150_000);
  const t = "design-used-by-hand";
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
  await turn("/design Checkout in three steps");
  await expect(page.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  await turn(`draw ${await page.getByTestId("artifact-view").getAttribute("data-artifact-id")}`);
  await expect(inScreen(page, "done").locator("h1")).toHaveText("Thank you", { timeout: UI_MS });
  const canvas = page.getByTestId("design-canvas");
  const version = page.getByTestId("artifact-version");
  await expect(version).toHaveText("Version 2");

  // Pages: the other one has its own screens.
  await expect(page.getByTestId("design-page")).toHaveText("Page 1");
  await page.getByTestId("design-page").click();
  await page.getByTestId("design-page-item").nth(1).click();
  await expect(page.getByTestId("design-screen")).toHaveCount(1);
  await expect(inScreen(page, "wide-cart").locator("h1")).toHaveText("Your cart, wide");
  await canvas.press("[");
  await expect(page.getByTestId("design-screen")).toHaveCount(3);

  // Tweaks: every screen follows; the change is the owner's own version, stored with the design.
  await canvas.press("t");
  await page.getByTestId("design-tweak-swatch").nth(1).click();
  await expect.poll(() => colorOf(page, "payment", "button")).toBe("rgb(122, 60, 255)");
  await expect.poll(() => colorOf(page, "cart", ".go")).toBe("rgb(122, 60, 255)");
  await expect(version).toHaveText("Version 3");
  await page.locator('[data-tweak="dark"] [role="switch"]').click();
  await expect.poll(() => colorOf(page, "cart", "body")).toBe("rgb(20, 23, 26)");
  await screenshot(page, t, "tweaks");
  await canvas.press("Meta+z");
  await expect.poll(() => colorOf(page, "cart", "body")).toBe("rgb(255, 255, 255)");
  await canvas.press("t");
  await expect(page.getByTestId("design-tweaks")).toHaveCount(0);

  // Layers: closed until asked for; a row takes its element, the eye hides it.
  await expect(page.getByTestId("design-layers")).toHaveCount(0);
  await canvas.press("l");
  await expect(page.getByTestId("design-layer-screen")).toHaveCount(3);
  await page.getByRole("button", { name: "Open Cart" }).click();
  const title = page.getByTestId("design-layer").filter({ hasText: "Your cart" });
  await expect(title).toBeVisible();
  await title.hover();
  await title.getByTestId("design-layer-eye").click();
  await expect(inScreen(page, "cart").locator("h1")).toBeHidden();
  await title.getByTestId("design-layer-eye").click();
  await expect(inScreen(page, "cart").locator("h1")).toBeVisible();
  await title.getByRole("button", { name: "Your cart", exact: true }).click();
  await expect(page.getByTestId("design-picked")).toBeVisible();
  await screenshot(page, t, "layers");
  await page.getByTestId("design-words").fill("Your basket");
  await page.getByTestId("design-words-save").click();
  await expect(inScreen(page, "cart").locator("h1")).toHaveText("Your basket");
  await canvas.press("l");
  await canvas.press("v");

  // A screen: renamed, moved, hidden and undone with the keys; dragged by its name.
  await page.getByTestId("design-screen-name").filter({ hasText: "Done" }).click();
  await canvas.press("Enter");
  await page.getByTestId("design-name-box").fill("Finished");
  await page.getByTestId("design-name-box").press("Enter");
  await expect(screenOf(page, "done").getByTestId("design-screen-name")).toHaveText("Finished");
  await canvas.press("h");
  await expect(page.getByTestId("design-screen")).toHaveCount(2);
  await canvas.press("Meta+z");
  await expect(page.getByTestId("design-screen")).toHaveCount(3);
  const name = (await screenOf(page, "done").getByTestId("design-screen-name").boundingBox())!;
  await page.mouse.move(name.x + 8, name.y + 6);
  await page.mouse.down();
  await page.mouse.move(name.x + 8, name.y + 66, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await screenOf(page, "done").getByTestId("design-screen-name").boundingBox())!.y).toBeGreaterThan(name.y + 50);
  await canvas.press("a");
  await expect.poll(async () => Math.abs((await screenOf(page, "done").boundingBox())!.y - (await screenOf(page, "cart").boundingBox())!.y)).toBeLessThan(1);
  await expect(version).toHaveText("Version 3");
  // Removed, and back from the version before.
  await canvas.press("Backspace");
  await page.getByTestId("confirm-dialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByTestId("design-screen")).toHaveCount(2);
  await canvas.press("Meta+z");
  await expect(page.getByTestId("design-screen")).toHaveCount(3);

  // Play: the screens' own links, what was typed kept on the way back, Escape from inside the page.
  await page.getByTestId("design-screen-name").filter({ hasText: "Cart" }).click();
  await canvas.press("Meta+Enter");
  const play = page.getByTestId("design-play");
  const onStage = page.frameLocator('[data-testid="design-play-screen"]:not([hidden]) iframe');
  // A press as a hand makes it: the pointer comes to rest on the thing, then presses. One that jumps there
  // and presses in the same instant goes to the window and not into the frame (measured: 7 of 7 lost, 6 of 6
  // of these through).
  const press = async (selector: string): Promise<void> => {
    const frame = (await page.locator('[data-testid="design-play-screen"]:not([hidden]) iframe').boundingBox())!;
    const [x, y, width] = await onStage.locator(selector).evaluate((el) => {
      const node = el as unknown as { getBoundingClientRect: () => { x: number; y: number; width: number; height: number }; ownerDocument: { documentElement: { clientWidth: number } } };
      const box = node.getBoundingClientRect();
      return [box.x + box.width / 2, box.y + box.height / 2, node.ownerDocument.documentElement.clientWidth] as const;
    });
    const at = [frame.x + (x * frame.width) / width, frame.y + (y * frame.width) / width] as const;
    await page.mouse.move(at[0] - 5, at[1] - 5);
    await page.waitForTimeout(100);
    await page.mouse.move(...at);
    await page.waitForTimeout(100);
    await page.mouse.click(...at, { delay: 50 });
  };
  await expect(play).toHaveAttribute("data-screen", "cart");
  await expect.poll(() => onStage.locator(".go").evaluate((el) => (globalThis as unknown as { getComputedStyle: (e: unknown) => { backgroundColor: string } }).getComputedStyle(el).backgroundColor)).toBe("rgb(122, 60, 255)");
  await press(".go");
  await expect(play).toHaveAttribute("data-screen", "payment");
  await onStage.locator("input").fill("4242");
  await screenshot(page, t, "play");
  await press("button");
  await expect(page.getByTestId("design-play-name")).toContainText("Finished3 of 3");
  await page.getByTestId("design-play-back").click();
  await expect(onStage.locator("input")).toHaveValue("4242");
  await page.getByTestId("design-play-next").click();
  await press("button");
  await expect(play).toHaveAttribute("data-screen", "cart");
  await press("h1");
  await page.keyboard.press("ArrowRight");
  await expect(play).toHaveAttribute("data-screen", "payment");
  await press("h1");
  await page.keyboard.press("Escape");
  await expect(play).toHaveCount(0);

  // The keys, for whoever asks.
  await canvas.press("?");
  await expect(page.getByTestId("keyboard-shortcuts").getByText("Duplicate what is taken")).toBeVisible();
  await screenshot(page, t, "keys");
});
