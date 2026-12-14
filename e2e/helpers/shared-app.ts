// One app per Playwright worker for specs that only read app state (E2E speed 2).
//
// Most e2e tests launch a fresh Electron app (a scratch home, the server, the window: seconds each,
// more under load). A test that never changes what the app has stored can share one app with the
// tests before it, as Playwright recommends for an expensive resource: a worker-scoped fixture
// launches it once per worker, and a per-test reset puts it back where it started.
//
// What qualifies (a spec says, in its header, why it does):
//  - it never writes the data dir (no project, chat, card, account or setting stored), never
//    restarts or closes the app, never resizes the window and never changes the scratch home;
//  - whatever it changes lives in the page only and the reset below undoes it: the diagnostics
//    gallery (`__aftermathGallery`), a theme put on the root without persisting it
//    (`applyTheme`), emulated media, an open dialog or menu, the route;
//  - rows it must create to read them (none today) are removed through `shared.afterTest`.
// Anything else (data dir, accounts, settings, restarts, window size) keeps a fresh app per test
// through its own tracker (`launchTracked`, `setupP13`, ...).
//
// Moved specs (2026-12-14): ui-0-design-system (5 tests), ui-8-color-foundation (1) and
// ui-v2-polish-every-theme (2). All of them only read the diagnostics gallery on a fresh scratch
// home, and each says why in its header. Not moved: ui-15-activity-steps (its other test restarts
// the app), ui-9-illustrations (creates cards, resizes the window), and every spec that adds a
// project, chat, card or account, changes settings or restarts the app.
//
// Measured 2026-12-14 (board affected-tests runs of these 8 tests, same 8 passed both times):
// before (an app per test) wall 44.4 s, summed test time 38.1 s (test-results/phase-10-records.jsonl);
// after (one app per worker) wall 17.8 s, summed test time 14.5 s plus one 0.9 s worker launch
// (test-results/shared-app-launches.jsonl). Since then main's "E2E speed 3" moved the per-theme
// checks to vitest: ui-8 and ui-v2 keep one smoke each (ds-color-smoke, ui-v2-polish-smoke), still
// on the shared app.
//
// Isolation: the reset runs before and after every test, so a test never sees what the one before
// it opened, and `expectAtStart` then checks it (route, theme, scheme, motion, nothing open)
// before the test begins. ui-0's and ui-8's "shared-reset" / "theme-reset" pairs test the reset;
// ui-v2's "shared-app-close-leaves-no-process" tests the close. A failed test makes Playwright replace its worker, so the next test gets a new app.
// The worker's app is closed (killed after CLEANUP_MS) and its scratch home removed when the worker
// ends: every process the fixture started is gone with it (owner rule: finished tests close
// everything). A worker that holds the app never runs another spec: Playwright's worker hash
// includes the worker-scoped fixtures (`workerApp`), so a spec on plain `@playwright/test` needs a
// worker with another hash. Playwright stops the shared one, and waits for its teardown, before it
// starts that worker, and also stops it once no shared test is left in the queue. Checked
// 2026-12-14 on Playwright 1.65.1 with a scratch suite (3 shared + 6 plain tests): with 1 worker
// the app was down before the first plain test began; with 4 workers each shared worker closed its
// app right after its test, and plain tests ran on other workers. So no idle app outlives the
// shared tests, and none runs during a perf test.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { closeWithin, type Launched } from "./launch";
import { launchP10, seedP10Home, type P10Home } from "./phase10";
import { connected } from "./phase9";
import { LAUNCHES_FILE, TEARDOWNS_FILE } from "./shared-app-records";

/** The worker's app, as a test sees it. */
export type SharedApp = {
  app: ElectronApplication;
  page: Page;
  launched: Launched;
  home: P10Home;
  /** The page as it was once the app connected: every test starts from it. */
  start: StartState;
  /** Runs once the test ends (before the reset): removes what the test itself added. */
  afterTest: (fn: () => void | Promise<void>) => void;
};

type WorkerApp = { launched: Launched; home: P10Home; start: StartState };

/** What the page looked like once connected: the reset puts it back. */
export type StartState = { url: string; theme: string | undefined; scheme: string | undefined; reduceMotion: boolean };

/** How long the worker's teardown waits for the app to quit before killing it. */
const CLEANUP_MS = 20_000;
/** How long the app's processes (main, renderer, GPU, server...) get to be gone after the close. */
const GONE_MS = 10_000;
const OPEN_LAYERS = '[role="dialog"], [role="menu"], [role="alertdialog"]';
/** The worker fixture's own time budget (launch, or teardown): outside any test's 30 s. */
const WORKER_FIXTURE_MS = 90_000;
const RESET_MS = 10_000;
/** Escapes pressed at most to close stacked dialogs and menus. */
const MAX_ESCAPES = 4;


export const startState = (page: Page): Promise<StartState> =>
  page.evaluate(() => ({
    url: location.href,
    theme: document.documentElement.dataset.theme,
    scheme: document.documentElement.dataset.scheme,
    reduceMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  }));

/** The page is where the app started: same route, theme, scheme and motion, no gallery, dialog or menu. */
export async function expectAtStart(page: Page, start: StartState): Promise<void> {
  expect(await startState(page), "the shared app is back at its launch state").toEqual(start);
  await expect(page.getByTestId("design-gallery"), "no gallery left open").toHaveCount(0);
  await expect(page.locator(OPEN_LAYERS), "no dialog or menu left open").toHaveCount(0);
}

/** Live (non-zombie) pids among `pids`, from one `ps` listing. */
function aliveOf(pids: number[]): number[] {
  if (pids.length === 0) return [];
  const out = execFileSync("ps", ["-axo", "pid=,stat="], { encoding: "utf8" });
  const live = new Set<number>();
  for (const line of out.split("\n")) {
    const [pid, stat] = line.trim().split(/\s+/);
    if (pid !== undefined && stat !== undefined && !stat.startsWith("Z")) live.add(Number(pid));
  }
  return pids.filter((p) => live.has(p));
}

/** `pid` and every process below it (Electron's renderer, GPU and utility processes, the server...). */
function processTreeOf(pid: number): number[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [c, p] = line.trim().split(/\s+/).map(Number);
    if (c === undefined || p === undefined || Number.isNaN(c) || Number.isNaN(p)) continue;
    children.set(p, [...(children.get(p) ?? []), c]);
  }
  const tree = [pid];
  for (let i = 0; i < tree.length; i += 1) tree.push(...(children.get(tree[i]!) ?? []));
  return tree;
}

/**
 * Closes the app (killed after CLEANUP_MS) and waits for every process it had to be gone. What is
 * still running after GONE_MS is killed and returned in `left`: the caller fails on it (owner rule:
 * a finished test closes everything it started). `forced`: the app did not quit within CLEANUP_MS
 * and its main process was killed.
 */
export async function closeAndVerify(launched: Launched): Promise<{ pids: number[]; left: number[]; forced: boolean }> {
  const main = launched.app.process().pid;
  const pids = main === undefined ? [] : processTreeOf(main);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quit = launched.app.close().then(
    () => true,
    () => true,
  );
  const quitInTime = await Promise.race([quit, new Promise<false>((r) => (timer = setTimeout(() => r(false), CLEANUP_MS)))]);
  clearTimeout(timer);
  const forced = !quitInTime;
  // Late: kill it (closeWithin with no grace kills at once and waits out Playwright's close).
  if (forced) await closeWithin(launched.app, 0);
  const deadline = Date.now() + GONE_MS;
  let left = aliveOf(pids);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    left = aliveOf(left);
  }
  for (const pid of left) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  }
  return { pids, left, forced };
}

/** One worker teardown's close, as `test-results/shared-app-teardowns.jsonl` records it. */
export type TeardownRecord = { workerIndex: number; pids: number; left: number[]; forced: boolean };

/** One worker launch, as `test-results/shared-app-launches.jsonl` records it. */
export type LaunchRecord = { workerIndex: number; launchMs: number };

/** Every shared-app launch of this run so far (global setup empties the file at the run's start). */
export function launchRecords(): LaunchRecord[] {
  if (!existsSync(LAUNCHES_FILE)) return [];
  return readFileSync(LAUNCHES_FILE, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as LaunchRecord);
}

/** Every shared-app close of this run so far (global setup empties the file at the run's start). */
export function teardownRecords(): TeardownRecord[] {
  if (!existsSync(TEARDOWNS_FILE)) return [];
  return readFileSync(TEARDOWNS_FILE, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as TeardownRecord);
}

/** Puts the page back as it was at launch: no gallery, dialog or menu, the launch theme and route. */
async function resetPage(page: Page, start: StartState): Promise<void> {
  await page.emulateMedia({ reducedMotion: null, colorScheme: null });
  await page.evaluate(() => (window as unknown as { __aftermathGallery?: (open: boolean) => void }).__aftermathGallery?.(false));
  await expect(page.getByTestId("design-gallery")).toHaveCount(0, { timeout: RESET_MS });
  const open = page.locator(OPEN_LAYERS);
  for (let i = 0; i < MAX_ESCAPES && (await open.count()) > 0; i += 1) await page.keyboard.press("Escape");
  await expect(open).toHaveCount(0, { timeout: RESET_MS });
  await page.evaluate(({ theme, scheme }) => {
    const root = document.documentElement.dataset;
    if (theme === undefined) delete root.theme;
    else root.theme = theme;
    if (scheme === undefined) delete root.scheme;
    else root.scheme = scheme;
  }, start);
  // Back Home: the route the app opened on.
  if (page.url() !== start.url) {
    await page.goto(start.url);
    await connected(page);
  }
}

/**
 * Runs a test's `shared.afterTest` cleanups, last registered first. Every one runs even when an
 * earlier one throws; what they threw comes back as one error (undefined: all of them succeeded),
 * which the fixture throws after its reset so the teardown fails.
 */
export async function runAfterTest(fns: readonly (() => void | Promise<void>)[]): Promise<AggregateError | undefined> {
  const failed: unknown[] = [];
  for (const fn of [...fns].reverse()) {
    try {
      await fn();
    } catch (error) {
      failed.push(error);
    }
  }
  return failed.length > 0 ? new AggregateError(failed, `shared.afterTest: ${failed.length} cleanup(s) failed`) : undefined;
}

export const test = base.extend<{ shared: SharedApp }, { workerApp: WorkerApp }>({
  workerApp: [
    // oxlint-disable-next-line no-empty-pattern
    async ({}, use, workerInfo) => {
      const home = seedP10Home();
      const startedAt = Date.now();
      let launched: Launched | undefined;
      try {
        launched = await launchP10(home);
        await connected(launched.page);
        mkdirSync(dirname(LAUNCHES_FILE), { recursive: true });
        appendFileSync(LAUNCHES_FILE, `${JSON.stringify({ workerIndex: workerInfo.workerIndex, launchMs: Date.now() - startedAt })}\n`);
        await use({ launched, home, start: await startState(launched.page) });
      } finally {
        let left: number[] = [];
        if (launched !== undefined) {
          const closed = await closeAndVerify(launched);
          left = closed.left;
          mkdirSync(dirname(TEARDOWNS_FILE), { recursive: true });
          const rec: TeardownRecord = { workerIndex: workerInfo.workerIndex, pids: closed.pids.length, left, forced: closed.forced };
          appendFileSync(TEARDOWNS_FILE, `${JSON.stringify(rec)}\n`);
        }
        home.cleanup();
        // A worker teardown error fails the run: a shared app must leave nothing running.
        if (left.length > 0) throw new Error(`the shared app left processes running after its close (killed): ${left.join(", ")}`);
      }
    },
    { scope: "worker", timeout: WORKER_FIXTURE_MS },
  ],
  shared: async ({ workerApp }, use) => {
    const { launched, home, start } = workerApp;
    const own: (() => void | Promise<void>)[] = [];
    await resetPage(launched.page, start);
    // Every test checks that it starts where the app started: a reset that leaves anything behind
    // fails the next test on the worker, not some later assertion.
    await expectAtStart(launched.page, start);
    try {
      await use({ app: launched.app, page: launched.page, launched, home, start, afterTest: (fn) => own.push(fn) });
    } finally {
      // Every cleanup runs, then the reset; a cleanup that threw fails the teardown, so Playwright
      // replaces the worker and no later test starts on an app holding what was not removed.
      const failure = await runAfterTest(own);
      await resetPage(launched.page, start);
      if (failure !== undefined) throw failure;
    }
  },
});

export { expect };
