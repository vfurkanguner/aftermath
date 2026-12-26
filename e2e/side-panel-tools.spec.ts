import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { setWindowSize, WIDE_WINDOW } from "./helpers/phase11";
import { addProjectRpc, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * The agents' side panel and note tools, on the real app with the scripted agent: a note is written
 * with the column closed (which stays closed), shown, edited while it is open (the open editor
 * takes the new text), a file is opened in the Editor, and the column is closed.
 */

const { screenshot, record, writeReport } = createReporter("side-panel-tools");
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/side-panel-tools");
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

test("agent-drives-panel-and-notes", async () => {
  test.setTimeout(120_000);
  const t = "agent-drives-panel-and-notes";
  const temp = makeTempRoot();
  root = temp.root;
  launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir: temp.dataDir });
  const { page, dataDir } = launched;
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: 20_000 });
  repo = makeGitRepo();
  const thread = await threadOf(page, await addProjectRpc(page, repo), "Panel tools");
  await openThreadPanel(page, thread);
  const panel = page.getByTestId("side-panel");
  if ((await panel.getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
  const turn = async (prompt: string): Promise<string> => {
    const turnId = await sendRpc(page, thread.id, prompt);
    await waitTurnEnd(dataDir, thread.id, turnId, 60_000);
    const result = storedEvents(dataDir, thread.id).find((e) => e.turnId === turnId && e.type === "tool-result")?.body;
    expect(result?.isError, String(result?.output)).toBe(false);
    return String(result?.output);
  };

  const id = /\[note:([^:]+):project:create\]/.exec(await turn("write"))?.[1];
  expect(id).toBeDefined();
  await expect(panel).toHaveAttribute("data-open", "false");

  await turn(`show ${id}`);
  await expect(panel).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0, { timeout: UI_MS }).toBeGreaterThan(300);
  await expect(page.getByTestId("note-title")).toHaveValue("Release plan", { timeout: UI_MS });
  const body = page.getByTestId("note-view").locator(".cm-content");
  await expect(body).toHaveText("Ship on Friday.");
  await turn(`edit ${id}`);
  await expect(body).toHaveText("Ship on Monday.", { timeout: UI_MS });
  await screenshot(page, t, "note");

  await turn("file");
  await expect(page.locator('[data-testid="side-tab"][data-kind="editor"][aria-selected="true"]')).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-testid="editor-code"] .cm-content')).toContainText("export const a = 1;", { timeout: UI_MS });
  await screenshot(page, t, "file");

  await turn("shut");
  await expect(panel).toHaveAttribute("data-open", "false", { timeout: UI_MS });
});
