// Codex as a second agent (2026-12-12), on the real built app with the scripted agent standing in
// for Codex (the registry runs it under Codex's info and account recipe in E2E): a chat and a card
// can run on Codex, on the seeded Codex account, and a project can have its cards reviewed by the
// other agent.
//
// How this can fail (written before the code):
// - Codex is not offered (no agent in `GetAgents`, no `codex-default` account), or a Codex thread
//   is refused because its model or account is checked against Claude's;
// - a Codex chat's turn runs on Claude (its `turn-started` says `claude`) or on a Claude account;
// - a card switched to Codex keeps its Claude account (refused as the wrong kind), or its run
//   starts on Claude;
// - with "review with the other agent" on, the review thread runs on the card's own agent, or on
//   the card's account (a Claude account under Codex);
// - the board's Agents dialog does not offer the card agent and reviewer, or a pick is not stored
//   or not shown again on reopening;
// - Settings › Accounts still lists Codex as coming soon, offers no sign-in method for it, or a
//   Codex account's card lacks the API-key field (or shows a key that is not set) or the Install
//   button while it is not signed in;
// - on a Codex card, the comments' @ menu offers Claude (not the card's agent), picking it does not
//   put `@Codex` in the text, or the server does not read `@Codex` as the card's agent;
// - Usage › Plan left leaves Codex accounts out, or does not say limits come from Codex (and not
//   with an API key); the status bar's usage chip leads with a Codex account's numbers (it leads
//   with the selected Claude account's: the 5-hour bar left the sidebar with UI v3).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { openBoardSettings } from "./helpers/board-settings";
import { card, cardDetail, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail, setBoardSettings, threadOfCard } from "./helpers/pipeline";
import { openUsageFromStatusBar } from "./helpers/dock";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const POLL = { intervals: [250] };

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
  return e;
};

const turnStartedAgent = (e: P13Env, threadId: string): unknown =>
  storedEvents(e.dataDir, threadId).find((ev) => ev.type === "turn-started")?.body.agent;

/** A thread's agent, account and model, read-only from the app's SQLite file. */
const threadOfDb = (e: P13Env, threadId: string) => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare("SELECT agent, account_id, model FROM threads WHERE id = ?").get(threadId) as
      | { agent: string; account_id: string; model: string }
      | undefined;
  } finally {
    db.close();
  }
};

test("codex-chat-runs-on-codex", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setup();
  const agents = await rpcValue<{ id: string; label: string }[]>(e.page, "GetAgents", {});
  expect(agents.map((a) => a.id)).toEqual(["claude", "codex", "antigravity", "muse"]);
  expect(agents.find((a) => a.id === "codex")?.label).toBe("Codex");

  const thread = await rpcValue<{ id: string; accountId: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "codex chat",
  });
  expect(thread.accountId).toBe("codex-default");
  // A Claude account under Codex is refused.
  const wrong = await rawRpc(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "codex chat on claude",
    accountId: "claude-default",
  });
  expect(wrong.ok).toBe(false);

  const turn = await sendRpc(e.page, thread.id, "echo hello codex");
  const end = await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(turnStartedAgent(e, thread.id)).toBe("codex");
  await screenshot(e.page, "codex-chat-runs-on-codex", "chat");
  evidence("codex-chat-runs-on-codex", { threadId: thread.id, account: thread.accountId, agent: "codex" });
});

// Follow-up (review finding fcc93608a): an owner Codex chat whose account keeps its own Codex MCP
// servers on is told, in the chat, that their calls run without Aftermath asking. The adapter's
// `notice` (scripted here as the Codex adapter sends it) must be stored with the turn and shown in
// its place, beside the agent's reply. How this can fail: an adapter `notice` is dropped by the
// server (only server notices stored), stored outside the turn, or not rendered in the chat.
test("codex-chat-shows-own-mcp-servers-notice", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);
  const thread = await rpcValue<{ id: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "codex",
    model: "default",
    permissionMode: "ask",
    title: "codex own mcp",
  });
  const turn = await sendRpc(e.page, thread.id, "codex-own-mcp-notice");
  const end = await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS);
  expect(end.type).toBe("turn-completed");

  const notices = storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "notice");
  expect(notices).toHaveLength(1);
  expect(String((notices[0]?.body as { text?: unknown }).text)).toContain("run without Aftermath asking");

  await e.page.locator(`[data-testid="thread-row"][data-thread-id="${thread.id}"]`).click();
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`);
  await expect(panel).toBeVisible({ timeout: UI_MS });
  const notice = panel.getByTestId("turn-notice");
  await expect(notice).toHaveCount(1, { timeout: UI_MS });
  await expect(notice).toContainText("Codex's own MCP servers from its config.toml (github) run without Aftermath asking");
  await expect(panel).toContainText("Done with the Codex MCP servers on.");
  await screenshot(e.page, "codex-chat-shows-own-mcp-servers-notice", "chat");
  evidence("codex-chat-shows-own-mcp-servers-notice", { threadId: thread.id, notices: notices.length });
});

test("codex-card-runs-on-codex", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();

  // A card made on Claude, switched to Codex before its chat: it takes Codex's default account.
  const c = await rpcCard(e.page, e.projectId, "echo codex card", { column: "backlog" });
  const switched = await rawRpc(e.page, "UpdateCard", { cardId: c.id, agent: "codex" });
  expect(switched.ok).toBe(true);
  await expect
    .poll(async () => {
      const d = (await cardDetail(e.page, c.id)).card as unknown as { agent: string; accountId: string };
      return [d.agent, d.accountId];
    }, { timeout: TURN_MS, ...POLL })
    .toEqual(["codex", "codex-default"]);

  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id);
  const end = await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(turnStartedAgent(e, threadId)).toBe("codex");

  // The project's default card agent: a new card with none named is Codex's.
  const set = await rawRpc(e.page, "SetBoardAgents", { projectId: e.projectId, defaultAgent: "codex" });
  expect(set.ok).toBe(true);
  expect(set.ok ? set.value : null).toEqual({ defaultAgent: "codex", reviewAgent: "same", defaultAccountId: null });
  const next = await rpcCard(e.page, e.projectId, "echo default agent card", { column: "backlog" });
  expect((next as unknown as { agent: string }).agent).toBe("codex");

  await screenshot(e.page, "codex-card-runs-on-codex", "board");
  evidence("codex-card-runs-on-codex", { cardId: c.id, agent: "codex", defaultAgent: "codex" });
});

test("cross-model-review-runs-on-the-other-agent", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  // The pipeline on: an implement run that ends starts its review by itself.
  const e = await setupP13(tr, PIPELINE_ENV);
  const set = await rawRpc(e.page, "SetBoardAgents", { projectId: e.projectId, reviewAgent: "other" });
  expect(set.ok).toBe(true);
  // A Claude card: its review runs on Codex, on Codex's default account and model.
  const c = await rpcCard(e.page, e.projectId, "pipe-approve cross model");
  await rpcMove(e.page, c.id, "in_progress", 0);
  let reviewThread: string | null = null;
  await expect
    .poll(async () => (reviewThread = (await pipelineDetail(e, c.id)).review?.threadId ?? null) !== null, {
      timeout: PIPELINE_TURN_MS * 4,
      ...POLL,
    })
    .toBe(true);
  const card = threadOfDb(e, (await pipelineDetail(e, c.id)).card.threadId!);
  const review = threadOfDb(e, reviewThread!);
  expect([card?.agent, card?.account_id]).toEqual(["claude", "claude-default"]);
  expect([review?.agent, review?.account_id, review?.model]).toEqual(["codex", "codex-default", "default"]);
  await screenshot(e.page, "cross-model-review-runs-on-the-other-agent", "board");
  evidence("cross-model-review-runs-on-the-other-agent", { cardId: c.id, cardAgent: card?.agent, reviewAgent: review?.agent });
});

test("board-agents-dialog-sets-card-agent-and-reviewer", async () => {
  test.setTimeout(TURN_MS * 2);
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);
  const dialog = e.page.getByTestId("board-agent-settings");
  const open = async () => {
    // Board settings › Advanced › Agents (the board's `…` menu is gone, 2026-12-19).
    await openBoardSettings(e.page, "advanced");
    await expect(dialog).toBeVisible({ timeout: UI_MS });
  };
  const defaultAgent = dialog.getByTestId("agent-settings-default-agent");
  const reviewAgent = dialog.getByTestId("agent-settings-review-agent");

  // Two agents: both choices are offered, Claude and "the card's own agent" by default.
  await open();
  await expect(defaultAgent).toContainText("Agent for new cards");
  await expect(defaultAgent).toContainText("Claude");
  await expect(defaultAgent).toContainText("Codex");
  await expect(dialog.getByTestId("agent-settings-default-agent-claude")).toBeChecked({ timeout: UI_MS });
  await expect(reviewAgent).toContainText("Review with");
  await expect(reviewAgent).toContainText("The other agent (cross-model review)");
  await expect(dialog.getByTestId("agent-settings-review-agent-same")).toBeChecked();

  // A pick is stored at once.
  await dialog.getByTestId("agent-settings-default-agent-codex").click();
  await expect(dialog.getByTestId("agent-settings-default-agent-codex")).toBeChecked({ timeout: UI_MS });
  await dialog.getByTestId("agent-settings-review-agent-other").click();
  await expect(dialog.getByTestId("agent-settings-review-agent-other")).toBeChecked({ timeout: UI_MS });
  await expect
    .poll(async () => {
      const r = await rawRpc(e.page, "GetBoardAgents", { projectId: e.projectId });
      return r.ok ? r.value : null;
    }, { timeout: UI_MS, ...POLL })
    .toEqual({ defaultAgent: "codex", reviewAgent: "other", defaultAccountId: null });
  await screenshot(e.page, "board-agents-dialog-sets-card-agent-and-reviewer", "picked");

  // Reopened: the stored picks are shown.
  await e.page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await open();
  await expect(dialog.getByTestId("agent-settings-default-agent-codex")).toBeChecked({ timeout: UI_MS });
  await expect(dialog.getByTestId("agent-settings-review-agent-other")).toBeChecked();

  // A new card made with no agent named follows the project's default.
  const c = await rpcCard(e.page, e.projectId, "echo after default", { column: "backlog" });
  expect((c as unknown as { agent: string }).agent).toBe("codex");
  evidence("board-agents-dialog-sets-card-agent-and-reviewer", { defaultAgent: "codex", reviewAgent: "other" });
});

test("codex-account-in-settings-and-usage", async () => {
  test.setTimeout(TURN_MS * 2);
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);

  // The seeded default Codex account, on the CLI's own login.
  const settings = await openSettings(e.page, "accounts");
  const card = settings.getByTestId("account-row-codex-default");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("account-name-codex-default")).toHaveText("Codex");
  await expect(card).toHaveAttribute("data-default", "true");

  // Not on this Mac: Install, and its menu has the rest.
  await expect(card.getByTestId("account-status-codex-default")).toHaveText("Not installed", { timeout: UI_MS });
  await expect(card.getByTestId("account-install-codex-default")).toHaveText("Install");
  await expect(settings.getByTestId("account-install-claude-default")).toHaveCount(0);
  const state = await rawRpc(e.page, "GetAccountApiKey", { accountId: "codex-default" });
  expect(state.ok ? state.value : null).toEqual({ set: false });

  // Its OpenAI API key: write-only, none set yet.
  const dialog = e.page.getByTestId("account-sign-in-dialog");
  await card.getByTestId("account-more-codex-default").click();
  await e.page.getByTestId("account-key-codex-default").click();
  const key = dialog.getByTestId("account-key-input");
  await expect(key).toHaveAttribute("type", "password");
  await expect(key).toHaveValue("");
  await expect(dialog.getByTestId("account-key-save")).toBeDisabled();
  await expect(dialog.getByTestId("account-key-clear")).toHaveCount(0);
  await key.fill("sk-e2e-codex-key");
  await dialog.getByTestId("account-key-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(async () => { const r = await rawRpc(e.page, "GetAccountApiKey", { accountId: "codex-default" }); return r.ok ? r.value : null; }).toEqual({ set: true });
  // Removed again, from the same place.
  await card.getByTestId("account-more-codex-default").click();
  await e.page.getByTestId("account-key-codex-default").click();
  await expect(dialog.getByTestId("account-key-input")).toHaveValue("");
  await dialog.getByTestId("account-key-clear").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  const cleared = await rawRpc(e.page, "GetAccountApiKey", { accountId: "codex-default" });
  expect(cleared.ok ? cleared.value : null).toEqual({ set: false });
  // A key on a Claude account is refused (only Codex takes one).
  const onClaude = await rawRpc(e.page, "SetAccountApiKey", { accountId: "claude-default", apiKey: "sk-x" });
  expect(onClaude.ok).toBe(false);
  await screenshot(e.page, "codex-account-in-settings-and-usage", "accounts");

  // Add account: Codex is a live agent with its two sign-in methods.
  await settings.getByTestId("account-add").click();
  await dialog.getByTestId("account-provider-codex").click();
  await expect(dialog.getByTestId("account-provider-codex")).toHaveAttribute("aria-checked", "true");
  await dialog.getByTestId("account-add-next").click();
  await expect(dialog.getByTestId("account-method-subscription")).toContainText("ChatGPT sign-in");
  await dialog.getByTestId("account-method-api-key").click();
  await screenshot(e.page, "codex-account-in-settings-and-usage", "add-codex");
  await dialog.getByTestId("account-add-back").click();
  await dialog.getByTestId("account-add-cancel").click();
  await expect(dialog).toHaveCount(0);
  await e.page.keyboard.press("Escape");
  await expect(e.page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });

  // Usage › Plan left: a card for the Codex account, saying where its limits come from.
  await openUsageFromStatusBar(e.page);
  await expect(e.page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  const plan = e.page.getByTestId("rate-limits-account-codex-default");
  await expect(plan).toBeVisible({ timeout: UI_MS });
  await expect(plan.locator('[data-agent-mark="codex"]')).toBeVisible();
  await expect(plan.getByTestId("usage-plan-empty")).toContainText("No limits yet. They appear after the first turn.");
  await expect(plan.getByTestId("usage-plan-empty")).toHaveAttribute("title", /Not available with an API key\./);
  // Claude's card stays first.
  await expect(e.page.locator('[data-testid^="rate-limits-account-"]').first()).toHaveAttribute(
    "data-testid",
    "rate-limits-account-claude-default",
  );
  await screenshot(e.page, "codex-account-in-settings-and-usage", "usage");

  // The status bar's usage chip reads the selected Claude account (no reading yet), never Codex's.
  await expect(e.page.getByTestId("usage-five-hour-text")).toHaveText("—");
  await expect(e.page.getByTestId("sidebar-account-name")).not.toContainText("Codex");
  await screenshot(e.page, "codex-account-in-settings-and-usage", "sidebar-bar");
  evidence("codex-account-in-settings-and-usage", { keySet: false, codexProviderLive: true });
});

test("codex-card-comment-mentions-codex", async () => {
  test.setTimeout(TURN_MS * 4);
  const e = await setup();
  const c = await rpcCard(e.page, e.projectId, "codex comments card", { column: "backlog" });
  expect((await rawRpc(e.page, "UpdateCard", { cardId: c.id, agent: "codex" })).ok).toBe(true);
  await expect
    .poll(async () => ((await cardDetail(e.page, c.id)).card as unknown as { agent: string }).agent, { timeout: TURN_MS, ...POLL })
    .toBe("codex");

  await card(e.page, "codex comments card").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", c.id, { timeout: UI_MS });
  await drawer.locator('[data-testid="drawer-tab"][data-tab="comments"]').click();
  await expect(drawer.getByTestId("card-comments")).toBeVisible({ timeout: UI_MS });

  // The @ menu offers the card's agent by its own name: Codex, first.
  const input = drawer.getByTestId("comment-input");
  await input.click();
  await input.pressSequentially("@Co");
  await expect(e.page.getByTestId("comment-mention-menu")).toBeVisible({ timeout: UI_MS });
  const first = e.page.getByTestId("comment-mention-option").first();
  await expect(first).toHaveAttribute("data-kind", "agent");
  await expect(first).toContainText("Codex");
  await input.press("Enter");
  await expect(input).toHaveValue("@Codex ");
  await input.pressSequentially("which test is flaky?");
  await drawer.getByTestId("comment-send").click();

  await expect(drawer.getByTestId("card-comment")).toHaveCount(1, { timeout: UI_MS });
  await expect(drawer.getByTestId("comment-mention").first()).toHaveText("@Codex");
  // The server reads `@Codex` as the card's agent: its next run gets the comment.
  const comments = ((await pipelineDetail(e, c.id)) as unknown as { comments?: Array<{ body: string; mentions: string[] }> }).comments ?? [];
  expect(comments.map((x) => [x.body, x.mentions])).toEqual([["@Codex which test is flaky?", ["agent"]]]);
  await screenshot(e.page, "codex-card-comment-mentions-codex", "drawer");
  evidence("codex-card-comment-mentions-codex", { cardId: c.id, mention: "@Codex" });
});
