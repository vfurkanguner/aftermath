import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { DB_FILE } from "../packages/contracts/src/index";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { setWindowSize, sideTabsOf, WIDE_WINDOW } from "./helpers/phase11";
import { addProjectRpc, rpcValue, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Artifacts, on the real app with the scripted agent: a publish opens the closed column on the
 * artifact's own tab, its page runs with no network, a second publish shows in the same tab, an
 * older version can be picked, and the chat's card opens it again.
 */

const { screenshot, record, writeReport } = createReporter("side-artifacts");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/artifacts");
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

const frame = (page: Page) => page.frameLocator('[data-testid="artifact-frame"]');

test("artifact-publish-opens-and-updates", async () => {
  test.setTimeout(120_000);
  const t = "artifact-publish-opens-and-updates";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Artifacts");
  await openThreadPanel(page, thread);
  const panel = page.getByTestId("side-panel");
  if ((await panel.getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
  const turn = async (prompt: string) => waitTurnEnd(launched!.dataDir, thread.id, await sendRpc(page, thread.id, prompt), 60_000);

  await turn("publish");
  await expect(panel).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect(frame(page).locator("#v")).toHaveText("Version one", { timeout: UI_MS });
  await expect(frame(page).locator("#net")).toHaveText("blocked", { timeout: UI_MS });
  await expect(page.getByTestId("side-tab-title")).toHaveText("Slow tests");
  await screenshot(page, t, "published");

  const id = await page.getByTestId("artifact-view").getAttribute("data-artifact-id");
  await turn(`again ${id}`);
  await expect(frame(page).locator("#v")).toHaveText("Version two", { timeout: UI_MS });
  expect((await sideTabsOf(page)).map((x) => x.kind)).toEqual(["artifacts"]);

  await page.getByTestId("artifact-version").click();
  await screenshot(page, t, "versions");
  await page.getByTestId("artifact-version-item").last().click();
  await expect(frame(page).locator("#v")).toHaveText("Version one", { timeout: UI_MS });
  // Sharing asks for an account first; a shared one shows its link (its row put in place here: the
  // link itself is `share-pages.spec.ts`), and stays shared when ending it does not go through.
  const share = page.getByTestId("artifact-share-panel");
  await page.getByTestId("artifact-share").click();
  await page.getByTestId("artifact-share-start").click();
  await expect(share.getByRole("alert")).toContainText("Sign in", { timeout: UI_MS });
  await screenshot(page, t, "share-signed-out");
  await page.keyboard.press("Escape");
  const link = "https://share.example.test/abc";
  const db = new DatabaseSync(join(launched.dataDir, DB_FILE));
  db.prepare("INSERT INTO artifact_shares (artifact_id, share_id, url, version, updated_at) VALUES (?, 'abc', ?, 1, 1)").run(id, link);
  db.close();
  await turn(`again ${id}`);
  await page.getByTestId("artifact-share").click();
  await expect(share.getByTestId("artifact-share-link")).toHaveValue(link, { timeout: UI_MS });
  await expect(share.getByTestId("artifact-share-start")).toHaveText("Update link");
  await share.getByTestId("artifact-unshare").click();
  await expect(share.getByRole("alert")).toBeVisible({ timeout: UI_MS });
  await expect(share.getByTestId("artifact-share-link")).toHaveValue(link);
  await screenshot(page, t, "shared");
  await page.keyboard.press("Escape");

  await page.getByTestId("artifact-back").click();
  await expect(page.getByTestId("artifact-row")).toHaveCount(1);
  await screenshot(page, t, "list");

  await page.getByTestId("toggle-side-panel").click();
  await expect(panel).toHaveAttribute("data-open", "false");
  await page.getByTestId("artifact-card").last().click();
  await expect(panel).toHaveAttribute("data-open", "true");
  await expect(frame(page).locator("#v")).toHaveText("Version two", { timeout: UI_MS });
});

// How this can fail: the side panel follows only a project's threads, so a daily thread's card
// opens an empty column ("Open a thread to use the side panel"), or another thread's.
test("artifact-card-opens-in-a-thread-with-no-project", async () => {
  test.setTimeout(120_000);
  const t = "artifact-card-opens-in-a-thread-with-no-project";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  // Another thread was in front before: the panel must not stay on it.
  const other = await threadOf(page, await addProjectRpc(page, repo), "In a project");
  await openThreadPanel(page, other);
  const thread = await rpcValue<{ id: string; title: string }>(page, "CreateThread", { agent: "claude", model: "haiku", permissionMode: "auto", title: "Daily" });
  await openThreadPanel(page, thread);
  const panel = page.getByTestId("side-panel");
  await waitTurnEnd(launched.dataDir, thread.id, await sendRpc(page, thread.id, "publish"), 60_000);
  // The agent's publish opens it there, as in any thread.
  await expect(panel).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect(frame(page).locator("#v")).toHaveText("Version one", { timeout: UI_MS });

  await page.getByTestId("toggle-side-panel").click();
  await expect(panel).toHaveAttribute("data-open", "false");
  await page.getByTestId("artifact-card").last().click();
  await expect(panel).toHaveAttribute("data-open", "true");
  await expect(frame(page).locator("#v")).toHaveText("Version one", { timeout: UI_MS });
  await screenshot(page, t, "opened");

  // The tools of a project say so; the others open.
  await page.getByTestId("side-new-tab").click();
  const tool = (kind: string) => page.locator(`[data-testid="side-kind-card"][data-kind="${kind}"]`);
  for (const kind of ["changes", "metrics"]) await expect(tool(kind).getByTestId("side-kind-note")).toHaveText("Available in a project's thread");
  await screenshot(page, t, "launcher");
  await tool("terminal").click();
  await expect(page.locator("textarea.xterm-helper-textarea")).toBeAttached({ timeout: UI_MS });
  await screenshot(page, t, "terminal");
});
