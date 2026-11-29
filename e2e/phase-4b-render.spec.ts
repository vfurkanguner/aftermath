import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { panelOf, press, sendIn } from "./helpers/dock";
import { makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import {
  LONG_FIXTURE,
  LONG_H2,
  LONG_PRE,
  LONG_TABLES,
  launchPerf,
  openCdp,
  perfReporter,
  startFrameProbe,
  stopFrameProbe,
  type FrameReport,
} from "./helpers/perf";
import { FIXTURES_DIR, addProject, makeGitRepo } from "./helpers/project";
import { PERF_TAG, readBudgetsFile } from "./helpers/report";
import { onlyProjectId, replyHeading, seedLongThread, turnText } from "./helpers/seed";

/*
 * Task 9 (phase 4b): memoised turns and parts, one markdown parse per settled text.
 *  - long-markdown-renders-exactly: the finished `LONG_FIXTURE` reply holds absolute counts,
 *    ordered headings, table rows and fence text taken from the fixture itself, and a reopen
 *    (a fresh replay) gives the same.
 *  - giant-fence-streams-smoothly: a 2 000-line fence streams without a long task over budget.
 *  - settled-turns-do-not-rerender: a delta in the newest turn mutates no earlier turn's DOM.
 */

const { screenshot, record, writeReport, evidence } = perfReporter;
const LONG_TASKS_BUDGET_KEY = "perf-four-streams.longTasks50";

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const STREAM_DONE_TIMEOUT_MS = 90_000;
const TEST_TIMEOUT_MS = 180_000;
const GIANT_FIXTURE = "giant-fence";
const PRELOAD_TIMEOUT_MS = 30_000;
/** The in-window completion check runs this often (a timer: a hidden window may not run rAF). */
const DONE_POLL_MS = 100;
const GIANT_FENCE_LINES = 2_000;
/** Each table of `LONG_FIXTURE` has this many body rows. */
const TABLE_BODY_ROWS = 3;
/** Seeded turns before the streamed one: under `VIRTUALIZE_MIN_TURNS` (40). */
const SEEDED_TURNS = 30;
const SEEDED_DELTA_CHARS = 12;
const SEEDED_REPLY_CHARS = 1_600;
/** Past the turn count, so no seeded reply names a media path. */
const NO_MEDIA_EVERY = 1_000_000;
/** Lets late work (grants, layout, auto-scroll) in the seeded turns finish before observing. */
const SETTLE_MS = 1_500;

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") {
    await screenshot(last.page, info.title, "failure").catch(() => undefined);
  }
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

type RenderDiag = { turnRenders: number[]; highlighter: { languages: number; ready: number } };
const diag = (page: Page): Promise<RenderDiag> =>
  page.evaluate(() => (window as unknown as { __aftermathDiag: () => RenderDiag }).__aftermathDiag());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connected = (page: Page) =>
  expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });

async function perf(opts: { dataDir?: string } = {}): Promise<Launched> {
  const launched = await launchPerf(opts);
  apps.push(launched);
  return launched;
}

function dataDirOfTest(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

function repo(): string {
  const path = makeGitRepo();
  tempDirs.push(dirname(path));
  return path;
}

async function appWithProject(dataDir = dataDirOfTest()): Promise<Launched & { dataDir: string }> {
  const launched = await perf({ dataDir });
  await connected(launched.page);
  await addProject(launched, repo());
  return { ...launched, dataDir };
}

const draftPanels = (page: Page): Locator => page.locator('[data-testid="chat-panel"][data-panel-kind="draft"]');
const rowOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);
const assistantIn = (panel: Locator): Locator => panel.getByTestId("message-assistant").last();

async function completedIn(panel: Locator, timeout = UI_TIMEOUT_MS): Promise<void> {
  await expect(panel.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout,
  });
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout });
}

/** Sends in the one visible draft; the thread it became. */
async function startInDraft(page: Page, text: string): Promise<string> {
  await expect(draftPanels(page)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  const panelId = (await draftPanels(page).getAttribute("data-panel-id"))!;
  const panel = page.locator(`[data-testid="chat-panel"][data-panel-id="${panelId}"]`);
  await sendIn(panel, text);
  await expect(panel).toHaveAttribute("data-thread-id", /.+/, { timeout: UI_TIMEOUT_MS });
  return (await panel.getAttribute("data-thread-id"))!;
}

/** The scripted agent's reply text for `prompt`: the fixture's text with `{{prompt}}` filled. */
function fixtureReply(fixture: string, prompt: string): string {
  const parsed = JSON.parse(readFileSync(join(FIXTURES_DIR, `${fixture}.json`), "utf8")) as {
    steps: { type: string; text?: string }[];
  };
  return parsed.steps
    .filter((s) => s.type === "text")
    .map((s) => s.text!.replaceAll("{{prompt}}", prompt))
    .join("");
}

/** The fenced code of a markdown text, in order: the absolute expectation for each rendered `pre`. */
const fencesOf = (markdown: string): { lang: string; code: string }[] =>
  [...markdown.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1]!, code: m[2]!.replace(/\n$/, "") }));

/** Everything the finished reply must hold, taken from the fixture rather than from a second rendering. */
type LongShape = {
  h2: number;
  pre: number;
  tables: number;
  headings: string[];
  tableBodyRows: number[];
  fences: string[];
};

async function longShape(reply: Locator): Promise<LongShape> {
  return reply.evaluate((root) => {
    const text = (el: Element) => (el.textContent ?? "").trim();
    return {
      h2: root.querySelectorAll("h2").length,
      pre: root.querySelectorAll("pre").length,
      tables: root.querySelectorAll("table").length,
      headings: [...root.querySelectorAll("h2")].map(text),
      tableBodyRows: [...root.querySelectorAll("table")].map((t) => t.querySelectorAll("tbody tr").length),
      fences: [...root.querySelectorAll("pre")].map((pre) => (pre as HTMLElement).innerText.replace(/\n$/, "")),
    };
  });
}

function expectLongShape(shape: LongShape, expectedFences: string[]): void {
  expect(shape.h2).toBe(LONG_H2);
  expect(shape.pre).toBe(LONG_PRE);
  expect(shape.tables).toBe(LONG_TABLES);
  expect(shape.headings).toEqual(Array.from({ length: LONG_H2 }, (_, i) => `Section ${i + 1}`));
  expect(shape.tableBodyRows).toEqual(Array.from({ length: LONG_TABLES }, () => TABLE_BODY_ROWS));
  expect(shape.fences).toEqual(expectedFences);
}

async function waitLongReply(panel: Locator, prompt: string): Promise<void> {
  await expect(assistantIn(panel)).toContainText(`Long ${prompt}:`, { timeout: UI_TIMEOUT_MS });
  await completedIn(panel, STREAM_DONE_TIMEOUT_MS);
  await expect(assistantIn(panel).locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
}

function longTasksBudget(): number {
  const budgets = readBudgetsFile() as Record<string, { max?: number }>;
  const max = budgets[LONG_TASKS_BUDGET_KEY]?.max;
  if (max === undefined) throw new Error(`budgets.json has no max for ${LONG_TASKS_BUDGET_KEY}`);
  return max;
}

// ---- tests ----

test("long-markdown-renders-exactly", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page } = await appWithProject();
  const prompt = `${LONG_FIXTURE} m`;
  const threadId = await startInDraft(page, prompt);
  const panel = panelOf(page, threadId);
  await waitLongReply(panel, prompt);
  const expectedFences = fencesOf(fixtureReply(LONG_FIXTURE, prompt)).map((f) => f.code);
  expect(expectedFences).toHaveLength(LONG_PRE);

  const live = await longShape(assistantIn(panel));
  await screenshot(page, "long-markdown-renders-exactly", "streamed");
  expectLongShape(live, expectedFences);

  // Reopen: a fresh replay, the same absolute shape.
  await press(page, "Meta+KeyW");
  await expect(page.getByTestId("empty-thread")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await rowOf(page, threadId).click();
  await expect(panelOf(page, threadId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await completedIn(panelOf(page, threadId));
  await expect(assistantIn(panelOf(page, threadId)).locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
  const reopened = await longShape(assistantIn(panelOf(page, threadId)));
  await screenshot(page, "long-markdown-renders-exactly", "reopened");
  expectLongShape(reopened, expectedFences);

  evidence("long-markdown-renders-exactly", {
    test: "long-markdown-renders-exactly",
    fixture: LONG_FIXTURE,
    expected: { h2: LONG_H2, pre: LONG_PRE, tables: LONG_TABLES, tableBodyRows: TABLE_BODY_ROWS },
    streamed: { h2: live.h2, pre: live.pre, tables: live.tables, tableBodyRows: live.tableBodyRows },
    reopened: { h2: reopened.h2, pre: reopened.pre, tables: reopened.tables, tableBodyRows: reopened.tableBodyRows },
    fencesMatchFixture: true,
  });
});

const FOLLOW_REST_SLACK_PX = 8;

test("giant-fence-streams-smoothly", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { page } = await appWithProject();
  const cdp = await openCdp(page);
  const prompt = `${GIANT_FIXTURE} g`;
  const expectedLines = fencesOf(fixtureReply(GIANT_FIXTURE, prompt))[0]!.code.split("\n");
  expect(expectedLines).toHaveLength(GIANT_FENCE_LINES);

  // The code highlighters are built in idle time after start-up (`highlighter-preload`); the
  // stream is measured only once they are ready, as in any session that has been open a while.
  await expect
    .poll(async () => (await diag(page)).highlighter, { timeout: PRELOAD_TIMEOUT_MS })
    .toMatchObject({ ready: (await diag(page)).highlighter.languages });

  await startFrameProbe(page, cdp);
  const since = await page.evaluate(() => performance.now());
  const threadId = await startInDraft(page, prompt);
  const panel = panelOf(page, threadId);
  // No Playwright locator, expectation or screenshot while the fence streams: their injected
  // scripts walk the page (accessibility and visibility checks over a 24 000-span block) and
  // would show up as the long tasks being measured. One cheap in-page check on a timer instead.
  await page.waitForFunction(
    () => {
      const turns = document.querySelectorAll("[data-turn-state]");
      return turns[turns.length - 1]?.getAttribute("data-turn-state") === "completed";
    },
    undefined,
    { polling: DONE_POLL_MS, timeout: STREAM_DONE_TIMEOUT_MS },
  );
  const frame: FrameReport = await stopFrameProbe(page, { since });
  await completedIn(panel);
  // Review R2-m1: the 400 px code box followed the newest line while the fence streamed (it starts
  // at scrollTop 0, so resting at its end proves the follow ran; Streamdown's own follow is off
  // under the pinned context, the block's effect does it).
  const box = await page.evaluate(() => {
    const bodies = document.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]');
    const body = bodies[bodies.length - 1];
    return body === undefined
      ? null
      : { top: body.scrollTop, gap: body.scrollHeight - body.scrollTop - body.clientHeight, scrollable: body.scrollHeight > body.clientHeight };
  });
  expect(box?.scrollable, "the giant fence overflows its code box").toBe(true);
  expect(box?.top, "the code box followed the stream").toBeGreaterThan(0);
  expect(box?.gap, "the code box rests at the newest line").toBeLessThan(FOLLOW_REST_SLACK_PX);
  await screenshot(page, "giant-fence-streams-smoothly", "done");

  const pre = assistantIn(panel).locator("pre");
  await expect(pre).toHaveCount(1);
  const rendered = (await pre.evaluate((el) => (el as HTMLElement).innerText)).replace(/\n$/, "").split("\n");
  const budget = longTasksBudget();
  evidence("giant-fence-streams-smoothly", {
    test: "giant-fence-streams-smoothly",
    fixture: GIANT_FIXTURE,
    expectedLines: GIANT_FENCE_LINES,
    renderedLines: rendered.length,
    longTasks50Budget: budget,
    frame,
  });
  expect(rendered).toEqual(expectedLines);
  expect(frame.longTasks50).toBeLessThanOrEqual(budget);
});

test("settled-turns-do-not-rerender", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  // Seed on a stopped app (project first), then start again on the same data dir.
  const first = await appWithProject();
  const dataDir = first.dataDir;
  await first.app.close();
  const { threadId } = seedLongThread(dataDir, {
    projectId: onlyProjectId(dataDir),
    turns: SEEDED_TURNS,
    replyChars: SEEDED_REPLY_CHARS,
    deltaChars: SEEDED_DELTA_CHARS,
    mediaEvery: NO_MEDIA_EVERY,
  });

  const { page } = await perf({ dataDir });
  await connected(page);
  while ((await page.getByTestId("dock-tab").count()) > 0) {
    const before = await page.getByTestId("dock-tab").count();
    await press(page, "Meta+KeyW");
    await expect(page.getByTestId("dock-tab")).toHaveCount(before - 1, { timeout: UI_TIMEOUT_MS });
  }
  await rowOf(page, threadId).click();
  const panel = panelOf(page, threadId);
  await expect(panel.getByRole("heading", { name: replyHeading(SEEDED_TURNS), exact: true })).toBeVisible({
    timeout: UI_TIMEOUT_MS * 3,
  });
  await expect(panel.getByTestId("message-user").filter({ hasText: turnText(SEEDED_TURNS) })).toHaveCount(1);
  await expect(panel.getByTestId("message-assistant")).toHaveCount(SEEDED_TURNS);
  await sleep(SETTLE_MS);

  // Watch every earlier reply: any child, text or attribute change is a re-render that touched the DOM.
  const watched = await panel.evaluate((root) => {
    const w = window as unknown as { __settledMutations?: { count: number; observer: MutationObserver } };
    const replies = root.querySelectorAll('[data-testid="message-assistant"]');
    const state = { count: 0, observer: new MutationObserver((records) => (state.count += records.length)) };
    for (const reply of replies) {
      state.observer.observe(reply, { subtree: true, childList: true, characterData: true, attributes: true });
    }
    w.__settledMutations = state;
    return replies.length;
  });
  expect(watched).toBe(SEEDED_TURNS);

  const rendersBefore = (await diag(page)).turnRenders;
  expect(rendersBefore).toHaveLength(SEEDED_TURNS);

  const prompt = `${LONG_FIXTURE} s`;
  await sendIn(panel, prompt);
  await expect(panel.getByTestId("message-assistant")).toHaveCount(SEEDED_TURNS + 1, { timeout: UI_TIMEOUT_MS });
  await expect(assistantIn(panel)).toContainText(`Long ${prompt}:`, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "settled-turns-do-not-rerender", "streaming");
  await completedIn(panel, STREAM_DONE_TIMEOUT_MS);
  await expect(assistantIn(panel).locator("h2")).toHaveCount(LONG_H2, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "settled-turns-do-not-rerender", "done");

  const rendersAfter = (await diag(page)).turnRenders;
  const mutations = await page.evaluate(() => {
    const w = window as unknown as { __settledMutations?: { count: number; observer: MutationObserver } };
    const state = w.__settledMutations!;
    const pending = state.observer.takeRecords().length;
    state.observer.disconnect();
    return state.count + pending;
  });
  evidence("settled-turns-do-not-rerender", {
    test: "settled-turns-do-not-rerender",
    seededTurns: SEEDED_TURNS,
    watchedReplies: watched,
    mutationsInEarlierTurns: mutations,
    rendersBefore,
    rendersAfter,
    streamedFixture: LONG_FIXTURE,
  });
  // Render counts, not DOM changes: a re-render that commits the same DOM mutates nothing, so
  // only the counter can tell a memoised turn from one that re-renders on every delta.
  expect(rendersAfter).toHaveLength(SEEDED_TURNS + 1);
  expect(rendersAfter.slice(0, SEEDED_TURNS)).toEqual(rendersBefore);
  expect(rendersAfter[SEEDED_TURNS]).toBeGreaterThan(1);
  expect(mutations).toBe(0);
});
