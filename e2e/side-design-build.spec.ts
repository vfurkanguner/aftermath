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
 * Build and the gallery, on the real app with the scripted agent: the picked screens go to a
 * card on the board, to the thread at hand and to a new thread in a worktree (that one needs git
 * 2.46, as every worktree of the app does), each naming the design, its version and those screens; the sidebar's Artifacts shows the design as a picture and opens it again.
 */

const { screenshot, record, writeReport } = createReporter("side-design-build");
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



/** A chat with a design of three screens, two of them drawn (version 2). */
async function drawnDesign(): Promise<{ page: Page; thread: { id: string; projectId: string }; id: string }> {
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  const { dataDir } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Design");
  await openThreadPanel(page, thread);
  const turn = async (prompt: string) => waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);
  await turn("plan a checkout");
  await expect(page.getByTestId("artifact-view")).toBeVisible({ timeout: UI_MS });
  // Nothing is drawn yet: nothing to build.
  await expect(page.getByTestId("design-build")).toHaveCount(0);
  const id = await page.getByTestId("artifact-view").getAttribute("data-artifact-id");
  if (id === null) throw new Error("the design has no id");
  await turn(`draw ${id}`);
  return { page, thread, id };
}

/** Build with Cart left out, to `where`. */
async function build(page: Page, where: "worktree" | "card" | "thread", shot?: () => Promise<unknown>): Promise<void> {
  await page.getByTestId("design-build").click();
  const dialog = page.getByTestId("build-dialog");
  await expect(dialog.getByTestId("build-screen")).toHaveCount(2);
  await dialog.locator('[data-screen="cart"]').click();
  await expect(dialog.locator('[data-screen="cart"]')).toHaveAttribute("aria-checked", "false");
  await dialog.getByTestId(`build-${where}`).click();
  await shot?.();
  await dialog.getByTestId("build-start").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
}

/** The message the building agent got. */
async function expectSent(page: Page, id: string): Promise<void> {
  const sent = page.getByTestId("message-user-text").filter({ hasText: "Build the design" }).last();
  await expect(sent).toContainText(`artifact ${id}, version 2`, { timeout: UI_MS });
  await expect(sent).toContainText("payment.html");
  await expect(sent).not.toContainText("cart.html");
}

test("design-built-and-found-again", async () => {
  test.setTimeout(150_000);
  const t = "design-built-and-found-again";
  const { page, thread, id } = await drawnDesign();
  await build(page, "card", () => screenshot(page, t, "dialog"));
  await expect(page.getByText("Build Checkout").first()).toBeVisible({ timeout: UI_MS });
  await openThreadPanel(page, thread);
  await build(page, "thread");
  await expectSent(page, id);
  await screenshot(page, t, "thread");

  // The gallery: a live picture, a filter, and back to the design.
  await page.getByTestId("sidebar-artifacts").click();
  const tile = page.getByTestId("gallery-artifact");
  await expect(tile).toHaveCount(1, { timeout: UI_MS });
  await expect(tile).toContainText("Checkout");
  await expect(tile.locator("iframe")).toHaveCount(2, { timeout: UI_MS });
  await screenshot(page, t, "gallery");
  await page.getByTestId("artifacts-kind-page").click();
  await expect(tile).toHaveCount(0);
  await page.getByTestId("artifacts-kind-design").click();
  await tile.click();
  await expect(page.locator(`[data-testid="artifact-view"][data-artifact-id="${id}"]`)).toBeVisible({ timeout: UI_MS });
});

test("design-built-in-a-worktree", async () => {
  test.setTimeout(150_000);
  const { page, id } = await drawnDesign();
  await build(page, "worktree");
  await expectSent(page, id);
});
