import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import WebSocket from "ws";
import { electronBinary, launchApp, MAIN_JS, type Launched } from "./helpers/launch";
import { hasScreenshot, record, screenshot, writeReport } from "./helpers/report";

const DESKTOP_VERSION: string = JSON.parse(
  readFileSync(new URL("../apps/desktop/package.json", import.meta.url), "utf8"),
).version;
const BG_RGB = "rgb(13, 13, 13)";
const SIDEBAR_WIDTH_PX = 260;
const STATUS_TIMEOUT_MS = 10_000;
const BANNER_TIMEOUT_MS = 3_000;
const SECOND_INSTANCE_EXIT_MS = 5_000;
const NAV_SETTLE_MS = 2_000;

let current: Launched | undefined;

test.afterEach(async ({}, info) => {
  // A failing test never reached its own screenshot; capture the failure state.
  if (current && !hasScreenshot(info.title)) {
    await screenshot(current.page, info.title).catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  await current?.cleanup();
  current = undefined;
});
test.afterAll(() => writeReport());

async function start(env: Record<string, string> = {}): Promise<Launched> {
  current = await launchApp(env);
  return current;
}

const serverUrl = (page: Page): Promise<string> =>
  page.evaluate(() => (window as any).aftermath.serverUrl as string);

const wsHandshakeStatus = (url: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      ws.terminate();
      reject(new Error("handshake unexpectedly succeeded"));
    });
    ws.on("error", () => undefined);
  });

test("shell-renders", async () => {
  const { page } = await start();
  for (const id of [
    "sidebar",
    "new-chat",
    "open-board",
    "projects-empty",
    "empty-thread",
    "composer",
  ]) {
    await expect(page.getByTestId(id)).toBeVisible();
  }
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(BG_RGB);
  const box = await page.getByTestId("sidebar").boundingBox();
  expect(box?.width).toBe(SIDEBAR_WIDTH_PX);
  await screenshot(page, "shell-renders");
});

test("rpc-connected", async () => {
  const { page } = await start();
  await expect(page.getByTestId("server-status")).toHaveText(`Connected · v${DESKTOP_VERSION}`, {
    timeout: STATUS_TIMEOUT_MS,
  });
  await screenshot(page, "rpc-connected");
});

test("renderer-is-sandboxed", async () => {
  const { page } = await start();
  const r = await page.evaluate(() => ({
    require: typeof (globalThis as any).require,
    process: typeof (globalThis as any).process,
    keys: Object.keys((window as any).aftermath).sort(),
  }));
  expect(r.require).toBe("undefined");
  expect(r.process).toBe("undefined");
  expect(r.keys).toEqual(["serverUrl", "token"]);
  await screenshot(page, "renderer-is-sandboxed");
});

test("rejects-bad-token", async () => {
  const { page } = await start();
  const url = new URL(await serverUrl(page));
  url.search = "";
  const wrong = new URL(url);
  wrong.searchParams.set("token", "wrong");
  expect(await wsHandshakeStatus(wrong.toString())).toBe(401);
  expect(await wsHandshakeStatus(url.toString())).toBe(401);
  await screenshot(page, "rejects-bad-token");
});

test("server-loopback-only", async () => {
  const { page } = await start();
  const port = new URL(await serverUrl(page)).port;
  const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
    encoding: "utf8",
  });
  expect(out).toContain(`127.0.0.1:${port}`);
  expect(out).not.toContain(`*:${port}`);
  await screenshot(page, "server-loopback-only");
});

test("creates-data-dir", async () => {
  const { page, dataDir } = await start();
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, {
    timeout: STATUS_TIMEOUT_MS,
  });
  expect(existsSync(dataDir)).toBe(true);
  await page.getByTestId("server-status").hover();
  await expect(page.getByTestId("server-status-details")).toContainText(dataDir);
  await screenshot(page, "creates-data-dir");
});

test("server-crash-banner", async () => {
  const { page } = await start();
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, {
    timeout: STATUS_TIMEOUT_MS,
  });
  await page.getByTestId("server-status").hover();
  const details = (await page.getByTestId("server-status-details").textContent()) ?? "";
  const pid = Number(/pid: (\d+)/.exec(details)?.[1]);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  process.kill(pid);
  await expect(page.getByTestId("connection-banner")).toBeVisible({ timeout: BANNER_TIMEOUT_MS });
  await screenshot(page, "server-crash-banner");
});

test("server-boot-failure", async () => {
  const { page } = await start({ AFTERMATH_TEST_FAIL_BOOT: "1" });
  await expect(page.getByText("Server failed to start").first()).toBeVisible({
    timeout: STATUS_TIMEOUT_MS,
  });
  await screenshot(page, "server-boot-failure");
});

test("single-instance", async () => {
  const { app, page, dataDir } = await start();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  const child = spawn(electronBinary(), [MAIN_JS], {
    env: { ...process.env, AFTERMATH_DATA_DIR: dataDir },
    stdio: "ignore",
  });
  try {
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), SECOND_INSTANCE_EXIT_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(exited).toBe(true);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  expect(app.windows().length).toBe(1);
  await screenshot(page, "single-instance");
});

test("navigation-locked", async () => {
  const { app, page } = await start();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  const before = page.url();
  await page.evaluate(() => {
    window.open("https://example.com/");
    window.location.href = "https://example.com/";
  });
  await page.waitForTimeout(NAV_SETTLE_MS);
  expect(page.url()).toBe(before);
  const sidebarPresent = await page.evaluate(
    () => document.querySelector('[data-testid="sidebar"]') !== null,
  );
  expect(sidebarPresent).toBe(true);
  expect(app.windows().length).toBe(1);
  await screenshot(page, "navigation-locked");
});
