// Settings › Agent account: how a machine's agents sign in to Claude.
//
// - An API key: typed once, sealed on the machine (the database holds `v1.` ciphertext, never the
//   key), never answered back over RPC; Test asks the Anthropic Models API (here a loopback stand-in
//   through `AFTERMATH_TEST_ANTHROPIC_URL`) and a refused key turns the status to "Agent sign-in
//   needed" with the fix; Replace and Remove work.
// - "Sign in with your Claude account": a terminal running the official CLI's own `auth login`
//   (here the stand-in `fake-claude-auth.sh` via `AFTERMATH_TEST_ACCOUNT_CLI`) for the machine's
//   default account; Aftermath shows the terminal and the CLI's `auth status` (signed in / not), and
//   has no login form of its own.
//
// How this can fail (written before the test):
// - the key is stored or answered in plain text, or the form keeps it after Save;
// - Test says "works" for a key the API refused, or the status ignores a failed Test;
// - the sign-in opens a form of Aftermath's own, or a terminal that is not the CLI's `auth login`;
// - the status does not follow the CLI's own `auth status` exit code.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { connected, launchP9, openSettings, rpcValue, type ScratchHome, seedHome } from "./helpers/phase9";
import { termLines } from "./helpers/terminal";

const UI_MS = 20_000;
const GOOD_KEY = "e2e-good-key-0123456789";
const BAD_KEY = "e2e-refused-key-9876543210";

let apps: Launched[] = [];
let homes: ScratchHome[] = [];
let servers: Server[] = [];

test.afterEach(async () => {
  for (const a of apps) await a.app.close().catch(() => undefined);
  for (const h of homes) h.cleanup();
  for (const s of servers) s.close();
  apps = [];
  homes = [];
  servers = [];
});

/** The Models API stand-in: 200 for the good key, 401 for any other; records the keys it saw. */
const startAnthropic = async (): Promise<{ url: string; seen: string[] }> => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const key = String(req.headers["x-api-key"] ?? "");
    seen.push(`${req.method} ${req.url} ${key === GOOD_KEY ? "good" : "other"}`);
    res.writeHead(req.url?.startsWith("/v1/models") === true && key === GOOD_KEY ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
};

const launch = async (env: Record<string, string> = {}): Promise<{ h: ScratchHome; page: Page; dataDir: string }> => {
  const h = seedHome();
  homes.push(h);
  const launched = await launchP9(h, env);
  apps.push(launched);
  await connected(launched.page);
  return { h, page: launched.page, dataDir: launched.dataDir };
};

test("agent-account-api-key-sealed-test-replace-remove", async () => {
  test.setTimeout(180_000);
  const anthropic = await startAnthropic();
  const { page, dataDir } = await launch({ AFTERMATH_TEST_ANTHROPIC_URL: anthropic.url });
  const settings = await openSettings(page, "agent");
  const section = settings.getByTestId("settings-agent-account");
  await expect(section).toBeVisible({ timeout: UI_MS });
  const key = section.getByTestId("agent-account-key");
  await expect(key).toContainText("never sent to Aftermath's servers");
  // Which chats it covers: the default agent account; other accounts and a project's own key win.
  await expect(key).toContainText("Used by chats on the default agent account");
  await expect(key).toContainText("a project's own API key (its Environment) wins");

  // A refused key: saved (sealed), Test says so, and the status asks for a fix.
  await key.getByTestId("agent-key-provider-anthropic").click();
  await key.getByTestId("agent-key-field-apiKey").fill(BAD_KEY);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toContainText("Anthropic API key saved", { timeout: UI_MS });
  await expect(key.getByTestId("agent-key-form")).toHaveCount(0);
  await key.getByTestId("agent-key-test-button").click();
  await expect(key.getByTestId("agent-key-test")).toHaveText("Anthropic refused the key (401)", { timeout: UI_MS });
  await expect(section.getByTestId("agent-account-status")).toHaveAttribute("data-state", "needed");
  await expect(section.getByTestId("agent-account-status")).toContainText("Agent sign-in needed");
  await expect(section.getByTestId("agent-account-status")).toContainText("Settings › Agent account");
  // What the Machines list shows for this machine (`GetHostHealth`, which clients ask each host for):
  // the method and "Agent sign-in needed" with the fix, never the key.
  const neededHealth = await rpcValue<{ agentAuth?: Record<string, unknown> }>(page, "GetHostHealth", {});
  expect(neededHealth.agentAuth).toMatchObject({ method: "api-key", provider: "anthropic", state: "needed", fix: expect.stringContaining("Settings › Agent account") });
  expect(JSON.stringify(neededHealth)).not.toContain(BAD_KEY);

  // Replace with a working key: Test passes, the status says which method the agents use.
  await key.getByTestId("agent-key-replace").click();
  await key.getByTestId("agent-key-field-apiKey").fill(GOOD_KEY);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toBeVisible({ timeout: UI_MS });
  await key.getByTestId("agent-key-test-button").click();
  await expect(key.getByTestId("agent-key-test")).toHaveText("The key works", { timeout: UI_MS });
  await expect(section.getByTestId("agent-account-status")).toHaveAttribute("data-state", "ready");
  await expect(section.getByTestId("agent-account-status")).toContainText("Agents use: API key (Anthropic API key)");
  expect((await rpcValue<{ agentAuth?: Record<string, unknown> }>(page, "GetHostHealth", {})).agentAuth).toEqual({
    method: "api-key",
    provider: "anthropic",
    state: "ready",
    fix: null,
  });
  expect(anthropic.seen).toEqual(["GET /v1/models?limit=1 other", "GET /v1/models?limit=1 good"]);

  // Never answered back, never stored in plain text.
  const state = await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", {});
  expect(state).toMatchObject({ method: "api-key", provider: "anthropic", details: {} });
  expect(JSON.stringify(state)).not.toContain(GOOD_KEY);
  const dbFiles = ["aftermath.db", "aftermath.db-wal"].map((f) => join(dataDir, f));
  for (const file of dbFiles) {
    let bytes = "";
    try {
      bytes = readFileSync(file).toString("latin1");
    } catch {
      continue;
    }
    expect(bytes).not.toContain(GOOD_KEY);
    expect(bytes).not.toContain(BAD_KEY);
  }
  // The page holds no copy either (the form forgot it on Save).
  expect(await page.content()).not.toContain(GOOD_KEY);

  // Remove: the key is gone and the form is back.
  await key.getByTestId("agent-key-remove").click();
  await expect(key.getByTestId("agent-key-form")).toBeVisible({ timeout: UI_MS });
  expect(await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", {})).toMatchObject({ method: null, provider: null });
});

test("agent-account-claude-sign-in-runs-the-cli-own-login", async () => {
  test.setTimeout(180_000);
  const { h, page } = await launch();
  const settings = await openSettings(page, "agent");
  const sub = settings.getByTestId("agent-account-subscription");
  // An own machine always offers it, with the copy that it is the user's own account under Anthropic's terms.
  await expect(sub).toHaveAttribute("data-allowed", "true", { timeout: UI_MS });
  await expect(sub).toContainText("Your own Claude subscription");
  await expect(sub).toContainText("Anthropic's terms");
  // No login form of Aftermath's own: no field to type a password or a code into.
  await expect(sub.locator("input, textarea")).toHaveCount(0);

  await sub.getByTestId("agent-subscription-sign-in").click();
  const terminal = sub.getByTestId("agent-sign-in-terminal");
  await expect(terminal).toBeVisible({ timeout: UI_MS });
  // The CLI's own `auth login` for the machine's default account (no account config dir).
  await expect.poll(async () => (await termLines(terminal)).includes("ENVKEYS-END"), { timeout: UI_MS }).toBe(true);
  const lines = await termLines(terminal);
  expect(lines.join("")).toMatch(/CONFIG=\s?ARGS=auth login/);
  const keys = lines.filter((l) => l.startsWith("ENVKEY ")).map((l) => l.slice("ENVKEY ".length).trim());
  expect(keys.filter((k) => k.startsWith("AFTERMATH_"))).toEqual([]);
  // The CLI exits 1 (not signed in): the section asks its `auth status` and says so.
  await expect(terminal).toHaveAttribute("data-ended", "true", { timeout: UI_MS });
  await expect(sub.getByTestId("agent-subscription-status")).toHaveAttribute("data-status", "needs-login", { timeout: UI_MS });
  await expect(sub.getByTestId("agent-subscription-status")).toHaveText("Not signed in");
  await sub.getByTestId("agent-sign-in-terminal-close").click();
  await expect(terminal).toHaveCount(0);

  // Signed in (the stand-in's `auth status` now exits 0): Check sign-in shows it; Use makes it the method.
  writeFileSync(join(h.claudeDir, ".fake-status"), "0\n");
  await sub.getByTestId("agent-subscription-check").click();
  await expect(sub.getByTestId("agent-subscription-status")).toHaveText("Signed in", { timeout: UI_MS });
  await sub.getByTestId("agent-subscription-use").click();
  await expect(sub).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  const status = settings.getByTestId("agent-account-status");
  await expect(status).toHaveAttribute("data-state", "ready");
  await expect(status).toContainText("Agents use: Claude account");
  expect(await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", {})).toMatchObject({
    method: "subscription",
    managed: false,
    subscriptionAllowed: true,
    subscriptionStatus: "ok",
  });
  // The Machines list's view of this machine: the Claude account, ready.
  expect((await rpcValue<{ agentAuth?: Record<string, unknown> }>(page, "GetHostHealth", {})).agentAuth).toEqual({
    method: "subscription",
    provider: null,
    state: "ready",
    fix: null,
  });
});
