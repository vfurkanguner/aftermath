// Status bar › Resources (2026-12-15; reference docs/design/ui-v2/owner-refs/2026-12-15-status-bar-
// resources.png). On the real built app with the demo workspace.
//  - resources-app-and-terminal: the memory item shows Aftermath's footprint; its popover shows the
//    memory headline, the app's own row and, once a terminal is open, that terminal's row and the
//    PTYs tab's count.
//  - resources-orphan-stop: a leftover the test starts (orphaned to launchd, naming an e2e temp
//    dir, so no live run, chat or terminal owns it) shows as "Orphan" with Stop; Stop ends it.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent. The dummy process is
// started, used and stopped in this one test; the finally kills it and removes its dir whatever
// happened (owner rule: finished tests close everything).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";
import { openTerminalViaKey, pidAlive, waitPidsDead } from "./helpers/terminal";

const { screenshot, record, writeReport } = createReporter("ui-v2-status-bar-resources");
const tr = newTracker();

/** The popover samples every 2 s; a new process shows within a few samples. */
const SAMPLE_WAIT_MS = 20_000;
const PID_WAIT_MS = 10_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

async function setup(): Promise<Page> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("status-resources")).toBeVisible({ timeout: UI_MS });
  return page;
}

async function openPopover(page: Page): Promise<void> {
  await page.getByTestId("status-resources").click();
  await expect(page.getByTestId("resources-popover")).toBeVisible({ timeout: UI_MS });
}

test("resources-app-and-terminal", async () => {
  const page = await setup();
  await expect(page.getByTestId("status-resources-total")).toHaveText(/^\d+(\.\d)? (MB|GB)$/);

  const panel = await openTerminalViaKey(page);
  const terminalId = (await panel.getAttribute("data-terminal-id"))!;

  await openPopover(page);
  const pop = page.getByTestId("resources-popover");
  await expect(pop.getByTestId("resources-memory-total")).toHaveText(/\d+(\.\d)? (MB|GB) \/ \d+(\.\d)? GB/);
  await expect(pop.getByTestId("resources-row-app")).toBeVisible();
  await expect(pop.getByTestId(`resources-row-terminal:${terminalId}`)).toBeVisible({ timeout: SAMPLE_WAIT_MS });
  await screenshot(page, "resources-app-and-terminal", "resources");

  await pop.getByTestId("resources-tab-ptys").click();
  await expect(pop.getByTestId("resources-tab-ptys")).toContainText("1");
  await expect(pop.getByTestId(`resources-pty-terminal:${terminalId}`)).toBeVisible();
  await screenshot(page, "resources-app-and-terminal", "ptys");
});

test("resources-orphan-stop", async () => {
  const page = await setup();
  const dir = mkdtempSync(join(tmpdir(), "ae2e-resources-"));
  let pid: number | null = null;
  try {
    // `sh` backgrounds node and exits: node is orphaned to launchd, its argv naming the e2e dir.
    const script = "require('fs').writeFileSync(process.argv[1]+'/pid',String(process.pid));setInterval(()=>{},1000);setTimeout(()=>process.exit(0),300000)";
    const sh = spawn("/bin/sh", ["-c", '"$0" -e "$1" "$2" </dev/null >/dev/null 2>&1 &', process.execPath, script, dir], {
      detached: true,
      stdio: "ignore",
    });
    sh.unref();
    await expect
      .poll(
        () => {
          try {
            return Number(readFileSync(join(dir, "pid"), "utf8"));
          } catch {
            return 0;
          }
        },
        { timeout: PID_WAIT_MS },
      )
      .toBeGreaterThan(0);
    pid = Number(readFileSync(join(dir, "pid"), "utf8"));

    await openPopover(page);
    const pop = page.getByTestId("resources-popover");
    const row = pop.locator(`[data-testid^="resources-row-orphan:${pid}:"]`);
    await expect(row).toBeVisible({ timeout: SAMPLE_WAIT_MS });
    await expect(row).toContainText("Orphan");
    await screenshot(page, "resources-orphan-stop", "orphan");
    await row.hover();
    await row.locator('[data-testid^="resources-stop-orphan:"]').click();
    await waitPidsDead([pid], PID_WAIT_MS);
    await expect(row).toHaveCount(0, { timeout: SAMPLE_WAIT_MS });
    // Nothing of the test is left: the dummy is gone and so is the shell that started it.
    if (sh.pid !== undefined) await waitPidsDead([sh.pid], PID_WAIT_MS);
    expect(pidAlive(pid)).toBe(false);
  } finally {
    if (pid !== null && pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
