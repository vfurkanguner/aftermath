// Runs the Windows build's window here on Linux with a stand-in for `wsl.exe` (fake-wsl.sh): the whole
// first start on a PC without Linux, the server unpacked and started through the pipe, a terminal in
// it, a second start that asks nothing, and the server's end with its window.
//
// Usage: node scripts/package-windows.mjs --server-only
//        xvfb-run -a dbus-run-session -- node scripts/check-windows-app.mjs [--shots <dir>]
// What only a real PC shows: Windows' own questions, the restart, WSL itself, Explorer.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(join(ROOT, "package.json"))("@playwright/test");
const electron = createRequire(join(ROOT, "apps/desktop/package.json"))("electron");
const at = process.argv.indexOf("--shots");
const shots = at < 0 ? undefined : resolve(process.argv[at + 1]);
const START_MS = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = mkdtempSync(join(tmpdir(), "aftermath-windows-"));
const wsl = join(work, "wsl");
const home = join(wsl, "home");
mkdirSync(join(home, "Projects/demo"), { recursive: true });
execFileSync("git", ["init", "-q", join(home, "Projects/demo")]);
writeFileSync(join(wsl, "state"), "empty");
writeFileSync(join(wsl, "offline"), "");
const fakeLog = () => readFileSync(join(wsl, "log"), "utf8");

const until = async (what, get, ms = START_MS) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const got = await get().catch(() => undefined);
    if (got) return got;
  }
  throw new Error(`${what} did not come`);
};

const children = [];
const open = async () => {
  const env = {
    ...process.env,
    HOME: join(work, "windows"),
    AFTERMATH_DATA_DIR: join(work, "windows/Aftermath Dev"),
    AFTERMATH_TEST_WSL: join(ROOT, "scripts/fake-wsl.sh"),
    AFTERMATH_FAKE_WSL: wsl,
    AFTERMATH_TEST_LINUX_SERVER: join(ROOT, "apps/desktop/.stage-linux/out"),
  };
  mkdirSync(env.HOME, { recursive: true });
  const child = spawn(electron, [join(ROOT, "apps/desktop/dist/main.js"), "--remote-debugging-port=0", ...(process.getuid() === 0 ? ["--no-sandbox"] : [])], { env, stdio: ["ignore", "pipe", "pipe"] });
  const app = { child, log: "", exited: new Promise((r) => child.on("exit", r)) };
  children.push(app);
  for (const out of [child.stdout, child.stderr]) out.on("data", (d) => (app.log += d));
  const url = await until("the app's debugger", async () => /DevTools listening on (ws:\S+)/.exec(app.log)?.[1]);
  // Electron tells a debugger that came before its window nothing of it.
  await sleep(2_500);
  const browser = await chromium.connectOverCDP(url);
  app.page = await until("the window", async () => browser.contexts()[0]?.pages().find((p) => /^(?:data:|file:)/.test(p.url())));
  app.page.setDefaultTimeout(START_MS);
  return app;
};
const shot = async (page, name) => {
  if (shots === undefined) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
};
const serverPids = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && (() => {
  try {
    return readFileSync(`/proc/${p}/cmdline`, "utf8").includes(join(home, ".local/share/aftermath-app"));
  } catch {
    return false;
  }
})());

let failed;
try {
  // A PC with WSL and no Linux, and no network at the first try.
  const first = await open();
  const { page } = first;
  await page.getByRole("heading", { name: "Set up Linux on this PC" }).waitFor();
  await shot(page, "windows-setup");
  await page.getByRole("link", { name: "Set up" }).click();
  await page.getByText("Failed to fetch the list distribution.").waitFor();
  await page.getByRole("link", { name: "Set up" }).click();
  await page.getByRole("heading", { name: "Setting up" }).waitFor();
  await page.locator('[aria-current="step"]', { hasText: "Aftermath" }).waitFor();
  await shot(page, "windows-setting-up");

  await page.getByTestId("onboarding-continue").waitFor();
  assert.match(fakeLog(), /--install -d Ubuntu --no-launch/);
  assert.match(readFileSync(join(wsl, "root-scripts"), "utf8"), /useradd -m -s \/bin\/bash/, "agents get a user that is not root");
  assert.ok(existsSync(join(home, ".local/share/Aftermath Dev/aftermath.db")) || readdirSync(join(home, ".local/share/Aftermath Dev")).length > 0, "the data is in Linux");

  // The project is one of Linux's, and so is the shell in it.
  await page.getByRole("dialog").getByText("Projects", { exact: true }).click();
  await page.getByTestId("onboarding-repo-row").filter({ hasText: "demo" }).click();
  await page.getByTestId("onboarding-continue").click();
  await page.getByTestId("onboarding-step-project").waitFor({ state: "detached" });
  await sleep(500);
  await page.keyboard.press("Escape");
  await page.getByTestId("onboarding-skip-all").click();
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, /\bMacs?\b|macOS|[⌘⌥⇧⌃]/u);
  await page.keyboard.press("Control+j");
  await page.locator(".xterm").first().click();
  await sleep(1_000);
  await page.keyboard.type("pwd > \"$HOME/said\"\n");
  await until("the shell's answer", async () => existsSync(join(home, "said")));
  assert.equal(readFileSync(join(home, "said"), "utf8").trim(), join(home, "Projects/demo"));
  await shot(page, "windows-window");

  // The window's end is the server's, though Windows never signals a Linux process.
  assert.ok(serverPids().length > 0);
  await page.evaluate(() => window.close()).catch(() => undefined);
  assert.equal(await Promise.race([first.exited, sleep(20_000).then(() => "still running")]), 0, "closing the window quits");
  await until("the server's end", async () => serverPids().length === 0, 15_000);

  // The next start finds everything there. This one dies without a word; its server ends all the same.
  const unpacked = fakeLog().split("\n").length;
  const second = await open();
  await second.page.getByText("demo").first().waitFor();
  assert.doesNotMatch(second.log, /setup left/);
  assert.equal(fakeLog().split("\n").slice(unpacked - 1).filter((l) => /--install|-u root/.test(l)).length, 0, "nothing is installed twice");
  second.child.kill("SIGKILL");
  await until("the server's end after a crash", async () => serverPids().length === 0, 20_000);
  console.log("[check-windows-app] ok");
} catch (error) {
  failed = error;
  for (const app of children) {
    console.error(app.log.slice(-3_000));
    if (app.page !== undefined) await shot(app.page, "failed").catch(() => undefined);
  }
  console.error(error);
} finally {
  for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(failed === undefined ? 0 : 1);
