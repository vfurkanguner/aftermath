import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeXlsx } from "../packages/contracts/src/sheet-xlsx";
import { samplePdf } from "../packages/server/src/test-support/sample-pdf";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { setWindowSize, WIDE_WINDOW } from "./helpers/phase11";
import { addProjectRpc, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * PDFs on the real app with the scripted agent: one of the project is opened, searched, highlighted
 * and filled in by the owner and by the agent; one is made of HTML by the app's own printing; a
 * spreadsheet and a PDF of the project are shown by the Editor.
 */

const { screenshot, record, writeReport } = createReporter("side-pdf");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/pdf");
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

const LEASE = samplePdf([["Lease", "The rent is 900 a month."], ["Notice", "Either side may end this with thirty days of notice.", "The rent is due on the first."], ["Annex", "The keys: two."]], true);

const start = async (title: string) => {
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs/lease.pdf"), LEASE);
  writeFileSync(join(repo, "docs/costs.xlsx"), writeXlsx({ tabs: [{ id: "sheet-1", name: "Costs", cells: { A1: { v: "Rent" }, B1: { v: "900" }, B2: { v: "=B1*12" } } }] }));
  execFileSync("git", ["add", "docs"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "docs"], { cwd: repo });
  const thread = await threadOf(page, await addProjectRpc(page, repo), title);
  await openThreadPanel(page, thread);
  return { page, turn: async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000) };
};
const pdf = (page: Page) => page.getByTestId("pdf");
const paper = (page: Page, n: number) => page.locator(`[data-testid="pdf-page"][data-page="${n}"]`);

test("pdf-read-and-marked-together", async () => {
  test.setTimeout(150_000);
  const t = "pdf-read-and-marked-together";
  const { page, turn } = await start("Lease");
  await turn("/pdf The lease");
  await expect(pdf(page)).toHaveAttribute("data-pages", "3", { timeout: 20_000 });
  await expect(paper(page, 1)).toHaveAttribute("data-drawn", "true");
  await expect(paper(page, 1).locator(".pdf-text")).toContainText("The rent is 900 a month.");
  await expect(page.getByTestId("artifact-share")).toHaveCount(0);
  await screenshot(page, t, "opened");

  // Found as it is typed, and brought into view.
  await page.getByTestId("pdf-pages").press("ControlOrMeta+f");
  await page.getByTestId("pdf-find-text").fill("the rent");
  await expect(page.getByTestId("pdf-find-count")).toHaveText("1 of 2");
  await page.getByTestId("pdf-find-text").press("Enter");
  await expect(page.getByTestId("pdf-find-count")).toHaveText("2 of 2");
  await expect(paper(page, 2).getByTestId("pdf-hit-current")).toBeInViewport();
  await page.getByTestId("pdf-find-text").press("ControlOrMeta+Shift+g");
  await expect(page.getByTestId("pdf-find-count")).toHaveText("1 of 2");
  await page.getByTestId("pdf-find-text").press("Escape");

  // The owner's highlight, with a note, over the words that were selected.
  const words = paper(page, 2).locator(".pdf-text span", { hasText: "The rent is due" });
  await words.scrollIntoViewIfNeeded();
  await words.click({ clickCount: 3 });
  await page.getByTestId("pdf-mark-note").hover();
  await page.getByTestId("pdf-mark-note").click();
  await page.getByTestId("pdf-note-input").fill("Ask for the fifth");
  await page.getByTestId("pdf-note-save").hover();
  await page.getByTestId("pdf-note-save").click();
  await expect(paper(page, 2).getByTestId("pdf-note")).toHaveCount(1, { timeout: 15_000 });
  await expect(pdf(page)).toHaveAttribute("data-saving", "false");
  const [line, marked] = await Promise.all([words.boundingBox(), paper(page, 2).getByTestId("pdf-highlight").boundingBox()]);
  expect(Math.abs(line!.x - marked!.x)).toBeLessThan(6);
  expect(Math.abs(line!.width - marked!.width)).toBeLessThan(12);
  expect(Math.abs(line!.y + line!.height / 2 - marked!.y - marked!.height / 2)).toBeLessThan(6);
  await paper(page, 2).getByTestId("pdf-note").hover();
  await paper(page, 2).getByTestId("pdf-note").click();
  await expect(page.getByTestId("pdf-note-text")).toHaveText("Ask for the fifth");
  await screenshot(page, t, "highlighted");
  await page.keyboard.press("Escape");

  // The form, by hand.
  await page.getByTestId("pdf-pages").press("Home");
  const field = (name: string) => paper(page, 1).locator(`[data-field="${name}"]`);
  await field("tenant").fill("Ayşe Işık");
  await field("tenant").press("Enter");
  await field("agree").click();
  await expect(pdf(page)).toHaveAttribute("data-saving", "false", { timeout: 15_000 });
  await expect(field("agree")).toBeChecked();
  await expect(field("tenant")).toHaveValue("Ayşe Işık");

  // The agent goes on from there, and shows the page it means.
  const id = (await page.getByTestId("artifact-view").getAttribute("data-artifact-id"))!;
  await turn(`check it ${id}`);
  await expect(page.getByTestId("pdf-find-text")).toHaveValue("annex", { timeout: 15_000 });
  await expect(paper(page, 3).getByTestId("pdf-hit-current")).toBeInViewport();
  await page.getByTestId("pdf-find-close").click();
  await page.getByTestId("pdf-pages").press("Home");
  await expect(field("term")).toHaveValue("2 years");
  await expect(field("tenant")).toHaveValue("Ayşe Işık");
  await screenshot(page, t, "form");
  await page.getByTestId("pdf-next").hover();
  await page.getByTestId("pdf-next").click();
  await expect(paper(page, 2).getByTestId("pdf-note")).toHaveCount(2);
  await paper(page, 2).getByTestId("pdf-note").first().hover();
  await paper(page, 2).getByTestId("pdf-note").first().click();
  await page.getByTestId("pdf-highlight-remove").hover();
  await page.getByTestId("pdf-highlight-remove").click();
  await expect(paper(page, 2).getByTestId("pdf-note")).toHaveCount(1, { timeout: 15_000 });

  // Zoomed, the page stays the one that is read.
  await page.getByTestId("pdf-pages").press("1");
  await expect(page.getByTestId("pdf-zoom")).toHaveText("100%");
  await expect(pdf(page)).toHaveAttribute("data-page-now", "2");
});

test("pdf-made-by-printing-and-shown-by-the-editor", async () => {
  test.setTimeout(120_000);
  const t = "pdf-made-by-printing-and-shown-by-the-editor";
  const { page, turn } = await start("Invoice");
  await turn("invoice please");
  await expect(pdf(page)).toHaveAttribute("data-pages", "2", { timeout: 30_000 });
  await expect(paper(page, 1).locator(".pdf-text")).toContainText("Ada Park owes 120.");
  await screenshot(page, t, "printed");

  await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="editor"]').click();
  const col = page.getByTestId("editor-tab");
  await col.locator('[data-testid="editor-tree-row"][data-path="docs"]').click();
  await col.locator('[data-testid="editor-tree-row"][data-path="docs/lease.pdf"]').click();
  await expect(col.getByTestId("editor-viewed-file").getByTestId("pdf")).toHaveAttribute("data-pages", "3", { timeout: 15_000 });
  await expect(col.getByTestId("pdf-field")).toHaveCount(0);
  await screenshot(page, t, "editor-pdf");
  await col.locator('[data-testid="editor-tree-row"][data-path="docs/costs.xlsx"]').click();
  await expect(col.locator('[data-cell="B2"]')).toHaveText("10800", { timeout: 15_000 });
  await screenshot(page, t, "editor-sheet");
});
