import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, sendAndWait, threadOf } from "./helpers/phase10";
import { p14 } from "./helpers/phase14";
import { addProjectRpc, closeSettings, openSettings, storedEvents } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

/*
 * MCP servers, per project (Settings › MCP servers; decisions 2026-12-06 §MCP Apps), on the real
 * built app with the scripted agent (`e2e/fixtures/agent/phase-15-mcp-servers`) playing the CLI's
 * part: its `mcpProbe` step starts the turn's managed server the way the CLI starts a stdio server.
 * The server (`e2e/fixtures/mcp/env-check-server.mjs`) answers its one tool with success only when
 * its env var holds the secret (it is given only the secret's SHA-256 in its args).
 *  - mcp-servers-configured-listed: the servers of the user's `~/.claude.json` (the project's entry
 *    and the global list) and of the repo's `.mcp.json` are listed read-only with source and
 *    transport.
 *  - mcp-servers-secret-env-runs-in-chat: a server added in Settings with a secret env var shows the
 *    key, never the value (not on the page, not in the database file, not in the Keychain file in
 *    the clear); its tool runs in an owner chat with the value; its status then shows; after a
 *    restart the value comes back from the Keychain; switched off, the turn no longer gets it.
 *  - mcp-servers-secret-form-keeps-stored-value (follow-ups H): unticking and re-ticking Secret
 *    keeps the stored value, a renamed key loses the keep hint, a new secret without a value is
 *    refused; the turn still gets the real secret after the save.
 *  - mcp-servers-share-with-repo: "Share with repo" shows the whole new `.mcp.json` with a
 *    `${NAME}` placeholder for the secret and writes exactly that on confirm.
 */

const { screenshot, record, writeReport } = p14;
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/phase-15-mcp-servers");
const ENV_SERVER = resolve(here, "fixtures/mcp/env-check-server.mjs");

const CONNECT_MS = 20_000;
const UI_MS = 15_000;

const SECRET = "tracker-secret-7f3a9c";
const SECRET_SHA = createHash("sha256").update(SECRET).digest("hex");
const TOOL = "check_token";
const ENV_KEY = "TRACKER_TOKEN";

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];

test.afterAll(() => writeReport());

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== info.expectedStatus) await screenshot(last.page, `${info.title}-failed`).catch(() => undefined);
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

const launch = async (dataDir: string, home: string) => {
  const launched = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES }, { dataDir, home });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  return launched;
};

const setup = async (before?: (repo: string, home: string) => void) => {
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  before?.(repo, home);
  const launched = await launch(dataDir, home);
  const projectId = await addProjectRpc(launched.page, repo);
  return { launched, page: launched.page, repo, home, dataDir, projectId };
};

const openMcp = (page: Page) => openSettings(page, "mcp");

/** Adds the env-check server through the form (its env var a secret, the default). */
const addTracker = async (panel: Locator) => {
  await panel.getByTestId("mcp-add").click();
  // The add/edit form is a sheet over Settings (a dialog of its own, outside the panel).
  const form = panel.page().getByTestId("mcp-form");
  await form.getByTestId("mcp-form-name").fill("tracker");
  await form.getByTestId("mcp-form-command").fill(process.execPath);
  await form.getByTestId("mcp-form-args").fill([ENV_SERVER, TOOL, ENV_KEY, SECRET_SHA].join("\n"));
  await form.getByTestId("mcp-add-env").click();
  const pair = form.getByTestId("mcp-form-env").first();
  await pair.getByTestId("mcp-pair-key").fill(ENV_KEY);
  await expect(pair.getByTestId("mcp-pair-secret")).toBeChecked();
  await pair.getByTestId("mcp-pair-value").fill(SECRET);
  await form.getByTestId("mcp-form-save").click();
  await expect(panel.page().getByTestId("mcp-form")).toHaveCount(0, { timeout: UI_MS });
  return panel.locator('[data-testid="mcp-managed-row"][data-name="tracker"]');
};

/** The output of the newest `tool-result` in the thread. */
const lastToolOutput = (dataDir: string, threadId: string): string => {
  const results = storedEvents(dataDir, threadId).filter((e) => e.type === "tool-result");
  return String(results.at(-1)?.body["output"] ?? "");
};

/** Every file under `dir` as bytes, joined (a secret must be in none of them in the clear). */
const allBytes = (dir: string): string => {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name)).toString("latin1"))
    .join("\n");
};

test("mcp-servers-configured-listed", async () => {
  const { page } = await setup((repo, home) => {
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://127.0.0.1:9/mcp" } } }));
    const projectEntry = { mcpServers: { mine: { command: "/bin/echo", args: ["mine"] } } };
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        projects: { [repo]: projectEntry, [realpathSync(repo)]: projectEntry },
        mcpServers: { glob: { type: "sse", url: "http://127.0.0.1:9/sse" } },
      }),
    );
  });
  const panel = await openMcp(page);
  const rows = panel.getByTestId("mcp-configured-row");
  await expect(rows).toHaveCount(3, { timeout: UI_MS });
  const row = (name: string) => panel.locator(`[data-testid="mcp-configured-row"][data-name="${name}"]`);
  await expect(row("mine").getByTestId("mcp-source")).toHaveText("Your Claude config (this project)");
  await expect(row("mine").getByTestId("mcp-transport")).toHaveText("stdio");
  await expect(row("docs").getByTestId("mcp-source")).toHaveText("Repo .mcp.json");
  await expect(row("docs").getByTestId("mcp-transport")).toHaveText("http");
  await expect(row("glob").getByTestId("mcp-source")).toHaveText("Your Claude config");
  await expect(row("glob").getByTestId("mcp-transport")).toHaveText("sse");
  // Read-only: no switch, edit or remove on a configured row.
  await expect(panel.getByTestId("mcp-configured").getByRole("button")).toHaveCount(0);
  await screenshot(page, "mcp-servers-configured");
});

test("mcp-servers-secret-env-runs-in-chat", async () => {
  test.setTimeout(240_000);
  const { launched, page, dataDir, home, projectId } = await setup();
  let panel = await openMcp(page);
  const row = await addTracker(panel);
  await expect(row.locator(`[data-testid="mcp-pair"][data-key="${ENV_KEY}"]`)).toHaveText(`env ${ENV_KEY} · secret (Keychain)`);
  // The value is nowhere on the page, not even in the edit form.
  expect(await page.content()).not.toContain(SECRET);
  await row.getByTestId("mcp-edit").click();
  const value = page.getByTestId("mcp-form").getByTestId("mcp-pair-value").first();
  await expect(value).toHaveValue("");
  await expect(value).toHaveAttribute("placeholder", /Keychain/);
  await page.getByTestId("mcp-form-cancel").click();
  await screenshot(page, "mcp-servers-managed");
  await closeSettings(page);
  // Not in the database file nor in the Keychain stand-in's files in the clear.
  expect(allBytes(dataDir)).not.toContain(SECRET);
  expect(existsSync(join(dataDir, "keychain", "mcp-secrets.bin"))).toBe(true);

  // Its tool runs in an owner chat, with the secret in its env.
  const thread = await threadOf(page, projectId, "Managed MCP", { permissionMode: "auto" });
  let chat = await openThreadPanel(page, thread);
  await sendAndWait(page, dataDir, chat, thread.id, "mprobe");
  expect(lastToolOutput(dataDir, thread.id)).toBe(`tools: ${TOOL}; ${TOOL}: ok`);
  panel = await openMcp(page);
  await expect(panel.locator('[data-testid="mcp-managed-row"][data-name="tracker"]').getByTestId("mcp-status")).toHaveText("connected", {
    timeout: UI_MS,
  });
  await closeSettings(page);

  // After a restart the value comes back from the Keychain.
  await launched.app.close();
  apps.splice(apps.indexOf(launched), 1);
  const again = await launch(dataDir, home);
  chat = await openThreadPanel(again.page, thread);
  await sendAndWait(again.page, dataDir, chat, thread.id, "mprobe");
  expect(lastToolOutput(dataDir, thread.id)).toBe(`tools: ${TOOL}; ${TOOL}: ok`);

  // Switched off, the turn no longer gets it.
  panel = await openMcp(again.page);
  const sw = panel.locator('[data-testid="mcp-managed-row"][data-name="tracker"]').getByTestId("mcp-enabled");
  await sw.click();
  await expect(sw).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await closeSettings(again.page);
  await sendAndWait(again.page, dataDir, chat, thread.id, "mprobe");
  expect(lastToolOutput(dataDir, thread.id)).toBe("no tracker server on this turn");
  expect(allBytes(dataDir)).not.toContain(SECRET);
});

test("mcp-servers-secret-form-keeps-stored-value", async () => {
  test.setTimeout(180_000);
  const { page, dataDir, projectId } = await setup();
  const panel = await openMcp(page);
  const row = await addTracker(panel);

  // Unticking then re-ticking Secret on the stored secret still keeps it ("leave empty to keep it").
  await row.getByTestId("mcp-edit").click();
  const form = page.getByTestId("mcp-form");
  const pair = form.getByTestId("mcp-form-env").first();
  const value = pair.getByTestId("mcp-pair-value");
  const secret = pair.getByTestId("mcp-pair-secret");
  await expect(value).toHaveAttribute("placeholder", /Keychain/);
  await secret.uncheck();
  await expect(secret).not.toBeChecked();
  await expect(value).toHaveAttribute("placeholder", "");
  await secret.check();
  await expect(value).toHaveValue("");
  await expect(value).toHaveAttribute("placeholder", /Keychain/);

  // A renamed key has nothing stored under it: no keep hint; renamed back, the hint returns.
  const key = pair.getByTestId("mcp-pair-key");
  await key.fill("RENAMED_TOKEN");
  await expect(value).toHaveAttribute("placeholder", "");
  await key.fill(ENV_KEY);
  await expect(value).toHaveAttribute("placeholder", /Keychain/);

  // A new secret with no value is refused, not stored as "".
  await form.getByTestId("mcp-add-env").click();
  const extra = form.getByTestId("mcp-form-env").nth(1);
  await extra.getByTestId("mcp-pair-key").fill("EXTRA_TOKEN");
  await expect(extra.getByTestId("mcp-pair-secret")).toBeChecked();
  await form.getByTestId("mcp-form-save").click();
  await expect(form.getByTestId("settings-error")).toHaveText("EXTRA_TOKEN needs a value.", { timeout: UI_MS });
  await expect(form).toBeVisible();
  await screenshot(page, "mcp-servers-empty-secret-refused");

  // Without the extra row, the re-ticked secret saves and keeps its stored value.
  await extra.getByTestId("mcp-pair-remove").click();
  await form.getByTestId("mcp-form-save").click();
  await expect(page.getByTestId("mcp-form")).toHaveCount(0, { timeout: UI_MS });
  await expect(row.locator(`[data-testid="mcp-pair"][data-key="${ENV_KEY}"]`)).toHaveText(`env ${ENV_KEY} · secret (Keychain)`);
  await expect(row.locator('[data-testid="mcp-pair"][data-key="EXTRA_TOKEN"]')).toHaveCount(0);
  await closeSettings(page);

  // The turn still gets the real secret (an empty value would fail the server's check).
  const thread = await threadOf(page, projectId, "Kept secret", { permissionMode: "auto" });
  const chat = await openThreadPanel(page, thread);
  await sendAndWait(page, dataDir, chat, thread.id, "mprobe");
  expect(lastToolOutput(dataDir, thread.id)).toBe(`tools: ${TOOL}; ${TOOL}: ok`);
  expect(allBytes(dataDir)).not.toContain(SECRET);
});

test("mcp-servers-share-with-repo", async () => {
  const { page, repo } = await setup();
  const panel = await openMcp(page);
  const row = await addTracker(panel);
  await row.getByTestId("mcp-share").click();
  const dialog = page.getByTestId("mcp-share-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  const shown = (await dialog.getByTestId("mcp-share-content").textContent()) ?? "";
  expect(shown).toContain(`"${ENV_KEY}": "\${${ENV_KEY}}"`);
  expect(shown).not.toContain(SECRET);
  await expect(dialog).toContainText(ENV_KEY);
  await screenshot(page, "mcp-servers-share");
  // Nothing is written before the click.
  expect(existsSync(join(repo, ".mcp.json"))).toBe(false);
  await dialog.getByTestId("mcp-share-confirm").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(() => (existsSync(join(repo, ".mcp.json")) ? readFileSync(join(repo, ".mcp.json"), "utf8") : ""), { timeout: UI_MS }).toBe(shown);
  const written = JSON.parse(shown) as { mcpServers: Record<string, { command: string; env: Record<string, string> }> };
  expect(written.mcpServers["tracker"]?.env).toEqual({ [ENV_KEY]: `\${${ENV_KEY}}` });
  await expect(row.getByText("in .mcp.json")).toBeVisible({ timeout: UI_MS });
});
