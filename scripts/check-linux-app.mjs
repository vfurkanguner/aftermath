// Opens the packaged Linux app and uses it: its words and keys, the window's own buttons, a terminal
// that keeps its keys, and a quit when there is no tray.
//
// Usage: node scripts/check-linux-app.mjs [<the app>] [--shots <dir>]
//   <the app>  the unpacked program or the AppImage (default: release/linux-unpacked/aftermath)
// Needs a display (`xvfb-run -a dbus-run-session -- node scripts/check-linux-app.mjs`). The app gets a
// home of its own, so nothing of the person's is read or written.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(join(ROOT, "package.json"))("@playwright/test");
const args = process.argv.slice(2);
const at = args.indexOf("--shots");
const shots = at < 0 ? undefined : resolve(args.splice(at, 2)[1]);
const exe = resolve(args[0] ?? join(ROOT, "apps/desktop/release/linux-unpacked/aftermath"));
const START_MS = 40_000;

const home = mkdtempSync(join(tmpdir(), "aftermath-linux-"));
// A project to add, in a folder the welcome looks in.
const repo = join(home, "Projects/demo");
mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q", repo]);
const env = { ...process.env, HOME: home };
for (const name of Object.keys(env)) if (/^XDG_(?:DATA|STATE|CONFIG|CACHE)_HOME$/.test(name)) delete env[name];
// A container has no user namespaces for Chromium's own sandbox; a desktop does.
const app = spawn(exe, ["--remote-debugging-port=0", ...(process.getuid() === 0 ? ["--no-sandbox"] : [])], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
for (const out of [app.stdout, app.stderr]) out.on("data", (d) => (log += d));
const exited = new Promise((done) => app.on("exit", (code) => done(code)));
const until = async (what, get) => {
  for (const end = Date.now() + START_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const got = await get();
    if (got) return got;
  }
  throw new Error(`${what} did not come (${pages()})`);
};

let browser;
const pages = () => browser?.contexts().flatMap((c) => c.pages().map((p) => p.url())).join(", ") ?? "no browser";
let failed;
try {
  const url = await until("the app's debugger", () => /DevTools listening on (ws:\S+)/.exec(log)?.[1]);
  // Electron tells a debugger that came before its window nothing of it.
  await until("the server", () => log.includes("[desktop] server ready"));
  await new Promise((r) => setTimeout(r, 2_000));
  browser = await chromium.connectOverCDP(url);
  const page = await until("the window", () => browser.contexts()[0]?.pages().find((p) => p.url().includes("/web/dist/index.html")));
  page.setDefaultTimeout(20_000);
  const shot = async (name) => {
    if (shots === undefined) return;
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, `${name}.png`) });
  };
  const says = async (what) => {
    const text = `${await page.locator("body").innerText()} ${(await page.locator("[aria-label],[title],[placeholder]").evaluateAll((all) => all.flatMap((e) => [e.ariaLabel, e.title, e.placeholder]))).join(" ")}`;
    assert.doesNotMatch(text, /\bMacs?\b|macOS|Finder|Keychain|[⌘⌥⇧⌃]/u, `${what} speaks of a Mac`);
  };

  await page.getByTestId("onboarding-continue").waitFor();
  await says("the welcome");
  await shot("welcome");
  await page.getByRole("dialog").getByText("Projects", { exact: true }).click();
  await page.getByTestId("onboarding-repo-row").filter({ hasText: "demo" }).click();
  await shot("projects");
  await page.getByTestId("onboarding-continue").click();
  // Adding a project moves to the next step once it is saved.
  await page.getByTestId("onboarding-step-project").waitFor({ state: "detached" });
  await page.waitForTimeout(500);
  await page.keyboard.press("Escape");
  await page.getByTestId("onboarding-skip-all").click();

  // The panel buttons stand left of the system's three, which the page is told the place of.
  const buttons = await page.evaluate(() => {
    const bar = navigator.windowControlsOverlay.getTitlebarAreaRect();
    const mine = document.querySelector("[data-testid=toggle-side-panel]")?.getBoundingClientRect();
    return { visible: navigator.windowControlsOverlay.visible, end: bar.right, mine: mine?.right };
  });
  assert.ok(buttons.visible, "the system draws the window's buttons");
  assert.ok(buttons.mine !== undefined && buttons.mine <= buttons.end, `the side panel's button (${buttons.mine}) is under the window's (${buttons.end})`);
  await says("the first window");
  await shot("window");

  await page.keyboard.press("Control+k");
  await page.getByTestId("spotlight-input").waitFor();
  await says("the search");
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+/");
  await page.getByRole("dialog").getByText("Keyboard shortcuts").first().waitFor();
  await says("the shortcuts");
  await shot("shortcuts");
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+,");
  const tabs = page.getByRole("dialog").getByRole("tab");
  await tabs.first().waitFor();
  for (const tab of await tabs.all()) {
    await tab.click();
    await page.waitForTimeout(150);
    const name = (await tab.innerText()).trim();
    await says(`Settings › ${name}`);
    await shot(`settings-${name.toLowerCase().replace(/\W+/g, "-")}`);
  }
  await page.keyboard.press("Escape");

  // Ctrl+W is the shell's in a terminal: it takes the last word, and the tab stays.
  await page.keyboard.press("Control+j");
  const terminal = page.locator(".xterm").first();
  await terminal.waitFor().catch(async (e) => {
    await shot("no-terminal");
    throw e;
  });
  await terminal.click();
  await page.waitForTimeout(1_000);
  await page.keyboard.type("echo one two");
  await page.keyboard.press("Control+w");
  await page.keyboard.type("three > \"$HOME/said\"\n");
  await until("the shell's answer", () => existsSync(join(home, "said")));
  assert.equal(readFileSync(join(home, "said"), "utf8"), "one three\n");
  await shot("terminal");

  // No tray here, so closing the window ends the app.
  await page.evaluate(() => window.close());
  assert.equal(await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 15_000))]), 0, "closing the window quits");
  console.log("[check-linux-app] ok");
} catch (error) {
  failed = error;
  console.error(log.slice(-4_000));
  console.error(error);
} finally {
  if (app.exitCode === null) app.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed === undefined ? 0 : 1);
