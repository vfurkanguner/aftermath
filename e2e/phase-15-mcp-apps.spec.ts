import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, sendAndWait, threadOf } from "./helpers/phase10";
import { p14 } from "./helpers/phase14";
import { addProjectRpc, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

/*
 * MCP Apps (spec 2026-12-07-mcp-apps-design.md), on the real built app with the scripted agent
 * (`e2e/fixtures/agent/phase-15-mcp-apps`) playing the CLI's part against a real stdio MCP server
 * (`e2e/fixtures/mcp/mcp-app-server.mjs`, a counter with a `ui://counter/view` view). The server
 * appends every tools/call to `<project>/.mcp-app-log`.
 *  - mcp-app-renders: the view renders inline under the tool row while the tool runs, sandboxed
 *    (no parent, no storage), gets the call's input and then its result, the host's dark theme, and
 *    grows to the size it reports; Full screen and Escape switch its display mode.
 *  - mcp-app-tool-call-asks: in Ask mode the view's own `tools/call` waits on a pinned approval card
 *    after its turn ended; approving runs it on the server (the log) and the view shows the new
 *    count; a model-only tool is refused without asking.
 *  - mcp-app-message-and-context: the view's `ui/message` is sent at once as the owner's message
 *    (a new turn); its `ui/update-model-context` rides on the owner's next message to the agent,
 *    while the chat keeps the owner's own text.
 *  - mcp-app-read-only: a view whose server Aftermath cannot reach shows the note, and its call is
 *    refused without reaching the server.
 *  - mcp-app-connect-fails-read-only: a server whose connection exists but fails to dial is shown
 *    read-only with the note too.
 *  - mcp-app-fast-tool-keeps-structured-result: a tool that returns before the view's handshake
 *    still hands the view its structured result.
 */

const { screenshot, record, writeReport } = p14;
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/phase-15-mcp-apps");
const LOG = ".mcp-app-log";

const CONNECT_MS = 20_000;
const UI_MS = 15_000;
const TURN_MS = 60_000;

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];

test.afterAll(() => writeReport());

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const r of roots) removeTempRoot(r);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});

const setup = async () => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  // The fixture server runs on this test's own Node.
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_NODE: process.execPath }, { dataDir });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const projectId = await addProjectRpc(launched.page, repo);
  return { launched, page: launched.page, repo, projectId };
};

const logOf = (repo: string): string[] => {
  const path = join(repo, LOG);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter((l) => l !== "") : [];
};

const viewIn = (panel: Locator) => panel.getByTestId("mcp-app").first();
const frameIn = (panel: Locator) => panel.frameLocator('[data-testid="mcp-app-frame"]').first();

/** Reads of the frame's page box, this far apart, that must agree before a click inside it. */
const STILL_READ_MS = 100;
const STILL_READS = 3;

/**
 * Clicks a button inside the view once the view's frame has stopped moving on the page. The chat
 * log scrolls with a spring when its content resizes (the view reporting its height, a pinned
 * approval leaving), and Playwright's own stability check only sees the button's box inside the
 * frame: a click taken mid-scroll lands beside the view and the view never hears it.
 */
const clickInView = async (panel: Locator, selector: string) => {
  const frameEl = panel.getByTestId("mcp-app-frame").first();
  let last = "";
  let same = 0;
  await expect
    .poll(
      async () => {
        const read = await frameEl.boundingBox();
        // No box (the frame detached or hidden while the chat re-renders) is never "still".
        if (read === null) {
          last = "";
          same = 0;
          return -1;
        }
        const box = JSON.stringify(read);
        same = box === last ? same + 1 : 0;
        last = box;
        return same;
      },
      { timeout: UI_MS, intervals: [STILL_READ_MS] },
    )
    .toBeGreaterThanOrEqual(STILL_READS - 1);
  await frameIn(panel).locator(selector).click();
};

test("mcp-app-renders", async () => {
  const { launched, page, repo, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app render", { permissionMode: "auto" });
  const panel = await openThreadPanel(page, thread);
  const turnId = await sendRpc(page, thread.id, "mcounter");
  // While the tool still runs (`holdMs`), its view is already there with the call's input.
  const view = viewIn(panel);
  await expect(view).toBeVisible({ timeout: UI_MS });
  const frame = frameIn(panel);
  await expect(frame.locator("#input")).toHaveText('{"start":5}', { timeout: UI_MS });
  await expect(panel.getByTestId("mcp-app-frame")).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  await waitTurnEnd(launched.dataDir, thread.id, turnId, TURN_MS);
  await expect(frame.locator("#count")).toHaveText("5", { timeout: UI_MS });
  await expect(frame.locator("#theme")).toHaveText("dark");
  await expect(frame.locator("#probe")).toHaveText("parent-blocked storage-blocked");
  await expect(view).toHaveAttribute("data-interactive", "true");
  // It grew from its 160 px start to the height it reported.
  await expect.poll(async () => (await panel.getByTestId("mcp-app-frame").boundingBox())?.height ?? 0, { timeout: UI_MS }).toBeGreaterThan(200);
  // The thread holds a slim event, never the HTML.
  const appEvent = storedEvents(launched.dataDir, thread.id).find((e) => e.type === "mcp-app");
  expect(appEvent?.body).toMatchObject({ server: "counter", tool: "show_counter", resourceUri: "ui://counter/view" });
  expect(JSON.stringify(storedEvents(launched.dataDir, thread.id))).not.toContain("<!doctype html>");
  expect(logOf(repo)).toEqual(["show_counter 5"]);
  await screenshot(page, "mcp-app-renders", "inline");
  // Display modes: the view asks for full screen; the header's toggle brings it back inline (and
  // the view hears it). Keys typed while the view has focus stay in its own (cross-origin) frame,
  // so the app's Escape only applies with focus outside the view.
  await clickInView(panel, "#full");
  await expect(view).toHaveAttribute("data-mode", "fullscreen", { timeout: UI_MS });
  await expect(frame.locator("#status")).toHaveText("mode fullscreen");
  await screenshot(page, "mcp-app-renders", "fullscreen");
  await view.getByTestId("mcp-app-mode").click();
  await expect(view).toHaveAttribute("data-mode", "inline", { timeout: UI_MS });
  await expect(frame.locator("#status")).toHaveText("mode inline", { timeout: UI_MS });
  // With focus outside the view, Escape leaves full screen too.
  await view.getByTestId("mcp-app-mode").click();
  await expect(view).toHaveAttribute("data-mode", "fullscreen", { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(view).toHaveAttribute("data-mode", "inline", { timeout: UI_MS });
});

test("mcp-app-tool-call-asks", async () => {
  const { launched, page, repo, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app ask", { permissionMode: "ask" });
  const panel = await openThreadPanel(page, thread);
  const turnId = await sendRpc(page, thread.id, "mcounter");
  // The model's own call asks first, as any MCP tool does in Ask mode.
  await panel.getByTestId("approval-approve").first().click({ timeout: UI_MS });
  await waitTurnEnd(launched.dataDir, thread.id, turnId, TURN_MS);
  const frame = frameIn(panel);
  await expect(frame.locator("#count")).toHaveText("5", { timeout: UI_MS });
  // The view's own call, after its turn ended: a pinned card, nothing run yet.
  await clickInView(panel, "#inc");
  const pinned = panel.getByTestId("pending-approvals");
  await expect(pinned.getByTestId("approval-title")).toHaveAttribute("data-tool", "mcp__counter__increment", { timeout: UI_MS });
  expect(logOf(repo)).toEqual(["show_counter 5"]);
  await screenshot(page, "mcp-app-tool-call-asks", "asking");
  await pinned.getByTestId("approval-approve").click();
  await expect(frame.locator("#count")).toHaveText("6", { timeout: UI_MS });
  await expect(frame.locator("#status")).toHaveText("called");
  expect(logOf(repo)).toEqual(["show_counter 5", "increment 6"]);
  await expect(pinned).toHaveCount(0);
  // A tool whose visibility leaves out `app` is refused without asking.
  await clickInView(panel, "#hidden");
  await expect(frame.locator("#status")).toHaveText(/^refused: model_only is not a tool this view may call/, { timeout: UI_MS });
  await expect(panel.getByTestId("pending-approvals")).toHaveCount(0);
  expect(logOf(repo)).toEqual(["show_counter 5", "increment 6"]);
});

test("mcp-app-message-and-context", async () => {
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app message", { permissionMode: "auto" });
  const panel = await openThreadPanel(page, thread);
  const first = await sendRpc(page, thread.id, "mcounter");
  await waitTurnEnd(launched.dataDir, thread.id, first, TURN_MS);
  const frame = frameIn(panel);
  await expect(frame.locator("#count")).toHaveText("5", { timeout: UI_MS });
  // `ui/update-model-context`: kept (and answered) while no turn runs.
  await clickInView(panel, "#ctx");
  await expect(frame.locator("#status")).toHaveText("context kept", { timeout: UI_MS });
  // `ui/message`: the owner's message at once, which starts a turn and, being the owner's next
  // message, carries the context to the agent. The chat keeps the message's own text.
  await clickInView(panel, "#msg");
  await expect(frame.locator("#status")).toHaveText("sent", { timeout: UI_MS });
  let hiTurn: string | undefined;
  await expect
    .poll(
      () => (hiTurn = storedEvents(launched.dataDir, thread.id).find((e) => e.type === "user-message" && e.body.text === "Counter says hi")?.turnId),
      { timeout: UI_MS },
    )
    .toBeDefined();
  await waitTurnEnd(launched.dataDir, thread.id, hiTurn, TURN_MS);
  const replyOf = (turnId: string | undefined) =>
    storedEvents(launched.dataDir, thread.id)
      .filter((e) => e.turnId === turnId && e.type === "text-delta")
      .map((e) => String(e.body.text))
      .join("");
  const hiReply = replyOf(hiTurn);
  expect(hiReply).toContain('<app-context server="counter">');
  expect(hiReply).toContain("The counter shows 5");
  expect(hiReply).toContain("Counter says hi");
  // The context rides once: the owner's next typed message goes without it.
  await sendAndWait(page, launched.dataDir, panel, thread.id, "what does it show", TURN_MS);
  const events = storedEvents(launched.dataDir, thread.id);
  expect(events.filter((e) => e.type === "user-message").map((e) => String(e.body.text)).at(-1)).toBe("what does it show");
  const lastReply = replyOf(events.at(-1)!.turnId);
  expect(lastReply).toContain("what does it show");
  expect(lastReply).not.toContain("<app-context");
  // After later turns the view's bridge still answers. Dispatched, not a pointer click: the turns
  // above it grew the list, which keeps scrolling to its end under a pointer (a click there landed
  // outside the frame in the board's run, and the view never asked).
  await frame.locator("#ctx").dispatchEvent("click");
  await expect(frame.locator("#status")).toHaveText("context kept", { timeout: UI_MS });
});

test("mcp-app-read-only", async () => {
  const { launched, page, repo, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app read-only", { permissionMode: "auto" });
  const panel = await openThreadPanel(page, thread);
  const turnId = await sendRpc(page, thread.id, "mreadonly");
  await waitTurnEnd(launched.dataDir, thread.id, turnId, TURN_MS);
  const view = viewIn(panel);
  await expect(view).toHaveAttribute("data-interactive", "false", { timeout: UI_MS });
  await expect(panel.getByTestId("mcp-app-read-only")).toHaveText("This view is read-only: Aftermath can't connect to counter on its own.");
  const frame = frameIn(panel);
  await expect(frame.locator("#count")).toHaveText("1", { timeout: UI_MS });
  await clickInView(panel, "#inc");
  await expect(frame.locator("#status")).toHaveText("refused: This view is read-only.", { timeout: UI_MS });
  expect(logOf(repo)).toEqual(["show_counter 1"]);
  await screenshot(page, "mcp-app-read-only", "note");
});

test("mcp-app-fast-tool-keeps-structured-result", async () => {
  // The tool returns before the view finishes its handshake: the view still gets the stored
  // result with its structuredContent, not the row's text.
  const { launched, page, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app fast", { permissionMode: "auto" });
  const panel = await openThreadPanel(page, thread);
  const turnId = await sendRpc(page, thread.id, "mfast");
  await waitTurnEnd(launched.dataDir, thread.id, turnId, TURN_MS);
  await expect(frameIn(panel).locator("#count")).toHaveText("7", { timeout: UI_MS });
});

test("mcp-app-connect-fails-read-only", async () => {
  // The host has a connection for the server, but its own dial fails (a server that cannot take a
  // second connection): the view is read-only with the note, decided by trying, not by a config.
  const { launched, page, repo, projectId } = await setup();
  const thread = await threadOf(page, projectId, "MCP app broken", { permissionMode: "auto" });
  const panel = await openThreadPanel(page, thread);
  const turnId = await sendRpc(page, thread.id, "mbroken");
  await waitTurnEnd(launched.dataDir, thread.id, turnId, TURN_MS);
  const view = viewIn(panel);
  await expect(view).toHaveAttribute("data-interactive", "false", { timeout: UI_MS });
  await expect(panel.getByTestId("mcp-app-read-only")).toHaveText("This view is read-only: Aftermath can't connect to counter on its own.");
  const frame = frameIn(panel);
  await expect(frame.locator("#count")).toHaveText("2", { timeout: UI_MS });
  await clickInView(panel, "#inc");
  await expect(frame.locator("#status")).toHaveText("refused: This view is read-only.", { timeout: UI_MS });
  expect(logOf(repo)).toEqual(["show_counter 2"]);
});
