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
// - a sign-in is accepted on another agent's account.
import { expect, test } from "@playwright/test";
import { rawRpc } from "./helpers/observe";
import { openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { disposeP13, e2eLaunchEnv, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";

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

const setup = async (): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv());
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
