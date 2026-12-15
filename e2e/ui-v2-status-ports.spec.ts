// Status bar › Ports (2026-12-15; owner reference docs/design/ui-v2/owner-refs/
// 2026-12-15-status-bar-ports.png). On the real built app with the demo workspace.
//  - status-ports-live: a test HTTP server listens in a project folder (the demo's beacon repo);
//    the plug's count goes up by one, the popover lists the port under the project's group (the
//    port in mono, the process, its address), Reveal shows the server's folder (recorded to
//    `test-opens.log`, never Finder), every theme renders it in the theme's tokens. Stopping the
//    server takes the row and the count away again.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent. The test server is
// started, used and stopped inside the one test (`finally` kills it and waits for its exit), so no
// process is left behind; nothing else is touched.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, disposeTracker, homeOf, launchTracked, UI_MS, newTracker, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-status-ports");
const tr = newTracker();
/** Mirrors the server's `TEST_OPENS_FILE`. */
const OPENS_FILE = "test-opens.log";
/** The popover asks every 5 s while open; one missed ask plus the server's 2 s cache, with room. */
const POLL_MS = 20_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** A Node HTTP server listening on 127.0.0.1 (any free port) with `cwd` as its working directory. */
async function startServer(cwd: string): Promise<{ child: ChildProcess; port: number }> {
  const script =
    "const s=require('node:http').createServer((q,r)=>r.end('ok'));" +
    "s.listen(0,'127.0.0.1',()=>process.stdout.write('PORT '+s.address().port+'\\n'));" +
    "process.stdin.on('end',()=>process.exit(0));process.stdin.resume();";
  // stdin is a pipe: if the test process dies, the pipe closes and the server exits with it.
  const child = spawn(process.execPath, ["-e", script], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("test server did not start")), 10_000);
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /PORT (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on("exit", (code) => reject(new Error(`test server exited ${code}`)));
  });
  return { child, port };
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

async function count(page: Page): Promise<number> {
  return Number((await page.getByTestId("status-ports-count").textContent())?.trim());
}

async function openPopover(page: Page): Promise<void> {
  const pop = page.getByTestId("status-ports-popover");
  if (await pop.isVisible()) return;
  await page.getByTestId("status-ports").click();
  await expect(pop).toBeVisible({ timeout: UI_MS });
}

test("status-ports-live", async () => {
  test.setTimeout(240_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  const bar = page.getByTestId("status-bar");
  await expect(bar).toBeVisible({ timeout: UI_MS });
  const item = bar.getByTestId("status-ports");
  await expect(item).toBeVisible({ timeout: UI_MS });
  const before = await count(page);
  const projectId = seed.projectIds.beacon!;
  const repo = seed.repos.beacon!;

  const server = await startServer(repo);
  try {
    // Right after the plug in the order: terminals · ports · MCP servers.
    await openPopover(page);
    const pop = page.getByTestId("status-ports-popover");
    const row = pop.locator(`[data-testid="status-ports-row"][data-port="${server.port}"]`);
    await expect(row).toBeVisible({ timeout: POLL_MS });
    await expect(page.getByTestId("status-ports-count")).toHaveText(String(before + 1), { timeout: POLL_MS });

    const group = pop.locator(`[data-testid="status-ports-group"][data-group="project:${projectId}"]`);
    await expect(group).toContainText("beacon");
    await expect(group.locator(`[data-port="${server.port}"]`)).toHaveCount(1);
    await expect(row).toContainText(String(server.port));
    await expect(row).toContainText("node");
    await expect(row).toContainText(`127.0.0.1:${server.port}`);
    await expect(pop.getByTestId("status-ports-header-counts")).toContainText(`${before + 1} workspace`);
    // The port is in the mono font.
    const mono = await row.locator("span").first().evaluate((el) => getComputedStyle(el).fontFamily);
    expect(mono.toLowerCase()).toMatch(/mono|menlo|code/);
    // External, when there is any, starts collapsed.
    const external = pop.locator('[data-testid="status-ports-group"][data-group="external"]');
    if ((await external.count()) > 0) await expect(external.getByTestId("status-ports-row")).toHaveCount(0);
    await screenshot(page, "status-ports-live", "popover");

    // Reveal: the server's own folder, read again by the server (recorded, never Finder).
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Reveal folder in Finder" }).click();
    const opens = join(h.dataDir, OPENS_FILE);
    await expect.poll(() => (existsSync(opens) ? readFileSync(opens, "utf8") : ""), { timeout: UI_MS }).toContain(
      JSON.stringify(["-R", realpathSync(repo)]),
    );

    // Every theme: the popover in the theme's popover and muted-text tokens.
    for (const theme of DS_THEMES) {
      await applyTheme(page, theme);
      await openPopover(page);
      const { bg, popover, address, muted } = await pop.evaluate((el, port) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--text-muted)";
        probe.style.backgroundColor = "var(--popover)";
        el.append(probe);
        const cs = getComputedStyle(probe);
        const out = { popover: cs.backgroundColor, muted: cs.color };
        probe.remove();
        const addr = el.querySelector(`[data-port="${port}"] span span:last-child`);
        return { ...out, bg: getComputedStyle(el).backgroundColor, address: addr === null ? "" : getComputedStyle(addr).color };
      }, server.port);
      expect(bg, theme.id).toBe(popover);
      expect(address, theme.id).toBe(muted);
      await pop.screenshot({ path: test.info().outputPath(`status-ports-${theme.id}.png`) });
    }
  } finally {
    await stopServer(server.child);
  }

  // Stopped: the row and the count go.
  await openPopover(page);
  await expect(page.locator(`[data-testid="status-ports-row"][data-port="${server.port}"]`)).toHaveCount(0, { timeout: POLL_MS });
  await expect(page.getByTestId("status-ports-count")).toHaveText(String(before), { timeout: POLL_MS });
  evidence("status-ports-live", { port: server.port, themes: DS_THEMES.length });
});
