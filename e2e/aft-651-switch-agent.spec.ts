// AFT-651: switch provider and model mid-chat, on the real built app with the scripted agent
// standing in for Claude and Codex. Written before the code (acceptance tests).
//
// How this can fail:
// - a thread's model chip stays read-only, or picking another agent's model does nothing;
// - a Codex pick switches at once (it should wait for the next message, with an undo) or never;
// - the next message runs on Claude (its `turn-started` says `claude`), resumes the old Claude
//   session, or reaches Codex without what was said before (no handoff in its prompt);
// - no "Switched from Claude …" divider in the transcript;
// - a model of the same agent starts a fresh session (it should resume the same one);
// - a switch while a turn runs goes through, or is refused without saying why.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { pickFromModelMenu } from "./helpers/live-ui";
import { rpcSession } from "./helpers/observe";
import { rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";
import { send } from "./helpers/project";
import { setBoardSettings, threadOfCard } from "./helpers/pipeline";
import { rpcCard, rpcMove } from "./helpers/board";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const setup = async (): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv());
  await setBoardSettings(e.page, { autoPipeline: false });
  await setWindowSize(e, WINDOW_WIDE);
  return e;
};

const threadRow = (e: P13Env, threadId: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare("SELECT agent, model, account_id, agent_session_id FROM threads WHERE id = ?").get(threadId) as {
      agent: string;
      model: string;
      account_id: string;
      agent_session_id: string | null;
    };
  } finally {
    db.close();
  }
};

const lastTurnStarted = (e: P13Env, threadId: string) =>
  storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "turn-started").at(-1)?.body as { agent: string; model: string };

const openThread = async (e: P13Env, threadId: string) => {
  await e.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).click();
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await expect(panel).toBeVisible({ timeout: UI_MS });
  return panel;
};

const claudeThread = (e: P13Env, title: string) =>
  rpcValue<{ id: string }>(e.page, "CreateThread", { projectId: e.projectId, agent: "claude", model: "default", permissionMode: "auto", title });

test("claude-chat-switched-to-codex-remembers-an-early-turn", async () => {
  test.setTimeout(TURN_MS * 8);
  const e = await setup();
  const thread = await claudeThread(e, "switch to codex");
  // The fact comes first, then enough turns that it falls out of the verbatim recent window.
  await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "echo the code word is PELICAN"), TURN_MS);
  for (let i = 1; i <= 14; i++) await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, `echo filler turn ${i}`), TURN_MS);
  const claudeSession = threadRow(e, thread.id).agent_session_id;
  expect(claudeSession).not.toBeNull();

  const panel = await openThread(e, thread.id);
  const chip = panel.getByTestId("composer-controls").getByTestId("agent-picker");
  // The agents stay under the pointer: the line on what the next agent gets does not push them up.
  await chip.click();
  const codex = e.page.locator('[data-testid="agent-option"][data-agent="codex"]');
  await expect(e.page.getByTestId("model-handover")).toHaveCount(0);
  await codex.click({ trial: true }); // Waits until the panel has stopped opening.
  await e.page.getByTestId("model-search").hover();
  await expect(e.page.getByTestId("model-handover")).toBeVisible();
  const shown = await codex.boundingBox();
  await e.page.locator('[data-testid="agent-option"][data-agent="claude"]').hover();
  await expect(e.page.getByTestId("model-handover")).toHaveCount(0);
  expect(await codex.boundingBox()).toEqual(shown);
  await pickFromModelMenu(e.page, chip, "codex", "Default");
  // Pending until the next message: the thread is still Claude's, the chip says what comes.
  await expect(panel.getByTestId("agent-switch-pending")).toContainText("Codex takes over with your next message", { timeout: UI_MS });
  expect(threadRow(e, thread.id).agent).toBe("claude");
  await screenshot(e.page, "claude-chat-switched-to-codex-remembers-an-early-turn", "pending");

  await send(e.page, "echo what was the code word?");
  // The switch goes first: until the new turn starts, the last end is still the old one's.
  await expect.poll(() => lastTurnStarted(e, thread.id).agent, { timeout: TURN_MS }).toBe("codex");
  const end = await waitTurnEnd(e.dataDir, thread.id, undefined, TURN_MS);
  expect(end.type).toBe("turn-completed");
  const row = threadRow(e, thread.id);
  expect(row.agent).toBe("codex");
  expect(row.account_id).toBe("codex-default");
  expect(row.agent_session_id).not.toBe(claudeSession);
  // The echo agent repeats its whole prompt: the handoff carried the early fact.
  await expect(panel.getByTestId("message-assistant").last()).toContainText("PELICAN", { timeout: UI_MS });
  const divider = panel.getByTestId("agent-switched");
  await expect(divider).toContainText("Codex took over from Claude", { timeout: UI_MS });
  await divider.getByTestId("agent-switched-toggle").click();
  await expect(divider.getByTestId("agent-switched-details")).toContainText("The last 12 messages and replies");
  await screenshot(e.page, "claude-chat-switched-to-codex-remembers-an-early-turn", "divider");
  evidence("claude-chat-switched-to-codex-remembers-an-early-turn", { threadId: thread.id, from: claudeSession, to: row.agent_session_id });
});

test("same-agent-model-switch-keeps-the-session", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();
  const thread = await claudeThread(e, "switch model");
  await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "echo before the switch"), TURN_MS);
  const session = threadRow(e, thread.id).agent_session_id;
  expect(session).not.toBeNull();

  const panel = await openThread(e, thread.id);
  await pickFromModelMenu(e.page, panel.getByTestId("composer-controls").getByTestId("agent-picker"), "claude", "Sonnet 5.5");
  await expect(panel.getByTestId("model-picker")).toHaveText("Sonnet 5.5", { timeout: UI_MS });
  await expect(panel.getByTestId("agent-switch-pending")).toHaveCount(0);

  await send(e.page, "echo after the switch");
  await waitTurnEnd(e.dataDir, thread.id, undefined, TURN_MS);
  expect(lastTurnStarted(e, thread.id)).toMatchObject({ agent: "claude", model: "claude-sonnet-5-5" });
  // The scripted agent keeps the session it resumed (a fresh one would get a new id).
  expect(threadRow(e, thread.id).agent_session_id).toBe(session);
  await expect(panel.getByTestId("message-assistant").last()).toHaveText("You said: echo after the switch", { timeout: UI_MS });
  await expect(panel.getByTestId("agent-switched")).toHaveCount(0);
});

// Picked while a turn runs: it waits for the turn's end, and what was queued meanwhile goes to the
// new agent. "Keep Claude" drops it; "Stop and switch now" ends the turn first.
test("switch-picked-while-a-turn-runs-takes-over-when-it-ends", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();
  const thread = await claudeThread(e, "switch later");
  await sendRpc(e.page, thread.id, "hang");
  await expect.poll(() => storedEvents(e.dataDir, thread.id).some((ev) => ev.type === "text-delta"), { timeout: TURN_MS }).toBe(true);
  const panel = await openThread(e, thread.id);
  const chip = panel.getByTestId("composer-controls").getByTestId("agent-picker");
  const strip = panel.getByTestId("agent-switch-pending");

  await pickFromModelMenu(e.page, chip, "codex", "Default");
  await expect(strip).toContainText("Codex takes over when Claude finishes", { timeout: UI_MS });
  await expect(panel.getByTestId("composer-input")).toHaveAttribute("placeholder", "Message Claude");
  await strip.getByTestId("agent-switch-undo").click();
  await expect(strip).toHaveCount(0, { timeout: UI_MS });

  await pickFromModelMenu(e.page, chip, "codex", "Default");
  await expect(strip).toBeVisible({ timeout: UI_MS });
  await send(e.page, "echo for the new agent");
  await expect(panel.getByTestId("queued-message")).toHaveCount(1, { timeout: UI_MS });
  expect(threadRow(e, thread.id).agent).toBe("claude");
  await screenshot(e.page, "switch-picked-while-a-turn-runs", "waiting");
  await strip.getByTestId("agent-switch-now").click();

  await expect.poll(() => lastTurnStarted(e, thread.id).agent, { timeout: TURN_MS }).toBe("codex");
  await waitTurnEnd(e.dataDir, thread.id, undefined, TURN_MS);
  expect(threadRow(e, thread.id).agent).toBe("codex");
  await expect(strip).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("message-assistant").last()).toContainText("for the new agent", { timeout: UI_MS });
  await expect(panel.getByTestId("composer-input")).toHaveAttribute("placeholder", "Message Codex");
});

test("switch-refused-while-a-turn-runs", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setup();
  const thread = await claudeThread(e, "switch busy");
  await sendRpc(e.page, thread.id, "hang");
  await expect.poll(() => storedEvents(e.dataDir, thread.id).some((ev) => ev.type === "text-delta"), { timeout: TURN_MS }).toBe(true);
  const session = await rpcSession(e.page);
  const refused = await session.call("SetThreadAgent", { threadId: thread.id, agent: "codex", model: "default" }).finally(() => session.close());
  expect(refused.ok).toBe(false);
  expect(refused.ok ? null : refused.tag).toBe("AgentSwitchRefused");
  // The reason, as the chat shows it.
  expect(JSON.stringify(refused.ok ? null : refused.error)).toContain("Stop the turn");
  expect(threadRow(e, thread.id).agent).toBe("claude");
});

// Review round 1: a card's chat stays on the card's agent (the board's runs reuse it), so another
// agent is refused there with the reason; its model may still change.
test("card-chat-keeps-the-card-agent", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();
  const c = await rpcCard(e.page, e.projectId, "echo card chat", { column: "backlog" });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  const session = await rpcSession(e.page);
  try {
    const refused = await session.call("SetThreadAgent", { threadId, agent: "codex", model: "default" });
    expect(refused.ok ? null : refused.tag).toBe("AgentSwitchRefused");
    expect(JSON.stringify(refused.ok ? null : refused.error)).toContain("Change the card's agent on the board");
    const sameAgent = await session.call("SetThreadAgent", { threadId, agent: "claude", model: "claude-sonnet-5-5" });
    expect(sameAgent.ok).toBe(true);
  } finally {
    session.close();
  }
  expect(threadRow(e, threadId)).toMatchObject({ agent: "claude", model: "claude-sonnet-5-5" });
});
