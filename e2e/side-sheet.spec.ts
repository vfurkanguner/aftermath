import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readXlsx } from "../packages/contracts/src/sheet-xlsx";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { setWindowSize, WIDE_WINDOW } from "./helpers/phase11";
import { addProjectRpc, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * A spreadsheet on the real app with the scripted agent: the agent makes it with formulas, the owner
 * types, writes a formula by pressing cells, fills, undoes and downloads it, and the agent's next
 * change keeps what the owner did.
 */

const { screenshot, record, writeReport } = createReporter("side-sheet");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/sheet");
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

const cell = (page: Page, ref: string) => page.locator(`[data-cell="${ref}"]`);

test("sheet-worked-on-together", async () => {
  test.setTimeout(150_000);
  const t = "sheet-worked-on-together";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Costs");
  await openThreadPanel(page, thread);
  const turn = async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);

  // The agent's rows open in the panel, worked out.
  await turn("/sheet The costs");
  const sheet = page.getByTestId("sheet");
  const grid = page.getByTestId("sheet-grid");
  await expect(cell(page, "D5")).toHaveText("1416", { timeout: 15_000 });
  await expect(page.getByTestId("artifact-card")).toContainText("Spreadsheet · Version 1");
  await screenshot(page, t, "made");

  // By hand: a number, and everything that leans on it follows.
  await cell(page, "B2").click();
  await grid.press("2");
  await page.getByTestId("sheet-cell-input").pressSequentially("00");
  await page.keyboard.press("Enter");
  await expect(cell(page, "D2")).toHaveText("360");
  await expect(cell(page, "D5")).toHaveText("1560");
  await expect(page.getByTestId("sheet-name-box")).toHaveValue("B3");

  // A formula, its cells pressed; the open bracket closes itself.
  await cell(page, "C5").click();
  await grid.press("=");
  await page.getByTestId("sheet-cell-input").pressSequentially("MAX(");
  await cell(page, "C2").click();
  await page.keyboard.type(":");
  await cell(page, "C4").click();
  await page.keyboard.press("Enter");
  await expect(cell(page, "C5")).toHaveText("450");
  await cell(page, "C5").click();
  await expect(page.getByTestId("sheet-bar")).toHaveValue("=MAX(C2:C4)");

  // Filled by the corner, undone, and the sum of what is taken.
  const corner = (await page.getByTestId("sheet-fill").boundingBox())!;
  const below = (await cell(page, "C7").boundingBox())!;
  await page.mouse.move(corner.x + 4, corner.y + 4);
  await page.mouse.down();
  await page.mouse.move(below.x + 20, below.y - 4, { steps: 3 });
  await page.mouse.move(below.x + 20, below.y + 8, { steps: 3 });
  await page.mouse.up();
  await expect(cell(page, "C7")).toHaveText("450");
  await grid.press("ControlOrMeta+z");
  await expect(cell(page, "C7")).toHaveText("");
  await cell(page, "B2").click();
  await cell(page, "B4").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("sheet-sum")).toHaveText("Sum 321 · Avg 107 · Count 3");
  await grid.press("ControlOrMeta+b");
  await expect(cell(page, "B3")).toHaveClass(/font-semibold/);

  // Another tab, named, that reads the first.
  await page.getByTestId("sheet-add-tab").click();
  await page.getByTestId("sheet-tab").last().dblclick();
  await page.getByTestId("sheet-tab-name").fill("Summary");
  await page.keyboard.press("Enter");
  await expect(sheet).toHaveAttribute("data-tab", "Summary");
  await cell(page, "A1").click();
  await grid.press("=");
  await page.getByTestId("sheet-cell-input").pressSequentially("Costs!D5/2");
  await page.keyboard.press("Enter");
  await expect(cell(page, "A1")).toHaveText("780");
  await page.getByTestId("sheet-tab").first().click();
  await expect(sheet).toHaveAttribute("data-saving", "false");
  await expect(page.getByTestId("artifact-version")).toHaveText("Version 2");
  await screenshot(page, t, "by-hand");

  // The agent goes on from there.
  const id = (await page.getByTestId("artifact-view").getAttribute("data-artifact-id"))!;
  await turn(`format it ${id}`);
  await expect(cell(page, "A2")).toHaveText("Bottles", { timeout: 15_000 });
  await expect(cell(page, "D4")).toHaveText("€450.00");
  await expect(cell(page, "D3")).toHaveText("€360.00");
  await expect(cell(page, "B3")).toHaveText("200");
  await screenshot(page, t, "after-the-agent");

  // The Excel file has it all. The app would ask where to save it: the test takes the bytes.
  await page.evaluate(() => {
    document.addEventListener("click", (e) => (e.target as HTMLElement).dataset["testid"] === "artifact-download-link" && e.preventDefault(), true);
    const made = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => {
      void blob.arrayBuffer().then((b) => {
        (window as unknown as { taken: number[] }).taken = [...new Uint8Array(b)];
      });
      return made(blob);
    };
  });
  await page.getByTestId("sheet-download").click();
  await page.getByTestId("sheet-download-xlsx").click();
  const bytes = await (await page.waitForFunction(() => (window as unknown as { taken?: number[] }).taken)).jsonValue();
  const { book } = readXlsx(new Uint8Array(bytes!));
  expect(book.tabs.map((x) => x.name)).toEqual(["Costs", "Summary"]);
  expect([book.tabs[0]!.cells["D5"]?.v, book.tabs[1]!.cells["A1"]?.v]).toEqual(["=SUM(D2:D4)", "=Costs!D5/2"]);

  // The same, on paper.
  await page.evaluate(() => void ((window as unknown as { taken?: number[] }).taken = undefined));
  await page.getByTestId("artifact-download").hover();
  await page.getByTestId("artifact-download").click();
  await page.getByTestId("artifact-print").click();
  const paper = await (await page.waitForFunction(() => (window as unknown as { taken?: number[] }).taken, undefined, { timeout: 30_000 })).jsonValue();
  expect(String.fromCharCode(...paper!.slice(0, 5))).toBe("%PDF-");
});
