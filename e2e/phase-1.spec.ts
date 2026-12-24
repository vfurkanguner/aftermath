import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import WebSocket from "ws";
import { appEntry, E2E_HIDDEN_ENV, isolatedHomeEnv, launchApp, type Launched } from "./helpers/launch";
import { createReporter } from "./helpers/report";
const { screenshot, evidence, record, hasScreenshot, writeReport } = createReporter("phase-1");

const DESKTOP_VERSION: string = JSON.parse(
  readFileSync(new URL("../apps/desktop/package.json", import.meta.url), "utf8"),
).version;
const BG_RGB = "rgb(13, 13, 13)";
const SIDEBAR_WIDTH_PX = 260;
const STATUS_TIMEOUT_MS = 10_000;
const BANNER_TIMEOUT_MS = 3_000;
const SECOND_INSTANCE_EXIT_MS = 5_000;
const NAV_SETTLE_MS = 2_000;
const SERVER_GONE_MS = 5_000;
const HTTP_UNAUTHORIZED = 401;
const SECOND_INSTANCE_LOG = "[desktop] second-instance: focusing window";
const RESPAWN_LOG = /\[desktop\] server exited \(code -?\d+\), respawning \(1\/3\)/;
const CONNECTED = `Connected · v${DESKTOP_VERSION}`;
const PS_MAX_BUFFER = 64 * 1024 * 1024;
/** Mirrors the desktop's limit: 3 respawns within 60 s, then the "engine stopped" page. */
const MAX_RESPAWNS = 3;
const STOPPED_TITLE = "Aftermath’s engine stopped";

let current: Launched | undefined;

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const launched = current;
  // A failing test never reached its own screenshot; capture the failure state.
  if (launched && !hasScreenshot(info.title)) {
    await screenshot(launched.page, info.title).catch(() => undefined);
  }
  // Record before cleanup, so a cleanup that throws can never lose the record.
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    await launched?.cleanup();
  } finally {
    current = undefined;
  }
});
test.afterAll(() => writeReport());

async function start(env: Record<string, string> = {}): Promise<Launched> {
  current = await launchApp(env);
  return current;
}

const serverUrl = (page: Page): Promise<string> =>
  page.evaluate(() => (window as any).aftermath.serverUrl as string);

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(CONNECTED, { timeout: STATUS_TIMEOUT_MS });

/** Hovers the status line and reads `pid: <n>` from its details. */
async function serverPid(page: Page): Promise<number> {
  await page.getByTestId("server-status").hover();
  const details = page.getByTestId("server-status-details");
  await expect(details).toContainText(/pid: \d+/);
  const pid = Number(/pid: (\d+)/.exec((await details.textContent()) ?? "")?.[1]);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  return pid;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** `lsof` LISTEN lines for a port; lsof exits 1 when there are none. */
const listeners = (port: string): string[] => {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .slice(1)
      .filter(Boolean);
  } catch {
    return [];
  }
};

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
  await connected(page);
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
  // The config handed over IPC is what the renderer connects with.
  await connected(page);
  await screenshot(page, "renderer-is-sandboxed");
});

test("rejects-bad-token", async () => {
  const { page } = await start();
  await connected(page);
  const url = new URL(await serverUrl(page));
  url.search = "";
  const wrong = new URL(url);
  wrong.searchParams.set("token", "wrong");
  const wrongTokenStatus = await wsHandshakeStatus(wrong.toString());
  const noTokenStatus = await wsHandshakeStatus(url.toString());
  evidence("rejects-bad-token", { path: url.pathname, wrongTokenStatus, noTokenStatus });
  expect(wrongTokenStatus).toBe(HTTP_UNAUTHORIZED);
  expect(noTokenStatus).toBe(HTTP_UNAUTHORIZED);
  // The real client is unaffected by the refused attempts.
  await connected(page);
  await screenshot(page, "rejects-bad-token");
});

test("server-loopback-only", async () => {
  const { page } = await start();
  await connected(page);
  const port = new URL(await serverUrl(page)).port;
  const lines = listeners(port);
  evidence("server-loopback-only", { port: Number(port), lsofListenLines: lines });
  expect(lines.join("\n")).toContain(`127.0.0.1:${port}`);
  expect(lines.join("\n")).not.toContain(`*:${port}`);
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

test("server-crash-recovers", async () => {
  const { page, output } = await start();
  await connected(page);
  const pid = await serverPid(page);
  process.kill(pid);
  await expect(page.getByTestId("connection-banner")).toBeVisible({ timeout: BANNER_TIMEOUT_MS });
  await connected(page);
  await page.mouse.move(0, 0);
  const next = await serverPid(page);
  expect(next).not.toBe(pid);
  await expect(page.getByTestId("connection-banner")).toBeHidden();
  expect(output()).toMatch(RESPAWN_LOG);
  await screenshot(page, "server-crash-recovers");
});

test("server-boot-failure", async () => {
  const { page } = await start({ AFTERMATH_TEST_FAIL_BOOT: "1" });
  await expect(page.getByText("Aftermath’s engine didn’t start").first()).toBeVisible({
    timeout: STATUS_TIMEOUT_MS,
  });
  await screenshot(page, "server-boot-failure");
});

test("single-instance", async () => {
  const { app, page, dataDir, output } = await start();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  const entry = appEntry();
  const child = spawn(entry.executablePath, entry.args, {
    // The same scratch home `launchApp` gave the first instance (`<root>/home` beside `<root>/data`).
    env: { ...process.env, ...isolatedHomeEnv(join(dirname(dataDir), "home")), ...E2E_HIDDEN_ENV, AFTERMATH_DATA_DIR: dataDir },
    stdio: "ignore",
  });
  const exitCode = await new Promise<number | null | "timeout">((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL"); // only reached when the second instance failed to quit
      resolve("timeout");
    }, SECOND_INSTANCE_EXIT_MS);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  expect(exitCode).toBe(0);
  // Causality: the FIRST app's main handled the second launch.
  await expect.poll(output, { timeout: SECOND_INSTANCE_EXIT_MS }).toContain(SECOND_INSTANCE_LOG);
  expect(app.windows().length).toBe(1);
  await screenshot(page, "single-instance");
});

test("navigation-locked", async () => {
  const { app, page } = await start();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  const home = page.url();
  const stillHome = async () => {
    await page.waitForTimeout(NAV_SETTLE_MS);
    expect(page.url()).toBe(home);
    const sidebarPresent = await page.evaluate(
      () => document.querySelector('[data-testid="sidebar"]') !== null,
    );
    expect(sidebarPresent).toBe(true);
    expect(app.windows().length).toBe(1);
  };
  await page.evaluate(() => {
    window.open("https://example.com/");
  });
  await stillHome();
  await page.evaluate(() => {
    window.location.href = "https://example.com/";
  });
  await stillHome();
  await screenshot(page, "navigation-locked");
});

test("token-not-in-argv", async () => {
  const { page } = await start();
  await connected(page);
  const token = await page.evaluate(() => (window as any).aftermath.token as string);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  const pid = await serverPid(page);
  // `-ww`: never truncate; `-E` additionally prints each process's initial environment.
  const scan = (args: string[]) =>
    execFileSync("ps", args, { encoding: "utf8", maxBuffer: PS_MAX_BUFFER }).split("\n");
  const argv = scan(["-axww", "-o", "pid,args"]);
  const argvWithEnv = scan(["-axwwE", "-o", "pid,args"]);
  const appPath = appEntry().executablePath.split("/Contents/")[0]!;
  const appProcesses = argv.filter((l) => l.includes(appPath));
  const result = {
    processesScanned: argv.length,
    appProcesses: appProcesses.length,
    rendererProcesses: appProcesses.filter((l) => l.includes("--type=renderer")).length,
    serverPidSeen: argv.some((l) => l.trim().startsWith(`${pid} `)),
    argvLinesContainingToken: argv.filter((l) => l.includes(token)).length,
    // Proves `-E` really shows the server's environment (it inherits AFTERMATH_VERSION).
    serverEnvVisible: argvWithEnv.some(
      (l) => l.trim().startsWith(`${pid} `) && l.includes("AFTERMATH_VERSION="),
    ),
    argvOrEnvLinesContainingToken: argvWithEnv.filter((l) => l.includes(token)).length,
  };
  evidence("token-not-in-argv", result);
  expect(result.rendererProcesses).toBeGreaterThan(0);
  expect(result.serverPidSeen).toBe(true);
  expect(result.serverEnvVisible).toBe(true);
  expect(result.argvLinesContainingToken).toBe(0);
  expect(result.argvOrEnvLinesContainingToken).toBe(0);
  await screenshot(page, "token-not-in-argv");
});

test("server-gone-after-quit", async () => {
  const { app, page } = await start();
  await connected(page);
  const pid = await serverPid(page);
  const port = new URL(await serverUrl(page)).port;
  const listeningBefore = listeners(port);
  expect(listeningBefore.length).toBeGreaterThan(0);
  // The last moment there is a window to capture; the assertions below are process-level.
  await screenshot(page, "server-gone-after-quit");
  const closedAt = Date.now();
  await app.close();
  await expect.poll(() => isAlive(pid), { timeout: SERVER_GONE_MS }).toBe(false);
  const goneAfterMs = Date.now() - closedAt;
  const listeningAfter = listeners(port);
  evidence("server-gone-after-quit", {
    serverPid: pid,
    port: Number(port),
    listeningBefore,
    serverAliveAfterQuit: isAlive(pid),
    goneWithinMs: goneAfterMs,
    listeningAfter,
  });
  expect(listeningAfter).toEqual([]);
});

test("server-stopped-after-respawn-limit", async () => {
  const { page, output } = await start();
  await connected(page);
  const port = new URL(await serverUrl(page)).port;
  // Every respawn binds the same port, so lsof names the current server's pid.
  const listenerPid = (): number | undefined => {
    const pid = Number(listeners(port)[0]?.split(/\s+/)[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  };
  const killed: number[] = [];
  for (let i = 0; i <= MAX_RESPAWNS; i++) {
    await expect
      .poll(
        () => {
          const pid = listenerPid();
          return pid !== undefined && !killed.includes(pid);
        },
        { timeout: STATUS_TIMEOUT_MS },
      )
      .toBe(true);
    const pid = listenerPid()!;
    killed.push(pid);
    process.kill(pid);
  }
  await expect(page.getByText(STOPPED_TITLE).first()).toBeVisible({ timeout: STATUS_TIMEOUT_MS });
  const respawns = output().match(
    /\[desktop\] server exited \(code -?\d+\), respawning \(\d\/3\)/g,
  );
  const stoppedListeners = listeners(port);
  evidence("server-stopped-after-respawn-limit", {
    port: Number(port),
    serversKilled: killed.length,
    distinctServerPids: new Set(killed).size,
    respawnLogLines: respawns ?? [],
    listeningAfterStop: stoppedListeners,
  });
  expect(new Set(killed).size).toBe(MAX_RESPAWNS + 1);
  expect(respawns).toHaveLength(MAX_RESPAWNS);
  expect(stoppedListeners).toEqual([]);
  await screenshot(page, "server-stopped-after-respawn-limit");
  // Restart engine: a new server, and the app in the same window again.
  await page.getByRole("link", { name: "Restart engine" }).click();
  await connected(page);
  expect(await serverUrl(page)).not.toContain(`:${port}/`);
});
