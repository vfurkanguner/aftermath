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
 * A whiteboard on the real app with the scripted agent: the agent draws a flow, the owner draws on
 * the same board by hand (a note, an arrow, a move, a colour, Undo), and the agent's next change
 * keeps what the owner did.
 */

const { screenshot, record, writeReport } = createReporter("side-whiteboard");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/whiteboard");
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

const item = (page: Page, id: string) => page.locator(`[data-testid="board-item"][data-item="${id}"]`);
const middleOf = async (page: Page, id: string): Promise<{ x: number; y: number }> => {
  const b = (await item(page, id).boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const dragFrom = async (page: Page, a: { x: number; y: number }, b: { x: number; y: number }): Promise<void> => {
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 3 });
  await page.mouse.move(b.x, b.y, { steps: 3 });
  await page.mouse.up();
};

test("whiteboard-drawn-together", async () => {
  test.setTimeout(150_000);
  const t = "whiteboard-drawn-together";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Flow");
  await openThreadPanel(page, thread);
  const turn = async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);

  // The agent's flow opens in the panel: four steps, four arrows.
  await turn("/whiteboard The checkout");
  const board = page.getByTestId("whiteboard");
  await expect(board).toHaveAttribute("data-items", "8", { timeout: 15_000 });
  await expect(item(page, "paid")).toContainText("Paid?");
  await expect(page.getByTestId("artifact-card")).toContainText("Whiteboard · Version 1");
  await screenshot(page, t, "drawn");

  // By hand: a note with words, an arrow from it to a step.
  const box = (await board.boundingBox())!;
  await board.press("n");
  await page.mouse.click(box.x + 110, box.y + box.height - 180);
  await page.getByTestId("board-words").fill("Refunds?");
  await page.getByTestId("board-words").press("Escape");
  await expect(item(page, "note")).toContainText("Refunds?");
  await expect(page.getByTestId("artifact-version")).toHaveText("Version 2");
  await board.press("a");
  await dragFrom(page, await middleOf(page, "note"), await middleOf(page, "cart"));
  await expect(board).toHaveAttribute("data-items", "10");
  // It follows the step it is joined to.
  const line = item(page, "arrow-5").locator("path");
  const before = await line.getAttribute("d");
  await board.press("Escape");
  const cart = await middleOf(page, "cart");
  await dragFrom(page, { x: cart.x - 12, y: cart.y }, { x: cart.x - 12, y: cart.y - 90 });
  await expect.poll(() => line.getAttribute("d")).not.toBe(before);
  await page.getByTestId("board-color-red").click();
  await expect(item(page, "cart").locator("path")).toHaveAttribute("fill", "#fdd3cf");
  await screenshot(page, t, "by-hand");
  await board.press("Meta+z");
  await expect(item(page, "cart").locator("path")).toHaveAttribute("fill", "none");
  await board.press("Meta+z");
  await expect.poll(() => line.getAttribute("d")).toBe(before);
  await expect(board).toHaveAttribute("data-saving", "false");
  await expect(page.getByTestId("artifact-version")).toHaveText("Version 2");

  // The agent goes on with the board as the owner left it.
  await turn(`colour it ${await page.getByTestId("artifact-view").getAttribute("data-artifact-id")}`);
  await expect(item(page, "cart").locator("path")).toHaveAttribute("fill", "#cbe0fd", { timeout: 15_000 });
  await expect(item(page, "note")).toContainText("Refunds?");
  await expect(item(page, "note-2")).toContainText("Ask Ada");
  await expect(page.getByTestId("artifact-version")).toHaveText("Version 3");

  // Everything taken and removed, and back.
  await board.press("Meta+a");
  await board.press("Backspace");
  await expect(board).toHaveAttribute("data-items", "0");
  await board.press("Meta+z");
  await expect(board).toHaveAttribute("data-items", "11");
});
