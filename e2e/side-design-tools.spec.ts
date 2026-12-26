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
 * The finer hand on a design, on the real app with the scripted agent: an element's styles in
 * Properties, copied to another and undone; several screens taken, locked, grouped and aligned;
 * words replaced everywhere; a guide a screen falls in with, and the column grid; the project's
 * design system on the screens and changed by hand; and the design taken out as PNG, SVG and zip.
 */

const { screenshot, record, writeReport } = createReporter("side-design-tools");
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

const styleOf = (page: Page, id: string, selector: string, name: string) =>
  inScreen(page, id).locator(selector).evaluate((el, p) => (globalThis as unknown as { getComputedStyle: (e: unknown) => { getPropertyValue: (n: string) => string } }).getComputedStyle(el).getPropertyValue(p), name);

test("design-finer-hand", async () => {
  test.setTimeout(160_000);
  const t = "design-finer-hand";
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
  const nameOf = (id: string) => screenOf(page, id).getByTestId("design-screen-name");
  /** Where an element is in the window. */
  const placeOf = async (id: string, selector: string) => {
    // The frame is drawn smaller than its page, which the page does not know.
    const frame = (await page.locator(`[data-screen="${id}"] [data-testid="design-frame"]`).boundingBox())!;
    const [x, y, width] = await inScreen(page, id).locator(selector).first().evaluate((el) => {
      const node = el as unknown as { getBoundingClientRect: () => { x: number; y: number; height: number }; ownerDocument: { documentElement: { clientWidth: number } } };
      const box = node.getBoundingClientRect();
      return [box.x + 20, box.y + box.height / 2, node.ownerDocument.documentElement.clientWidth] as const;
    });
    return [frame.x + (x * frame.width) / width, frame.y + (y * frame.width) / width] as const;
  };
  /** An entry of a menu's own menu, by the keyboard. */
  const pickIn = async (menu: string, item: string): Promise<void> => {
    await page.getByRole("menuitem", { name: menu, exact: true }).press("ArrowRight");
    await page.getByTestId(item).press("Enter");
  };
  /** Clicks an element once its screen is drawn and the canvas rests: it is fitted anew as a panel opens. */
  const take = async (id: string, selector: string): Promise<void> => {
    await expect(page.getByTestId("design-frame-next")).toHaveCount(0);
    // The panel slides in: hover waits until it rests.
    await page.getByTestId("design-screen-name").first().hover();
    let last = "";
    await expect.poll(async () => { const now = String(await placeOf(id, selector)); const same = now === last; last = now; return same; }, { intervals: [500] }).toBe(true);
    await page.mouse.click(...(await placeOf(id, selector)));
  };

  // Properties: read from the page, shown at once, stored, undone; a style goes to another element.
  await canvas.press("p");
  await canvas.press("s");
  await take("cart", "h1");
  const size = page.getByTestId("property-font-size");
  await expect(size).toHaveValue("28");
  await size.fill("40");
  await size.press("Enter");
  await expect.poll(() => styleOf(page, "cart", "h1", "font-size")).toBe("40px");
  await expect(page.getByTestId("property-off-font-size")).toBeVisible();
  await page.getByTestId("property-color").fill("rgb(200, 10, 20)");
  await page.getByTestId("property-color").press("Enter");
  await expect.poll(() => styleOf(page, "cart", "h1", "color")).toBe("rgb(200, 10, 20)");
  await screenshot(page, t, "properties");
  await expect(page.getByTestId("design-frame-next")).toHaveCount(0);
  await canvas.press("Meta+Alt+c");
  await take("done", "h1");
  await expect(size).toHaveValue("28");
  await canvas.press("Meta+Alt+v");
  await expect.poll(() => styleOf(page, "done", "h1", "font-size")).toBe("40px");
  await canvas.press("Meta+z");
  await expect.poll(() => styleOf(page, "done", "h1", "font-size")).toBe("28px");
  // Two at once, with Shift; one element taken out and back.
  await take("done", "h1");
  await page.keyboard.down("Shift");
  await take("done", "p");
  await page.keyboard.up("Shift");
  await expect(page.getByTestId("design-picked")).toHaveCount(2);
  await page.getByTestId("property-letter-spacing").fill("2");
  await page.getByTestId("property-letter-spacing").press("Enter");
  await expect.poll(async () => [await styleOf(page, "done", "h1", "letter-spacing"), await styleOf(page, "done", "p", "letter-spacing")]).toEqual(["2px", "2px"]);
  await take("done", "p");
  await expect(page.getByTestId("design-picked")).toHaveCount(1);
  await canvas.focus();
  await canvas.press("Backspace");
  await expect(inScreen(page, "done").locator("p")).toHaveCount(0);
  await canvas.press("Meta+z");
  await expect(inScreen(page, "done").locator("p")).toHaveCount(1);
  await canvas.press("p");
  await canvas.press("v");

  // Several screens: a locked one stays, a group moves together, and they line up.
  await nameOf("payment").click();
  await canvas.press("Shift+L");
  await expect(nameOf("payment").getByLabel("Locked")).toBeVisible();
  await canvas.press("Backspace");
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await nameOf("cart").click();
  await nameOf("done").click({ modifiers: ["Shift"] });
  await canvas.press("Meta+g");
  await canvas.press("Escape");
  await nameOf("cart").click();
  await expect(page.locator('[data-testid="design-screen"][data-taken="true"]')).toHaveCount(2);
  const before = await Promise.all(["cart", "payment", "done"].map(async (id) => (await screenOf(page, id).boundingBox())!.y));
  await canvas.press("Shift+ArrowDown");
  await canvas.press("Shift+ArrowDown");
  await canvas.press("Meta+a");
  await expect(page.locator('[data-testid="design-screen"][data-taken="true"]')).toHaveCount(3);
  await expect.poll(async () => (await screenOf(page, "done").boundingBox())!.y).toBeGreaterThan(before[2]! + 2);
  expect(Math.abs((await screenOf(page, "payment").boundingBox())!.y - before[1]!)).toBeLessThan(1);
  await nameOf("cart").click({ button: "right" });
  await pickIn("Align", "design-align-top");
  await expect.poll(async () => Math.abs((await screenOf(page, "done").boundingBox())!.y - (await screenOf(page, "payment").boundingBox())!.y)).toBeLessThan(1);
  await nameOf("payment").click();
  await canvas.press("Shift+L");
  await expect(nameOf("payment").getByLabel("Locked")).toHaveCount(0);

  // Words everywhere, on every page.
  await canvas.press("Meta+f");
  await page.getByTestId("design-find-text").fill("your");
  await expect(page.getByTestId("design-found")).toHaveCount(3);
  await page.getByTestId("design-find-to").fill("Our");
  await screenshot(page, t, "find");
  await page.getByTestId("design-replace").click();
  await expect(inScreen(page, "cart").locator("h1")).toHaveText("Our cart");
  await expect(page.getByTestId("design-find-count")).toHaveText("Not on any screen");
  await page.getByTestId("design-find-text").press("Escape");
  await canvas.press("Meta+z");
  await expect(inScreen(page, "cart").locator("h1")).toHaveText("Your cart");

  // A guide out of the ruler, and the columns.
  await canvas.press("Shift+R");
  const ruler = (await page.getByTestId("design-ruler-x").boundingBox())!;
  await page.mouse.move(ruler.x + 200, ruler.y + 8);
  await page.mouse.down();
  await page.mouse.move(ruler.x + 200, ruler.y + 120, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId("design-guide")).toHaveCount(1);
  await canvas.press("Shift+G");
  await expect(screenOf(page, "cart").getByTestId("design-column")).toHaveCount(4);
  await screenshot(page, t, "guides");
  const guide = (await page.getByTestId("design-guide").boundingBox())!;
  await page.mouse.move(ruler.x + 60, guide.y + guide.height / 2);
  await page.mouse.down();
  await page.mouse.move(ruler.x + 60, ruler.y + 6, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId("design-guide")).toHaveCount(0);
  await canvas.press("Shift+G");
  await canvas.press("Shift+R");

  // The design taken out: a picture of an element, the screens as SVG, all of it as a zip.
  await page.evaluate(`(() => {
    window.taken = [];
    const make = URL.createObjectURL;
    URL.createObjectURL = (blob) => { blob.arrayBuffer().then((b) => window.taken.push([...new Uint8Array(b.slice(0, 4))])); return make(blob); };
    document.addEventListener("click", (e) => { if (e.target instanceof HTMLElement && e.target.dataset.testid === "artifact-download-link") { window.names = [...(window.names ?? []), e.target.download]; e.preventDefault(); } }, true);
  })()`);
  const got = () => page.evaluate("[window.names, window.taken]");
  await nameOf("cart").click();
  await canvas.press("Meta+Backspace");
  await nameOf("cart").click();
  await expect(page.locator('[data-testid="design-screen"][data-taken="true"]')).toHaveCount(1);
  await nameOf("cart").click({ button: "right" });
  await pickIn("Export", "design-export-png");
  await expect.poll(got, { timeout: UI_MS }).toEqual([["Cart.png"], [[137, 80, 78, 71]]]);
  for (const as of ["svg", "zip"]) {
    await page.getByTestId("artifact-download").hover();
    await page.getByTestId("artifact-download").click();
    await page.getByTestId(`artifact-export-${as}`).click();
    await expect(page.getByTestId("artifact-download")).toBeEnabled({ timeout: UI_MS });
  }
  await expect.poll(got, { timeout: UI_MS }).toEqual([["Cart.png", "Checkout.zip", "Checkout.zip"], [[137, 80, 78, 71], [80, 75, 3, 4], [80, 75, 3, 4]]]);

  // A design system: on the design from its menu, opened, a value changed by hand.
  await turn("system please");
  await expect(page.getByTestId("artifact-view")).toContainText("Trail", { timeout: UI_MS });
  const values = page.frameLocator('[data-testid="artifact-frame"]');
  await expect(values.locator("h1")).toHaveText("Trail");
  await expect(values.locator("button")).toHaveText("Continue");
  await page.getByTestId("system-edit").click();
  const brand = page.locator('[data-token="brand"] input:not([type="color"])');
  await brand.fill("#112233");
  await brand.press("Enter");
  await expect(page.getByTestId("artifact-version")).toHaveText("Version 2");
  await expect.poll(() => values.locator(".chip").evaluate((el) => (globalThis as unknown as { getComputedStyle: (e: unknown) => { backgroundColor: string } }).getComputedStyle(el).backgroundColor)).toBe("rgb(17, 34, 51)");
  await screenshot(page, t, "system");
  await page.getByTestId("artifact-back").click();
  await page.getByTestId("artifact-row").filter({ hasText: "Checkout" }).click();
  await page.getByTestId("design-more").click();
  await page.getByTestId("design-system-menu").press("ArrowRight");
  await page.getByTestId("design-system-item").filter({ hasText: "Trail" }).press("Enter");
  await expect
    .poll(() => inScreen(page, "cart").locator("html").evaluate((el) => (el as unknown as { style: { getPropertyValue: (n: string) => string } }).style.getPropertyValue("--brand")))
    .toBe("#112233");
});
