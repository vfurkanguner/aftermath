// AFT-657: Aftermath keeps running in the menu bar when its window is closed or it is quit.
//
// How this can fail (written before the code):
// - closing the window ends the app, leaves a Dock icon, or stops the card that was running;
// - Open brings back nothing, or a window without the running card;
// - ⌘Q with a card running stops it, says nothing, or says it every time;
// - the menu bar's Quit stops agents without asking, or never really quits;
// - ⌘Q with nothing running ends the app (scheduled tasks and the phone need it), or the menu bar's
//   Quit then asks about agents that do not exist;
// - ⌘Q with "Keep running in the background when quit" off leaves a hidden app behind;
// - a notification clicked, a link opened or a second launch with the window closed brings nothing back;
// - a card that waits for the owner does not show in the menu bar, or still shows once answered.
//
// The window and the menu bar item are never on screen: the hidden main records what the item would
// show, and a test runs its menu items' own actions (helpers/tray.ts).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { clickNotification, notifyLog, waitForNotification } from "./helpers/notify-sink";
import { connected, openSettings, sendRpc } from "./helpers/phase9";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13, UI_MS } from "./helpers/phase13";
import { threadOfCard } from "./helpers/pipeline";
import { answerDialogs, clickTray, dialogsAsked, exited, hasExited, pressQuit, TRAY_ENV, trayLabel, trayState, windowCount } from "./helpers/tray";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();
const RUN_MS = 60_000;
const here = dirname(fileURLToPath(import.meta.url));
const ENV = { ...TRAY_ENV, AFTERMATH_TEST_SCRIPTED_AGENT: resolve(here, "fixtures/agent/aft-657") };
const KEEPS_RUNNING = "Aftermath keeps running in the menu bar. Quit it from there to stop your agents.";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  // ⌘Q (and so Playwright's close) only goes to the menu bar: its Quit ends the app.
  for (const { app } of tr.apps) {
    if (hasExited(app)) continue;
    await answerDialogs(app, 0).catch(() => undefined);
    await clickTray(app, "quit").catch(() => undefined);
  }
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A board whose card "hang forever" runs until something stops it. */
async function withRunningCard(): Promise<{ e: P13Env; app: ElectronApplication }> {
  const e = await setupP13(tr, ENV);
  const c = await rpcCard(e.page, e.projectId, "hang forever");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const app = e.launched.app;
  await expect.poll(() => trayLabel(app, "status"), { timeout: RUN_MS }).toBe("1 card running");
  return { e, app };
}

const closeWindow = async (e: P13Env): Promise<void> => {
  await e.launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect.poll(() => windowCount(e.launched.app), { timeout: UI_MS }).toBe(0);
};

const serverUrlOf = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { aftermath: { serverUrl: string } }).aftermath.serverUrl);
/** The server still answers, window or not. */
const expectServerAnswers = async (serverUrl: string): Promise<void> => {
  expect((await fetch(serverUrl.replace(/^ws/, "http"))).status).toBeGreaterThan(0);
};

/** Runs `act`, which opens the window again, and returns its page. */
const reopen = async (app: ElectronApplication, act: () => Promise<void>): Promise<Page> => {
  const [page] = await Promise.all([app.waitForEvent("window", { timeout: RUN_MS }), act()]);
  return page;
};

test("aft-657-closing-the-window-leaves-the-menu-bar-and-the-card-running", async () => {
  test.setTimeout(180_000);
  const { e, app } = await withRunningCard();
  const serverUrl = await serverUrlOf(e.page);
  await closeWindow(e);
  await expect.poll(async () => (await trayState(app)).dock, { timeout: UI_MS }).toBe(false);
  expect((await trayState(app)).icon).toBe("template");
  expect((await trayState(app)).tooltip).toBe("Aftermath: 1 running");
  await expectServerAnswers(serverUrl);

  const page = await reopen(app, () => clickTray(app, "open"));
  await expect.poll(async () => (await trayState(app)).dock, { timeout: UI_MS }).toBe(true);
  await expect(card(page, "hang forever")).toHaveAttribute("data-badge", "running", { timeout: RUN_MS });
  await screenshot(page, "aft-657-closing-the-window-leaves-the-menu-bar-and-the-card-running", "reopened");
});

test("aft-657-cmd-q-keeps-a-running-card-and-the-menu-bar-quit-asks-then-stops-it", async () => {
  test.setTimeout(180_000);
  const { app } = await withRunningCard();
  const told = async () => (await notifyLog(app)).filter((n) => n.body === KEEPS_RUNNING).length;
  await pressQuit(app);
  await expect.poll(() => windowCount(app), { timeout: UI_MS }).toBe(0);
  expect(await trayLabel(app, "status")).toBe("1 card running");
  expect(await told()).toBe(1);
  // Told once, not on every ⌘Q.
  await connected(await reopen(app, () => clickTray(app, "open")));
  await pressQuit(app);
  await expect.poll(() => windowCount(app), { timeout: UI_MS }).toBe(0);
  expect(await told()).toBe(1);

  // Cancel keeps it; the confirm quits.
  await answerDialogs(app, 1);
  await clickTray(app, "quit");
  await expect.poll(() => dialogsAsked(app), { timeout: UI_MS }).toEqual(["1 agent is running. Quit and stop it?"]);
  expect(await trayLabel(app, "status")).toBe("1 card running");
  await answerDialogs(app, 0);
  const gone = exited(app);
  await clickTray(app, "quit");
  await gone;
});

test("aft-657-cmd-q-with-nothing-running-stays-in-the-menu-bar-and-its-quit-quits-at-once", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  const serverUrl = await serverUrlOf(e.page);
  await expect.poll(() => trayLabel(app, "status"), { timeout: UI_MS }).toBe("Nothing running");
  await pressQuit(app);
  await expect.poll(() => windowCount(app), { timeout: UI_MS }).toBe(0);
  await expect.poll(async () => (await trayState(app)).dock, { timeout: UI_MS }).toBe(false);
  expect((await trayState(app)).icon).toBe("template");
  await expectServerAnswers(serverUrl);

  // Nothing to stop, so nothing to ask: a question would be answered Cancel, and the app would stay.
  await answerDialogs(app, 1);
  const gone = exited(app);
  await clickTray(app, "quit");
  await gone;
});

test("aft-657-cmd-q-really-quits-with-keep-running-switched-off", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  const panel = await openSettings(e.page, "general");
  await panel.getByTestId("background-keep-running").click();
  await expect(panel.getByTestId("background-keep-running")).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  // The desktop main has the switch once it has a later one.
  await panel.getByTestId("background-open-at-login").click();
  await expect.poll(async () => (await trayState(app)).openAtLogin, { timeout: UI_MS }).toBe(true);
  // The menu bar item is still there: the switch alone makes ⌘Q quit.
  expect((await trayState(app)).icon).toBe("template");
  const gone = exited(app);
  await pressQuit(app).catch(() => undefined);
  await gone;
});

test("aft-657-a-card-that-needs-you-marks-the-icon-and-opens-from-the-menu", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  const c = await rpcCard(e.page, e.projectId, "askowner export format");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(async () => (await trayState(app)).icon, { timeout: RUN_MS }).toBe("attention");
  expect((await trayState(app)).tooltip).toBe("Aftermath: 1 needs you");
  expect(await trayLabel(app, "needs-0")).toBe("askowner export format");
  const threadId = await threadOfCard(e, c.id);

  // From the menu bar alone, the item opens the card's chat.
  await closeWindow(e);
  const page = await reopen(app, () => clickTray(app, "needs-0"));
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: RUN_MS });
  await screenshot(page, "aft-657-a-card-that-needs-you-marks-the-icon-and-opens-from-the-menu", "opened");

  // Answered: the mark goes.
  await sendRpc(page, threadId, "hang with JSON");
  await expect.poll(async () => (await trayState(app)).icon, { timeout: RUN_MS }).toBe("template");
  expect(await trayLabel(app, "needs-0")).toBe("");
});

test("aft-657-a-card-asks-with-the-window-closed-and-its-notification-opens-it", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  const from = (await notifyLog(app)).length;
  const c = await rpcCard(e.page, e.projectId, "askowner from the background");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  await closeWindow(e);
  // The agent gets to its question with no window, or had just asked it: either way the owner is told.
  const told = await waitForNotification(app, (n) => n.title === "A card needs you", { from, ms: RUN_MS });
  expect(told.body).toContain("askowner from the background");
  await expect.poll(async () => (await trayState(app)).icon, { timeout: UI_MS }).toBe("attention");

  const page = await reopen(app, () => clickNotification(app, told.id));
  // The click is kept for the page that opens: it shows the card's own chat, with the agent's reply.
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toContainText("Stopped for the owner's decision.", { timeout: RUN_MS });
  await expect.poll(async () => (await trayState(app)).dock, { timeout: UI_MS }).toBe(true);
});

test("aft-657-a-link-or-a-second-launch-brings-the-closed-window-back", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  const ways = {
    link: () => app.evaluate(({ app: a }) => void a.emit("open-url", { preventDefault: () => undefined }, "aftermath://signed-in")),
    "second launch": () => app.evaluate(({ app: a }) => void a.emit("second-instance", {}, ["/Applications/Aftermath"], "/")),
  };
  for (const [way, open] of Object.entries(ways)) {
    await closeWindow(e);
    await expect.poll(async () => (await trayState(app)).dock, { message: way, timeout: UI_MS }).toBe(false);
    // Playwright hands the page over a moment after the window exists.
    const opened = app.waitForEvent("window", { timeout: RUN_MS });
    // Asked again while there is none: a window closed just as it finished loading may still count as opening.
    await expect
      .poll(async () => {
        if ((await windowCount(app)) === 0) await open();
        return windowCount(app);
      }, { message: way, timeout: RUN_MS })
      .toBe(1);
    await expect.poll(async () => (await trayState(app)).dock, { message: way, timeout: UI_MS }).toBe(true);
    await connected(await opened);
  }
});

test("aft-657-new-chat-and-settings-open-from-the-menu-bar", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, ENV);
  const app = e.launched.app;
  await closeWindow(e);
  const page = await reopen(app, () => clickTray(app, "new-chat"));
  await expect(page.locator('[data-testid="chat-panel"]:not([data-thread-id])')).toBeVisible({ timeout: RUN_MS });
  // With the window already open, the same window takes it.
  await clickTray(app, "settings");
  await expect(page.locator('[data-testid="settings-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  expect(await windowCount(app)).toBe(1);
});

test("aft-657-settings-turn-the-menu-bar-off-and-open-at-login-on", async () => {
  test.setTimeout(180_000);
  const { e, app } = await withRunningCard();
  const panel = await openSettings(e.page, "general");
  await panel.getByTestId("background-open-at-login").click();
  await expect.poll(async () => (await trayState(app)).openAtLogin, { timeout: UI_MS }).toBe(true);
  await panel.getByTestId("background-section").scrollIntoViewIfNeeded();
  await screenshot(e.page, "aft-657-settings-turn-the-menu-bar-off-and-open-at-login-on", "general");
  await panel.getByTestId("background-show-in-menu-bar").click();
  await expect.poll(async () => (await trayState(app)).icon, { timeout: UI_MS }).toBe("none");
  // No menu bar item: closing the window keeps the Dock icon, so the app is never out of reach.
  await closeWindow(e);
  expect((await trayState(app)).dock).toBe(true);
});
