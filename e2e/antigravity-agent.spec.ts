// Antigravity through the Agent Client Protocol (2026-12-14), on the real built app with the
// scripted agent standing in for `agy acp` (the registry runs it under Antigravity's info and
// account recipe in E2E; the ACP client itself is unit-tested against a fake ACP agent in
// packages/agent-acp). A chat runs on Antigravity, on the seeded Antigravity account, and an
// Antigravity account signs in with Google (agy's own login), a Gemini API key or Vertex AI.
//
// How this can fail (written before the code):
// - Antigravity is not offered (no agent in `GetAgents`, no `antigravity-default` account), or an
//   Antigravity thread is refused, or runs on Claude or Codex (its `turn-started` says otherwise);
// - a Claude account under Antigravity is accepted;
// - Settings › Accounts lists Antigravity as coming soon, or its account card lacks the sign-in
//   section, the Install button (Google's installer) or Sign in with a code while signed out;
// - a Gemini key or Vertex AI project is not stored, or the key comes back from the server
//   (`GetAntigravitySignIn` must say only that one is set); choosing Google again does not clear it;
// - a sign-in is accepted on another agent's account;
// - the composer's agent pill does not list Antigravity, or picking it does not start the chat on
//   Antigravity;
// - an Antigravity tool call skips the approval gate: an ask-mode chat runs its command unasked,
//   or a denied edit still happens.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { AGENT_BRAND_LOGO, expectAgentLogos, expectGoogleAiMark, scrollSettingsToTop } from "./helpers/agent-logos";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { pickFromModelMenu } from "./helpers/live-ui";
import { rawRpc } from "./helpers/observe";
import { openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";
import { FIXTURES_DIR } from "./helpers/project";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TURN_MS = 30_000;
const ACCOUNT = "antigravity-default";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** `env`: on top of the board's launch env (whose scripted agent reads `fixtures/agent/phase-13`). */
const setup = async (env: Record<string, string> = {}): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv(env));
  await setBoardSettings(e.page, { autoPipeline: false });
  return e;
};

test("antigravity-chat-runs-on-antigravity", async () => {
  test.setTimeout(TURN_MS * 3);
  const e = await setup();
  const agents = await rpcValue<{ id: string; label: string }[]>(e.page, "GetAgents", {});
  expect(agents.find((a) => a.id === "antigravity")?.label).toBe("Antigravity");

  const thread = await rpcValue<{ id: string; accountId: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "antigravity",
    model: "default",
    permissionMode: "auto",
    title: "antigravity chat",
  });
  expect(thread.accountId).toBe(ACCOUNT);
  // A Claude account under Antigravity is refused.
  const wrong = await rawRpc(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "antigravity",
    model: "default",
    permissionMode: "auto",
    title: "antigravity chat on claude",
    accountId: "claude-default",
  });
  expect(wrong.ok).toBe(false);

  const turn = await sendRpc(e.page, thread.id, "echo hello antigravity");
  const end = await waitTurnEnd(e.dataDir, thread.id, turn, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(storedEvents(e.dataDir, thread.id).find((ev) => ev.type === "turn-started")?.body.agent).toBe("antigravity");
  await screenshot(e.page, "antigravity-chat-runs-on-antigravity", "chat");
  evidence("antigravity-chat-runs-on-antigravity", { threadId: thread.id, account: thread.accountId, agent: "antigravity" });
});

test("antigravity-picked-in-the-composer-runs-a-chat", async () => {
  test.setTimeout(TURN_MS * 3);
  const t = "antigravity-picked-in-the-composer-runs-a-chat";
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);
  // A new chat's draft (the board covers the one the new project opened): its agent pill lists
  // Antigravity beside Claude and Codex.
  await e.page.getByTestId("new-chat").first().click();
  const draft = e.page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await expect(draft.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await draft.getByTestId("composer-controls").getByTestId("agent-picker").click();
  const option = e.page.locator('[data-testid="agent-option"][data-agent="antigravity"]');
  await expect(option).toHaveText("Antigravity", { timeout: UI_MS });
  await expect(e.page.locator('[data-testid="agent-option"]')).toHaveCount(4);
  // AFT-650: its models open beside its row.
  await option.hover();
  const models = e.page.locator('[data-testid="model-menu"][data-agent="antigravity"]');
  await expect(models).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, t, "picker");
  await pickFromModelMenu(e.page, draft.getByTestId("composer-controls").getByTestId("agent-picker"), "antigravity", "Default");
  await expect(draft.getByTestId("agent-picker")).toHaveAttribute("title", /^Antigravity · /, { timeout: UI_MS });

  // Sent: the chat runs on Antigravity, on its seeded account, and its pill shows it (AFT-651: the
  // pill still opens on a thread, to switch).
  await draft.getByTestId("composer-input").fill("echo picked antigravity");
  await draft.getByTestId("composer-send").click();
  const panel = e.page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText("You said: echo picked antigravity", { timeout: TURN_MS });
  const pill = panel.getByTestId("composer-controls").getByTestId("agent-picker");
  await expect(pill).toHaveAttribute("title", /Antigravity/);
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  expect(storedEvents(e.dataDir, threadId).find((ev) => ev.type === "turn-started")?.body.agent).toBe("antigravity");
  await screenshot(e.page, t, "chat");
  evidence(t, { threadId, agent: "antigravity", picked: "composer" });
});

test("antigravity-tool-calls-go-through-the-approval-gate", async () => {
  test.setTimeout(TURN_MS * 4);
  const t = "antigravity-tool-calls-go-through-the-approval-gate";
  // The chat fixtures (`edit-inside`): the board's own fixture dir has none that calls a tool, and a
  // missing fixture falls back to echo, which never reaches the gate.
  const e = await setup({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
  await setWindowSize(e, WINDOW_WIDE);
  // An ask-mode Antigravity chat: its file edit (the `edit-inside` fixture's Edit of src/app.ts)
  // waits for the owner; ask mode asks for every write.
  const thread = await rpcValue<{ id: string; accountId: string }>(e.page, "CreateThread", {
    projectId: e.projectId,
    agent: "antigravity",
    model: "default",
    permissionMode: "ask",
    title: "antigravity ask chat",
  });
  expect(thread.accountId).toBe(ACCOUNT);
  const results = () => storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "tool-result");
  const asks = () => storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "approval-request");

  // Denied in the approval card: the edit does not happen, the agent reads the refusal.
  const denied = await sendRpc(e.page, thread.id, "edit-inside now");
  await expect.poll(() => asks().length, { timeout: TURN_MS, intervals: [250] }).toBe(1);
  const row = e.page.locator(`[data-testid="thread-row"][data-thread-id="${thread.id}"]`).first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`);
  const card = panel.getByTestId("approval-card").last();
  await expect(card.getByTestId("approval-title")).toHaveAttribute("data-tool", "Edit", { timeout: UI_MS });
  await screenshot(e.page, t, "asked");
  await card.getByTestId("approval-deny").click();
  await waitTurnEnd(e.dataDir, thread.id, denied, TURN_MS);
  await expect(panel.getByTestId("approval-deny")).toHaveCount(0, { timeout: UI_MS });
  expect(results().map((r) => r.body.isError)).toEqual([true]);
  expect(String(results()[0]!.body.output)).not.toContain("Edited src/app.ts");

  // Approved: it runs, and its output reaches the agent.
  const approved = await sendRpc(e.page, thread.id, "edit-inside again");
  await expect.poll(() => asks().length, { timeout: TURN_MS, intervals: [250] }).toBe(2);
  const approve = panel.getByTestId("approval-approve").last();
  await expect(approve).toBeVisible({ timeout: UI_MS });
  await approve.click();
  const end = await waitTurnEnd(e.dataDir, thread.id, approved, TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(results().map((r) => [r.body.isError, r.body.output])).toEqual([
    [true, results()[0]!.body.output],
    [false, "Edited src/app.ts"],
  ]);
  // Both asks were the gate's, recorded on the thread, on Antigravity's turns.
  expect(asks().map((a) => a.body.toolName)).toEqual(["Edit", "Edit"]);
  expect(storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "turn-started").map((ev) => ev.body.agent)).toEqual([
    "antigravity",
    "antigravity",
  ]);
  await screenshot(e.page, t, "approved");
  evidence(t, { threadId: thread.id, asks: 2, denied: 1, approved: 1 });
});

test("antigravity-real-logos-in-accounts-and-the-agent-picker", async () => {
  test.setTimeout(TURN_MS * 4);
  const t = "antigravity-real-logos-in-accounts-and-the-agent-picker";
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);

  // Settings › Accounts (design sync 2026-12-14): Antigravity's account row and its Agents-list
  // row show the Google AI mark in its gradient, Codex OpenAI's logo, Claude its own, in every theme.
  const settings = await openSettings(e.page, "accounts");
  await expect(settings.getByTestId(`account-row-${ACCOUNT}`)).toBeVisible({ timeout: UI_MS });
  await expect(settings.getByTestId(`account-name-${ACCOUNT}`)).toHaveText("Antigravity");
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    await expectAgentLogos(settings, theme.id);
  }
  await applyTheme(e.page, DS_THEMES[0]);
  await scrollSettingsToTop(settings);
  await screenshot(e.page, t, "accounts");
  await e.page.getByTestId("settings-close").click();
  await expect(e.page.getByTestId("settings-panel")).toHaveCount(0);

  // The composer's agent picker: each agent with its real logo, Antigravity the Google AI mark.
  await e.page.getByTestId("new-chat").first().click();
  const draft = e.page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]').first();
  await expect(draft.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await draft.getByTestId("composer-controls").getByTestId("agent-picker").click();
  for (const [agent, logo] of Object.entries(AGENT_BRAND_LOGO)) {
    const option = e.page.locator(`[data-testid="agent-option"][data-agent="${agent}"]`);
    await expect(option.locator(`svg[data-brand-logo="${logo}"]`), `${agent} in the picker`).toBeVisible({ timeout: UI_MS });
  }
  await expectGoogleAiMark(e.page.locator('[data-testid="agent-option"][data-agent="antigravity"]'), "agent picker");
  await screenshot(e.page, t, "picker");
  evidence(t, { themes: DS_THEMES.map((th) => th.id), logos: AGENT_BRAND_LOGO });
});

/** What the server keeps of Antigravity's sign-in (never the key). */
const storedSignIn = async (page: Page): Promise<unknown> => {
  const r = await rawRpc(page, "GetAntigravitySignIn", { accountId: ACCOUNT });
  return r.ok ? r.value : null;
};
/** The sign-in dialog, from the account's menu. */
const openSignIn = async (page: Page): Promise<Locator> => {
  await page.getByTestId(`account-more-${ACCOUNT}`).click();
  await page.getByTestId(`account-login-${ACCOUNT}`).click();
  return page.getByTestId("account-sign-in-dialog");
};
const openKeyStep = async (page: Page, method: "api-key" | "vertex"): Promise<Locator> => {
  const dialog = await openSignIn(page);
  await dialog.getByTestId(`account-method-${method}`).click();
  await dialog.getByTestId("account-add-start").click();
  return dialog;
};

test("antigravity-account-signs-in-three-ways", async () => {
  test.setTimeout(TURN_MS * 2);
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);

  const settings = await openSettings(e.page, "accounts");
  const card = settings.getByTestId(`account-row-${ACCOUNT}`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId(`account-name-${ACCOUNT}`)).toHaveText("Antigravity");
  await expect(card).toHaveAttribute("data-default", "true");
  // No agy in E2E: Google's installer is offered, the sign-ins are in its menu.
  await expect(card.getByTestId(`account-install-${ACCOUNT}`)).toHaveText("Install", { timeout: UI_MS });
  expect(await storedSignIn(e.page)).toEqual({ method: "google", project: null, location: null, keySet: false });
  const dialog = await openSignIn(e.page);
  await expect(dialog.getByTestId("account-method-subscription")).toContainText("Google account");
  await expect(dialog.getByTestId("account-method-code")).toContainText("with a code");
  // agy's own rules apply before Aftermath's approvals: said before signing in.
  await expect(dialog).toContainText("It runs cards and reviews only with the sandbox on.");

  // A Gemini API key: write-only.
  await dialog.getByTestId("account-method-api-key").click();
  await dialog.getByTestId("account-add-start").click();
  const key = dialog.getByTestId("account-key-input");
  await expect(key).toHaveAttribute("type", "password");
  await expect(dialog.getByTestId("account-key-save")).toBeDisabled();
  await key.fill("AIza-e2e-test-key");
  await screenshot(e.page, "antigravity-account-signs-in-three-ways", "gemini-key");
  await dialog.getByTestId("account-key-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  const keyed = await storedSignIn(e.page);
  expect(keyed).toEqual({ method: "gemini-api-key", project: null, location: null, keySet: true });
  expect(JSON.stringify(keyed)).not.toContain("AIza");

  // Vertex AI: project and location, Application Default Credentials (no key).
  await openKeyStep(e.page, "vertex");
  await dialog.getByTestId("account-key-project").fill("my-project");
  await dialog.getByTestId("account-key-location").fill("us-central1");
  await screenshot(e.page, "antigravity-account-signs-in-three-ways", "vertex");
  await dialog.getByTestId("account-key-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  expect(await storedSignIn(e.page)).toEqual({ method: "vertex", project: "my-project", location: "us-central1", keySet: false });

  // Back to the Google account: what was stored goes, and its login opens.
  await openSignIn(e.page);
  await dialog.getByTestId("account-add-start").click();
  await expect(e.page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  expect(await storedSignIn(e.page)).toEqual({ method: "google", project: null, location: null, keySet: false });

  // Only an Antigravity account takes one.
  const onClaude = await rawRpc(e.page, "SetAntigravitySignIn", { accountId: "claude-default", method: "gemini-api-key", apiKey: "k" });
  expect(onClaude.ok).toBe(false);

  // Add account: Antigravity is there, with its sign-in methods.
  await (await openSettings(e.page, "accounts")).getByTestId("account-add").click();
  await dialog.getByTestId("account-provider-antigravity").click();
  await dialog.getByTestId("account-add-next").click();
  await expect(dialog.getByRole("radio")).toHaveCount(4);
  await expect(dialog.getByTestId("account-method-vertex")).toContainText("Vertex AI");
  await screenshot(e.page, "antigravity-account-signs-in-three-ways", "add-antigravity");
  evidence("antigravity-account-signs-in-three-ways", { methods: ["google", "gemini-api-key", "vertex"], keyReturned: false });
});

// Follow-up (review finding f01df81dd): Settings never sees a stored key, so a save with the key
// field empty must keep it. Before the fix, changing a Vertex project dropped the key (agy fell back
// to Application Default Credentials) and re-saving a Gemini sign-in failed with an error.
test("antigravity-save-without-a-new-key-keeps-the-stored-key", async () => {
  test.setTimeout(TURN_MS * 2);
  const t = "antigravity-save-without-a-new-key-keeps-the-stored-key";
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);
  const settings = await openSettings(e.page, "accounts");
  await expect(settings.getByTestId(`account-row-${ACCOUNT}`)).toBeVisible({ timeout: UI_MS });

  // Vertex AI with a key.
  const dialog = await openKeyStep(e.page, "vertex");
  const key = dialog.getByTestId("account-key-input");
  const save = dialog.getByTestId("account-key-save");
  await dialog.getByTestId("account-key-project").fill("first-project");
  await dialog.getByTestId("account-key-location").fill("us-central1");
  await key.fill("vertex-e2e-key");
  await save.click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });

  // Only the project and location change; the key field stays empty: the key is kept.
  await openKeyStep(e.page, "vertex");
  await expect(dialog).toContainText("A key is set", { timeout: UI_MS });
  await expect(key).toHaveValue("");
  await expect(dialog.getByTestId("account-key-project")).toHaveValue("first-project");
  await dialog.getByTestId("account-key-project").fill("second-project");
  await dialog.getByTestId("account-key-location").fill("global");
  await screenshot(e.page, t, "vertex-kept");
  await save.click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  expect(await storedSignIn(e.page)).toEqual({ method: "vertex", project: "second-project", location: "global", keySet: true });

  // Another method's key is never carried over: the Gemini sign-in asks for its own.
  await openKeyStep(e.page, "api-key");
  await expect(dialog).not.toContainText("A key is set");
  await expect(save).toBeDisabled();
  await key.fill("AIza-e2e-kept");
  await save.click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  // Opened again: it says a key is set, and Back leaves it as it is.
  await openKeyStep(e.page, "api-key");
  await expect(dialog).toContainText("A key is set", { timeout: UI_MS });
  await screenshot(e.page, t, "gemini-kept");
  await dialog.getByTestId("account-add-back").click();
  expect(await storedSignIn(e.page)).toEqual({ method: "gemini-api-key", project: null, location: null, keySet: true });
  evidence(t, { vertexKeyKept: true, geminiKeyKept: true });
});
