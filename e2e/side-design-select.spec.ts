/*
 * The hand on a design's canvas, in the real app: areas that take screens and elements, Shift and
 * Command, dragging with snapping and copies, handles, order in a list, the clipboard, and keys that
 * the app itself uses elsewhere (Command-D, Command-B).
 *
 * It can fail so: a drag moves the canvas and selects nothing; a taken element's request box eats
 * Delete or the arrows; Command-B opens the board; a preview is not what is stored.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { openThreadPanel } from "./helpers/phase10";
import { rpcValue } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, setWindowSize, UI_MS, WINDOW_WIDE } from "./helpers/phase13";

const FIXTURES = join(import.meta.dirname, "fixtures/agent/design-play");
const SHOTS = join(import.meta.dirname, "artifacts", "side-design-select");
const tracker = newP13Tracker();
test.afterEach(() => disposeP13(tracker));

const screenOf = (page: Page, id: string) => page.locator(`[data-testid="design-screen"][data-screen="${id}"]`);
const nameOf = (page: Page, id: string) => screenOf(page, id).getByTestId("design-screen-name");
const inScreen = (page: Page, id: string) => page.frameLocator(`[data-screen="${id}"] [data-testid="design-frame"]`);

/** A chat with the design of three drawn screens, open and in view. */
async function open(): Promise<{ page: Page; canvas: Locator }> {
  mkdirSync(SHOTS, { recursive: true });
  const e = await setupP13(tracker, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }));
  const { page, projectId } = e;
  await setWindowSize(e, WINDOW_WIDE);
  const { id } = (await rpcValue(page, "CreateThread", { projectId, agent: "claude", model: "default", permissionMode: "auto", title: "Checkout" })) as { id: string };
  const turn = async (text: string) => {
    await rpcValue(page, "SendMessage", { threadId: id, text });
    await expect.poll(async () => (await workspace(page)).projects.flatMap((p) => p.threads).find((t) => t.id === id)!.status, { timeout: 30_000 }).toBe("idle");
  };
  await openThreadPanel(page, { id, title: "Checkout" });
  await turn("/design Checkout in three steps");
  await expect(page.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  await turn(`draw ${await page.getByTestId("artifact-view").getAttribute("data-artifact-id")}`);
  await expect(inScreen(page, "done").locator("h1")).toHaveText("Thank you", { timeout: UI_MS });
  const canvas = page.getByTestId("design-canvas");
  await canvas.press("Shift+!");
  await expect(nameOf(page, "done")).toBeInViewport();
  return { page, canvas };
}
const drag = async (page: Page, from: readonly [number, number], to: readonly [number, number], keys: readonly string[] = [], before?: () => Promise<void>) => {
  await page.mouse.move(...from);
  await page.mouse.down();
  for (const k of keys) await page.keyboard.down(k);
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await before?.();
  await page.mouse.up();
  for (const k of keys) await page.keyboard.up(k);
};
/** Between two boxes, in the design's own pixels. */
const gap = async (page: Page, a: string, b: string) => {
  const [one, two] = [(await screenOf(page, a).boundingBox())!, (await screenOf(page, b).boundingBox())!];
  const scale = one.width / 390;
  return [Math.round((two.x - one.x) / scale), Math.round((two.y - one.y) / scale)];
};

/** Where an element of a screen is in the window: Playwright leaves out that the frame is scaled. */
const boxIn = async (page: Page, id: string, l: Locator) => {
  const frame = (await screenOf(page, id).getByTestId("design-frame").boundingBox())!;
  const b = await l.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height, page: window.innerWidth };
  });
  const scale = frame.width / b.page;
  return { x: frame.x + b.x * scale, y: frame.y + b.y * scale, width: b.width * scale, height: b.height * scale };
};

test("design-select-screens", async () => {
  test.setTimeout(150_000);
  const { page, canvas } = await open();
  await canvas.press("v");
  const [cart, done] = [(await screenOf(page, "cart").boundingBox())!, (await screenOf(page, "done").boundingBox())!];
  const view = async () => (await screenOf(page, "cart").boundingBox())!.x;
  const x = await view();

  // An area over all three takes them, and the canvas stays.
  await drag(page, [cart.x - 12, cart.y + cart.height + 20], [done.x + done.width / 2, cart.y + cart.height / 2], [], async () => {
    await expect(page.getByTestId("design-band")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "band-screens.png") });
  });
  await expect(page.getByTestId("design-band")).toHaveCount(0);
  expect(Math.abs((await view()) - x)).toBeLessThan(1);
  await expect(page.getByTestId("design-handle")).toHaveCount(0);
  await expect(page.locator('[data-testid="design-screen"][data-taken="true"]')).toHaveCount(3);
  // The three go together: each is as far from the others as before.
  const apart = await gap(page, "cart", "done");
  await canvas.press("ArrowDown");
  await canvas.press("ArrowDown");
  expect(await gap(page, "cart", "done")).toEqual(apart);

  // One alone has handles; a drag from its body carries it, and it falls in with the others.
  await page.mouse.click(cart.x - 12, cart.y + cart.height + 20);
  await page.mouse.click(cart.x + cart.width / 2, cart.y + cart.height / 2);
  await expect(page.getByTestId("design-handle").first()).toBeAttached();
  const [dx] = await gap(page, "payment", "cart");
  await drag(page, [cart.x + cart.width / 2, cart.y + cart.height / 2], [cart.x + cart.width / 2 - 10, cart.y + cart.height / 2 + 3], [], async () => {
    await expect(page.getByTestId("design-snap-line").first()).toBeVisible();
  });
  await expect.poll(async () => (await gap(page, "payment", "cart"))[1]).toBe(0);
  expect((await gap(page, "payment", "cart"))[0]).toBeLessThan(dx!);
  await canvas.press("Meta+z");
  await expect.poll(async () => (await gap(page, "payment", "cart"))[0]).toBe(dx);

  // Option leaves a copy where it is let go; Command-D is the canvas's here.
  await drag(page, [cart.x + cart.width / 2, cart.y + cart.height / 2], [cart.x + cart.width / 2, cart.y + cart.height / 2 + 40], ["Alt"], async () => {
    await expect(page.getByTestId("design-copy")).toHaveCount(1);
  });
  await expect(page.getByTestId("design-screen")).toHaveCount(4);
  await canvas.press("Meta+d");
  await expect(page.getByTestId("design-screen")).toHaveCount(5);
  await canvas.press("Meta+z");
  await canvas.press("Meta+z");
  await expect(page.getByTestId("design-screen")).toHaveCount(3);

  // The corner resizes it, and says how large it is.
  await canvas.press("Shift+!");
  const at = (await screenOf(page, "done").boundingBox())!;
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  const body = (await screenOf(page, "done").getByTestId("design-frame").boundingBox())!;
  const corner = [body.x + body.width, body.y + body.height] as const;
  await drag(page, corner, [corner[0] - 20, corner[1] - 20], [], async () => {
    await expect(page.getByTestId("design-size")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "resize-screen.png") });
  });
  await expect.poll(async () => (await screenOf(page, "done").getByTestId("design-frame").boundingBox())!.width).toBeLessThan(body.width - 10);
  await canvas.press("Meta+z");
  await expect.poll(async () => Math.round((await screenOf(page, "done").getByTestId("design-frame").boundingBox())!.width)).toBe(Math.round(body.width));

  // Space moves the canvas, whatever the tool.
  const was = await view();
  await canvas.focus();
  await page.keyboard.down("Space");
  await drag(page, [at.x + 20, at.y + 60], [at.x - 40, at.y + 60]);
  await page.keyboard.up("Space");
  expect(Math.round(was - (await view()))).toBe(60);
});

test("design-select-elements", async () => {
  test.setTimeout(150_000);
  const { page, canvas } = await open();
  await canvas.press("s");
  await nameOf(page, "cart").click();
  await canvas.press("Shift+@");
  await page.waitForTimeout(300);
  const cart = inScreen(page, "cart");
  const picked = page.locator('[data-testid="design-picked"]');
  const middle = async (l: Locator): Promise<[number, number]> => {
    const b = await boxIn(page, "cart", l);
    return [b.x + b.width / 2, b.y + b.height / 2];
  };
  const rows = cart.locator("section > p");

  // An area over both rows takes both; Shift takes one out again.
  const [one, two] = [await boxIn(page, "cart", rows.nth(0)), await boxIn(page, "cart", rows.nth(1))];
  await drag(page, [one.x + one.width + 3, two.y + two.height - 4], [one.x + one.width * 0.8, one.y + 6], [], async () => {
    await expect(page.getByTestId("design-band")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "band-elements.png") });
  });
  await expect(page.getByTestId("design-together")).toBeVisible();
  const all = await picked.count();
  expect(all).toBeGreaterThan(1);
  await page.screenshot({ path: join(SHOTS, "several-elements.png") });
  await page.keyboard.press("Escape");
  await expect(picked).toHaveCount(0);

  // Command goes inside; Tab, Shift-Enter and the arrows go on from there, past the empty box.
  await page.mouse.click(...(await middle(cart.locator("h1"))));
  await expect(picked).toHaveCount(1);
  await page.keyboard.press("Meta+b");
  await expect(cart.locator("h1")).toHaveCSS("font-weight", "400", { timeout: UI_MS });
  await expect(page.getByTestId("artifact-view")).toBeVisible();
  await page.keyboard.press("Meta+z");
  await expect(cart.locator("h1")).toHaveCSS("font-weight", "700", { timeout: UI_MS });

  // A row goes one place on, by key and by drag.
  await page.keyboard.press("Escape");
  await page.mouse.click(one.x + one.width / 2, one.y + 6);
  await expect(picked).toHaveCount(1);
  await expect(page.getByTestId("design-handle").first()).toBeAttached();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toContainText("Trail bottle", { timeout: UI_MS });
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(0)).toContainText("Trail bottle", { timeout: UI_MS });
  await page.waitForTimeout(400);
  await drag(page, [one.x + one.width / 2, one.y + 6], [two.x + two.width / 2, two.y + two.height - 3], [], async () => {
    await expect(page.getByTestId("design-drop")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "reorder.png") });
  });
  await expect(rows.nth(1)).toContainText("Trail bottle", { timeout: UI_MS });

  // Two quick moves are two ways back, and what is taken goes along.
  await page.waitForTimeout(400);
  await page.keyboard.press("Meta+d");
  await expect(rows).toHaveCount(3, { timeout: UI_MS });
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(60);
  await page.keyboard.press("ArrowUp");
  const order = () => rows.evaluateAll((all) => all.map((p) => p.textContent!.slice(0, 5))).catch(() => []); // Drawn again just now.
  await expect.poll(order).toEqual(["Trail", "Day p", "Trail"]);
  await page.keyboard.press("Meta+z");
  await expect.poll(order, { timeout: UI_MS }).toEqual(["Day p", "Trail", "Trail"]);
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Meta+z");
  await expect(rows).toHaveCount(2, { timeout: UI_MS });
  await expect(picked).toHaveCount(1);

  // Copied and pasted after itself; Delete takes one away with the request box open.
  await page.waitForTimeout(400);
  await page.keyboard.press("Meta+c");
  await page.waitForTimeout(400);
  await page.keyboard.press("Meta+v");
  await expect(rows).toHaveCount(3, { timeout: UI_MS });
  await page.keyboard.press("Backspace");
  await expect(rows).toHaveCount(2, { timeout: UI_MS });

  // Twice on words writes them. (Nothing is taken now: Escape would leave Select.)
  await page.mouse.dblclick(...(await middle(cart.locator("h1"))));
  await expect(page.getByTestId("design-words")).toBeFocused();
  await page.keyboard.type("Basket");
  await page.keyboard.press("Enter");
  await expect(cart.locator("h1")).toHaveText("Basket", { timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "words.png") });
});

test("design-select-placed", async () => {
  test.setTimeout(150_000);
  const { page, canvas } = await open();
  const id = (await page.getByTestId("artifact-view").getAttribute("data-artifact-id"))!;
  // Placed by its right, and the only one of its kind there.
  await rpcValue(page, "EditDesign", { id, edits: [{ do: "style", screen: "cart", selectors: ["header > h1"], set: { position: "absolute", right: "120px", top: "300px", margin: "0", width: "160px", height: "60px" } }] });
  const cart = inScreen(page, "cart");
  const title = cart.locator("h1");
  await expect(title).toHaveCSS("position", "absolute", { timeout: UI_MS });
  await canvas.press("v");
  await nameOf(page, "cart").click();
  await canvas.press("Shift+@");
  await canvas.press("s");
  await page.waitForTimeout(300);
  const at = (i = 0) => title.nth(i).evaluate((el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width].map(Math.round); }).catch(() => []);
  expect(await at()).toEqual([110, 300, 160]);

  // The side that is pulled goes, the other stays.
  let box = await boxIn(page, "cart", title);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByTestId("design-handle")).toHaveCount(8);
  const scale = box.width / 160;
  await drag(page, [box.x + box.width + 2, box.y + box.height / 2], [box.x + box.width + 2 + 40 * scale, box.y + box.height / 2]);
  await expect.poll(at).toEqual([110, 300, 200]);

  // Carried freely, then nudged; each is one way back.
  await page.waitForTimeout(500);
  box = await boxIn(page, "cart", title);
  await drag(page, [box.x + 20, box.y + 10], [box.x + 20 - 51 * scale, box.y + 10 + 73 * scale], ["Meta"]);
  await expect.poll(async () => { const [x, y] = await at(); return Math.abs(x! - 59) + Math.abs(y! - 373); }).toBeLessThan(3);
  const [x, y, width] = await at();
  await page.waitForTimeout(500);
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect.poll(at).toEqual([x! + 11, y, width]);

  // Removed while the nudge still waits: this one goes, and comes back where it was nudged to.
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Backspace");
  await expect(title).toHaveCount(0, { timeout: UI_MS });
  await page.keyboard.press("Meta+z");
  await expect.poll(at, { timeout: UI_MS }).toEqual([x! + 12, y, width]);

  // Option leaves a copy.
  await page.waitForTimeout(500);
  box = await boxIn(page, "cart", title);
  await drag(page, [box.x + 20, box.y + 10], [box.x + 20, box.y + 10 + 100 * scale], ["Alt"]);
  await expect(title).toHaveCount(2, { timeout: UI_MS });
  await expect.poll(async () => (await at(0))[1]! - (await at(1))[1]!).toBeGreaterThan(80);
  await page.screenshot({ path: join(SHOTS, "placed.png") });
  await page.keyboard.press("Meta+z");
  await expect(title).toHaveCount(1, { timeout: UI_MS });
});
