// AFT-530: after a turn ends, the composer shows the agent's suggested next message as ghost text
// (owner, 2026-12-16: "diğer ai uygulamalarında composer'da mesaj önerisi gösteriliyor"), on the
// real built app with the scripted agent standing in for Claude, Codex and Antigravity.
//
// How this can fail (written before the code):
// - a finished turn stores no suggestion, or stores it as a part of the turn (shown in the log);
// - Antigravity (no clean way to suggest) gets one anyway;
// - the ghost text is the input's value (a screen reader reads it as typed text), Tab does not fill
//   it, filling it sends the message, typing does not replace it, or Esc does not clear it;
// - Settings › Chat › "Suggest next message" off still shows one, or a later turn still stores one.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";
import { openThreadById } from "./helpers/audit";
import { closeSettings, openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("chat-suggest-next");
const tr = newP13Tracker();
const TURN_MS = 30_000;
/** The chat fixtures (e2e/fixtures/agent), not the board's own (`P13_FIXTURES_DIR`): `suggest.json` lives there. */
const AGENT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent");
const launchEnv = () => e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: AGENT_FIXTURES_DIR });
/** e2e/fixtures/agent/suggest.json: its reply, and the suggestion the agent reports after it. */
const PROMPT = "suggest the next step";
const SUGGESTION = "Run the tests";
/** The scripted agent reports it 400 ms after the turn (SCRIPTED_SUGGESTION_DELAY_MS); polled well past that. */
const SUGGEST_MS = 5_000;

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const newThread = (e: P13Env, agent: "claude" | "codex" | "antigravity") =>
  rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent,
    model: "default",
    permissionMode: "auto",
    title: `${agent} suggestion`,
  });

const suggestionsOf = (e: P13Env, threadId: string): string[] =>
  storedEvents(e.dataDir, threadId)
    .filter((ev) => ev.type === "suggestion")
    .map((ev) => (ev.body as { text: string }).text);

/** One finished turn of `agent`'s chat; its stored suggestions after the agent had time to send one. */
const turnOf = async (e: P13Env, agent: "claude" | "codex" | "antigravity") => {
  const thread = await newThread(e, agent);
  const turn = await sendRpc(e.page, thread.id, PROMPT);
  expect((await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS)).type).toBe("turn-completed");
  return thread.id;
};

const setScheme = (e: P13Env, light: boolean) =>
  e.page.evaluate((isLight) => {
    document.documentElement.dataset.theme = isLight ? "daylight" : "graphite";
    document.documentElement.dataset.scheme = isLight ? "light" : "dark";
  }, light);

const ghost = (panel: Locator) => panel.getByTestId("composer-suggestion");

test("chat-suggest-next-per-provider", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setupP13(tr, launchEnv());
  const claude = await turnOf(e, "claude");
  const codex = await turnOf(e, "codex");
  const antigravity = await turnOf(e, "antigravity");
  await expect.poll(() => suggestionsOf(e, claude), { timeout: SUGGEST_MS }).toEqual([SUGGESTION]);
  await expect.poll(() => suggestionsOf(e, codex), { timeout: SUGGEST_MS }).toEqual([SUGGESTION]);
  // Antigravity has no clean way to suggest: none, ever, and its composer keeps the placeholder.
  await e.page.waitForTimeout(1_500);
  expect(suggestionsOf(e, antigravity)).toEqual([]);

  for (const threadId of [claude, codex]) {
    const panel = await openThreadById(e.page, threadId);
    await expect(ghost(panel)).toHaveText(new RegExp(`^${SUGGESTION}`), { timeout: UI_MS });
  }
  const agPanel = await openThreadById(e.page, antigravity);
  await expect(ghost(agPanel)).toHaveCount(0);
  await expect(agPanel.getByTestId("composer-input")).toHaveAttribute("placeholder", /.+/);
});

test("chat-suggest-next-ghost-text-keys", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const threadId = await turnOf(e, "claude");
  await expect.poll(() => suggestionsOf(e, threadId), { timeout: SUGGEST_MS }).toEqual([SUGGESTION]);
  const panel = await openThreadById(e.page, threadId);
  const input = panel.getByTestId("composer-input");

  // Ghost text, never the value: an aria description, an empty placeholder under it.
  await expect(ghost(panel)).toBeVisible({ timeout: UI_MS });
  await expect(ghost(panel)).toHaveAttribute("aria-hidden", "true");
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("aria-description", new RegExp(SUGGESTION));
  // Never a part of the turn: the log shows the reply only.
  await expect(panel.locator('[role="log"]').getByText(SUGGESTION, { exact: true })).toHaveCount(0);

  await setScheme(e, false);
  await input.focus();
  await screenshot(e.page, "chat-suggest-next-ghost-text-keys", "dark");
  await setScheme(e, true);
  await screenshot(e.page, "chat-suggest-next-ghost-text-keys", "light");
  await setScheme(e, false);

  // Tab fills it in; nothing is sent.
  await input.press("Tab");
  await expect(input).toHaveValue(SUGGESTION);
  await expect(input).toBeFocused();
  await expect(ghost(panel)).toHaveCount(0);
  await e.page.waitForTimeout(500);
  expect(storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "user-message")).toHaveLength(1);

  // Typing replaces it: cleared, it is back; a key typed hides it.
  await input.fill("");
  await expect(ghost(panel)).toBeVisible();
  await input.press("y");
  await expect(input).toHaveValue("y");
  await expect(ghost(panel)).toHaveCount(0);
  await input.fill("");
  await expect(ghost(panel)).toBeVisible();

  // → in the empty input (the caret is at its end) fills it too; nothing is sent.
  await input.press("ArrowRight");
  await expect(input).toHaveValue(SUGGESTION);
  await expect(ghost(panel)).toHaveCount(0);
  expect(storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "user-message")).toHaveLength(1);
  await input.fill("");
  await expect(ghost(panel)).toBeVisible();

  // Esc clears it, and it stays cleared.
  await input.press("Escape");
  await expect(ghost(panel)).toHaveCount(0);
  await input.press("Tab");
  await expect(input).toHaveValue("");
});

test("chat-suggest-next-setting-off", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setupP13(tr, launchEnv());
  const threadId = await turnOf(e, "claude");
  await expect.poll(() => suggestionsOf(e, threadId), { timeout: SUGGEST_MS }).toEqual([SUGGESTION]);
  const panel = await openThreadById(e.page, threadId);
  await expect(ghost(panel)).toBeVisible({ timeout: UI_MS });

  // Settings › Chat › "Suggest next message" (on by default): off hides the shown one at once.
  const settings = await openSettings(e.page, "chat");
  const toggle = settings.getByTestId("chat-suggest-next");
  await expect(settings.getByText("Suggest next message", { exact: true })).toBeVisible();
  await expect(toggle).toHaveAttribute("data-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await screenshot(e.page, "chat-suggest-next-setting-off", "settings");
  await closeSettings(e.page);
  await expect(ghost(panel)).toHaveCount(0, { timeout: UI_MS });
  // A later turn asks for none.
  const turn = await sendRpc(e.page, threadId, PROMPT);
  await waitTurnEnd(e.dataDir, threadId, turn, TURN_MS);
  await e.page.waitForTimeout(1_500);
  expect(suggestionsOf(e, threadId)).toEqual([SUGGESTION]);
  await expect(ghost(panel)).toHaveCount(0);
  await screenshot(e.page, "chat-suggest-next-setting-off", "off");
});
