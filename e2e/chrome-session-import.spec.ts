import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { openColumn } from "./helpers/phase11";
import { addProjectRpc, closeSettings, openSettings } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Chrome session import (card 2026-12-14) on the real built app, against a fake Chrome folder
 * (`AFTERMATH_TEST_CHROME_DIR`: a `Local State` and a `Network/Cookies` DB whose `v10` values are
 * sealed with an injected "Chrome Safe Storage" password, `AFTERMATH_TEST_CHROME_PASSWORD`): no
 * Keychain, never the owner's Chrome. A local site answers "Signed in" only with the imported cookie.
 *  - chrome-ask-not-now: the first browser pane asks once; Not now closes it and, after a relaunch,
 *    the pane opens without asking.
 *  - chrome-ask-never: the same for Don't ask again.
 *  - chrome-import-signs-in-and-remove: Import from Chrome → the profile → all sites → Import; the
 *    local site opens signed in and the pane shows the Chrome marker; Settings › Browser › Browser
 *    sessions shows the import, and Remove signs the site out.
 */

const r = createReporter("chrome-session-import");
const UI_MS = 15_000;
const CONNECT_MS = 20_000;
const PASSWORD = "e2e-safe-storage";
const TOKEN = "e2e-imported-session";

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];
let site: Server | null = null;
let sitePort = 0;

test.beforeAll(async () => {
  site = createServer((req, res) => {
    const signedIn = (req.headers.cookie ?? "").split(/;\s*/).includes(`sid=${TOKEN}`);
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><head><title>${signedIn ? "Signed in" : "Signed out"}</title></head><body>${signedIn ? "Signed in" : "Signed out"}</body></html>`);
  });
  await new Promise<void>((done) => site!.listen(0, "127.0.0.1", done));
  sitePort = (site.address() as { port: number }).port;
});

test.afterAll(async () => {
  await new Promise<void>((done) => (site === null ? done() : site.close(() => done())));
  r.writeReport();
});

test.afterEach(async () => {
  const info = test.info();
  const last = apps.at(-1);
  if (last !== undefined && info.status !== "passed") await r.screenshot(last.page, info.title, "failure").catch(() => undefined);
  r.record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.cleanup().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const root of roots) removeTempRoot(root);
  } finally {
    apps = [];
    dirs = [];
    roots = [];
  }
});

/** A fake Chrome folder: one profile "E2E Person" whose cookie DB holds `sid` for 127.0.0.1. */
const fakeChrome = (): string => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-e2e-chrome-"));
  dirs.push(root);
  writeFileSync(join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "E2E Person", user_name: "e2e@example.com" } } } }));
  mkdirSync(join(root, "Default", "Network"), { recursive: true });
  const db = new DatabaseSync(join(root, "Default", "Network", "Cookies"));
  db.exec(
    "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, has_expires INTEGER, top_frame_site_key TEXT)",
  );
  const key = pbkdf2Sync(PASSWORD, "saltysalt", 1003, 16, "sha1");
  const seal = (value: string, host: string): Buffer => {
    const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    return Buffer.concat([Buffer.from("v10"), c.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])), c.final()]);
  };
  const expires = (BigInt(Math.floor(Date.now() / 1000) + 86_400) + 11_644_473_600n) * 1_000_000n;
  db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, '/', ?, 0, 1, 1, 1, '')").run("127.0.0.1", "sid", seal(TOKEN, "127.0.0.1"), expires);
  db.close();
  return root;
};

const launch = async (chromeDir: string, dataDir?: string): Promise<{ launched: Launched; page: Page }> => {
  const env = { AFTERMATH_TEST_CHROME_DIR: chromeDir, AFTERMATH_TEST_CHROME_PASSWORD: PASSWORD };
  const launched = await launchApp(env, dataDir === undefined ? {} : { dataDir });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  return { launched, page: launched.page };
};

const setup = async () => {
  const chromeDir = fakeChrome();
  const { root, dataDir } = makeTempRoot();
  roots.push(root);
  const { launched, page } = await launch(chromeDir, dataDir);
  const repo = makeGitRepo();
  dirs.push(dirname(repo));
  const projectId = await addProjectRpc(page, repo);
  const thread = await threadOf(page, projectId, "Chrome import");
  return { chromeDir, dataDir, launched, page, thread };
};

const openBrowserPane = async (page: Page): Promise<void> => {
  await openColumn(page);
  // After a relaunch the chat's Browser tab is restored already: the launcher is not shown then.
  const launcher = page.locator('[data-testid="side-kind-card"][data-kind="browser"]');
  await expect(page.getByTestId("browser-tab").or(launcher).first()).toBeVisible({ timeout: UI_MS });
  if ((await page.getByTestId("browser-tab").count()) === 0) await launcher.click();
  await expect(page.getByTestId("browser-tab")).toBeVisible({ timeout: UI_MS });
};

/** Asked, answered with `button`; after a relaunch the pane opens without asking. */
const askedOnceThen = async (button: "chrome-ask-later" | "chrome-ask-never", title: string): Promise<void> => {
  const { chromeDir, dataDir, launched, page, thread } = await setup();
  await openThreadPanel(page, thread);
  await openBrowserPane(page);
  const ask = page.getByTestId("chrome-ask");
  await expect(ask).toBeVisible({ timeout: UI_MS });
  await expect(ask).toContainText("Use your Chrome sign-ins here?");
  await expect(ask).toContainText("Keychain");
  await r.screenshot(page, title, "asked");
  await page.getByTestId(button).click();
  await expect(ask).toBeHidden({ timeout: UI_MS });

  await launched.cleanup();
  apps = apps.filter((a) => a !== launched);
  const again = await launch(chromeDir, dataDir);
  await openThreadPanel(again.page, thread);
  await openBrowserPane(again.page);
  // Give the ask its chance (it waits for Chrome's profile list), then make sure it never came.
  await again.page.waitForTimeout(2_000);
  await expect(again.page.getByTestId("chrome-ask")).toHaveCount(0);
};

test("chrome-ask-not-now", async () => {
  test.setTimeout(90_000); // two launches
  await askedOnceThen("chrome-ask-later", "chrome-ask-not-now");
});

test("chrome-ask-never", async () => {
  test.setTimeout(90_000); // two launches
  await askedOnceThen("chrome-ask-never", "chrome-ask-never");
});

test("chrome-import-signs-in-and-remove", async () => {
  const { page, thread } = await setup();
  await openThreadPanel(page, thread);
  await openBrowserPane(page);
  await page.getByTestId("chrome-ask-import").click({ timeout: UI_MS });

  const dialog = page.getByTestId("chrome-import");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.locator('[data-testid="chrome-profile"][data-profile-dir="Default"]').click({ timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "sites");
  // The site list (no Keychain needed): 127.0.0.1 with its one cookie.
  await dialog.getByTestId("chrome-sites-pick").click();
  await expect(dialog.locator('[data-testid="chrome-site"][data-site="127.0.0.1"]')).toContainText("1", { timeout: UI_MS });
  await r.screenshot(page, "chrome-import-signs-in-and-remove", "sites");
  await dialog.getByTestId("chrome-sites-all").click();
  await dialog.getByTestId("chrome-import-start").click();
  await expect(dialog).toBeHidden({ timeout: UI_MS });

  const address = page.getByTestId("browser-address");
  await address.fill(`http://127.0.0.1:${sitePort}/`);
  await address.press("Enter");
  await expect(page.getByTestId("browser-title")).toHaveText("Signed in", { timeout: UI_MS });
  await expect(page.getByTestId("browser-chrome-marker")).toBeVisible();
  await r.screenshot(page, "chrome-import-signs-in-and-remove", "signed-in");

  const panel = await openSettings(page, "browser");
  const status = panel.getByTestId("chrome-import-status");
  await expect(status).toHaveAttribute("data-imported", "true", { timeout: UI_MS });
  await expect(status).toContainText("E2E Person");
  await r.screenshot(page, "chrome-import-signs-in-and-remove", "settings");
  await panel.getByTestId("chrome-import-remove").click();
  await expect(status).toHaveAttribute("data-imported", "false", { timeout: UI_MS });
  await closeSettings(page);

  await expect(page.getByTestId("browser-chrome-marker")).toHaveCount(0);
  await page.getByTestId("browser-reload").click();
  await expect(page.getByTestId("browser-title")).toHaveText("Signed out", { timeout: UI_MS });
});
