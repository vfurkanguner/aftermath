/*
 * The owner's own notes on a design's canvas, in the real app: written with the Note tool, coloured,
 * carried, resized, deleted and undone; kept when the design opens again.
 *
 * It can fail so: the letters written in a note are the canvas's keys; a new note leaves no way
 * back; a note moves the design to a new version; a note is lost when the app reads it again.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { openThreadPanel } from "./helpers/phase10";
import { rpcValue } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, setWindowSize, UI_MS, WINDOW_WIDE } from "./helpers/phase13";

const FIXTURES = join(import.meta.dirname, "fixtures/agent/design-play");
const SHOTS = join(import.meta.dirname, "artifacts", "side-design-notes");
const tracker = newP13Tracker();
test.afterEach(() => disposeP13(tracker));

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));

test("design-notes", async () => {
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
  const design = (await page.getByTestId("artifact-view").getAttribute("data-artifact-id"))!;
  await turn(`draw ${design}`);
  const versionOf = async () => ((await rpcValue(page, "GetArtifact", { id: design })) as { artifact: { version: number } }).artifact.version;
  const version = await versionOf();

  const canvas = page.getByTestId("design-canvas");
  const notes = page.getByTestId("design-sticky");
  const frame = (await canvas.boundingBox())!;
  const place = { x: frame.x + frame.width * 0.35, y: frame.y + 130 };

  // M, a click, and the words at once: "v" and "n" are words here, not tools.
  await canvas.focus();
  await page.keyboard.press("m");
  await expect(page.getByTestId("design-mode-note")).toHaveAttribute("aria-pressed", "true");
  await page.mouse.click(place.x, place.y);
  await expect(page.getByTestId("design-sticky-box")).toBeFocused();
  await page.keyboard.type("Move the vat line above the total. Ask Deniz first.");
  await page.getByTestId("design-sticky-color-green").click();
  await expect(page.getByTestId("design-sticky-box")).toBeFocused();
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "writing.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("design-sticky-text")).toHaveText("Move the vat line above the total. Ask Deniz first.");
  await expect(notes).toBeFocused();
  await expect(notes).toHaveCount(1);

  // Nothing written is no note.
  await page.getByTestId("design-mode-note").click();
  await page.mouse.click(place.x + 260, place.y + 40);
  await expect(page.getByTestId("design-sticky-box")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(notes).toHaveCount(1);

  // Deleted while it is written: its words do not bring it back.
  await page.getByTestId("design-mode-note").click();
  await page.mouse.click(place.x + 200, place.y + 60);
  await page.keyboard.type("Never mind");
  await page.getByTestId("design-sticky-remove").click();
  await expect(notes).toHaveCount(1);
  expect(((await notes.first().textContent()) ?? "")).toContain("Move the vat line");
  await page.waitForTimeout(300);
  await expect(notes).toHaveCount(1);

  // With Space held a drag on a note moves the canvas, the note with it.
  const still = async () => ({ note: (await notes.first().boundingBox())!, screen: (await page.getByTestId("design-screen").first().boundingBox())! });
  const [was] = [await still()];
  await notes.first().click({ position: { x: 40, y: 90 } });
  await page.keyboard.down("Space");
  await page.mouse.move(was.note.x + 40, was.note.y + 90);
  await page.mouse.down();
  await page.mouse.move(was.note.x - 20, was.note.y + 100, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  const now = await still();
  expect([Math.round(now.note.x - was.note.x), Math.round(now.screen.x - was.screen.x)]).toEqual([-60, -60]);

  // Carried, resized, coloured; each is one step back.
  const at = async () => (await notes.first().boundingBox())!;
  const before = await at();
  await page.mouse.move(before.x + 40, before.y + before.height - 12);
  await page.mouse.down();
  await page.mouse.move(before.x + 100, before.y + before.height + 28, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await at()).x - before.x)).toBe(60);
  const corner = (await page.getByTestId("design-sticky-se").boundingBox())!;
  await page.mouse.move(corner.x + 4, corner.y + 4);
  await page.mouse.down();
  await page.mouse.move(corner.x + 54, corner.y + 34, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round(((await at()).width - before.width) / 10)).toBe(5);
  await page.getByTestId("design-sticky-color-pink").click();
  await expect(notes.first()).toHaveCSS("background-color", "rgb(242, 188, 203)");
  await settled(page);
  await page.screenshot({ path: join(SHOTS, "taken.png") });
  await notes.first().focus();
  await page.keyboard.press("Meta+z");
  await expect(notes.first()).toHaveCSS("background-color", "rgb(191, 223, 185)");
  await page.keyboard.press("Meta+z");
  await expect.poll(async () => Math.round((await at()).width - before.width)).toBe(0);
  await page.keyboard.press("Meta+Shift+z");
  await expect.poll(async () => Math.round(((await at()).width - before.width) / 10)).toBe(5);

  // No note so far has made a version.
  expect(await versionOf()).toBe(version);

  // Screens taken by a key while the note had the focus: the keys are theirs, not the note's.
  await notes.first().focus();
  await page.keyboard.press("Meta+a");
  await expect(notes.first()).toHaveAttribute("data-taken", "false");
  await expect(canvas).toBeFocused();

  // Words written in a screen are stored when a note is pressed.
  await page.getByTestId("design-mode-select").click();
  await page.getByTestId("design-zoom").click();
  await page.waitForTimeout(400);
  const sheet = page.getByTestId("design-frame").first();
  const title = await sheet.contentFrame().locator("h1").evaluate((el) => {
    const b = el.getBoundingClientRect();
    return { x: b.x + 20, y: b.y + b.height / 2, page: window.innerWidth };
  });
  const cart = (await sheet.boundingBox())!;
  await page.mouse.dblclick(cart.x + (title.x * cart.width) / title.page, cart.y + (title.y * cart.width) / title.page);
  await expect(page.getByTestId("design-words")).toBeFocused();
  await page.keyboard.press("Meta+a");
  await page.keyboard.type("Your bag");
  await notes.first().click({ position: { x: 40, y: 90 } });
  await expect(sheet.contentFrame().locator("h1")).toHaveText("Your bag", { timeout: UI_MS });
  await notes.first().focus();
  await page.keyboard.press("Meta+z");
  await expect(sheet.contentFrame().locator("h1")).toHaveText("Your cart", { timeout: UI_MS });
  const after = await versionOf();
  await page.getByTestId("design-mode-select").click();

  // A comment can be left on a note's place too.
  await page.getByTestId("design-mode-comment").click();
  const on = await at();
  await page.mouse.click(on.x + 60, on.y + 30);
  await expect(page.getByTestId("design-comment-draft")).toBeVisible();
  await page.getByTestId("design-mode-move").or(page.getByTestId("design-mode-comment")).last().click();
  await expect(page.getByTestId("design-comment-draft")).toHaveCount(0);

  // Deleted and brought back, with the keys on the canvas between.
  await notes.first().focus();
  await page.keyboard.press("Backspace");
  await expect(notes).toHaveCount(0);
  await expect(canvas).toBeFocused();
  await page.keyboard.press("Meta+z");
  await expect(notes).toHaveCount(1);

  // Written again with a double click; the design is as it was, and the note is there after a reload.
  await notes.first().dblclick({ position: { x: 40, y: 20 } });
  await page.keyboard.type(" Then ship.");
  await page.keyboard.press("Escape");
  expect(await versionOf()).toBe(after);
  await page.reload();
  await openThreadPanel(page, { id, title: "Checkout" });
  await page.getByRole("button", { name: /Checkout.*Open/ }).last().click();
  await expect(page.getByTestId("design-sticky-text")).toHaveText("Move the vat line above the total. Ask Deniz first. Then ship.", { timeout: UI_MS });
});
