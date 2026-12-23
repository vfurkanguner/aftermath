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
import { expect, test } from "@playwright/test";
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

  // Sent: the chat runs on Antigravity, on its seeded account, and its pill is fixed on it.
  await draft.getByTestId("composer-input").fill("echo picked antigravity");
  await draft.getByTestId("composer-send").click();
  const panel = e.page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText("You said: echo picked antigravity", { timeout: TURN_MS });
  const pill = panel.getByTestId("composer-controls").getByTestId("agent-picker");
  await expect(pill).toHaveAttribute("data-fixed", "true");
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
  await expect(settings.getByTestId(`account-kind-${ACCOUNT}`)).toHaveText("Antigravity");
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

test("antigravity-account-signs-in-three-ways", async () => {
  test.setTimeout(TURN_MS * 2);
  const e = await setup();
  await setWindowSize(e, WINDOW_WIDE);

  const settings = await openSettings(e.page, "accounts");
  const card = settings.getByTestId(`account-row-${ACCOUNT}`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId(`account-kind-${ACCOUNT}`)).toHaveText("Antigravity");
  await expect(card).toHaveAttribute("data-default", "true");
  // Signed out (no agy in E2E): Google's installer and the remote sign-in are offered.
  await expect(card.getByTestId(`account-install-${ACCOUNT}`)).toHaveText("Install Antigravity CLI");
  await expect(card.getByTestId(`account-login-code-${ACCOUNT}`)).toHaveText("Sign in with a code");

  // Google account (agy's own login) to start with.
  const signIn = card.getByTestId(`account-agy-signin-${ACCOUNT}`);
  await expect(signIn).toHaveAttribute("data-method", "google", { timeout: UI_MS });
  await expect(signIn).toContainText("never reads agy's credentials");
  // agy's own rules apply before Aftermath's approvals: cards and reviews need the sandbox.
  await expect(signIn.getByTestId(`account-agy-rules-${ACCOUNT}`)).toHaveText(
    "Antigravity applies its own permission rules and MCP servers (~/.gemini/config) before Aftermath's approvals, so it runs cards and reviews only with the sandbox on.",
  );
  // Only an Antigravity account says so: Claude's and Codex's go through the gate whole.
  await expect(settings.locator('[data-testid^="account-agy-rules-"]')).toHaveCount(1);

  // A Gemini API key: write-only.
  await signIn.getByTestId(`account-agy-method-${ACCOUNT}-gemini-api-key`).click();
  const key = signIn.getByTestId(`account-agy-key-${ACCOUNT}`);
  await expect(key).toHaveAttribute("type", "password");
  await expect(signIn.getByTestId(`account-agy-save-${ACCOUNT}`)).toBeDisabled();
  await key.fill("AIza-e2e-test-key");
  await signIn.getByTestId(`account-agy-save-${ACCOUNT}`).click();
  await expect(signIn).toHaveAttribute("data-method", "gemini-api-key", { timeout: UI_MS });
  await expect(signIn.getByTestId(`account-agy-key-set-${ACCOUNT}`)).toBeVisible();
  await expect(key).toHaveValue("");
  const keyed = await rawRpc(e.page, "GetAntigravitySignIn", { accountId: ACCOUNT });
  expect(keyed.ok ? keyed.value : null).toEqual({ method: "gemini-api-key", project: null, location: null, keySet: true });
  expect(JSON.stringify(keyed)).not.toContain("AIza");
  await screenshot(e.page, "antigravity-account-signs-in-three-ways", "gemini-key");

  // Vertex AI: project and location, Application Default Credentials (no key).
  await signIn.getByTestId(`account-agy-method-${ACCOUNT}-vertex`).click();
  await signIn.getByTestId(`account-agy-project-${ACCOUNT}`).fill("my-project");
  await signIn.getByTestId(`account-agy-location-${ACCOUNT}`).fill("us-central1");
  await signIn.getByTestId(`account-agy-save-${ACCOUNT}`).click();
  await expect(signIn).toHaveAttribute("data-method", "vertex", { timeout: UI_MS });
  const vertex = await rawRpc(e.page, "GetAntigravitySignIn", { accountId: ACCOUNT });
  expect(vertex.ok ? vertex.value : null).toEqual({ method: "vertex", project: "my-project", location: "us-central1", keySet: false });
  await screenshot(e.page, "antigravity-account-signs-in-three-ways", "vertex");

  // Back to the Google account: what was stored goes.
  await signIn.getByTestId(`account-agy-method-${ACCOUNT}-google`).click();
  await expect(signIn).toHaveAttribute("data-method", "google", { timeout: UI_MS });
  const google = await rawRpc(e.page, "GetAntigravitySignIn", { accountId: ACCOUNT });
  expect(google.ok ? google.value : null).toEqual({ method: "google", project: null, location: null, keySet: false });

  // Only an Antigravity account takes one; a Claude account has no such section.
  const onClaude = await rawRpc(e.page, "SetAntigravitySignIn", { accountId: "claude-default", method: "gemini-api-key", apiKey: "k" });
  expect(onClaude.ok).toBe(false);
  await expect(settings.getByTestId("account-agy-signin-claude-default")).toHaveCount(0);

  // Add account: Antigravity is live, with its three sign-in methods.
  await settings.getByTestId("account-add").click();
  await expect(settings.getByTestId("account-provider-antigravity")).toBeEnabled({ timeout: UI_MS });
  await settings.getByTestId("account-provider-antigravity").click();
  await settings.getByTestId("account-add-next").click();
  await expect(settings.getByTestId("account-method-subscription")).toContainText("Google account");
  await expect(settings.getByTestId("account-method-api-key")).toContainText("Gemini API key");
  await expect(settings.getByTestId("account-method-vertex")).toContainText("Vertex AI");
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
  const card = settings.getByTestId(`account-row-${ACCOUNT}`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  const signIn = card.getByTestId(`account-agy-signin-${ACCOUNT}`);
  await expect(signIn).toHaveAttribute("data-method", "google", { timeout: UI_MS });
  const key = signIn.getByTestId(`account-agy-key-${ACCOUNT}`);
  const save = signIn.getByTestId(`account-agy-save-${ACCOUNT}`);
  const keySet = signIn.getByTestId(`account-agy-key-set-${ACCOUNT}`);
  const project = signIn.getByTestId(`account-agy-project-${ACCOUNT}`);
  const location = signIn.getByTestId(`account-agy-location-${ACCOUNT}`);
  const stored = async () => {
    const r = await rawRpc(e.page, "GetAntigravitySignIn", { accountId: ACCOUNT });
    return r.ok ? r.value : null;
  };

  // Vertex AI with a key.
  await signIn.getByTestId(`account-agy-method-${ACCOUNT}-vertex`).click();
  await project.fill("first-project");
  await location.fill("us-central1");
  await key.fill("vertex-e2e-key");
  await save.click();
  await expect(signIn).toHaveAttribute("data-method", "vertex", { timeout: UI_MS });
  await expect(keySet).toHaveText("A key is set.", { timeout: UI_MS });
  await expect(key).toHaveValue("");

  // Only the project and location change; the key field stays empty: the key is kept.
  await project.fill("second-project");
  await location.fill("global");
  await save.click();
  await expect
    .poll(stored, { timeout: UI_MS, intervals: [250] })
    .toEqual({ method: "vertex", project: "second-project", location: "global", keySet: true });
  await expect(keySet).toHaveText("A key is set.");
  await expect(settings.getByTestId(`account-error-${ACCOUNT}`)).toHaveCount(0);
  await screenshot(e.page, t, "vertex-kept");

  // A Gemini key: a re-save with the field empty succeeds and keeps it (no error shown).
  await signIn.getByTestId(`account-agy-method-${ACCOUNT}-gemini-api-key`).click();
  // Another method's key is never carried over: the Gemini sign-in asks for its own.
  await expect(keySet).toHaveCount(0);
  await expect(save).toBeDisabled();
  await key.fill("AIza-e2e-kept");
  await save.click();
  await expect(signIn).toHaveAttribute("data-method", "gemini-api-key", { timeout: UI_MS });
  await expect(keySet).toBeVisible({ timeout: UI_MS });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeEnabled({ timeout: UI_MS });
  await expect(settings.getByTestId(`account-error-${ACCOUNT}`)).toHaveCount(0);
  await expect(keySet).toBeVisible();
  expect(await stored()).toEqual({ method: "gemini-api-key", project: null, location: null, keySet: true });
  await screenshot(e.page, t, "gemini-kept");
  evidence(t, { vertexKeyKept: true, geminiResave: "ok" });
});
