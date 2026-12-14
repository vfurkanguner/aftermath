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
// (test-results/shared-app-launches.jsonl).
//
// Isolation: the reset runs before and after every test, so a test never sees what the one before
// it opened. A failed test makes Playwright replace its worker, so the next test gets a new app.
// The worker's app is closed (killed after CLEANUP_MS) and its scratch home removed when the worker
// ends: every process the fixture started is gone with it (owner rule: finished tests close
// everything).
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { closeWithin, type Launched } from "./launch";
import { launchP10, seedP10Home, type P10Home } from "./phase10";
import { connected } from "./phase9";

/** The worker's app, as a test sees it. */
export type SharedApp = {
  app: ElectronApplication;
  page: Page;
  launched: Launched;
  home: P10Home;
  /** Runs once the test ends (before the reset): removes what the test itself added. */
  afterTest: (fn: () => void | Promise<void>) => void;
};

type WorkerApp = { launched: Launched; home: P10Home; start: StartState };

/** What the page looked like once connected: the reset puts it back. */
type StartState = { url: string; theme: string | undefined; scheme: string | undefined };

/** How long the worker's teardown waits for the app to quit before killing it. */
const CLEANUP_MS = 20_000;
/** The worker fixture's own time budget (launch, or teardown): outside any test's 30 s. */
const WORKER_FIXTURE_MS = 90_000;
const RESET_MS = 10_000;
/** Escapes pressed at most to close stacked dialogs and menus. */
const MAX_ESCAPES = 4;

const here = dirname(fileURLToPath(import.meta.url));
/**
 * One line per worker launch (`launchMs`): the launch no longer shows in a test's own duration, so
 * a before/after comparison from the `*-records.jsonl` files adds these back.
 */
const LAUNCHES_FILE = resolve(here, "../test-results", "shared-app-launches.jsonl");

const startState = (page: Page): Promise<StartState> =>
  page.evaluate(() => ({
    url: location.href,
    theme: document.documentElement.dataset.theme,
    scheme: document.documentElement.dataset.scheme,
  }));

/** Puts the page back as it was at launch: no gallery, dialog or menu, the launch theme and route. */
async function resetPage(page: Page, start: StartState): Promise<void> {
  await page.emulateMedia({ reducedMotion: null, colorScheme: null });
  await page.evaluate(() => (window as unknown as { __aftermathGallery?: (open: boolean) => void }).__aftermathGallery?.(false));
  await expect(page.getByTestId("design-gallery")).toHaveCount(0, { timeout: RESET_MS });
  const open = page.locator('[role="dialog"], [role="menu"], [role="alertdialog"]');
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
        if (launched !== undefined) await closeWithin(launched.app, CLEANUP_MS);
        home.cleanup();
      }
    },
    { scope: "worker", timeout: WORKER_FIXTURE_MS },
  ],
  shared: async ({ workerApp }, use) => {
    const { launched, home, start } = workerApp;
    const own: (() => void | Promise<void>)[] = [];
    await resetPage(launched.page, start);
    try {
      await use({ app: launched.app, page: launched.page, launched, home, afterTest: (fn) => own.push(fn) });
    } finally {
      for (const fn of own.reverse()) await Promise.resolve(fn()).catch(() => undefined);
      await resetPage(launched.page, start);
    }
  },
});

export { expect };
