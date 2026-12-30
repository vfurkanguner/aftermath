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
// - the status does not follow the CLI's own `auth status` exit code;
// - Bedrock or Vertex credentials are reported as working without AWS or Google being asked, a
//   refused one turns "ready", or a secret (the AWS secret, the private key) is sent to the provider;
// - on a managed host with Claude sign-in off, a default-account Claude turn with no API key runs
//   (on the CLI's own login, the owner's subscription) instead of being held with the fix.
import { createVerify, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import {
  accounts,
  addProjectRpc,
  connected,
  createThread,
  DEFAULT_ACCOUNT_ID,
  launchP9,
  openSettings,
  rpcValue,
  type ScratchHome,
  seedHome,
  sendRpc,
  storedEvents,
  waitTurnEnd,
} from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { showSidebarTab } from "./helpers/sidebar-tab";
import { termLines } from "./helpers/terminal";

const UI_MS = 20_000;
const GOOD_KEY = "e2e-good-key-0123456789";
const BAD_KEY = "e2e-refused-key-9876543210";

let apps: Launched[] = [];
let homes: ScratchHome[] = [];
let servers: Server[] = [];
let repos: string[] = [];

test.afterEach(async () => {
  for (const a of apps) await a.app.close().catch(() => undefined);
  for (const h of homes) h.cleanup();
  for (const s of servers) s.close();
  for (const r of repos) rmSync(join(r, ".."), { recursive: true, force: true });
  repos = [];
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

/**
 * Settings › Agent account is a host's own page (this Mac's agents are rows of Accounts): the window
 * says it is a host's, as the preload does there, and Settings then lists the page.
 */
const openHostAgentPage = async (page: Page): Promise<Locator> => {
  await page.evaluate(() => Object.assign(window, { aftermathRemote: { hostId: "e2e", hostName: "e2e" } }));
  return openSettings(page, "agent");
};

test("agent-account-api-key-sealed-test-replace-remove", async () => {
  test.setTimeout(180_000);
  const anthropic = await startAnthropic();
  const { page, dataDir } = await launch({ AFTERMATH_TEST_ANTHROPIC_URL: anthropic.url });
  const settings = await openHostAgentPage(page);
  const section = settings.getByTestId("settings-agent-account");
  await expect(section).toBeVisible({ timeout: UI_MS });
  const key = section.getByTestId("agent-account-key");
  await expect(key).toContainText("never sent to Aftermath's servers");
  // Which chats it covers: the default agent account; other accounts and a project's own key win.
  await expect(key).toContainText("Used by threads on the default agent account");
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

// Made up per run, in no real AWS key format (the stand-in only compares them): nothing in the
// source looks like a credential.
const GOOD_AKID = `E2EGOOD${randomBytes(6).toString("hex").toUpperCase()}`;
const BAD_AKID = `E2EBAD${randomBytes(6).toString("hex").toUpperCase()}`;
const AWS_SECRET = `e2e-secret-${randomBytes(12).toString("hex")}`;

/**
 * The AWS STS and Google token stand-ins (the same loopback server, `AFTERMATH_TEST_ANTHROPIC_URL`):
 * STS answers 200 to a SigV4-signed GetCallerIdentity from the good access key, 403 otherwise; the
 * token endpoint answers 200 to a JWT-bearer assertion that the service account's key really
 * signed, 400 otherwise. Records what it saw, and whether a secret ever reached it.
 */
const startProviders = async (publicKey: KeyObject): Promise<{ url: string; seen: string[]; leaked: string[] }> => {
  const seen: string[] = [];
  const leaked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      const raw = `${JSON.stringify(req.headers)}\n${body}`;
      if (raw.includes(AWS_SECRET)) leaked.push("aws secret");
      if (raw.includes("PRIVATE KEY")) leaked.push("private key");
      if (req.method === "POST" && req.url === "/aws-sts/eu-west-1/") {
        const auth = String(req.headers.authorization ?? "");
        const signed =
          /^AWS4-HMAC-SHA256 Credential=\w+\/\d{8}\/eu-west-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/.test(auth) &&
          body === "Action=GetCallerIdentity&Version=2011-06-15";
        const good = signed && auth.includes(`Credential=${GOOD_AKID}/`);
        seen.push(`sts ${good ? "good" : signed ? "refused" : "unsigned"}`);
        res.writeHead(good ? 200 : 403, { "content-type": "text/xml" });
        res.end("<GetCallerIdentityResponse/>");
        return;
      }
      if (req.method === "POST" && req.url === "/google-token") {
        const form = new URLSearchParams(body);
        const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
        const verified =
          form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
          createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature ?? "", "base64url"));
        seen.push(`google ${verified ? "good" : "refused"}`);
        res.writeHead(verified ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(verified ? { access_token: "t", expires_in: 300 } : { error: "invalid_grant" }));
        return;
      }
      seen.push(`other ${req.method} ${req.url}`);
      res.writeHead(404);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, leaked };
};

test("agent-account-bedrock-and-vertex-test-asks-the-provider", async () => {
  test.setTimeout(180_000);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const providers = await startProviders(publicKey);
  const { page } = await launch({ AFTERMATH_TEST_ANTHROPIC_URL: providers.url });
  const settings = await openHostAgentPage(page);
  const section = settings.getByTestId("settings-agent-account");
  await expect(section).toBeVisible({ timeout: UI_MS });
  const key = section.getByTestId("agent-account-key");
  const status = section.getByTestId("agent-account-status");

  // Bedrock keys AWS refuses: Test says so (it no longer reports untested keys as working).
  await key.getByTestId("agent-key-provider-bedrock").click();
  await key.getByTestId("agent-key-field-region").fill("eu-west-1");
  await key.getByTestId("agent-key-field-accessKeyId").fill(BAD_AKID);
  await key.getByTestId("agent-key-field-secretAccessKey").fill(AWS_SECRET);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toContainText("saved", { timeout: UI_MS });
  await key.getByTestId("agent-key-test-button").click();
  await expect(key.getByTestId("agent-key-test")).toHaveText("AWS refused the keys (403)", { timeout: UI_MS });
  await expect(key.getByTestId("agent-key-test")).toHaveAttribute("data-ok", "false");
  await expect(status).toHaveAttribute("data-state", "needed");
  await expect(status).toContainText("Agent sign-in needed");

  // Keys AWS accepts: Test passes, and says model access is still the first turn's to prove.
  await key.getByTestId("agent-key-replace").click();
  await key.getByTestId("agent-key-provider-bedrock").click();
  await key.getByTestId("agent-key-field-region").fill("eu-west-1");
  await key.getByTestId("agent-key-field-accessKeyId").fill(GOOD_AKID);
  await key.getByTestId("agent-key-field-secretAccessKey").fill(AWS_SECRET);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toBeVisible({ timeout: UI_MS });
  await key.getByTestId("agent-key-test-button").click();
  await expect(key.getByTestId("agent-key-test")).toHaveText(
    "AWS accepted the keys. Bedrock model access is checked on the first agent turn.",
    { timeout: UI_MS },
  );
  await expect(status).toHaveAttribute("data-state", "ready");
  expect((await rpcValue<{ agentAuth?: Record<string, unknown> }>(page, "GetHostHealth", {})).agentAuth).toEqual({
    method: "api-key",
    provider: "bedrock",
    state: "ready",
    fix: null,
  });

  // A Vertex service account: its own key signs the assertion, which Google's endpoint accepts.
  // The file's `token_uri` points elsewhere: the Test never follows it.
  const serviceAccount = JSON.stringify({
    type: "service_account",
    client_email: "agent@e2e-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    token_uri: "https://token-uri-from-the-file.invalid/token",
  });
  await key.getByTestId("agent-key-replace").click();
  await key.getByTestId("agent-key-provider-vertex").click();
  await key.getByTestId("agent-key-field-projectId").fill("e2e-project");
  await key.getByTestId("agent-key-field-region").fill("us-east5");
  await key.getByTestId("agent-key-field-serviceAccountJson").fill(serviceAccount);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toBeVisible({ timeout: UI_MS });
  await key.getByTestId("agent-key-test-button").click();
  await expect(key.getByTestId("agent-key-test")).toHaveText(
    "Google accepted the service account. Vertex AI access is checked on the first agent turn.",
    { timeout: UI_MS },
  );
  await expect(status).toHaveAttribute("data-state", "ready");

  // Each Test asked its provider once; no secret (the AWS secret, the private key) was ever sent.
  expect(providers.seen).toEqual(["sts refused", "sts good", "google good"]);
  expect(providers.leaked).toEqual([]);
  expect(await page.content()).not.toContain(AWS_SECRET);
});

const HELD_TEXT = "Claude sign-in is not offered on this managed host: add an API key in Settings › Agent account";

test("agent-account-managed-host-sign-in-off-holds-turns-until-an-api-key", async () => {
  test.setTimeout(180_000);
  const anthropic = await startAnthropic();
  // A managed cloud host whose control plane has Claude sign-in off (the default there).
  const { page, dataDir } = await launch({ AFTERMATH_TEST_ANTHROPIC_URL: anthropic.url, AFTERMATH_TEST_MANAGED_HOST: "1" });
  const repo = makeGitRepo();
  repos.push(repo);
  const projectId = await addProjectRpc(page, repo);

  // No API key: a Claude chat on the host's default account is held with the fix, never run on
  // the CLI's own login (the owner's subscription).
  const thread = await createThread(page, projectId, "Managed host chat", { accountId: DEFAULT_ACCOUNT_ID });
  const held = await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, "done"));
  expect(held.type).toBe("turn-failed");
  expect(held.body.message).toBe(HELD_TEXT);
  expect(storedEvents(dataDir, thread.id).some((e) => e.type === "turn-completed")).toBe(false);
  await showSidebarTab(page, "recents", UI_MS);
  await page.locator(`[data-testid="sidebar-recent"] [data-testid="thread-row"][data-thread-id="${thread.id}"]`).first().click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`);
  await expect(panel.getByTestId("turn-error").last()).toContainText(HELD_TEXT, { timeout: UI_MS });

  // Settings says the same: sign-in is not offered here, agents need an API key.
  const settings = await openHostAgentPage(page);
  const section = settings.getByTestId("settings-agent-account");
  await expect(section).toBeVisible({ timeout: UI_MS });
  const sub = section.getByTestId("agent-account-subscription");
  await expect(sub).toHaveAttribute("data-allowed", "false");
  await expect(sub.getByTestId("agent-subscription-off")).toBeVisible();
  await expect(sub.getByTestId("agent-subscription-sign-in")).toHaveCount(0);
  const status = section.getByTestId("agent-account-status");
  await expect(status).toHaveAttribute("data-state", "needed");
  await expect(status).toContainText("add an API key in Settings › Agent account");
  expect(await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", {})).toMatchObject({ managed: true, subscriptionAllowed: false });

  // With the host's API key the same chat runs.
  const key = section.getByTestId("agent-account-key");
  await key.getByTestId("agent-key-provider-anthropic").click();
  await key.getByTestId("agent-key-field-apiKey").fill(GOOD_KEY);
  await key.getByTestId("agent-key-save").click();
  await expect(key.getByTestId("agent-key-stored")).toContainText("Anthropic API key saved", { timeout: UI_MS });
  await expect(status).toHaveAttribute("data-state", "ready", { timeout: UI_MS });
  const ran = await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, "done"));
  expect(ran.type).toBe("turn-completed");

  // Removed again: held again.
  await key.getByTestId("agent-key-remove").click();
  await expect(key.getByTestId("agent-key-form")).toBeVisible({ timeout: UI_MS });
  const heldAgain = await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, "done"));
  expect(heldAgain.type).toBe("turn-failed");
  expect(heldAgain.body.message).toBe(HELD_TEXT);
});

test("agent-account-claude-sign-in-runs-the-cli-own-login", async () => {
  test.setTimeout(180_000);
  const { h, page } = await launch();
  const settings = await openHostAgentPage(page);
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

test("agent-account-key-per-account-in-the-sign-in-dialog", async () => {
  test.setTimeout(180_000);
  const anthropic = await startAnthropic();
  const { page, dataDir } = await launch({ AFTERMATH_TEST_ANTHROPIC_URL: anthropic.url });
  const settings = await openSettings(page, "accounts");
  // This Mac has no Agent account page of its own.
  await expect(settings.locator('[data-testid="settings-tab"][data-tab="agent"]')).toHaveCount(0);

  // Add account → Claude → API key: nothing is made until the key is saved.
  await settings.getByTestId("account-add").click();
  const dialog = page.getByTestId("account-sign-in-dialog");
  await dialog.getByTestId("account-add-next").click();
  await dialog.getByTestId("account-method-api-key").click();
  await dialog.getByTestId("account-add-start").click();
  await expect(dialog).toHaveAttribute("data-step", "key");
  const claude2 = async () => (await accounts(page)).filter((a) => a.name === "Claude 2");
  expect(await claude2()).toHaveLength(0);
  // A refused key says so in place, and the dialog stays for another one.
  await dialog.getByTestId("agent-key-field-apiKey").fill(BAD_KEY);
  await dialog.getByTestId("agent-key-save").click();
  await expect(dialog.getByTestId("agent-key-test")).toHaveText("Anthropic refused the key (401)", { timeout: UI_MS });
  await dialog.getByTestId("agent-key-replace").click();
  await dialog.getByTestId("agent-key-field-apiKey").fill(GOOD_KEY);
  await dialog.getByTestId("agent-key-save").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });

  // One account, signed in by its key; the default one was never touched.
  const added = await claude2();
  expect(added).toHaveLength(1);
  const id = added[0]!.id;
  await expect(settings.getByTestId(`account-status-${id}`)).toHaveText("API key", { timeout: UI_MS });
  await expect(settings.getByTestId(`account-default-${id}`)).toHaveText("Use");
  expect(await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", {})).toMatchObject({ provider: null });
  const own = await rpcValue<Record<string, unknown>>(page, "GetAgentCredential", { accountId: id });
  expect(own).toMatchObject({ method: "api-key", provider: "anthropic" });
  expect(JSON.stringify(own)).not.toContain(GOOD_KEY);

  // Check sign-in asks the provider about that key.
  const seen = anthropic.seen.length;
  await settings.getByTestId(`account-more-${id}`).click();
  await page.getByTestId(`account-check-${id}`).click();
  await expect(settings.getByTestId(`account-row-${id}`)).toContainText("The key works", { timeout: UI_MS });
  expect(anthropic.seen.slice(seen)).toEqual(["GET /v1/models?limit=1 good"]);

  // Removed from its menu: the account needs a sign-in again. The key was never on disk in plain text.
  await settings.getByTestId(`account-more-${id}`).click();
  await page.getByTestId(`account-key-${id}`).click();
  await dialog.getByTestId("agent-key-remove").click();
  await expect(dialog.getByTestId("agent-key-form")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(settings.getByTestId(`account-status-${id}`)).toHaveText("Not signed in", { timeout: UI_MS });
  for (const file of ["aftermath.db", "aftermath.db-wal"]) {
    const path = join(dataDir, file);
    if (existsSync(path)) expect(readFileSync(path).toString("latin1")).not.toContain(GOOD_KEY);
  }
});
