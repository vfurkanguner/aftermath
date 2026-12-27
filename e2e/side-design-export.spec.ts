/*
 * A design's Export button, in the real app: files of the screens that were picked at the size that
 * was picked, the words for an agent outside the app, and a hand-off that lands in a thread as a card.
 *
 * It can fail so: Save makes every screen and not the picked ones; a clear picture has a ground;
 * the note is lost on the way; the thread shows the long instructions and not the design.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { openThreadPanel } from "./helpers/phase10";
import { rpcValue } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, setWindowSize, UI_MS, WINDOW_WIDE } from "./helpers/phase13";

const FIXTURES = join(import.meta.dirname, "fixtures/agent/design-play");
const SHOTS = join(import.meta.dirname, "artifacts", "side-design-export");
const tracker = newP13Tracker();
test.afterEach(() => disposeP13(tracker));

/** Keeps what would be downloaded in the page instead, with a PNG's size and the alpha of a corner. */
const catchFiles = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { saved: unknown[] };
    w.saved = [];
    const blobs = new Map<string, Blob>();
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob) => {
      const url = make(b);
      blobs.set(url, b);
      return url;
    };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      const blob = this.dataset["testid"] === "artifact-download-link" ? blobs.get(this.href) : undefined;
      if (blob === undefined) return click.call(this);
      const name = this.download;
      // An SVG's ground is a rect over all of it.
      if (blob.type.startsWith("image/svg")) return void blob.text().then((text) => w.saved.push({ name, ground: /<rect x="0" y="0" width="390" height="844"/.test(text), words: text.includes("Your cart") }));
      if (blob.type !== "image/png") return void w.saved.push({ name, type: blob.type, bytes: blob.size });
      void createImageBitmap(blob).then((image) => {
        const ink = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
        ink.drawImage(image, 0, 0);
        w.saved.push({ name, width: image.width, height: image.height, corner: ink.getImageData(4, 4, 1, 1).data[3] });
      });
    };
  });
/** Unticks every other screen. */
const only = async (dialog: Locator, ...ids: readonly string[]) => {
  for (const box of await dialog.getByTestId("pick-screen").all()) if (!ids.includes((await box.getAttribute("data-screen"))!)) await box.click();
};
/** A menu or a dialog is where it stays, for a picture. */
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
const lastSaved = (page: Page) => page.evaluate(() => (window as unknown as { saved: unknown[] }).saved.at(-1));

test("design-export-and-hand-off", async () => {
  test.setTimeout(150_000);
  mkdirSync(SHOTS, { recursive: true });
  const e = await setupP13(tracker, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }));
  const { page, projectId } = e;
  await setWindowSize(e, WINDOW_WIDE);
  const { id } = (await rpcValue(page, "CreateThread", { projectId, agent: "claude", model: "default", permissionMode: "auto", title: "Checkout" })) as { id: string };
  const threads = async () => (await workspace(page)).projects.flatMap((p) => p.threads);
  const turn = async (text: string) => {
    await rpcValue(page, "SendMessage", { threadId: id, text });
    await expect.poll(async () => (await threads()).find((t) => t.id === id)!.status, { timeout: 30_000 }).toBe("idle");
  };
  await openThreadPanel(page, { id, title: "Checkout" });
  await turn("/design Checkout in three steps");
  await expect(page.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  const button = page.getByTestId("design-export");
  await expect(button).toBeDisabled();
  await turn(`draw ${await page.getByTestId("artifact-view").getAttribute("data-artifact-id")}`);
  await catchFiles(page);

  await button.click();
  await expect(page.getByTestId("export-agent-claude")).toBeVisible();
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "menu.png") });
  await page.getByTestId("artifact-export-pdf").click();
  await expect.poll(() => lastSaved(page), { timeout: 30_000 }).toMatchObject({ type: "application/pdf" });

  // One screen of the three, at 3x, with nothing behind it.
  await button.click();
  await page.getByTestId("export-choose").click();
  const dialog = page.getByTestId("export-dialog");
  await expect(dialog.getByTestId("export-summary")).toHaveText("4 files in a zip");
  await only(dialog, "cart");
  await dialog.getByTestId("export-scale-3").click();
  await dialog.getByTestId("export-clear").click();
  await expect(dialog.getByTestId("export-summary")).toHaveText("1 file, 1,170 × 2,532");
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "export-dialog.png") });
  await dialog.getByTestId("export-save").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => lastSaved(page)).toEqual({ name: "Cart.png", width: 1170, height: 2532, corner: 0 });
  // The usual picture keeps its ground.
  await button.click();
  await page.getByTestId("export-choose").click();
  await only(dialog, "cart");
  await dialog.getByTestId("export-save").click();
  await expect.poll(() => lastSaved(page), { timeout: 30_000 }).toEqual({ name: "Cart.png", width: 780, height: 1688, corner: 255 });
  // An SVG too, with its ground and without.
  for (const clear of [false, true]) {
    await button.click();
    await page.getByTestId("export-choose").click();
    await only(dialog, "cart");
    await dialog.getByTestId("export-as-svg").click();
    if (clear) await dialog.getByTestId("export-clear").click();
    await dialog.getByTestId("export-save").click();
    await expect.poll(() => lastSaved(page), { timeout: 30_000 }).toEqual({ name: "Cart.svg", ground: !clear, words: true });
    await expect(dialog).toHaveCount(0);
  }

  await page.evaluate(() => {
    navigator.clipboard.writeText = (text) => {
      (window as unknown as { saved: unknown[] }).saved.push(text);
      return Promise.resolve();
    };
  });
  await button.click();
  await page.getByTestId("export-copy").click();
  await expect.poll(() => lastSaved(page)).toContain("Your cart</h1>");

  // To an agent in a thread of its own: two screens and a note.
  await button.click();
  await page.getByTestId("export-agent-claude").click();
  const handOff = page.getByTestId("hand-off-dialog");
  await only(handOff, "cart", "payment");
  await handOff.getByTestId("hand-off-note").fill("Keep the cart API as it is.");
  await handOff.getByTestId("hand-off-thread").click();
  await expect(handOff.getByTestId("hand-off-place")).toHaveText("Checkout");
  await handOff.getByTestId("hand-off-worktree").click();
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "hand-off-dialog.png") });
  await handOff.getByTestId("hand-off-start").click();
  await expect(handOff).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await threads()).some((t) => t.id !== id && t.worktree !== undefined)).toBe(true);
  const card = page.getByTestId("design-build-card");
  await expect(card).toContainText("2 screens, version", { timeout: UI_MS });
  await expect(card.locator("iframe")).toHaveCount(2, { timeout: UI_MS });
  await expect(page.getByTestId("message-user-text").filter({ hasText: "Keep the cart API" })).toHaveText("Keep the cart API as it is.");
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "thread.png") });
  await card.click();
  await expect(page.getByTestId("artifact-view")).toBeVisible();
});
