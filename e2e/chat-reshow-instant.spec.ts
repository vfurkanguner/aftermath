import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { readyBoard, boardTabs } from "./helpers/board";
import { panelOf, press, tabOf } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { addProject, makeGitRepo } from "./helpers/project";
import { onlyProjectId, replyHeading, seedLongThread } from "./helpers/seed";
import { launchPerf, perfReporter, rendererDiagnostics } from "./helpers/perf";

/*
 * Bug 2026-12-15: going from the Board tab to a long chat showed about 1 s of blank screen before
 * its messages. The chat's view, over the hidden-tab byte budget by itself, was let go the moment
 * the Board was shown, and the re-show replayed the whole thread before anything painted.
 *
 * Board ↔ a seeded huge chat (and a short one, for comparison): on every frame from the click on,
 * the chat shows its message rows, never the skeleton or an empty surface; the Board comes back
 * ready on its first frame too. The time from the click to the first painted message row, and the
 * renderer's thread caches, go to the evidence file.
 */

const { screenshot, record, writeReport, evidence } = perfReporter;

/** About 24 MB as UTF-16: three times the 8 MB hidden-tab budget on its own. */
const HUGE_SEED = { turns: 2_000, replyChars: 6_000, deltaChars: 3_000, mediaEvery: 1_000_000 } as const;
const SHORT_SEED = { turns: 12, replyChars: 600, deltaChars: 600, mediaEvery: 1_000_000 } as const;
const CONNECT_TIMEOUT_MS = 20_000;
const UI_TIMEOUT_MS = 10_000;
const BIG_OPEN_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 300_000;
/** How long the Board stays shown before going back (the owner looks at it a while). */
const ON_BOARD_MS = 1_500;
/** Frames sampled after each click. */
const SAMPLE_FRAMES = 30;
/** The re-show's budget, click to first painted row. */
const RESHOW_BUDGET_MS = 100;

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
  }
});
test.afterAll(() => writeReport());

const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

type Frame = { ms: number; rows: number; skeleton: boolean; board: boolean };

/**
 * Clicks `target` and samples the next `SAMPLE_FRAMES` frames, from the click event on: per frame,
 * the chat panel's painted message rows (`threadId`'s, laid out with a height), whether its
 * skeleton is up, and whether a ready board is on screen.
 */
async function clickAndSample(page: Page, target: Locator, threadId: string): Promise<Frame[]> {
  await page.evaluate(
    ({ threadId, frames }) => {
      const w = window as unknown as { __frames?: Promise<unknown> };
      w.__frames = new Promise((resolve) => {
        // The click's own frame comes first: sampling starts at the click event.
        window.addEventListener(
          "click",
          () => {
            const t0 = performance.now();
            const out: unknown[] = [];
            // Read just after the frame is painted (a task queued from the frame's callback): inside
            // the callback itself, turns still under `content-visibility: auto` measure 0.
            const afterPaint = (fn: () => void): void => {
              requestAnimationFrame(() => {
                const channel = new MessageChannel();
                channel.port1.onmessage = fn;
                channel.port2.postMessage(null);
              });
            };
            const sample = (): void => {
              const panel = document.querySelector(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
              let rows = 0;
              if (panel !== null && panel.isConnected)
                for (const el of panel.querySelectorAll("[data-turn-state]"))
                  if (el.getBoundingClientRect().height > 0) rows += 1;
              out.push({
                ms: Math.round(performance.now() - t0),
                rows,
                skeleton: panel?.querySelector('[data-testid="chat-skeleton"]') != null,
                board: document.querySelector('[data-testid="board-panel"][data-state="ready"]')?.isConnected === true,
              });
              if (out.length < frames) afterPaint(sample);
              else resolve(out);
            };
            afterPaint(sample);
          },
          { capture: true, once: true },
        );
      });
    },
    { threadId, frames: SAMPLE_FRAMES },
  );
  await target.click();
  return (await page.evaluate(() => (window as unknown as { __frames: Promise<unknown> }).__frames)) as Frame[];
}

/** Opens `threadId` from the sidebar (a cold open) and waits for its last reply. */
async function openCold(page: Page, threadId: string, turns: number): Promise<number> {
  const started = Date.now();
  await rowOf(page, threadId).click();
  await expect(panelOf(page, threadId).locator("h2", { hasText: replyHeading(turns) })).toBeVisible({
    timeout: BIG_OPEN_TIMEOUT_MS,
  });
  return Date.now() - started;
}

test("board-chat-reshow-instant", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  const setup = await launchPerf({ dataDir });
  apps.push(setup);
  await expect(setup.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(setup, repo);
  await setup.app.close();
  const projectId = onlyProjectId(dataDir);
  const huge = seedLongThread(dataDir, { projectId, ...HUGE_SEED }).threadId;
  const short = seedLongThread(dataDir, { projectId, ...SHORT_SEED }).threadId;

  const launched = await launchPerf({ dataDir });
  apps.push(launched);
  const { page } = launched;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });
  while ((await page.getByTestId("dock-tab").count()) > 0) await press(page, "Meta+KeyW");
  await expect(rowOf(page, huge)).toBeVisible({ timeout: UI_TIMEOUT_MS });

  const results: Record<string, unknown> = {};
  const sampled: Array<{ name: string; toChat: Frame[]; toBoard: Frame[] }> = [];
  for (const [name, threadId, turns] of [
    ["short", short, SHORT_SEED.turns],
    ["huge", huge, HUGE_SEED.turns],
  ] as const) {
    const coldOpenMs = await openCold(page, threadId, turns);
    // The Board, as a tab of the same group: the chat is hidden behind it.
    await page.keyboard.press("Meta+KeyB");
    await expect(readyBoard(page, projectId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    await expect(panelOf(page, threadId)).toBeHidden();
    await page.waitForTimeout(ON_BOARD_MS);
    const onBoard = (await rendererDiagnostics(page)).threads;

    const toChat = await clickAndSample(page, tabOf(page, threadId), threadId);
    await expect(panelOf(page, threadId).locator("h2", { hasText: replyHeading(turns) })).toBeVisible();
    await screenshot(page, "board-chat-reshow-instant", `${name}-reshown`);
    const toBoard = await clickAndSample(page, boardTabs(page).first(), threadId);
    const firstRow = toChat.find((f) => f.rows > 0);
    results[name] = {
      coldOpenMs,
      reshowFirstRowMs: firstRow?.ms ?? null,
      toChat,
      toBoardFirstReadyMs: toBoard.find((f) => f.board)?.ms ?? null,
      threadsOnBoard: onBoard,
    };
    sampled.push({ name, toChat, toBoard });
    // Back to an empty dock for the next chat.
    while ((await page.getByTestId("dock-tab").count()) > 0) await press(page, "Meta+KeyW");
  }
  evidence("board-chat-reshow-instant", { test: "board-chat-reshow-instant", seeds: { HUGE_SEED, SHORT_SEED }, results });

  for (const { name, toChat, toBoard } of sampled) {
    // Every frame from the click on shows the chat's rows: no blank surface, no skeleton.
    expect(toChat.every((f) => f.rows > 0), `${name}: a frame without message rows: ${JSON.stringify(toChat)}`).toBe(true);
    expect(toChat.some((f) => f.skeleton), `${name}: the skeleton showed`).toBe(false);
    expect(toChat[0]!.ms, `${name}: click to first painted row`).toBeLessThan(RESHOW_BUDGET_MS);
    // The Board comes back ready at once as well.
    expect(toBoard.every((f) => f.board), `${name}: a frame without the ready board: ${JSON.stringify(toBoard)}`).toBe(true);
  }
});
