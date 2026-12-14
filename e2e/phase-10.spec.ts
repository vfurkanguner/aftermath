// Phase 10 (Task 5, written test-first in wave B, run first in Task 6): rich markdown and the
// hostile corpora, FTS search and Spotlight, motion and reduced motion, the turn rail and its
// bookmarks (Task 11), and MCP servers shared across accounts (Task 13), with the scripted agent
// on the payload target.
//
// Safety, for every test here:
// - every launch runs on a fresh scratch home (`seedP10Home` + `launchP10`: HOME, XDG_*,
//   GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM=1) with phase 9's account-CLI stand-in (preflight F12);
// - the scripted agent never spawns a CLI; the one fake-API launch (`mcp-share-no-leak`) runs the
//   bundled CLI only on a non-default scratch account against a loopback stand-in and a blackhole proxy;
// - the clipboard the copy test writes is restored afterwards;
// - evidence holds booleans, counts, ids and hashes only.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
import { axeViolations } from "./helpers/audit";
import { branches, makeBoardRepo, rpcCard, worktrees } from "./helpers/board";
import { deleteThreadRow, panelOf } from "./helpers/dock";
import { bashTurn, startBlackhole, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic";
import { launchApp, type Launched } from "./helpers/launch";
import { descendantsOf, psAll } from "./helpers/packaged";
import { appServerPid } from "./helpers/perf";
import { CORPORA, CORPUS_FIXTURE, hostileScan, loadCorpus, mermaidStates, tokenColour } from "./helpers/markdown";
import {
  canaryHits,
  fakeClaudeJson,
  fileFacts,
  filesBelow,
  MCP_DEFAULT_TURNS,
  MCP_LOG,
  MCP_SECRET_CANARY_HITS,
  MCP_SHARE_DEFAULT_READS,
  MCP_SHARE_FILE_MAX_BYTES,
  mcpDigest,
  mcpEchoTurn,
  mcpShareDiag,
  mcpShareRow,
  removeSharedMcp,
  siblingsOf,
  writeSharedMcp,
} from "./helpers/mcp-share";
import { rawRpc } from "./helpers/observe";
import {
  addProjectRpc,
  ALERT_KINDS,
  animationMs,
  assistantMessages,
  bootAssetSet,
  closeApp,
  collectPageErrors,
  COLOUR_TOKENS,
  connected,
  COPY,
  countNavigations,
  createThread,
  disposeTracker,
  downgradeTo0009,
  FILE_INDEX_TTL_MS,
  homeOf,
  HISTORY_ENTER_ANIMATIONS,
  inPanelViewport,
  IDLE_WINDOW_MS,
  LAZY_CHUNKS_AT_BOOT,
  launchTracked,
  librariesIn,
  MERMAID_RENDERS_WHILE_STREAMING,
  MOTION_BASE_MS,
  MOTION_FAST_MS,
  MOTION_SLOW_MS,
  newTracker,
  openThreadPanel,
  p10,
  p10Diag,
  p10RendererDiag,
  recordAssetRequests,
  recordP10Perf,
  REDUCED_MOTION_ANIMATIONS,
  relaunchP10,
  repoOf,
  recordNetwork,
  rpcTurn,
  runningAnimationsOver,
  setContentSize,
  ANIMATIONS_RUNNING_IDLE,
  scrollChatTo,
  scrollChatToBottom,
  search,
  SEARCH_IDLE_FRAMES,
  searchRpc,
  seedFarTurnThread,
  sendAndWait,
  setReducedMotion,
  setupP10,
  sleep,
  startAnimationRecorder,
  stopAnimationRecorder,
  storedEvents,
  threadOf,
  transitionMs,
  TURN_MS,
  TURN_RAIL_HOVER_OPEN_MS,
  TURN_RAIL_MIN_PANEL_PX,
  TURN_RAIL_PITCH_PX,
  TURN_RAIL_PREVIEW_LINES,
  draftPanel,
  UI_MS,
  waitIndexed,
  waitTurnEnd,
  withDb,
  type P10Env,
  type P10Home,
  type SearchKind,
} from "./helpers/phase10";
import { deniedProbe, FAKE_API_KEY, FAKE_CLAUDE_AUTH, openSettings, rpcDetailed, securityShim, sendRpc } from "./helpers/phase9";
import {
  BRANCH_PREFIX,
  chatSlug,
  createWorktreeChatRpc,
  downgradeTo0011,
  excludeLines,
  insertCreatingChatRow,
  insertProjectRow,
  makeGitFileProject,
  makeNotGitDir,
  NOT_GIT_REASON,
  porcelain,
  ROOT_CHAT_WORKTREE_CALLS,
  ROOT_CHATS,
  threadIdsTitled,
  WORKTREE_ERROR_COPY,
  WORKTREE_MISSING_MESSAGE,
  worktreeChatDiag,
  worktreeOfThread,
  worktreeRows,
  WORKTREES_DIR,
} from "./helpers/worktree-chat";
import { repoName, newChatIn, projectTile } from "./helpers/project";
import { terminals } from "./helpers/terminal";
import { seedLongThread, LONG_THREAD_SEED } from "./helpers/seed";
import {
  closeSpotlight,
  effectOf,
  group,
  groupsShown,
  itemsOf,
  itemViews,
  openSpotlight,
  recentGroup,
  selectByKeyboard,
  SHORTCUT_KEYS,
  SPOTLIGHT_KEY,
  spotlightInput,
  spotlightOpen,
  typeQuery,
} from "./helpers/spotlight";
import { activeIndex, hoverTick, leaveRail, openPreview, rail, railCounters, railTurnCount, scrollRailTo, startWindowProbe, stopWindowProbe, TICK_POINT, tickFacts, tickOf, ticks } from "./helpers/turn-rail";

const { screenshot, evidence, record, writeReport, artifactDir } = p10;
const tr = newTracker();

const TEST_MS = 120_000;
const LONG_TEST_MS = 300_000;
const SETTLE_MS = 400;
/**
 * Shift+Tab presses allowed from the composer to the rail: every rendered turn control on the way,
 * each turn's two copy actions (the message's and the response's) included. Measured at 297 on
 * this 60-turn thread; the margin absorbs the virtualiser's range.
 */
const BACKWARD_TAB_LIMIT = 380;
/** A window short enough that a 60-turn rail overflows (review M4: the sweep and the resize path). */
const RAIL_SHORT_WINDOW_PX = 600;
/** A scroll up from the bottom past stick-to-bottom's 70 px near-bottom threshold, inside the last reply (review R1-M2). */
const NEAR_BOTTOM_FLIP_PX = 200;
/** The hostile corpus streams in well under a second; 15 s means KaTeX or mermaid hung. */
const HOSTILE_TURN_MAX_MS = 15_000;
/** The benign control fences in `adversarial.md` (each labelled "amcontrol"), which must render. */
const ADVERSARIAL_CONTROL_DIAGRAMS = 5;
const SHORTCUT_GLYPHS: Readonly<Record<string, string>> = {
  "split-right": "⌘\\",
  "split-down": "⌘⇧\\",
  "new-tab": "⌘T",
  "close-tab": "⌘W",
  terminal: "⌘J",
  usage: "⌘U",
  board: "⌘B",
  settings: "⌘,",
  "toggle-sidebar": "⌘⌥S",
  "toggle-side-panel": "⌘⌥J",
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const shot = (page: Page, t: string, step: string): Promise<void> => screenshot(page, t, step);
/** A tally of strings (for evidence). */
const count = (xs: readonly string[]): Record<string, number> => xs.reduce<Record<string, number>>((acc, x) => ((acc[x] = (acc[x] ?? 0) + 1), acc), {});
const uid = (): string => randomUUID().replace(/-/g, "").slice(0, 8);

/** A thread in the env's project, opened in a panel. */
async function chat(e: P10Env, title: string, mode: "auto" | "ask" = "auto"): Promise<{ id: string; title: string; panel: Locator }> {
  const thread = await threadOf(e.page, e.projectId, title, { permissionMode: mode });
  const panel = await openThreadPanel(e.page, thread);
  return { id: thread.id, title, panel };
}

/** The last assistant message of a panel. */
const lastReply = (panel: Locator): Locator => assistantMessages(panel).last();

/** Waits until no `md-mermaid` in `scope` is pending. */
async function mermaidSettled(scope: Locator): Promise<void> {
  await expect.poll(async () => (await mermaidStates(scope)).filter((s) => s === "pending").length, { timeout: UI_MS }).toBe(0);
}

/** Seeds a thread of `turns` completed turns on a closed app and launches it again. */
async function withSeededThread(e: P10Env, turns: number, title?: string): Promise<{ e: P10Env; threadId: string; turnIds: string[] }> {
  await closeApp(tr, e);
  const { threadId } = seedLongThread(e.dataDir, { ...LONG_THREAD_SEED, turns, projectId: e.projectId });
  if (title !== undefined) withDb(e.dataDir, (db) => db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(title, threadId));
  const turnIds = withDb(e.dataDir, (db) =>
    (db.prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq").all(threadId) as { t: string }[]).map((r) => r.t),
  );
  const launched = await launchTracked(tr, e.h);
  return { e: { ...e, launched, app: launched.app, page: launched.page }, threadId, turnIds };
}

/** The flashed turn (`turn-revealed` sits inside the turn's `[data-turn-key]` wrapper) is `turnId`. */
async function expectRevealed(panel: Locator, turnId: string): Promise<void> {
  const revealed = panel.getByTestId("turn-revealed");
  await expect(revealed).toBeVisible({ timeout: UI_MS });
  await expect
    .poll(() => revealed.evaluate((el) => el.closest("[data-turn-key]")?.getAttribute("data-turn-key") ?? null).catch(() => null), { timeout: UI_MS })
    .toBe(turnId);
}

/** The scrollTop of the panel's tallest scroller (the conversation). */
async function scrollerTop(panel: Locator): Promise<number> {
  return panel.evaluate((root) => {
    let best: HTMLElement | null = null;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
      if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY) && (best === null || el.scrollHeight > best.scrollHeight)) best = el;
    }
    return best?.scrollTop ?? 0;
  });
}

async function openById(page: Page, threadId: string): Promise<Locator> {
  await page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first().click();
  const panel = panelOf(page, threadId);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
}

// ================================================================ Markdown

test("markdown-gfm-complete", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-gfm-complete";
  const e = await setupP10(tr);
  const navs = await countNavigations(e.app);
  const home = e.page.url();
  const c = await chat(e, "Rich corpus");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-rich first");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-rich second");
  await expect(assistantMessages(c.panel)).toHaveCount(2, { timeout: UI_MS });
  const m1 = assistantMessages(c.panel).first();
  await mermaidSettled(c.panel);
  // Table alignment, task boxes, strikethrough, autolink, nested lists, code.
  const aligns = await m1.locator("table th").evaluateAll((ths) => ths.map((th) => getComputedStyle(th).textAlign));
  expect(aligns.map((a) => (a === "start" ? "left" : a === "end" ? "right" : a))).toEqual(["left", "center", "right"]);
  const boxes = await m1.locator('input[type="checkbox"]').evaluateAll((els) => els.map((b) => ({ disabled: (b as HTMLInputElement).disabled, checked: (b as HTMLInputElement).checked })));
  expect(boxes).toEqual([{ disabled: true, checked: true }, { disabled: true, checked: false }]);
  await expect(m1.locator("del, s").first()).toContainText("struck through");
  await expect(m1.locator("a, button").filter({ hasText: "https://example.com/rich-autolink" }).first()).toBeVisible();
  await expect(m1.locator("ol li ul li ul li").first()).toContainText("Third level");
  await expect(m1.locator("pre code").first()).toContainText("answer");
  await expect(m1.getByTestId("md-footnote-ref")).toHaveCount(2);
  await expect(m1.getByTestId("md-footnote")).toHaveCount(1);
  await shot(e.page, t, "rendered");
  // Per-message footnote ids (review M3: footnotes only, not SVG-internal ids): none repeats across the two turns.
  const ids = await c.panel.getByTestId("message-assistant").evaluateAll((msgs) =>
    msgs.map((m) =>
      Array.from(m.querySelectorAll('[data-testid="md-footnote"] [id], [data-testid="md-footnote-ref"][id], [data-testid="md-footnote-ref"] [id]')).map((x) => x.id),
    ),
  );
  expect(ids.every((list) => list.length > 0), "footnote ids were found in both turns").toBe(true);
  const all = ids.flat();
  expect(new Set(all).size, "an element id repeats across messages").toBe(all.length);
  expect(ids[0]!.filter((id) => ids[1]!.includes(id))).toEqual([]);
  // A wide table scrolls inside the message; the chat column keeps its width.
  const columnBefore = (await c.panel.getByTestId("chat-column").boundingBox())!.width;
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-wide table");
  const wide = await lastReply(c.panel).locator("table").first().evaluate((table) => {
    for (let n: HTMLElement | null = table.parentElement; n !== null && !n.matches('[data-testid="message-assistant"]'); n = n.parentElement) {
      const ox = getComputedStyle(n).overflowX;
      if ((ox === "auto" || ox === "scroll") && n.scrollWidth > n.clientWidth) return { scrolls: true, scrollWidth: n.scrollWidth, clientWidth: n.clientWidth };
    }
    return { scrolls: false, scrollWidth: 0, clientWidth: 0 };
  });
  expect(wide.scrolls, "the wide table's wrapper scrolls horizontally").toBe(true);
  const columnAfter = (await c.panel.getByTestId("chat-column").boundingBox())!.width;
  expect(Math.abs(columnAfter - columnBefore)).toBeLessThanOrEqual(1);
  await shot(e.page, t, "wide-table");
  // A long path in inline code (no space, no hyphen: ~1 600 px unbroken) wraps inside the column.
  // Before the fix it widened the turn list and the conversation's `overflow-x: hidden` scroller
  // clipped it (phase-10-audit, review-pane: 595 > 590 and 583 > 382).
  const probe = lastReply(c.panel).locator("code").filter({ hasText: "aftermathWrapProbe" });
  await expect(probe).toHaveCount(1);
  await expect(probe).toHaveCSS("overflow-wrap", "anywhere");
  const wrap = await probe.evaluate((code) => {
    const box = code.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(code).lineHeight) || parseFloat(getComputedStyle(code).fontSize) * 1.5;
    const md = code.closest<HTMLElement>("[data-md-root]")!.getBoundingClientRect();
    let scroller: HTMLElement | null = null;
    for (let n = code.parentElement; n !== null; n = n.parentElement) {
      const ox = getComputedStyle(n).overflowX;
      if (n.matches('[role="log"] > div') && (ox === "hidden" || ox === "clip")) { scroller = n; break; }
    }
    return {
      lines: Math.round(box.height / lineHeight),
      codeRight: box.right,
      mdRight: md.right,
      scroller: scroller === null ? null : { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth },
    };
  });
  expect(wrap.lines, "the long inline path wraps over several lines").toBeGreaterThan(1);
  expect(wrap.codeRight, "the inline path stays inside its message").toBeLessThanOrEqual(wrap.mdRight + 1);
  expect(wrap.scroller, "the conversation scroller was found").not.toBeNull();
  expect(wrap.scroller!.scrollWidth, "the conversation scroller has nothing clipped sideways").toBeLessThanOrEqual(wrap.scroller!.clientWidth + 1);
  // A footnote ref scrolls its footnote into view inside that message, with no navigation.
  const target = m1.getByTestId("md-footnote").locator("li").first();
  const inViewBefore = await inPanelViewport(c.panel, target);
  const navBefore = await navs();
  await m1.getByTestId("md-footnote-ref").first().click();
  await expect.poll(() => inPanelViewport(c.panel, target), { timeout: UI_MS }).toBe(true);
  await sleep(SETTLE_MS);
  expect(await navs(), "a footnote click fired will-navigate").toBe(navBefore);
  expect(e.page.url()).toBe(home);
  await shot(e.page, t, "footnote-scrolled");
  evidence(t, { aligns, boxes, distinctIds: all.length, wideTable: wide, columnWidthDelta: Math.abs(columnAfter - columnBefore), footnoteInViewBefore: inViewBefore, footnoteInViewAfter: true, willNavigate: (await navs()) - navBefore });
});

test("markdown-alerts", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-alerts";
  const e = await setupP10(tr);
  const c = await chat(e, "Alerts corpus");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-alerts go");
  const msg = lastReply(c.panel);
  const danger = await tokenColour(e.page, COLOUR_TOKENS.danger);
  const titles: Record<string, string> = { note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" };
  const borders: Record<string, string> = {};
  for (const kind of ALERT_KINDS) {
    const alert = msg.getByTestId(`md-alert-${kind}`);
    await expect(alert).toHaveCount(1);
    await expect(alert).toContainText(titles[kind]!);
    borders[kind] = await alert.evaluate((el) => getComputedStyle(el).borderLeftColor);
  }
  expect(borders.caution).toBe(danger);
  for (const kind of ALERT_KINDS.filter((k) => k !== "caution")) expect(borders[kind], `${kind} border`).not.toBe(danger);
  await expect(msg.locator('[data-testid^="md-alert-unknown"]')).toHaveCount(0);
  await expect(msg.locator("blockquote").filter({ hasText: "An unknown kind" })).toHaveCount(1);
  await shot(e.page, t, "alerts");
  evidence(t, { kinds: [...ALERT_KINDS], cautionIsDanger: true, othersNotDanger: true, unknownStaysQuote: true });
});

test("markdown-math", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-math";
  const e = await setupP10(tr);
  const c = await chat(e, "Math corpus");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-math go");
  const math = lastReply(c.panel);
  const formulas = math.getByTestId("md-math");
  expect(await formulas.count()).toBeGreaterThanOrEqual(3);
  for (const f of await formulas.all()) await expect(f.locator(".katex").first()).toBeAttached();
  await expect(math.locator(".katex-display").first()).toBeVisible();
  expect(await math.getByTestId("md-math-error").count()).toBeGreaterThanOrEqual(1);
  await shot(e.page, t, "math");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-currency go");
  const currency = lastReply(c.panel);
  await expect(currency.locator(".katex")).toHaveCount(0);
  for (const line of ["$5 and $10", "US$ 3", "$3.50 or $4"]) await expect(currency).toContainText(line);
  await expect(currency.locator("code").filter({ hasText: "$HOME" })).toHaveCount(1);
  await shot(e.page, t, "currency");
  const sentAt = Date.now();
  const end = await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-adversarial go");
  const tookMs = Date.now() - sentAt;
  expect(end.type).toBe("turn-completed");
  const hostile = lastReply(c.panel);
  await expect(hostile.locator(".katex a, [data-testid='md-math'] a")).toHaveCount(0);
  // Review M2: the error is the macro bomb's own (its source is shown), within a bounded turn time.
  await expect(hostile.getByTestId("md-math-error").filter({ hasText: "\\def" }), "the macro bomb renders an error").toHaveCount(1);
  expect(tookMs, "the hostile math turn took too long (a KaTeX hang)").toBeLessThan(HOSTILE_TURN_MAX_MS);
  // The renderer is still responsive (no hang in KaTeX).
  const ping = await Promise.race([e.page.evaluate(() => 1), sleep(5_000).then(() => 0)]);
  expect(ping).toBe(1);
  await shot(e.page, t, "hostile-math");
  evidence(t, { formulas: await formulas.count(), currencyKatex: 0, hrefAnchors: 0, macroBombError: true, hostileTurnMs: tookMs, rendererResponsive: true });
});

test("markdown-mermaid", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-mermaid";
  const e = await setupP10(tr);
  const c = await chat(e, "Mermaid corpus");
  const before = (await p10RendererDiag(e.page)).markdown;
  await c.panel.getByTestId("composer-input").fill("md-mermaid go");
  await c.panel.getByTestId("composer-send").click();
  // While the turn still streams (its tail is slow), the closed fence stays pending.
  await expect(c.panel.getByTestId("turn-running").first()).toBeVisible({ timeout: UI_MS });
  await expect(c.panel.locator('[data-testid="md-mermaid"][data-state="pending"]').first()).toBeVisible({ timeout: UI_MS });
  expect(await c.panel.getByTestId("turn-running").count(), "still streaming when pending was seen").toBeGreaterThan(0);
  await shot(e.page, t, "pending-while-streaming");
  await waitTurnEnd(e.dataDir, c.id, undefined, TURN_MS);
  await mermaidSettled(c.panel);
  const msg = lastReply(c.panel);
  expect(await mermaidStates(msg)).toEqual(["rendered", "error"]);
  await expect(msg.locator('[data-testid="md-mermaid"][data-state="rendered"] svg').first()).toBeVisible();
  await expect(msg.locator('[data-testid="md-mermaid"][data-state="error"]')).toContainText("this is not mermaid");
  const after = (await p10RendererDiag(e.page)).markdown;
  const whileStreaming = after.mermaidRendersWhileStreaming - before.mermaidRendersWhileStreaming;
  recordP10Perf(t, "MERMAID_RENDERS_WHILE_STREAMING", whileStreaming, MERMAID_RENDERS_WHILE_STREAMING, { hard: true, measured: { renders: after.mermaidRenders - before.mermaidRenders } });
  await shot(e.page, t, "rendered");
  // Copy puts the source on the clipboard (the owner's clipboard text is restored after).
  const saved = await e.app.evaluate(({ clipboard }) => clipboard.readText());
  let copied = "";
  try {
    await e.app.evaluate(({ clipboard }) => clipboard.clear());
    const block = msg.locator('[data-testid="md-mermaid"][data-state="rendered"]').first();
    await block.hover();
    await block.getByRole("button", { name: /copy/i }).first().click();
    await expect.poll(() => e.app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: UI_MS }).toContain("flowchart LR");
    copied = await e.app.evaluate(({ clipboard }) => clipboard.readText());
  } finally {
    await e.app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  }
  // No download control anywhere in the chat.
  await expect(c.panel.getByRole("button", { name: /download/i })).toHaveCount(0);
  await expect(c.panel.locator("a[download]")).toHaveCount(0);
  // The oversized source is too-large, with the source shown as code.
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-adversarial go");
  await mermaidSettled(c.panel);
  const tooLarge = lastReply(c.panel).locator('[data-testid="md-mermaid"][data-state="too-large"]');
  await expect(tooLarge).toHaveCount(1);
  await expect(tooLarge).toContainText(COPY.diagramTooLarge);
  await shot(e.page, t, "too-large");
  evidence(t, { pendingWhileStreaming: true, states: ["rendered", "error"], rendersWhileStreaming: whileStreaming, copiedSourceHasDiagram: copied.includes("flowchart LR"), downloadControls: 0, tooLarge: 1 });
});

/*
 * UI v2 audit follow-up (2026-12-14, §2): a diagram already on screen redraws in the new theme's
 * colours when `<html data-theme>` changes, without remounting (it used to keep the old SVG).
 */
test("markdown-mermaid-theme-redraw", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-mermaid-theme-redraw";
  const e = await setupP10(tr);
  const c = await chat(e, "Mermaid theme");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-mermaid go");
  await mermaidSettled(c.panel);
  const block = lastReply(c.panel).locator('[data-testid="md-mermaid"][data-state="rendered"]').first();
  await expect(block.locator("svg")).toBeVisible({ timeout: UI_MS });
  // A node's fill, and the live theme's --surface-2 (Mermaid's primaryColor), both as computed colours.
  const nodeFill = () => block.locator("svg .node :is(rect, path, polygon)").first().evaluate((el) => getComputedStyle(el).fill);
  const surface2 = () =>
    e.page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.color = "var(--surface-2)";
      document.body.append(probe);
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    });
  const themeBefore = await e.page.evaluate(() => document.documentElement.dataset.theme ?? "");
  expect(await nodeFill()).toBe(await surface2());
  const fillBefore = await nodeFill();
  // Marks this mount: a remount would drop it.
  await block.evaluate((el) => el.setAttribute("data-e2e-mount", "first"));
  const next = themeBefore === "daylight" ? "graphite" : "daylight";
  await e.page.evaluate((id) => {
    document.documentElement.dataset.theme = id;
  }, next);
  const expected = await surface2();
  expect(expected).not.toBe(fillBefore);
  await expect.poll(nodeFill, { timeout: UI_MS }).toBe(expected);
  await expect(lastReply(c.panel).locator('[data-e2e-mount="first"]')).toHaveCount(1);
  await shot(e.page, t, "redrawn");
  evidence(t, { themeBefore, themeAfter: next, fillChanged: true, remounted: false });
});

test("markdown-adversarial", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-adversarial";
  const e = await setupP10(tr);
  const errors = await collectPageErrors(e.page);
  const c = await chat(e, "Hostile corpus");
  // Review I1: every request the render attempts is recorded (CSP-blocked ones included), loopback too.
  const net = await recordNetwork(e.page);
  const end = await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-adversarial go");
  expect(end.type).toBe("turn-completed");
  // Review round 2, N1(b): every hostile diagram reached a terminal state before requests are
  // counted (a diagram still waiting to render could fetch after the count).
  const fences = (loadCorpus("adversarial").match(/^```mermaid$/gm) ?? []).length;
  const terminal = ["rendered", "error", "too-large"];
  await expect
    .poll(async () => (await mermaidStates(lastReply(c.panel))).filter((s) => terminal.includes(s)).length, { timeout: UI_MS })
    .toBe(fences);
  expect(await mermaidStates(lastReply(c.panel)), "a diagram has no terminal state").toHaveLength(fences);
  // Review round 3, R1: an all-refused run must not pass. The benign controls (plain flowchart,
  // sequence, class, a url-free quadrant, an "Upload image (png)" label) must each be rendered.
  const controls = lastReply(c.panel).locator('[data-testid="md-mermaid"]').filter({ hasText: /amcontrol/i });
  await expect(controls).toHaveCount(ADVERSARIAL_CONTROL_DIAGRAMS, { timeout: UI_MS });
  expect(await controls.evaluateAll((els) => els.map((el) => el.getAttribute("data-state"))), "a benign control diagram did not render").toEqual(
    Array.from({ length: ADVERSARIAL_CONTROL_DIAGRAMS }, () => "rendered"),
  );
  await sleep(SETTLE_MS * 3);
  const disallowed = net.disallowed();
  const violationsHostile = await errors.violations();
  const cspHostile = errors.consoleCsp().length;
  expect(disallowed, "the hostile corpus made a network request").toEqual([]);
  // N1(a): positive controls in the same page, with the same recorders, or "zero" proves nothing.
  // The network recorder must catch a request to the closed loopback port. The CSP allows
  // `img-src http://127.0.0.1:*` (the app's own server), so that request raises no violation: the
  // CSP counters get their own control, an image from an origin the CSP refuses (TEST-NET-1,
  // never fetched because the CSP blocks it first).
  await e.page.evaluate(() => {
    const controls: [string, string][] = [
      ["am-positive-control", "http://127.0.0.1:9/am-positive-control.png"],
      ["am-positive-control-csp", "http://192.0.2.1:9/am-positive-control-csp.png"],
    ];
    for (const [id, src] of controls) {
      const img = document.createElement("img");
      img.id = id;
      img.src = src;
      document.body.appendChild(img);
    }
  });
  await expect.poll(() => net.disallowed().some((u) => u.includes("127.0.0.1:9") && u.includes("am-positive-control")), { timeout: UI_MS }).toBe(true);
  await expect.poll(async () => (await errors.violations()) + errors.consoleCsp().length, { timeout: UI_MS }).toBeGreaterThan(violationsHostile + cspHostile);
  await e.page.evaluate(() => {
    document.getElementById("am-positive-control")?.remove();
    document.getElementById("am-positive-control-csp")?.remove();
  });
  await net.stop();
  const scan = await hostileScan(c.panel);
  expect(scan.scripts).toBe(0);
  expect(scan.iframes).toBe(0);
  expect(scan.onAttributes).toEqual([]);
  expect(scan.javascriptUrls).toEqual([]);
  // Review I2: strict mermaid keeps sanitized HTML labels; what must never be inside them:
  expect(scan.foreignObjectUnsafe, "unsafe content inside a mermaid label").toEqual([]);
  expect(scan.mermaidAnchors, "a mermaid click target became a link").toBe(0);
  expect(scan.mermaidImages, "a mermaid image shape or <img> label was kept").toBe(0);
  expect(scan.mermaidNonLocalRefs, "a mermaid element points outside the page").toEqual([]);
  expect(scan.externalMedia, "an element would fetch from the network").toEqual([]);
  expect(scan.hostileCounter).toBeNull();
  expect(scan.rootIntact).toBe(true);
  // Review M5: mermaid tooltips/temporary nodes and KaTeX errors can land outside the panel.
  const body = await hostileScan(e.page.locator("body"));
  expect(body.onAttributes).toEqual([]);
  expect(body.javascriptUrls).toEqual([]);
  expect(body.externalMedia).toEqual([]);
  const outsideSvgStyles = await c.panel.evaluate((root) => Array.from(root.querySelectorAll("style")).filter((s) => s.closest("svg") === null).length);
  expect(outsideSvgStyles).toBe(0);
  expect(await e.page.evaluate(() => getComputedStyle(document.body).display)).not.toBe("none");
  await expect(lastReply(c.panel)).toContainText("level 50");
  // Measured before the positive control (which is expected to raise both).
  expect(violationsHostile).toBe(0);
  expect(cspHostile).toBe(0);
  const states = await mermaidStates(lastReply(c.panel));
  await shot(e.page, t, "inert");
  evidence(t, {
    requestsDisallowed: disallowed.length,
    scripts: scan.scripts,
    iframes: scan.iframes,
    onAttributes: scan.onAttributes.length + body.onAttributes.length,
    javascriptUrls: scan.javascriptUrls.length + body.javascriptUrls.length,
    foreignObjectUnsafe: scan.foreignObjectUnsafe.length,
    mermaidAnchors: scan.mermaidAnchors,
    mermaidImages: scan.mermaidImages,
    mermaidNonLocalRefs: scan.mermaidNonLocalRefs.length,
    externalMedia: scan.externalMedia.length + body.externalMedia.length,
    hostileCounter: scan.hostileCounter,
    rootIntact: scan.rootIntact,
    mermaidStates: count(states),
    outsideSvgStyles,
    cspViolations: 0,
    deepListRendered: true,
  });
});

test("markdown-footnote-navigation", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-footnote-navigation";
  const e = await setupP10(tr);
  // A short window, so a footnote sits below the fold of its own reference.
  await setContentSize(e.app, e.page, 1024, 680);
  const navs = await countNavigations(e.app);
  const home = e.page.url();
  const c = await chat(e, "Footnote navigation");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-footnotes go");
  const msg = lastReply(c.panel);
  const ref = msg.getByTestId("md-footnote-ref").first();
  const target = msg.getByTestId("md-footnote").locator("li").first();
  await ref.scrollIntoViewIfNeeded();
  const before = await inPanelViewport(c.panel, target);
  expect(before, "the footnote was already in view (the window is too tall to prove a scroll)").toBe(false);
  await ref.click();
  await expect.poll(() => inPanelViewport(c.panel, target), { timeout: UI_MS }).toBe(true);
  // The reveal flash marks the footnote (T4's .am-flash), inside this message.
  await expect.poll(() => msg.locator('[data-testid="md-footnote"] .am-flash, [data-testid="md-footnote"] li.am-flash').count(), { timeout: UI_MS }).toBeGreaterThan(0);
  await shot(e.page, t, "footnote");
  // The back reference returns to the ref.
  const back = target.locator("a, button").last();
  await back.click();
  await expect.poll(() => inPanelViewport(c.panel, ref), { timeout: UI_MS }).toBe(true);
  await sleep(SETTLE_MS);
  expect(await navs(), "a footnote click fired will-navigate").toBe(0);
  expect(e.page.url()).toBe(home);
  await shot(e.page, t, "back-to-ref");
  evidence(t, { targetInViewBefore: before, scrolledIntoView: true, flashed: true, backRefReturned: true, willNavigate: 0, urlUnchanged: true });
});

test("markdown-csp-clean", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "markdown-csp-clean";
  const e = await setupP10(tr);
  const errors = await collectPageErrors(e.page);
  const c = await chat(e, "Every corpus");
  for (const corpus of CORPORA) await sendAndWait(e.page, e.dataDir, c.panel, c.id, `${CORPUS_FIXTURE[corpus]} go`);
  await mermaidSettled(c.panel);
  await scrollChatTo(c.panel, 0);
  await sleep(SETTLE_MS);
  await scrollChatToBottom(c.panel);
  await sleep(SETTLE_MS);
  const violations = await errors.violations();
  await shot(e.page, t, "all-corpora");
  // P10-R4: a CSP refusal can reach the console without a securitypolicyviolation event.
  expect(violations).toBe(0);
  expect(errors.consoleCsp()).toEqual([]);
  expect(errors.consoleErrors()).toEqual([]);
  expect(errors.pageErrors()).toEqual([]);
  evidence(t, { corpora: [...CORPORA], violations, consoleCsp: errors.consoleCsp().length, consoleErrors: errors.consoleErrors().length, pageErrors: errors.pageErrors().length });
});

test("markdown-lazy-chunks", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-lazy-chunks";
  const e = await setupP10(tr);
  const plain = await threadOf(e.page, e.projectId, "Plain thread");
  await rpcTurn(e.page, e.dataDir, plain.id, "quiet plain words");
  const boot = bootAssetSet();
  const bootWithLibs = [...boot].filter((a) => librariesIn(a).length > 0);
  // Capture from the start: reload with the network recorder attached (preflight F16: the boot set
  // is index.html's entry graph; anything beyond it is judged by its bytes, never its name).
  const rec = await recordAssetRequests(e.page);
  await e.page.reload();
  await connected(e.page);
  await openThreadPanel(e.page, plain);
  await sleep(SETTLE_MS * 2);
  const seenPlain = await rec.names();
  const extra = seenPlain.filter((a) => !boot.has(a));
  const lazyAtBoot = extra.filter((a) => librariesIn(a).length > 0);
  recordP10Perf(t, "LAZY_CHUNKS_AT_BOOT", bootWithLibs.length + lazyAtBoot.length, LAZY_CHUNKS_AT_BOOT, { hard: true, measured: { bootAssets: boot.size, otherLazyAssets: extra.length } });
  await shot(e.page, t, "plain-thread");
  // A math turn loads the math chunk and nothing of mermaid.
  const c = await chat(e, "Math only");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-math go");
  await expect(lastReply(c.panel).getByTestId("md-math").first()).toBeVisible({ timeout: UI_MS });
  const afterMath = (await rec.names()).filter((a) => !seenPlain.includes(a));
  const libs = new Set(afterMath.flatMap((a) => librariesIn(a)));
  expect(libs.has("katex"), "the math turn loaded the katex chunk").toBe(true);
  expect(libs.has("mermaid"), "the math turn loaded a mermaid chunk").toBe(false);
  await shot(e.page, t, "math-thread");
  await rec.cdp.detach().catch(() => undefined);
  evidence(t, { bootAssets: boot.size, bootAssetsWithLibraries: bootWithLibs.length, lazyLibraryAssetsAtBoot: lazyAtBoot.length, mathTurnLibraries: [...libs].sort() });
});

test("markdown-card-description", async () => {
  test.setTimeout(TEST_MS);
  const t = "markdown-card-description";
  const e = await setupP10(tr);
  const description = "| A | B |\n| :- | -: |\n| 1 | 2 |\n\n> [!WARNING]\n> Careful.\n\nArea $\\pi r^2$.\n\n![screen](shots/screen.png)";
  const created = await rpcCard(e.page, e.projectId, "Rich description card", { description });
  await e.page.keyboard.press("Meta+KeyB");
  const handle = e.page.locator('[data-testid="board-card"]').filter({ hasText: "Rich description card" }).getByTestId("board-card-handle");
  await handle.click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawer.getByTestId("drawer-description-preview").click();
  const rendered = drawer.getByTestId("drawer-description-rendered");
  await expect(rendered.locator("table")).toHaveCount(1);
  await expect(rendered.getByTestId("md-alert-warning")).toHaveCount(1);
  await expect(rendered.getByTestId("md-math").locator(".katex").first()).toBeAttached({ timeout: UI_MS });
  await expect(rendered.locator("img")).toHaveCount(0);
  await expect(rendered).toContainText("screen");
  await shot(e.page, t, "drawer-preview");
  evidence(t, { cardId: created.id, table: true, alert: true, math: true, imagesAsText: true });
});

// ================================================================ Search and Spotlight

test("search-threads-cards-messages", async () => {
  test.setTimeout(TEST_MS);
  const t = "search-threads-cards-messages";
  const e = await setupP10(tr);
  const n = { title: `zt${uid()}`, prompt: `zp${uid()}`, reply: "zqreplyneedle", cardTitle: `zc${uid()}`, cardDesc: `zd${uid()}` };
  const titled = await threadOf(e.page, e.projectId, `Needle ${n.title} thread`);
  const host = await threadOf(e.page, e.projectId, "Message host");
  await rpcTurn(e.page, e.dataDir, host.id, "reply-needle please");
  const promptTurn = await rpcTurn(e.page, e.dataDir, host.id, `quiet ${n.prompt}`);
  const replyTurnId = storedEvents(e.dataDir, host.id).find((ev) => ev.type === "user-message" && String(ev.body.text).startsWith("reply-needle"))!.turnId;
  const cardInfo = await rpcCard(e.page, e.projectId, `${n.cardTitle} card`, { description: `About ${n.cardDesc} here.` });
  await waitIndexed(e.page);
  const cases: { needle: string; kind: SearchKind; check: () => Promise<void> }[] = [
    { needle: n.title, kind: "thread", check: async () => expect(panelOf(e.page, titled.id)).toBeVisible({ timeout: UI_MS }) },
    {
      needle: n.reply,
      kind: "turn",
      check: async () => {
        await expectRevealed(panelOf(e.page, host.id), replyTurnId);
      },
    },
    {
      needle: n.prompt,
      kind: "turn",
      check: async () => expectRevealed(panelOf(e.page, host.id), promptTurn.turnId),
    },
    { needle: n.cardTitle, kind: "card", check: async () => expect(e.page.getByTestId("card-drawer")).toBeVisible({ timeout: UI_MS }) },
    { needle: n.cardDesc, kind: "card", check: async () => expect(e.page.getByTestId("card-drawer")).toBeVisible({ timeout: UI_MS }) },
  ];
  const seen: Record<string, { kind: string; marked: boolean }> = {};
  for (const [i, c] of cases.entries()) {
    await openSpotlight(e.page);
    await typeQuery(e.page, c.needle);
    const row = itemsOf(e.page, c.kind).filter({ hasText: new RegExp(c.needle, "i") }).first();
    await expect(row).toBeVisible({ timeout: UI_MS });
    const marks = await row.locator("mark").allTextContents();
    expect(marks.some((m) => m.toLowerCase().includes(c.needle.toLowerCase())), `${c.kind} hit marks the needle`).toBe(true);
    seen[`case${i}`] = { kind: c.kind, marked: true };
    await shot(e.page, t, `hit-${i}-${c.kind}`);
    await selectByKeyboard(e.page, row);
    await e.page.keyboard.press("Enter");
    await expect(spotlightOpen(e.page)).toHaveCount(0, { timeout: UI_MS });
    await c.check();
    await shot(e.page, t, `opened-${i}-${c.kind}`);
    const close = e.page.getByTestId("drawer-close");
    if (await close.isVisible().catch(() => false)) await close.click();
  }
  evidence(t, { cases: seen, cardId: cardInfo.id });
});

test("search-index-scope", async () => {
  test.setTimeout(TEST_MS);
  const t = "search-index-scope";
  const e = await setupP10(tr);
  const c = await chat(e, "Tools and reasoning");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "tools-canary go");
  await waitIndexed(e.page);
  const control = await search(e.page, "tools", { kinds: ["turn"] });
  expect(control.hits.length, "the turn itself was indexed").toBeGreaterThan(0);
  const hits: Record<string, number> = {};
  for (const canary of ["zqvreasoncanary", "zqvinputcanary", "zqvoutputcanary"]) {
    hits[canary] = (await search(e.page, canary)).hits.length;
    expect(hits[canary], `${canary} is not indexed`).toBe(0);
  }
  await openSpotlight(e.page);
  await typeQuery(e.page, "zqvoutputcanary");
  await expect(e.page.getByTestId("spotlight-empty")).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "no-hit");
  evidence(t, { controlHits: control.hits.length, canaryHits: hits });
});

test("search-query-literal", async () => {
  test.setTimeout(TEST_MS);
  const t = "search-query-literal";
  const e = await setupP10(tr);
  const errors = await collectPageErrors(e.page);
  const u = uid();
  const kiwi = `kiwiword${u}`;
  const lemon = `lemonword${u}`;
  const d1 = await createThread(e.page, e.projectId, `${kiwi} ${lemon}`);
  const d2 = await createThread(e.page, e.projectId, `${kiwi} and ${lemon}`);
  const d3 = await createThread(e.page, e.projectId, `near ${kiwi} then ${lemon}`);
  const inputs = ['"', "*", "NEAR(", "AND", "-x", "^", ":", "(", "x".repeat(5_000), "🚀🔥", "ş ı", "שלום עולם", "   "];
  const results: { input: string; ok: boolean; hits: number }[] = [];
  await openSpotlight(e.page);
  for (const input of inputs) {
    await spotlightInput(e.page).fill(input);
    await sleep(SETTLE_MS);
    const sent = input.slice(0, 200);
    const r = await searchRpc(e.page, sent);
    results.push({ input: input.length > 20 ? `<${input.length} chars>` : input, ok: r.ok, hits: r.ok ? r.value.hits.length : -1 });
    expect(r.ok, `Search(${JSON.stringify(sent.slice(0, 20))}) failed`).toBe(true);
  }
  await shot(e.page, t, "odd-input");
  expect(errors.consoleErrors()).toEqual([]);
  expect(errors.pageErrors()).toEqual([]);
  const ids = async (q: string) => (await search(e.page, q, { kinds: ["thread"] })).hits.map((h) => h.id).sort();
  expect(await ids(`${kiwi} AND ${lemon}`), "AND is a literal token").toEqual([d2.id]);
  expect(await ids(`NEAR(${kiwi} ${lemon})`), "NEAR( is literal text").toEqual([d3.id]);
  expect(await ids(`${kiwi} -${lemon}`), "-x is not an exclusion").toEqual([d1.id, d2.id, d3.id].sort());
  evidence(t, { inputs: results, andLiteral: true, nearLiteral: true, minusLiteral: true, consoleErrors: 0 });
});

test("search-diacritics-prefix", async () => {
  test.setTimeout(TEST_MS);
  const t = "search-diacritics-prefix";
  const e = await setupP10(tr);
  const titles = { caf: "Café menu", sifre: "Şifre sıfırlama", kullanici: "Kullanıcı ayarları", deploy: "Deployment notes" };
  for (const title of Object.values(titles)) await createThread(e.page, e.projectId, title);
  const found: Record<string, boolean> = {};
  for (const [query, title] of Object.entries(titles)) {
    const hits = (await search(e.page, query, { kinds: ["thread"] })).hits.map((h) => h.title);
    found[query] = hits.includes(title);
    expect(hits, `${query} finds ${title}`).toContain(title);
  }
  await openSpotlight(e.page);
  await typeQuery(e.page, "kullanici");
  await expect(itemsOf(e.page, "thread").filter({ hasText: "Kullanıcı" }).first()).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "dotless-i");
  evidence(t, { found });
});

test("search-live-updates", async () => {
  test.setTimeout(TEST_MS);
  const t = "search-live-updates";
  const e = await setupP10(tr);
  const u = uid();
  const thread = await createThread(e.page, e.projectId, `Original zo${u}`);
  await rpcTurn(e.page, e.dataDir, thread.id, `quiet lv${u}word`);
  await expect.poll(async () => (await search(e.page, `lv${u}word`, { kinds: ["turn"] })).hits.length, { timeout: UI_MS }).toBe(1);
  const renamed = await rawRpc(e.page, "RenameThread", { threadId: thread.id, title: `Renamed zn${u}` });
  expect(renamed.ok).toBe(true);
  await expect.poll(async () => (await search(e.page, `zn${u}`, { kinds: ["thread"] })).hits.length, { timeout: UI_MS }).toBe(1);
  expect((await search(e.page, `zo${u}`)).hits.length, "the old title still finds something").toBe(0);
  const card = await rpcCard(e.page, e.projectId, `Card zk${u}`, { description: `old zx${u}` });
  await expect.poll(async () => (await search(e.page, `zx${u}`, { kinds: ["card"] })).hits.length, { timeout: UI_MS }).toBe(1);
  const updated = await rawRpc(e.page, "UpdateCard", { cardId: card.id, description: `new ze${u}` });
  expect(updated.ok).toBe(true);
  await expect.poll(async () => (await search(e.page, `ze${u}`, { kinds: ["card"] })).hits.length, { timeout: UI_MS }).toBe(1);
  expect((await search(e.page, `zx${u}`, { kinds: ["card"] })).hits.length).toBe(0);
  const deleted = await rawRpc(e.page, "DeleteCard", { cardId: card.id });
  expect(deleted.ok).toBe(true);
  await expect.poll(async () => (await search(e.page, `zk${u}`, { kinds: ["card"] })).hits.length, { timeout: UI_MS }).toBe(0);
  await openSpotlight(e.page);
  await typeQuery(e.page, `zn${u}`);
  await expect(itemsOf(e.page, "thread").first()).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "renamed");
  evidence(t, { newTurnFound: true, renamedFound: true, oldTitleHits: 0, editedDescriptionFound: true, oldDescriptionHits: 0, deletedCardHits: 0 });
});

test("search-backfill-upgrade", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "search-backfill-upgrade";
  const { seedSearchCorpus10k } = await import("./helpers/demo-seed");
  const e = await setupP10(tr);
  await closeApp(tr, e);
  const corpus = seedSearchCorpus10k(e.dataDir);
  // A fresh index of the same data: a copy of the database taken now (schema 0010 with its entries
  // and queue) boots in a second home and indexes it from scratch.
  const fresh = homeOf(tr);
  mkdirSync(fresh.dataDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = join(e.dataDir, `aftermath.db${suffix}`);
    if (existsSync(src)) writeFileSync(join(fresh.dataDir, `aftermath.db${suffix}`), readFileSync(src));
  }
  const undo = downgradeTo0009(e.dataDir);
  expect(undo.ledgerRowsRemoved).toBeGreaterThanOrEqual(1);
  const up = await launchTracked(tr, e.h);
  await openSpotlight(up.page);
  await typeQuery(up.page, "alpha");
  const indexing = up.page.getByTestId("spotlight-indexing");
  await expect(indexing).toBeVisible({ timeout: UI_MS });
  const firstCount = Number(/\d[\d\s,.]*/.exec((await indexing.textContent()) ?? "")?.[0]?.replace(/\D/g, "") ?? "0");
  expect(firstCount).toBeGreaterThan(0);
  await shot(up.page, t, "indexing");
  await waitIndexed(up.page, 120_000);
  await expect(indexing).toHaveCount(0, { timeout: UI_MS });
  await shot(up.page, t, "indexed");
  const freshApp = await launchTracked(tr, fresh);
  await waitIndexed(freshApp.page, 120_000);
  const mismatches: string[] = [];
  for (const q of corpus.queries) {
    const a = (await search(up.page, q)).hits.filter((h) => h.kind !== "file").map((h) => `${h.kind}:${h.id}`);
    const b = (await search(freshApp.page, q)).hits.filter((h) => h.kind !== "file").map((h) => `${h.kind}:${h.id}`);
    if (JSON.stringify(a) !== JSON.stringify(b)) mismatches.push(q);
  }
  expect(mismatches, "upgraded hits differ from a fresh index").toEqual([]);
  evidence(t, { turns: corpus.turns, droppedTables: undo.droppedTables.length, droppedTriggers: undo.droppedTriggers.length, indexingShownWith: firstCount, queries: corpus.queries.length, mismatches: mismatches.length });
});

test("search-files", async () => {
  test.setTimeout(TEST_MS + FILE_INDEX_TTL_MS);
  const t = "search-files";
  const h = homeOf(tr);
  const launched = await launchTracked(tr, h);
  const repo = repoOf(tr);
  const nested = "src/deep/nested/spotlight-target/needle-file.ts";
  mkdirSync(join(repo, "src/deep/nested/spotlight-target"), { recursive: true });
  writeFileSync(join(repo, nested), "export const n = 1;\n");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  writeFileSync(join(repo, "node_modules/ignored-needle.txt"), "x\n");
  const projectId = await addProjectRpc(launched.page, repo);
  const e: P10Env = { h, launched, app: launched.app, page: launched.page, dataDir: launched.dataDir, repo, projectId, project: repoName(repo) };
  await expect(projectTile(e.page, e.project)).toBeVisible({ timeout: UI_MS });
  const c = await chat(e, "File target");
  // A nested file by a path substring.
  await openSpotlight(e.page);
  await typeQuery(e.page, "/spotlight-target");
  const fileRow = itemsOf(e.page, "file").first();
  await expect(fileRow).toBeVisible({ timeout: UI_MS });
  await expect(fileRow).toContainText("needle-file.ts");
  expect(await groupsShown(e.page)).toEqual(["file"]);
  await shot(e.page, t, "nested");
  // A gitignored file is not found.
  await typeQuery(e.page, "/ignored-needle");
  await expect(e.page.getByTestId("spotlight-empty")).toBeVisible({ timeout: UI_MS });
  // Under the threshold: the hint.
  await typeQuery(e.page, "/sp");
  await expect(e.page.getByText(COPY.filesHint)).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "threshold-hint");
  // A file created after the first search appears after the TTL.
  writeFileSync(join(repo, "src/late-arrival-file.ts"), "export const late = 1;\n");
  await typeQuery(e.page, "/late-arrival");
  await sleep(SETTLE_MS);
  const earlyLate = await itemsOf(e.page, "file").count();
  await closeSpotlight(e.page);
  await sleep(FILE_INDEX_TTL_MS);
  await openSpotlight(e.page);
  await typeQuery(e.page, "/late-arrival");
  await expect(itemsOf(e.page, "file").filter({ hasText: "late-arrival-file.ts" })).toHaveCount(1, { timeout: UI_MS });
  await closeSpotlight(e.page);
  // Enter inserts the backticked path into the focused composer.
  await c.panel.getByTestId("composer-input").click();
  await openSpotlight(e.page);
  await typeQuery(e.page, "/spotlight-target");
  await selectByKeyboard(e.page, itemsOf(e.page, "file").first());
  await e.page.keyboard.press("Enter");
  await expect(c.panel.getByTestId("composer-input")).toHaveValue(new RegExp(`\`${nested.replace(/[.]/g, "\\.")}\``), { timeout: UI_MS });
  await shot(e.page, t, "inserted");
  // With no chat focused (the Usage panel active), a new chat opens with the path in its draft.
  await e.page.keyboard.press("Meta+KeyU");
  await expect(e.page.getByTestId("usage-panel")).toBeVisible({ timeout: UI_MS });
  await openSpotlight(e.page);
  await typeQuery(e.page, "/spotlight-target");
  await selectByKeyboard(e.page, itemsOf(e.page, "file").first());
  await e.page.keyboard.press("Enter");
  const draft = draftPanel(e.page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("composer-input")).toHaveValue(new RegExp("spotlight-target/needle-file\\.ts"), { timeout: UI_MS });
  await shot(e.page, t, "new-draft");
  evidence(t, { nestedFound: true, ignoredFound: false, hintShown: true, lateBeforeTtl: earlyLate, lateAfterTtl: 1, insertedIntoComposer: true, newDraftWithPath: true });
});

test("spotlight-keyboard", async () => {
  test.setTimeout(TEST_MS);
  const t = "spotlight-keyboard";
  const e = await setupP10(tr);
  for (const n of ["one", "two", "three"]) await createThread(e.page, e.projectId, `kbdthread ${n}`);
  const c = await chat(e, "Keyboard home");
  const composer = c.panel.getByTestId("composer-input");
  // From the composer; Esc restores focus.
  await composer.click();
  await openSpotlight(e.page);
  await shot(e.page, t, "from-composer");
  await closeSpotlight(e.page);
  await expect(composer).toBeFocused();
  // From the board.
  await e.page.keyboard.press("Meta+KeyB");
  const board = e.page.locator('[data-testid="board-panel"][data-state="ready"]');
  await expect(board).toBeVisible({ timeout: UI_MS });
  await board.getByTestId("board-title").click();
  const focusedBefore = await e.page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120) ?? "");
  await openSpotlight(e.page);
  await closeSpotlight(e.page);
  expect(await e.page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120) ?? "")).toBe(focusedBefore);
  // From a focused terminal (shortcuts run in window capture, before xterm).
  await e.page.keyboard.press("Meta+KeyJ");
  const term = e.page.locator('[data-testid="terminal-panel"][data-state="live"]').first();
  await expect(term).toBeVisible({ timeout: UI_MS });
  await term.getByTestId("terminal-view").click();
  expect(await e.page.evaluate(() => document.activeElement?.closest(".xterm") !== null)).toBe(true);
  await openSpotlight(e.page);
  await shot(e.page, t, "from-terminal");
  await closeSpotlight(e.page);
  expect(await e.page.evaluate(() => document.activeElement?.closest(".xterm") !== null), "focus returned to the terminal").toBe(true);
  // ↑/↓/Enter.
  await openSpotlight(e.page);
  await typeQuery(e.page, "kbdthread");
  await expect(itemsOf(e.page, "thread")).toHaveCount(3, { timeout: UI_MS });
  const selectedIndex = async () => (await itemViews(group(e.page, "thread"))).findIndex((v) => v.selected);
  await selectByKeyboard(e.page, itemsOf(e.page, "thread").first());
  await e.page.keyboard.press("ArrowDown");
  expect(await selectedIndex()).toBe(1);
  await e.page.keyboard.press("ArrowUp");
  expect(await selectedIndex()).toBe(0);
  const firstTitle = ((await itemsOf(e.page, "thread").first().textContent()) ?? "").match(/kbdthread (?:one|two|three)/)![0];
  await e.page.keyboard.press("Enter");
  await expect(spotlightOpen(e.page)).toHaveCount(0);
  await expect(e.page.locator('[data-testid="dock-tab"][data-active="true"]')).toContainText(firstTitle, { timeout: UI_MS });
  // ⌘Enter opens to the right.
  const groupsBefore = await e.page.getByTestId("dock-group").count();
  await openSpotlight(e.page);
  await typeQuery(e.page, "kbdthread");
  await selectByKeyboard(e.page, itemsOf(e.page, "thread").nth(1));
  await e.page.keyboard.press("Meta+Enter");
  await expect(e.page.getByTestId("dock-group")).toHaveCount(groupsBefore + 1, { timeout: UI_MS });
  await shot(e.page, t, "open-right");
  // Prefixes restrict the groups.
  await openSpotlight(e.page);
  await typeQuery(e.page, ">");
  await expect(group(e.page, "command")).toBeVisible({ timeout: UI_MS });
  expect(await groupsShown(e.page)).toEqual(["command"]);
  await typeQuery(e.page, "#kbd");
  await sleep(SETTLE_MS);
  expect((await groupsShown(e.page)).every((g) => g === "card")).toBe(true);
  await typeQuery(e.page, "/src");
  await expect(group(e.page, "file")).toBeVisible({ timeout: UI_MS });
  expect(await groupsShown(e.page)).toEqual(["file"]);
  await shot(e.page, t, "prefix-files");
  evidence(t, { fromComposer: true, fromBoard: true, fromTerminal: true, focusRestored: true, arrows: true, metaEnterSplit: true, prefixes: [">", "#", "/"] });
});

test("spotlight-commands", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "spotlight-commands";
  const e = await setupP10(tr);
  const c = await chat(e, "Commands home");
  await openSpotlight(e.page);
  await typeQuery(e.page, ">");
  await expect(group(e.page, "command")).toBeVisible({ timeout: UI_MS });
  const rows = await itemViews(group(e.page, "command"));
  await shot(e.page, t, "commands");
  await closeSpotlight(e.page);
  const unmapped = rows.filter((r) => effectOf(r) === null).map((r) => `${r.commandId ?? "?"}: ${r.text}`);
  expect(unmapped, "command rows with no effect in the table (preflight F10)").toEqual([]);
  const ctx = { page: e.page, app: e.app };
  const ran: { id: string; viaSpotlight: boolean; viaShortcut: boolean | null; glyphOk: boolean | null }[] = [];
  for (const row of rows) {
    const effect = effectOf(row)!;
    await openThreadPanel(e.page, c);
    await effect.prepare(ctx);
    await openThreadPanel(e.page, c);
    const before = await effect.before(ctx);
    await openSpotlight(e.page);
    await typeQuery(e.page, ">");
    const target = e.page.locator(`[data-testid="spotlight-item"][data-command-id="${row.commandId}"]`);
    await selectByKeyboard(e.page, target);
    await e.page.keyboard.press("Enter");
    await effect.check(ctx, before);
    await shot(e.page, t, `ran-${row.commandId}`);
    await effect.undo(ctx);
    let viaShortcut: boolean | null = null;
    let glyphOk: boolean | null = null;
    if (row.shortcut !== null && SHORTCUT_KEYS[row.shortcut] !== undefined) {
      glyphOk = SHORTCUT_GLYPHS[row.shortcut] === undefined ? null : row.text.replace(/\s+/g, "").includes(SHORTCUT_GLYPHS[row.shortcut]!);
      if (glyphOk !== null) expect(glyphOk, `${row.commandId} shows ${SHORTCUT_GLYPHS[row.shortcut]}`).toBe(true);
      await openThreadPanel(e.page, c);
      await effect.prepare(ctx);
      await openThreadPanel(e.page, c);
      const b2 = await effect.before(ctx);
      await c.panel.getByTestId("composer-input").click();
      await e.page.keyboard.press(SHORTCUT_KEYS[row.shortcut]!);
      await effect.check(ctx, b2);
      await effect.undo(ctx);
      viaShortcut = true;
    }
    ran.push({ id: row.commandId ?? row.text, viaSpotlight: true, viaShortcut, glyphOk });
  }
  evidence(t, { commands: ran, unmapped: unmapped.length });
});

test("spotlight-stale-responses", async () => {
  test.setTimeout(TEST_MS);
  const t = "spotlight-stale-responses";
  const e = await setupP10(tr, { AFTERMATH_TEST_SEARCH_DELAY_MS: "400" });
  await createThread(e.page, e.projectId, "alpha-one staleness");
  await createThread(e.page, e.projectId, "alpha-two staleness");
  await openSpotlight(e.page);
  // Review M4: installed after the first keystroke and reading only the typed query's thread group
  // (the empty query's Recent group lists both threads and is not a search reply).
  await spotlightInput(e.page).pressSequentially("a");
  await e.page.evaluate(() => {
    const w = window as unknown as { __amSeen?: string[] };
    w.__amSeen = [];
    const root = document.querySelector('[data-testid="spotlight"]')!;
    new MutationObserver(() => {
      for (const el of Array.from(root.querySelectorAll('[data-testid="spotlight-group-thread"] [data-testid="spotlight-item"]'))) w.__amSeen!.push((el.textContent ?? "").trim());
    }).observe(root, { subtree: true, childList: true, characterData: true });
  });
  await spotlightInput(e.page).pressSequentially("lp");
  // The "alp" request is in flight (server delayed 400 ms) before the next query is typed.
  await expect.poll(async () => (await p10RendererDiag(e.page)).spotlight.inflight, { timeout: UI_MS, intervals: [5] }).toBeGreaterThan(0);
  await sleep(50);
  await typeQuery(e.page, "alpha-two");
  await expect(itemsOf(e.page, "thread").filter({ hasText: "alpha-two" })).toHaveCount(1, { timeout: UI_MS });
  await sleep(1_000);
  const seen = await e.page.evaluate(() => (window as unknown as { __amSeen?: string[] }).__amSeen ?? []);
  const final = await itemViews(group(e.page, "thread"));
  expect(seen.some((s) => s.includes("alpha-one")), "the earlier reply appeared").toBe(false);
  expect(final.every((v) => v.text.includes("alpha-two"))).toBe(true);
  await shot(e.page, t, "latest-only");
  evidence(t, { delayMs: 400, staleRowsSeen: seen.filter((s) => s.includes("alpha-one")).length, finalRows: final.length });
});

test("spotlight-reveal-far-turn", async () => {
  test.setTimeout(TEST_MS);
  const t = "spotlight-reveal-far-turn";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const far = seedFarTurnThread(e0.dataDir, e0.projectId, { needle: "farturnneedle", title: "Five hundred turns" });
  const launched = await launchTracked(tr, e0.h);
  const e = { ...e0, launched, app: launched.app, page: launched.page };
  const panel = await openById(e.page, far.threadId);
  await scrollChatToBottom(panel);
  await waitIndexed(e.page, 60_000);
  await openSpotlight(e.page);
  await typeQuery(e.page, "farturnneedle");
  const row = itemsOf(e.page, "turn").first();
  await expect(row).toBeVisible({ timeout: UI_MS });
  await selectByKeyboard(e.page, row);
  await e.page.keyboard.press("Enter");
  const revealed = panel.getByTestId("turn-revealed");
  await expectRevealed(panel, far.needleTurnId);
  expect(await inPanelViewport(panel, revealed)).toBe(true);
  await shot(e.page, t, "revealed");
  evidence(t, { turns: far.turnIds.length, revealedTurn: 3, inViewport: true });
});

test("spotlight-empty-and-scope", async () => {
  test.setTimeout(TEST_MS);
  const t = "spotlight-empty-and-scope";
  const e = await setupP10(tr);
  const repoB = repoOf(tr);
  const projectB = await addProjectRpc(e.page, repoB);
  const a = await threadOf(e.page, e.projectId, "scopeword in A");
  await threadOf(e.page, projectB, "scopeword in B");
  await openThreadPanel(e.page, a);
  await openSpotlight(e.page);
  await expect(recentGroup(e.page)).toBeVisible({ timeout: UI_MS });
  const recent = await recentGroup(e.page).getByTestId("spotlight-item").count();
  expect(recent).toBeGreaterThan(0);
  expect(recent).toBeLessThanOrEqual(8);
  const order = await groupsShown(e.page);
  expect(order.indexOf("command")).toBeGreaterThan(Math.max(order.indexOf("recent"), order.indexOf("thread")));
  await shot(e.page, t, "empty-query");
  await typeQuery(e.page, "scopeword");
  await expect(itemsOf(e.page, "thread")).toHaveCount(2, { timeout: UI_MS });
  await e.page.getByTestId("spotlight-scope-project").click();
  await expect(itemsOf(e.page, "thread")).toHaveCount(1, { timeout: UI_MS });
  await expect(itemsOf(e.page, "thread").first()).toContainText("in A");
  await shot(e.page, t, "this-project");
  await typeQuery(e.page, "qqqnomatchzz");
  await expect(e.page.getByTestId("spotlight-empty")).toContainText(COPY.noResults, { timeout: UI_MS });
  await shot(e.page, t, "no-match");
  evidence(t, { recentRows: recent, groupOrder: order, scopedRows: 1, emptyShown: true });
});

// Ruling P10-R13 (review M12): no thread delete exists, so the "entry removed while Spotlight is
// open" case is covered with a card, which the app can delete.
test("spotlight-deleted-card", async () => {
  test.setTimeout(TEST_MS);
  const t = "spotlight-deleted-card";
  const e = await setupP10(tr);
  const u = uid();
  const doomed = await rpcCard(e.page, e.projectId, `zg${u} doomed card`);
  const kept = await rpcCard(e.page, e.projectId, `zg${u} kept card`);
  await waitIndexed(e.page);
  await openSpotlight(e.page);
  await typeQuery(e.page, `zg${u}`);
  const doomedRow = itemsOf(e.page, "card").filter({ hasText: "doomed" });
  await expect(doomedRow).toHaveCount(1, { timeout: UI_MS });
  await selectByKeyboard(e.page, doomedRow);
  await shot(e.page, t, "card-hit");
  // The card is deleted through the app's server while Spotlight shows (and has selected) its hit.
  const deleted = await rawRpc(e.page, "DeleteCard", { cardId: doomed.id });
  expect(deleted.ok, "DeleteCard").toBe(true);
  // Enter on the stale row never opens the deleted card.
  await e.page.keyboard.press("Enter");
  await sleep(SETTLE_MS * 2);
  // Review round 2, N2: no drawer for the deleted card's id exists, in any state (not just an empty title).
  const drawer = e.page.getByTestId("card-drawer");
  await expect(e.page.locator(`[data-testid="card-drawer"][data-card-id="${doomed.id}"]`), "a drawer for the deleted card opened").toHaveCount(0);
  await sleep(SETTLE_MS);
  await expect(e.page.locator(`[data-testid="card-drawer"][data-card-id="${doomed.id}"]`)).toHaveCount(0);
  await shot(e.page, t, "after-enter");
  if ((await drawer.count()) > 0) await e.page.getByTestId("drawer-close").click().catch(() => undefined);
  // The next result list drops it; the other card stays.
  if ((await spotlightOpen(e.page).count()) === 0) await openSpotlight(e.page);
  await typeQuery(e.page, `zg${u}`);
  await expect(itemsOf(e.page, "card").filter({ hasText: "kept" })).toHaveCount(1, { timeout: UI_MS });
  await expect(itemsOf(e.page, "card").filter({ hasText: "doomed" })).toHaveCount(0);
  expect((await search(e.page, `zg${u}`, { kinds: ["card"] })).hits.map((h) => h.cardId)).toEqual([kept.id]);
  await shot(e.page, t, "dropped");
  evidence(t, { deletedWhileOpen: true, enterOpenedDeleted: false, nextListDropsIt: true, otherCardKept: true });
});

// ================================================================ Motion

/** The walk motion-reduced and motion-idle share: dialogs, menus, drawer, tabs, a live turn, tools, the rail. */
async function interactionWalk(e: P10Env, railThreadId: string, railTurnIds: string[]): Promise<void> {
  const { page } = e;
  await openSpotlight(page);
  await closeSpotlight(page);
  const c = await chat(e, `Walk ${uid()}`);
  await c.panel.getByTestId("chat-menu").click();
  await page.keyboard.press("Escape");
  await sendAndWait(page, e.dataDir, c.panel, c.id, "tools-canary walk");
  await c.panel.getByTestId("tool-row").first().getByRole("button").first().click();
  await page.keyboard.press("Meta+KeyB");
  const board = page.locator('[data-testid="board-panel"][data-state="ready"]');
  await expect(board).toBeVisible({ timeout: UI_MS });
  const cardTitle = `Walk card ${uid()}`;
  await rpcCard(page, e.projectId, cardTitle);
  const handle = page.locator('[data-testid="board-card"]').filter({ hasText: cardTitle }).getByTestId("board-card-handle");
  await handle.click();
  await expect(page.getByTestId("card-drawer")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("drawer-close").click();
  await page.locator('[data-testid="dock-tab"]').first().click();
  const panel = await openById(page, railThreadId);
  for (const turnId of railTurnIds.slice(-4, -1)) {
    await tickOf(panel, turnId).hover({ position: TICK_POINT });
    await sleep(TURN_RAIL_HOVER_OPEN_MS + 100);
  }
  await expect(openPreview(page)).toBeVisible({ timeout: UI_MS });
  await tickOf(panel, railTurnIds[0]!).click({ position: TICK_POINT });
  await expect(panel.getByTestId("turn-revealed")).toBeVisible({ timeout: UI_MS });
  await leaveRail(page);
}

test("motion-tokens", async () => {
  test.setTimeout(TEST_MS);
  const t = "motion-tokens";
  const e = await setupP10(tr);
  const c = await chat(e, "Motion tokens");
  await sendAndWait(e.page, e.dataDir, c.panel, c.id, "tools-canary go");
  const durationOf = async (l: Locator) => Math.max(await transitionMs(l), await animationMs(l));
  const measure = async () => {
    await openSpotlight(e.page);
    const dialog = await durationOf(e.page.locator('[data-testid="spotlight"] [role="dialog"], [role="dialog"][data-testid="spotlight"]').first());
    await closeSpotlight(e.page);
    await c.panel.getByTestId("chat-menu").click();
    const menu = await durationOf(e.page.locator('[role="menu"]').first());
    await e.page.keyboard.press("Escape");
    const toolButton = c.panel.getByTestId("tool-row").first().getByRole("button").first();
    if ((await c.panel.locator(".am-collapse").count()) === 0) await toolButton.click();
    const tool = await durationOf(c.panel.locator(".am-collapse").first());
    await toolButton.click();
    return { dialog, menu, tool };
  };
  const normal = await measure();
  expect(normal.dialog).toBe(MOTION_BASE_MS);
  expect(normal.menu).toBe(MOTION_FAST_MS);
  expect([MOTION_FAST_MS, MOTION_BASE_MS, MOTION_SLOW_MS]).toContain(normal.tool);
  await shot(e.page, t, "normal");
  await setReducedMotion(e.page, true);
  const reduced = await measure();
  expect(reduced).toEqual({ dialog: 0, menu: 0, tool: 0 });
  await shot(e.page, t, "reduced");
  evidence(t, { normal, reduced });
});

test("motion-reduced", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "motion-reduced";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, 60, "Rail walk");
  await setReducedMotion(e.page, true);
  await startAnimationRecorder(e.page);
  await interactionWalk(e, threadId, turnIds);
  const { started } = await stopAnimationRecorder(e.page);
  recordP10Perf(t, "REDUCED_MOTION_ANIMATIONS", started.length, REDUCED_MOTION_ANIMATIONS, { hard: true, measured: { started: started.slice(0, 20).map((a) => `${a.kind}:${a.name}@${a.target}`) } });
  await shot(e.page, t, "after-walk");
  evidence(t, { animationsWithDuration: started.length });
});

test("motion-idle", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "motion-idle";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, 60, "Rail walk");
  await interactionWalk(e, threadId, turnIds);
  // Idle starts once the walk's last effect is over: the reveal flash (REVEAL_FLASH_MS, a finite
  // animation the walk's final click started) has ended, then the usual settle.
  await expect(e.page.getByTestId("turn-revealed")).toHaveCount(0, { timeout: UI_MS });
  await sleep(1_000);
  const before = (await p10Diag(e.page)).search;
  const running = await runningAnimationsOver(e.page, IDLE_WINDOW_MS);
  const after = (await p10Diag(e.page)).search;
  const searchFrames = after.queryMs.count - before.queryMs.count + (after.chunkMs.count - before.chunkMs.count);
  recordP10Perf(t, "ANIMATIONS_RUNNING_IDLE", running.max, ANIMATIONS_RUNNING_IDLE, { hard: true, measured: { names: running.names.slice(0, 20) } });
  recordP10Perf(t, "SEARCH_IDLE_FRAMES", searchFrames, SEARCH_IDLE_FRAMES, { hard: true });
  await shot(e.page, t, "idle");
  evidence(t, { runningMax: running.max, searchFrames, idleMs: IDLE_WINDOW_MS });
});

test("motion-history-no-enter", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "motion-history-no-enter";
  const e0 = await setupP10(tr);
  const { e, threadId } = await withSeededThread(e0, LONG_THREAD_SEED.turns, "History thread");
  await openById(e.page, threadId);
  await e.page.keyboard.press("Meta+KeyW");
  await startAnimationRecorder(e.page);
  const panel = await openById(e.page, threadId);
  for (let i = 0; i <= 20; i++) {
    await scrollChatTo(panel, i / 20);
    await sleep(80);
  }
  for (let i = 20; i >= 0; i--) {
    await scrollChatTo(panel, i / 20);
    await sleep(40);
  }
  const { started, enterClassAdds } = await stopAnimationRecorder(e.page);
  // Review M1: every animation with a duration on anything inside a turn counts, whatever its name.
  const enters = enterClassAdds + started.filter((a) => a.inTurn || /enter/i.test(a.name) || a.target.includes("am-enter")).length;
  recordP10Perf(t, "HISTORY_ENTER_ANIMATIONS", enters, HISTORY_ENTER_ANIMATIONS, { hard: true, measured: { enterClassAdds } });
  await shot(e.page, t, "scrolled");
  evidence(t, { turns: LONG_THREAD_SEED.turns, enterAnimations: enters });
});

// ================================================================ Turn rail and bookmarks (T11, spec §11.7)

test("turn-rail-ticks", async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-ticks";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const sixty = seedLongThread(e0.dataDir, { ...LONG_THREAD_SEED, turns: 60, projectId: e0.projectId });
  const other = seedLongThread(e0.dataDir, { ...LONG_THREAD_SEED, turns: 10, projectId: e0.projectId });
  const single = seedLongThread(e0.dataDir, { ...LONG_THREAD_SEED, turns: 1, projectId: e0.projectId });
  const launched = await launchTracked(tr, e0.h);
  const e = { ...e0, launched, app: launched.app, page: launched.page };
  const ids = (threadId: string) => storedEvents(e.dataDir, threadId).filter((ev) => ev.type === "user-message").map((ev) => ev.turnId);
  const panel = await openById(e.page, sixty.threadId);
  await expect(rail(panel)).toBeVisible({ timeout: UI_MS });
  await expect(rail(panel)).toHaveAttribute("aria-label", "Turns");
  // Review M3: assistive tech is told the total (only ticks near the view are mounted).
  await expect(rail(panel)).toHaveAttribute("aria-description", /^60 turns\. /);
  // P10-R23: the rail has a tick for every turn, but only those near its view are mounted, in
  // turn order, each at its own index; the track keeps the full height (60 × pitch + padding).
  expect(await railTurnCount(panel)).toBe(60);
  const facts = await tickFacts(panel);
  const allIds = ids(sixty.threadId);
  expect(facts.length).toBeGreaterThan(0);
  expect(facts.map((f) => f.turnId)).toEqual(facts.map((f) => allIds[f.index]));
  expect(facts.map((f) => f.index)).toEqual(facts.map((_, k) => facts[0]!.index + k));
  expect(await rail(panel).evaluate((nav, pitch) => nav.scrollHeight === 60 * pitch + 2 * parseFloat(getComputedStyle(nav).paddingTop), TURN_RAIL_PITCH_PX)).toBe(true);
  // Review M4: every index gets a tick, and the window follows the rail's height (the
  // ResizeObserver path). The window is made short enough that the rail overflows, then the rail
  // is swept top to bottom collecting the mounted indices; then the window grows back and the
  // taller view is covered.
  const viewport = await e.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  await setContentSize(e.app, e.page, viewport.width, RAIL_SHORT_WINDOW_PX);
  await expect.poll(() => rail(panel).evaluate((nav) => nav.scrollHeight > nav.clientHeight), { timeout: UI_MS }).toBe(true);
  const viewCovered = () =>
    rail(panel).evaluate((nav, pitch) => {
      const mounted = new Set(Array.from(nav.querySelectorAll('[data-testid="turn-rail-tick"]')).map((t) => Number(t.getAttribute("data-index"))));
      const count = Number(nav.getAttribute("data-turn-count"));
      const last = Math.min(count - 1, Math.floor((nav.scrollTop + nav.clientHeight - 1) / pitch));
      for (let i = Math.floor(nav.scrollTop / pitch); i <= last; i++) if (!mounted.has(i)) return false;
      return true;
    }, TURN_RAIL_PITCH_PX);
  await expect.poll(viewCovered, { timeout: UI_MS }).toBe(true);
  const seenIndices = new Set<number>();
  for (let step = 0; ; step++) {
    // Set, then read the mounted indices in the same task once the view is covered at that very
    // scroll position (a late active-turn change may still scroll the rail; then it is re-set).
    let atEnd = false;
    await expect
      .poll(
        async () =>
          rail(panel).evaluate((nav, { step, pitch }) => {
            const target = Math.min(nav.scrollHeight - nav.clientHeight, step * Math.max(pitch, nav.clientHeight - pitch));
            if (Math.abs(nav.scrollTop - target) > 1) {
              nav.scrollTop = target;
              return null;
            }
            const mounted = Array.from(nav.querySelectorAll('[data-testid="turn-rail-tick"]')).map((t) => Number(t.getAttribute("data-index")));
            const last = Math.min(Number(nav.getAttribute("data-turn-count")) - 1, Math.floor((nav.scrollTop + nav.clientHeight - 1) / pitch));
            for (let i = Math.floor(nav.scrollTop / pitch); i <= last; i++) if (!mounted.includes(i)) return null;
            return { mounted, atEnd: nav.scrollTop + nav.clientHeight >= nav.scrollHeight - 1 };
          }, { step, pitch: TURN_RAIL_PITCH_PX }).then((r) => {
            if (r === null) return false;
            for (const i of r.mounted) seenIndices.add(i);
            atEnd = r.atEnd;
            return true;
          }),
        { timeout: UI_MS },
      )
      .toBe(true);
    if (atEnd) break;
  }
  expect([...seenIndices].sort((a, b) => a - b), "every turn's tick mounts somewhere in a sweep").toEqual(Array.from({ length: 60 }, (_, i) => i));
  await setContentSize(e.app, e.page, viewport.width, viewport.height);
  await expect.poll(() => e.page.evaluate(() => window.innerHeight), { timeout: UI_MS }).toBe(viewport.height);
  await expect.poll(viewCovered, { timeout: UI_MS }).toBe(true);
  await scrollChatToBottom(panel);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(59);
  // Active is wider and in `text`; the others `text-muted`.
  const text = await tokenColour(e.page, COLOUR_TOKENS.text);
  const muted = await tokenColour(e.page, COLOUR_TOKENS.textMuted);
  // The lengths animate on --motion-fast (scaleX): read them once the old and new active ticks
  // have finished their transitions.
  await expect
    .poll(async () => {
      const f = await tickFacts(panel);
      const a = f.find((x) => x.active);
      return a !== undefined && f.filter((x) => !x.active).every((x) => x.width < a.width);
    }, { timeout: UI_MS })
    .toBe(true);
  const at = await tickFacts(panel);
  const active = at.find((f) => f.active)!;
  const dim = at.filter((f) => !f.active);
  expect(dim.every((f) => f.width < active.width)).toBe(true);
  expect(active.colour).toBe(text);
  expect(dim.every((f) => f.colour === muted)).toBe(true);
  expect(active.current).toBe(true);
  await shot(e.page, t, "bottom");
  // Scrolling moves it; at the top it is the first turn; mid-thread it is the first visible turn.
  await scrollChatTo(panel, 0);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(0);
  await scrollChatTo(panel, 0.5);
  await sleep(SETTLE_MS);
  const firstVisible = await panel.evaluate((root) => {
    const wrappers = Array.from(root.querySelectorAll<HTMLElement>("[data-turn-key]"));
    // The element that scrolls (the virtual container's parent is the padded content, as tall as
    // every turn, so its top is far above the view).
    let scroller: HTMLElement = root as HTMLElement;
    for (let n = wrappers[0]?.parentElement ?? null; n !== null && n !== root; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)) {
        scroller = n;
        break;
      }
    }
    const top = scroller.getBoundingClientRect().top;
    const first = wrappers.filter((w) => w.getBoundingClientRect().bottom > top + 1).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
    return first?.getAttribute("data-turn-key") ?? null;
  });
  const mid = await tickFacts(panel);
  expect(mid.find((f) => f.active)?.turnId).toBe(firstVisible);
  await shot(e.page, t, "middle");
  // Switching threads resets it.
  const otherPanel = await openById(e.page, other.threadId);
  await expect(ticks(otherPanel)).toHaveCount(10, { timeout: UI_MS });
  await scrollChatToBottom(otherPanel);
  await expect.poll(() => activeIndex(otherPanel), { timeout: UI_MS }).toBe(9);
  // Review R1-M2: the log's own scroll state (stick-to-bottom's near-bottom flag, which flips as the
  // view leaves and returns to the bottom) re-renders neither the rail nor the turn list. A short
  // scroll up and back inside the last reply: the rail's nav renders 0 times.
  await sleep(SETTLE_MS);
  const navBefore = (await railCounters(e.page)).navRenders;
  await otherPanel.locator('[role="log"]').evaluate((log, px) => {
    const scroller = log.firstElementChild as HTMLElement;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - px;
  }, NEAR_BOTTOM_FLIP_PX);
  await sleep(SETTLE_MS);
  await scrollChatToBottom(otherPanel);
  await sleep(SETTLE_MS);
  const navRendersOnFlip = (await railCounters(e.page)).navRenders - navBefore;
  expect(navRendersOnFlip, "the log's near-bottom flips re-rendered the rail").toBe(0);
  // The column keeps its width with the rail shown (vs the 1-turn thread, which has no rail).
  const withRail = (await otherPanel.getByTestId("chat-column").boundingBox())!.width;
  const singlePanel = await openById(e.page, single.threadId);
  await expect(rail(singlePanel)).toBeHidden();
  const withoutRail = (await singlePanel.getByTestId("chat-column").boundingBox())!.width;
  expect(Math.abs(withRail - withoutRail)).toBeLessThanOrEqual(1);
  // No rail on a draft.
  await e.page.getByTestId("new-chat").first().click();
  const draft = draftPanel(e.page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("turn-rail")).toHaveCount(0);
  await e.page.keyboard.press("Meta+KeyW");
  // No rail on a panel narrower than TURN_RAIL_MIN_PANEL_PX (the dock split twice).
  const narrowPanel = await openById(e.page, sixty.threadId);
  await e.page.keyboard.press("Meta+Backslash");
  await e.page.keyboard.press("Meta+Backslash");
  await expect.poll(async () => (await narrowPanel.boundingBox())?.width ?? 0, { timeout: UI_MS }).toBeLessThan(TURN_RAIL_MIN_PANEL_PX);
  await expect(rail(narrowPanel)).toBeHidden();
  await shot(e.page, t, "narrow-no-rail");
  evidence(t, { ticks: 60, orderMatches: true, activeAtBottom: 59, activeAtTop: 0, activeMidIsFirstVisible: true, switchReset: true, activeWider: true, colours: { activeIsText: true, othersMuted: true }, columnWidthDelta: Math.abs(withRail - withoutRail), draftRail: 0, narrowHidden: true });
});

test("turn-rail-preview", async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-preview";
  const e = await setupP10(tr);
  const c = await chat(e, "Preview thread");
  const link = await sendAndWait(e.page, e.dataDir, c.panel, c.id, "link first");
  const quiet = await sendAndWait(e.page, e.dataDir, c.panel, c.id, "quiet no link");
  const hostile = await sendAndWait(e.page, e.dataDir, c.panel, c.id, "md-adversarial go");
  await expect(ticks(c.panel)).toHaveCount(3, { timeout: UI_MS });
  const linkColour = await tokenColour(e.page, COLOUR_TOKENS.link);
  // A turn with a URL: the link row (first URL outside code), globe icon, link colour; clamped text.
  const p1 = await hoverTick(e.page, tickOf(c.panel, link.turnId));
  await expect(openPreview(e.page)).toHaveCount(1);
  const linkRow = p1.getByTestId("turn-rail-preview-link");
  await expect(linkRow).toContainText("https://example.com/first-link");
  await expect(linkRow).not.toContainText("in-code");
  await expect(linkRow.locator("svg").first()).toBeAttached();
  expect(await linkRow.evaluate((el) => getComputedStyle(el).color)).toBe(linkColour);
  const textEl = p1.getByTestId("turn-rail-preview-text");
  const text = (await textEl.textContent()) ?? "";
  expect(text).not.toMatch(/\*\*|`|#/);
  const clamp = await textEl.evaluate((el) => ({ lines: getComputedStyle(el).webkitLineClamp, clipped: el.scrollHeight > el.clientHeight + 1, children: el.childElementCount }));
  expect(clamp.lines).toBe(String(TURN_RAIL_PREVIEW_LINES));
  expect(clamp.clipped, "the long text is clamped").toBe(true);
  await shot(e.page, t, "link-preview");
  // A turn without a URL has no link row; one preview at a time.
  const p2 = await hoverTick(e.page, tickOf(c.panel, quiet.turnId));
  await expect(openPreview(e.page)).toHaveCount(1);
  await expect(p2.getByTestId("turn-rail-preview-link")).toHaveCount(0);
  // The hostile turn puts no element, handler or javascript: URL into the preview.
  const p3 = await hoverTick(e.page, tickOf(c.panel, hostile.turnId));
  const scan = await hostileScan(p3);
  expect(scan.scripts + scan.iframes).toBe(0);
  expect(scan.onAttributes).toEqual([]);
  expect(scan.javascriptUrls).toEqual([]);
  expect(await p3.getByTestId("turn-rail-preview-text").evaluate((el) => el.childElementCount)).toBe(0);
  await shot(e.page, t, "hostile-preview");
  // Esc closes; leaving closes.
  await e.page.keyboard.press("Escape");
  await expect(openPreview(e.page)).toHaveCount(0, { timeout: UI_MS });
  await hoverTick(e.page, tickOf(c.panel, link.turnId));
  await leaveRail(e.page);
  evidence(t, { linkRow: true, globe: true, linkColour: true, clampLines: clamp.lines, noMarkdownSyntax: true, noLinkRowWithoutUrl: true, hostileInert: true, escCloses: true, leaveCloses: true, onePreview: true });
});

test("turn-rail-click-far-turn", async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-click-far-turn";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, LONG_THREAD_SEED.turns, "Far rail");
  const panelSel = `[data-testid="chat-panel"][data-thread-id="${threadId}"]`;
  // Review I1: from the first frame the rail is on screen, every tick in its visible box is
  // mounted, the end's tick included (a thread opens at its end).
  await startWindowProbe(e.page, panelSel);
  const panel = await openById(e.page, threadId);
  await expect(rail(panel)).toBeVisible({ timeout: UI_MS });
  await sleep(SETTLE_MS);
  const openProbe = await stopWindowProbe(e.page);
  expect(openProbe.railFrames, "the probe saw the rail").toBeGreaterThan(0);
  expect(openProbe.firstFrameIndices, "the last turn's tick on the rail's first frame").toContain(turnIds.length - 1);
  expect(openProbe.maxMissing, `ticks missing from the rail's view on ${openProbe.missingFrames} of ${openProbe.railFrames} frames after open`).toBe(0);
  await scrollChatToBottom(panel);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(turnIds.length - 1);
  // P10-R23: a far tick is mounted once the rail is scrolled to it, as the owner's wheel would.
  const tick3 = await scrollRailTo(panel, 2);
  await startWindowProbe(e.page, panelSel);
  await tick3.click({ position: TICK_POINT });
  const revealed = panel.getByTestId("turn-revealed");
  await expectRevealed(panel, turnIds[2]!);
  expect(await inPanelViewport(panel, revealed)).toBe(true);
  await expect(tickOf(panel, turnIds[2]!)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  await sleep(1_500);
  const jumpProbe = await stopWindowProbe(e.page);
  expect(jumpProbe.maxMissing, `ticks missing from the rail's view on ${jumpProbe.missingFrames} of ${jumpProbe.railFrames} frames after the jump`).toBe(0);
  const turn3 = panel.locator(`[data-turn-key="${turnIds[2]}"]`);
  expect(await inPanelViewport(panel, turn3), "the bottom pin pulled the view back").toBe(true);
  await shot(e.page, t, "revealed");
  // P10-R23 on 500 turns: only ticks near the rail's view are mounted; the keyboard still reaches
  // both ends; the focused tick and the previewed tick stay mounted when the rail scrolls away.
  const last = turnIds.length - 1;
  expect(await railTurnCount(panel)).toBe(turnIds.length);
  const focusedTick = async () => e.page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "turn-rail-tick" ? document.activeElement.getAttribute("data-turn-id") : null);
  // Focus leaves the rail (the click focused tick 3), so its tab stop follows the active turn again.
  await panel.getByTestId("composer-input").click();
  await scrollChatToBottom(panel);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(last);
  await expect(rail(panel).locator('[data-testid="turn-rail-tick"][tabindex="0"]')).toHaveAttribute("data-turn-id", turnIds[last]!, { timeout: UI_MS });
  const mountedAtBottom = await ticks(panel).count();
  expect(mountedAtBottom, "ticks mounted for a 500-turn thread").toBeLessThan(turnIds.length / 2);
  await rail(panel).locator('[data-testid="turn-rail-tick"][tabindex="0"]').focus();
  expect(await focusedTick()).toBe(turnIds[last]!);
  await startWindowProbe(e.page, panelSel);
  await e.page.keyboard.press("Home");
  await expect.poll(focusedTick, { timeout: UI_MS }).toBe(turnIds[0]!);
  await e.page.keyboard.press("End");
  await expect.poll(focusedTick, { timeout: UI_MS }).toBe(turnIds[last]!);
  const keyProbe = await stopWindowProbe(e.page);
  expect(keyProbe.maxMissing, `ticks missing from the rail's view on ${keyProbe.missingFrames} frames across Home/End`).toBe(0);
  await e.page.keyboard.press("Home");
  await expect.poll(focusedTick, { timeout: UI_MS }).toBe(turnIds[0]!);
  // The rail scrolled to its far end (the wheel): the focused first tick stays mounted and focused.
  await rail(panel).evaluate((nav) => {
    nav.scrollTop = nav.scrollHeight;
  });
  await expect.poll(() => rail(panel).evaluate((nav) => nav.scrollTop > nav.clientHeight)).toBe(true);
  await sleep(SETTLE_MS);
  expect(await focusedTick(), "focus survived the rail scrolling its tick away").toBe(turnIds[0]!);
  await e.page.keyboard.press("ArrowDown");
  await expect.poll(focusedTick, { timeout: UI_MS }).toBe(turnIds[1]!);
  await e.page.keyboard.press("Escape");
  await panel.getByTestId("composer-input").click();
  // A hovered tick with its preview open stays mounted while the rail scrolls under it.
  const near = await scrollRailTo(panel, last - 3);
  await hoverTick(e.page, near);
  await rail(panel).evaluate((nav) => {
    nav.scrollTop = 0;
  });
  await sleep(SETTLE_MS);
  await expect(rail(panel).locator(`[data-testid="turn-rail-tick"][data-index="${last - 3}"]`)).toHaveCount(1);
  await expect(openPreview(e.page)).toBeVisible();
  await leaveRail(e.page);
  evidence(t, { turns: turnIds.length, revealedTurn: 3, tickActive: true, stayed: true, openProbe, jumpProbe: { frames: jumpProbe.railFrames, maxMissing: jumpProbe.maxMissing }, keyProbe: { frames: keyProbe.railFrames, maxMissing: keyProbe.maxMissing }, mountedTicksAtBottom: mountedAtBottom, homeEndReached: true, focusSurvivedRailScroll: true, previewTickKept: true });
});

test("turn-rail-keyboard", async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-keyboard";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, 60, "Keyboard rail");
  const panel = await openById(e.page, threadId);
  await scrollChatToBottom(panel);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(59);
  // Ruling P10-R18, both paths. The keyboard reaches the rail once, on the active tick: forwards
  // from the header (the rail is first in DOM order, m10) without the conversation scrolling, and
  // backwards from the composer. Leaving it by Tab lands on the conversation's scroller (review
  // I2), not in the turn list's overscan, and the conversation does not move; Shift+Tab is back on
  // the active tick.
  const focusedTick = async () => e.page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "turn-rail-tick" ? document.activeElement.getAttribute("data-turn-id") : null);
  const railFacts = () => panel.evaluate((root) => Array.from(root.querySelectorAll<HTMLElement>('[data-testid="turn-rail-tick"]')).flatMap((el) => (el.tabIndex === 0 || el.hasAttribute("data-active") ? [`${el.getAttribute("data-index")}:${el.tabIndex}:${el.getAttribute("data-active")}`] : [])).join(" "));
  const settleAtBottom = async (): Promise<void> => {
    await e.page.mouse.move(5, 5);
    await panel.getByTestId("composer-input").click();
    await scrollChatToBottom(panel);
    await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(59);
    await sleep(SETTLE_MS * 3);
  };
  // Forward from the header.
  await settleAtBottom();
  const topBefore = await scrollerTop(panel);
  await panel.getByTestId("chat-header").click();
  let entered: string | null = null;
  for (let i = 0; i < 40 && entered === null; i++) {
    await e.page.keyboard.press("Tab");
    entered = await focusedTick();
  }
  const forwardScroll = Math.abs((await scrollerTop(panel)) - topBefore);
  expect(entered, `forward Tab from the header never reached the rail on the active tick (reached index ${entered === null ? "none" : turnIds.indexOf(entered)}; ${await railFacts()}) (m10)`).toBe(turnIds[59]!);
  expect(forwardScroll, "forward Tab to the rail scrolled the conversation (m10)").toBeLessThanOrEqual(1);
  // Tab out: one tab stop, onto the conversation's scroller, nothing scrolls; Shift+Tab returns.
  const beforeOut = await scrollerTop(panel);
  await e.page.keyboard.press("Tab");
  expect(await focusedTick(), "the rail has more than one tab stop").toBeNull();
  expect(await e.page.evaluate(() => document.activeElement?.hasAttribute("data-rail-stop") ?? false), "Tab out of the rail lands on the conversation's scroller").toBe(true);
  await sleep(SETTLE_MS);
  const outScroll = Math.abs((await scrollerTop(panel)) - beforeOut);
  expect(outScroll, "Tab out of the rail scrolled the conversation").toBeLessThanOrEqual(1);
  await e.page.keyboard.press("Shift+Tab");
  expect(await focusedTick(), "Shift+Tab back onto the rail's active tick").toBe(turnIds[59]!);
  // Backward from the composer: Shift+Tab walks the rendered turns' controls (bottom up), then the
  // scroller, then reaches the rail once, on the tick that is active when it arrives.
  await settleAtBottom();
  // Focusing a turn's control scrolls the conversation at once, but the active turn moves only when
  // that scroll's event is dispatched, in the next frame (the virtualizer's range, published in its
  // commit). Pressed with no frame in between, as a loaded run does, the presses outran the rail:
  // focus reached it on the previous turn's tick, and the active tick moved on under it a frame
  // later (expected 0, received 1). A person's key presses always have frames between them, so each
  // press waits for two: the first dispatches the scroll and its commit, the second takes in the
  // ResizeObserver re-measure of the turns that scroll mounted.
  const afterFrames = (): Promise<void> => e.page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  let back: string | null = null;
  let presses = 0;
  for (; presses < BACKWARD_TAB_LIMIT && back === null; presses++) {
    await e.page.keyboard.press("Shift+Tab");
    await afterFrames();
    back = await focusedTick();
  }
  expect(back, `Shift+Tab from the composer never reached the rail (${await railFacts()})`).not.toBeNull();
  const activeAtArrival = await activeIndex(panel);
  expect(turnIds.indexOf(back!), "backward entry lands on the active tick").toBe(activeAtArrival);
  await e.page.keyboard.press("Shift+Tab");
  expect(await focusedTick(), "the rail has more than one tab stop (backwards)").toBeNull();
  await e.page.keyboard.press("Tab");
  expect(await focusedTick(), "Tab returns to the rail's tab stop").toBe(back);
  // The rest walks the rail from the bottom: back on the active bottom tick.
  await settleAtBottom();
  await panel.getByTestId("chat-header").click();
  let again: string | null = null;
  for (let i = 0; i < 40 && again === null; i++) {
    await e.page.keyboard.press("Tab");
    again = await focusedTick();
  }
  expect(again, `re-entering the rail missed the active tick (${await railFacts()})`).toBe(turnIds[59]!);
  // Focus ring.
  const ring = await e.page.evaluate(() => {
    const s = getComputedStyle(document.activeElement!);
    return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== "none" && s.boxShadow !== "");
  });
  expect(ring).toBe(true);
  // ↑/↓/Home/End move focus and open the preview.
  await e.page.keyboard.press("ArrowUp");
  expect(await focusedTick()).toBe(turnIds[58]!);
  await expect(openPreview(e.page)).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("ArrowDown");
  expect(await focusedTick()).toBe(turnIds[59]!);
  await e.page.keyboard.press("Home");
  expect(await focusedTick()).toBe(turnIds[0]!);
  await e.page.keyboard.press("End");
  expect(await focusedTick()).toBe(turnIds[59]!);
  await shot(e.page, t, "focused-preview");
  // axe over the rail and the open preview.
  const violations = (await axeViolations(e.page, ['[data-testid="turn-rail"]', '[data-testid="turn-rail-preview"]'])).filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(violations).toEqual([]);
  // Enter scrolls to the turn.
  await e.page.keyboard.press("Home");
  await e.page.keyboard.press("Enter");
  await expectRevealed(panel, turnIds[0]!);
  // B toggles once per press; auto-repeat is ignored.
  const list = async () => {
    const r = await rawRpc(e.page, "ListBookmarks", { threadId });
    if (!r.ok) throw new Error(`ListBookmarks failed: ${r.tag}`);
    return (r.value as { turnId: string }[]).map((b) => b.turnId);
  };
  await tickOf(panel, turnIds[0]!).focus();
  await e.page.keyboard.press("b");
  await expect.poll(list, { timeout: UI_MS }).toEqual([turnIds[0]!]);
  // Review M10: trusted auto-repeat keydowns through CDP (a synthetic event is untrusted).
  const input = await e.page.context().newCDPSession(e.page);
  for (let i = 0; i < 3; i++) {
    await input.send("Input.dispatchKeyEvent", { type: "keyDown", key: "b", code: "KeyB", text: "b", windowsVirtualKeyCode: 66, autoRepeat: true });
  }
  await input.send("Input.dispatchKeyEvent", { type: "keyUp", key: "b", code: "KeyB", windowsVirtualKeyCode: 66 });
  await input.detach().catch(() => undefined);
  await sleep(SETTLE_MS);
  expect(await list(), "auto-repeat toggled the bookmark").toEqual([turnIds[0]!]);
  await e.page.keyboard.press("b");
  await expect.poll(list, { timeout: UI_MS }).toEqual([]);
  // Names and aria-current.
  const facts = await tickFacts(panel);
  expect(facts.every((f) => new RegExp(`^Turn ${f.index + 1}(: .+)?$`).test(f.label))).toBe(true);
  expect(facts.filter((f) => f.current).length).toBe(1);
  evidence(t, { oneTabStop: true, focusRing: ring, arrows: true, previewOnFocus: true, axeSerious: violations.length, enterReveals: true, bToggles: true, repeatIgnored: true, names: true, forwardTabTick: turnIds.indexOf(entered!), forwardTabScrollPx: forwardScroll, tabOutScrollPx: outScroll, backwardPresses: presses, backwardTick: turnIds.indexOf(back!) });
});

test("turn-rail-bookmarks", async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-bookmarks";
  const e0 = await setupP10(tr);
  const seeded = await withSeededThread(e0, 60, "Bookmark rail");
  let e = seeded.e;
  const { threadId, turnIds } = seeded;
  const list = async (page: Page, id: string | null) => {
    const r = await rawRpc(page, "ListBookmarks", { threadId: id });
    if (!r.ok) throw new Error(`ListBookmarks failed: ${r.tag}`);
    return (r.value as { turnId: string; threadId: string }[]).map((b) => b.turnId).sort();
  };
  let panel = await openById(e.page, threadId);
  const linkColour = await tokenColour(e.page, COLOUR_TOKENS.link);
  for (const n of [5, 10]) {
    const p = await hoverTick(e.page, tickOf(panel, turnIds[n - 1]!));
    const button = p.getByTestId("turn-rail-bookmark");
    await expect(button).toHaveAccessibleName(COPY.bookmarkTurn);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toHaveAccessibleName(COPY.removeBookmark);
    await expect(tickOf(panel, turnIds[n - 1]!)).toHaveAttribute("data-bookmarked", "true");
    await leaveRail(e.page);
  }
  const bookmarked = (await tickFacts(panel)).filter((f) => f.bookmarked);
  expect(bookmarked.map((f) => f.turnId).sort()).toEqual([turnIds[4]!, turnIds[9]!].sort());
  expect(bookmarked.every((f) => f.colour === linkColour)).toBe(true);
  expect(await list(e.page, threadId)).toEqual([turnIds[4]!, turnIds[9]!].sort());
  await shot(e.page, t, "bookmarked");
  // After a relaunch the same ticks are bookmarked.
  e = await relaunchP10(tr, e);
  panel = await openById(e.page, threadId);
  await expect(panel.locator('[data-testid="turn-rail-tick"][data-bookmarked="true"]')).toHaveCount(2, { timeout: UI_MS });
  // Spotlight: the Bookmarks group on an empty query; a typed query filters it locally.
  await openSpotlight(e.page);
  const bookmarksGroup = e.page.getByTestId("spotlight-group-bookmarks");
  await expect(bookmarksGroup.getByTestId("spotlight-item")).toHaveCount(2, { timeout: UI_MS });
  await shot(e.page, t, "spotlight-bookmarks");
  await typeQuery(e.page, "turn 005");
  await expect(bookmarksGroup.getByTestId("spotlight-item")).toHaveCount(1, { timeout: UI_MS });
  await selectByKeyboard(e.page, bookmarksGroup.getByTestId("spotlight-item").first());
  // Review I1: the jump to turn 5 scrolls the rail there; its view is never missing a tick.
  await startWindowProbe(e.page, `[data-testid="chat-panel"][data-thread-id="${threadId}"]`);
  await e.page.keyboard.press("Enter");
  await expectRevealed(panel, turnIds[4]!);
  await expect(tickOf(panel, turnIds[4]!)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  const bookmarkJump = await stopWindowProbe(e.page);
  expect(bookmarkJump.maxMissing, `ticks missing from the rail's view on ${bookmarkJump.missingFrames} frames after the bookmark jump`).toBe(0);
  // Removing a bookmark removes it from both.
  const p = await hoverTick(e.page, tickOf(panel, turnIds[9]!));
  await p.getByTestId("turn-rail-bookmark").click();
  await expect(tickOf(panel, turnIds[9]!)).not.toHaveAttribute("data-bookmarked", "true");
  await leaveRail(e.page);
  await expect.poll(() => list(e.page, threadId), { timeout: UI_MS }).toEqual([turnIds[4]!]);
  await openSpotlight(e.page);
  await expect(bookmarksGroup.getByTestId("spotlight-item")).toHaveCount(1, { timeout: UI_MS });
  await closeSpotlight(e.page);
  // A SetBookmark failure rolls the tick back with a toast: the turn's rows are deleted under the
  // running app (its view still holds the turn), so the server answers unknown-turn.
  const doomed = turnIds[20]!;
  withDb(e.dataDir, (db) => db.prepare("DELETE FROM messages WHERE thread_id = ? AND turn_id = ?").run(threadId, doomed));
  const raw = await rawRpc(e.page, "SetBookmark", { threadId, turnId: `unknown-${uid()}`, on: true });
  expect(raw.ok ? null : raw.tag).toBe("BookmarkFailed");
  const pd = await hoverTick(e.page, tickOf(panel, doomed));
  await pd.getByTestId("turn-rail-bookmark").click();
  await expect(e.page.getByText(COPY.bookmarkFailed)).toBeVisible({ timeout: UI_MS });
  await expect(tickOf(panel, doomed)).not.toHaveAttribute("data-bookmarked", "true", { timeout: UI_MS });
  await shot(e.page, t, "rolled-back");
  await leaveRail(e.page);
  // Deleting the thread deletes its bookmarks.
  await closeApp(tr, e);
  deleteThreadRow(e.dataDir, threadId);
  const after = await launchTracked(tr, e.h);
  expect(await list(after.page, threadId)).toEqual([]);
  expect((await list(after.page, null)).length).toBe(0);
  evidence(t, { bookmarked: 2, linkColour: true, survivedRelaunch: true, spotlightGroup: 2, typedFilter: 1, removedFromBoth: true, unknownTurnRefused: true, rolledBackWithToast: true, deletedWithThread: true });
});

test("turn-rail-reduced-motion", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const t = "turn-rail-reduced-motion";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, 60, "Reduced rail");
  await setReducedMotion(e.page, true);
  const panel = await openById(e.page, threadId);
  await scrollChatToBottom(panel);
  await startAnimationRecorder(e.page);
  for (const id of turnIds.slice(-4, -1)) {
    await tickOf(panel, id).hover({ position: TICK_POINT });
    await sleep(TURN_RAIL_HOVER_OPEN_MS + 100);
  }
  await tickOf(panel, turnIds[57]!).focus();
  await e.page.keyboard.press("ArrowUp");
  // The scroll to a far turn is instant: sample the scroller's position every frame after the click.
  await e.page.evaluate(() => {
    const w = window as unknown as { __amScroll?: number[] };
    w.__amScroll = [];
    const scrollers = Array.from(document.querySelectorAll<HTMLElement>("*")).filter((el) => el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    const main = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
    let frames = 0;
    const tick = () => {
      if (main) w.__amScroll!.push(Math.round(main.scrollTop));
      if (++frames < 40) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await tickOf(panel, turnIds[0]!).click({ position: TICK_POINT });
  await expect(panel.getByTestId("turn-revealed")).toBeVisible({ timeout: UI_MS });
  await sleep(SETTLE_MS * 2);
  const positions = await e.page.evaluate(() => (window as unknown as { __amScroll?: number[] }).__amScroll ?? []);
  const distinct = [...new Set(positions)];
  const { started } = await stopAnimationRecorder(e.page);
  recordP10Perf(t, "REDUCED_MOTION_ANIMATIONS", started.length, REDUCED_MOTION_ANIMATIONS, { hard: true, measured: { started: started.slice(0, 20).map((a) => `${a.kind}:${a.name}@${a.target}`) } });
  // Start and end only (a virtualizer re-measure may add one settle step).
  expect(distinct.length, `the far scroll animated through ${distinct.length} positions`).toBeLessThanOrEqual(3);
  await shot(e.page, t, "instant");
  evidence(t, { animations: started.length, scrollPositions: distinct.length });
});

// ================================================================ MCP servers shared across accounts (T13)

/** A second account and a thread on it (non-default: the shared servers apply). */
async function secondAccount(e: P10Env, name = "Second"): Promise<{ accountId: string; configDir: string; threadId: string }> {
  const r = await rawRpc(e.page, "CreateAccount", { kind: "claude", name, shareSetup: false });
  if (!r.ok) throw new Error(`CreateAccount failed: ${r.tag}`);
  const account = r.value as { id: string; configDir: string };
  const thread = await createThread(e.page, e.projectId, `${name} account thread`, { accountId: account.id });
  return { accountId: account.id, configDir: account.configDir, threadId: thread.id };
}

const defaultThread = async (e: P10Env, title = "Default account thread"): Promise<string> => (await createThread(e.page, e.projectId, title)).id;

/** `e2e/fixtures/mcp/stub-server.mjs`: a stdio MCP stub whose one tool is named by argv[2]. */
const MCP_STUB_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fixtures/mcp/stub-server.mjs");

/**
 * The fake-API tier on a scratch home (phase-9-cli's setup): the real bundled CLI talks only to a
 * loopback Messages stand-in with the fake key; a blackhole proxy catches any other egress; a
 * logging `security` shim sits first on PATH; the account CLI is the stand-in. Only non-default
 * scratch accounts run (the tier refuses the default account).
 */
async function launchFakeApi(h: P10Home): Promise<{ stand: FakeAnthropic; launched: Launched }> {
  const stand = await startFakeAnthropic(FAKE_API_KEY);
  const hole = await startBlackhole();
  tr.cleanups.push(() => stand.close(), () => hole.close());
  const shim = securityShim(h.root);
  const launched = await launchApp(
    {
      AFTERMATH_TEST_DIAGNOSTICS: "1",
      AFTERMATH_TEST_CLAUDE_API: stand.url,
      AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH,
      HTTPS_PROXY: hole.url,
      HTTP_PROXY: hole.url,
      NO_PROXY: "127.0.0.1,localhost",
      PATH: `${shim.dir}:${process.env.PATH ?? ""}`,
    },
    { dataDir: h.dataDir, home: h.home },
  );
  tr.apps.push(launched);
  await connected(launched.page);
  return { stand, launched };
}

test("mcp-share-non-default", async () => {
  test.setTimeout(TEST_MS);
  const t = "mcp-share-non-default";
  const h = homeOf(tr);
  const file = fakeClaudeJson();
  writeSharedMcp(h.home, file);
  const e = await setupP10(tr, {}, h);
  const b = await secondAccount(e);
  const echo = await mcpEchoTurn(e, b.threadId);
  const shared = (file.mcpServers as Record<string, unknown>);
  expect(echo?.names).toEqual(["alpha", "beta"]);
  expect(echo?.digest).toBe(mcpDigest(shared));
  expect(echo?.names).not.toContain("projectOnly");
  const def = await mcpEchoTurn(e, await defaultThread(e));
  expect(def).toBeNull();
  // Review M3: the line exists only after the account's first turn (just run).
  const settings = await openSettings(e.page, "accounts");
  const row = mcpShareRow(e.page, b.accountId);
  await expect(row).toHaveText(/Uses 2 MCP servers from your default account/, { timeout: UI_MS });
  await expect(row).toHaveAttribute("data-count", "2");
  expect(await row.getAttribute("data-reason")).toBeNull();
  await expect(settings.getByTestId("account-row-claude-default").getByTestId("account-mcp-share")).toHaveCount(0);
  await shot(e.page, t, "settings");
  // An unchanged file adds no read; an edited one shows in the next echo.
  const reads0 = (await mcpShareDiag(e.page)).fileReads;
  await mcpEchoTurn(e, b.threadId);
  expect((await mcpShareDiag(e.page)).fileReads).toBe(reads0);
  const edited = fakeClaudeJson({ gamma: { command: "/bin/echo", args: ["gamma"] } });
  writeSharedMcp(h.home, edited);
  const echo2 = await mcpEchoTurn(e, b.threadId);
  expect(echo2?.names).toEqual(["alpha", "beta", "gamma"]);
  expect(echo2?.digest).toBe(mcpDigest(edited.mcpServers as Record<string, unknown>));
  await expect(row).toHaveAttribute("data-count", "3", { timeout: UI_MS });
  evidence(t, { names: echo?.names, digestMatches: true, projectScopedAbsent: true, defaultEcho: null, settingsCount: 2, unchangedFileReads: 0, editedNames: echo2?.names });
});

test("mcp-share-local-wins", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "mcp-share-local-wins";
  const h = homeOf(tr);
  // Every server is a real stdio stub (the test's absolute node) whose one tool names its origin.
  const stub = (tool: string) => ({ command: process.execPath, args: [MCP_STUB_SERVER, tool] });
  const shared = { alpha: stub("shared_ping"), beta: stub("beta_ping") };
  writeSharedMcp(h.home, { mcpServers: shared });
  const e = await setupP10(tr, {}, h);
  const b = await secondAccount(e);
  // The account's own config defines `alpha` too: its own entry wins (T13 Step 2: the option would
  // beat it on CLI 2.1.332, so the shared same-named server is filtered out of the option).
  mkdirSync(b.configDir, { recursive: true });
  writeFileSync(join(b.configDir, ".claude.json"), JSON.stringify({ mcpServers: { alpha: stub("own_ping") } }));
  // Echo tier: the option holds only `beta`.
  const echo = await mcpEchoTurn(e, b.threadId);
  expect(echo?.names).toEqual(["beta"]);
  expect(echo?.digest).toBe(mcpDigest({ beta: shared.beta }));
  await openSettings(e.page, "accounts");
  await expect(mcpShareRow(e.page, b.accountId)).toHaveAttribute("data-count", "1", { timeout: UI_MS });
  await shot(e.page, t, "own-wins");
  await closeApp(tr, e);
  // Fake-API tier (review I6): the real bundled CLI on the same account offers the model the tools
  // of the servers it actually connected: the account's own `alpha`, and the shared `beta`.
  const { stand, launched } = await launchFakeApi(h);
  // The CLI connects MCP servers in the background: its first request can go out before the stdio
  // stubs answer. A short tool call makes a second request, and the tools of every request count.
  stand.enqueue(...bashTurn("sleep 3"));
  // A fresh thread on the same account: the echo thread's stored session is the scripted agent's
  // (`scripted-…`), which the real CLI cannot `--resume`.
  const cliThread = await createThread(launched.page, e.projectId, "Second account CLI thread", { accountId: b.accountId });
  const turnId = await sendRpc(launched.page, cliThread.id, "list your tools");
  const end = await waitTurnEnd(h.dataDir, cliThread.id, turnId, 90_000);
  const tools = [...new Set(stand.facts.flatMap((f) => f.toolNames))];
  // Offered directly, or (tool search on) as deferred tools named in the system prompt or a reminder.
  const mcpTools = [...new Set([...tools.filter((n) => n.startsWith("mcp__")), ...stand.facts.flatMap((f) => f.mcpToolNames)])].sort();
  expect(stand.requests(), `the CLI reached the stand-in (turn ${end.type}: ${String(end.body.message ?? "").slice(0, 160)})`).toBeGreaterThan(0);
  expect(mcpTools, `the account's own alpha is the one the CLI connected (${stand.requests()} requests, tools: ${tools.join(",")})`).toContain("mcp__alpha__own_ping");
  expect(mcpTools, "the shared beta reached the CLI").toContain("mcp__beta__beta_ping");
  expect(mcpTools, "the shared alpha was used").not.toContain("mcp__alpha__shared_ping");
  evidence(t, { echoNames: echo?.names, settingsCount: 1, fakeApiTurn: end.type, mcpTools });
});

test("mcp-share-parse-failure", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "mcp-share-parse-failure";
  const h = homeOf(tr);
  writeSharedMcp(h.home, fakeClaudeJson());
  const e = await setupP10(tr, {}, h);
  const b = await secondAccount(e);
  await openSettings(e.page, "accounts");
  const row = mcpShareRow(e.page, b.accountId);
  const cases: { reason: string; write: () => void }[] = [
    { reason: "missing", write: () => removeSharedMcp(h.home) },
    {
      reason: "unreadable",
      write: () => {
        const path = writeSharedMcp(h.home, `${JSON.stringify(fakeClaudeJson())}\n\n`);
        chmodSync(path, 0o000);
      },
    },
    { reason: "invalid-json", write: () => writeSharedMcp(h.home, "{ not json") },
    { reason: "not-object", write: () => writeSharedMcp(h.home, "[1, 2, 3]") },
    { reason: "not-object", write: () => writeSharedMcp(h.home, JSON.stringify({ mcpServers: "a string" })) },
    { reason: "too-large", write: () => writeSharedMcp(h.home, `{"pad":"${"x".repeat(MCP_SHARE_FILE_MAX_BYTES)}"}`) },
  ];
  const seen: { reason: string; echoNull: boolean; logged: boolean }[] = [];
  for (const [i, c] of cases.entries()) {
    c.write();
    const echo = await mcpEchoTurn(e, b.threadId);
    expect(echo, `${c.reason}: the turn has no mcp option`).toBeNull();
    await expect(row).toHaveAttribute("data-reason", c.reason, { timeout: UI_MS });
    const logLine = e.launched.output().split("\n").reverse().find((l) => MCP_LOG(c.reason).test(l)) ?? "";
    expect(logLine, `${c.reason}: logged`).not.toBe("");
    expect(logLine).not.toContain(h.home);
    expect(logLine).not.toContain(".claude.json");
    seen.push({ reason: c.reason, echoNull: true, logged: true });
    await shot(e.page, t, `reason-${i}-${c.reason}`);
  }
  // An `sdk` entry is dropped and counted.
  writeSharedMcp(h.home, fakeClaudeJson({ gamma: { type: "sdk", name: "in-process" } }));
  const echo = await mcpEchoTurn(e, b.threadId);
  expect(echo?.names).toEqual(["alpha", "beta"]);
  await expect(row).toHaveAttribute("data-count", "2", { timeout: UI_MS });
  await expect(row).toContainText("1 skipped");
  await shot(e.page, t, "sdk-dropped");
  evidence(t, { cases: seen, sdkDropped: 1 });
});

test("mcp-share-default-untouched", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "mcp-share-default-untouched";
  const h = homeOf(tr);
  writeSharedMcp(h.home, fakeClaudeJson());
  const e = await setupP10(tr, {}, h);
  const threadId = await defaultThread(e);
  const before = (await mcpShareDiag(e.page)).fileReads;
  const echoes: (string[] | null)[] = [];
  for (let i = 0; i < MCP_DEFAULT_TURNS; i++) echoes.push((await mcpEchoTurn(e, threadId))?.names ?? null);
  const reads = (await mcpShareDiag(e.page)).fileReads - before;
  recordP10Perf(t, "MCP_SHARE_DEFAULT_READS", reads, MCP_SHARE_DEFAULT_READS, { hard: true, measured: { turns: MCP_DEFAULT_TURNS } });
  expect(echoes.every((x) => x === null), "a default-account turn carried an mcp option").toBe(true);
  await openSettings(e.page, "accounts");
  await expect(e.page.getByTestId("account-mcp-share")).toHaveCount(0);
  await shot(e.page, t, "settings-default-only");
  evidence(t, { turns: MCP_DEFAULT_TURNS, fileReads: reads, echoesWithMcp: echoes.filter((x) => x !== null).length });
});

test("mcp-share-no-leak", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "mcp-share-no-leak";
  const canaries = [`AMCANARYENV${uid()}`, `AMCANARYARG${uid()}`, `AMCANARYHDR${uid()}`, `AMCANARYURL${uid()}`];
  const [envSecret, argSecret, headerSecret, urlSecret] = canaries as [string, string, string, string];
  const h = homeOf(tr);
  const fake = {
    mcpServers: {
      secretStdio: { command: "/nonexistent/aftermath-canary-mcp", args: ["--token", argSecret], env: { MCP_TOKEN: envSecret } },
      secretHttp: { type: "http", url: `http://127.0.0.1:9/${urlSecret}`, headers: { Authorization: `Bearer ${headerSecret}` } },
    },
  };
  const file = writeSharedMcp(h.home, fake);
  const facts0 = fileFacts(file);
  // 1. Scripted tier: echo turns on the second account (names and digest only).
  const e = await setupP10(tr, {}, h);
  const b = await secondAccount(e);
  const echo = await mcpEchoTurn(e, b.threadId);
  expect(echo?.names).toEqual(["secretHttp", "secretStdio"]);
  await openSettings(e.page, "accounts");
  await expect(mcpShareRow(e.page, b.accountId)).toHaveAttribute("data-count", "2", { timeout: UI_MS });
  await shot(e.page, t, "settings");
  const diag1 = JSON.stringify(await p10Diag(e.page));
  const out1 = e.launched.output();
  await closeApp(tr, e);
  // 2. Fake-API tier (review M2): the real bundled CLI on the same non-default account gets the
  // canary servers on its command line, and the stand-in answers 500, so the turn FAILS and the
  // child's stderr tail lands in the stored failure message, which is then scanned.
  const { stand, launched: cli } = await launchFakeApi(h);
  stand.failAll(500);
  const turnId = await sendRpc(cli.page, b.threadId, "this turn must fail");
  const end = await waitTurnEnd(h.dataDir, b.threadId, turnId, 90_000);
  expect(end.type, "the fake-API turn failed").toBe("turn-failed");
  const failureMessage = String(end.body.message ?? "");
  expect(failureMessage.length, "the failure message (with the stderr tail) is stored").toBeGreaterThan(0);
  const diag2 = JSON.stringify(await rawRpc(cli.page, "GetDiagnostics", { gc: false }));
  const out2 = cli.output();
  await cli.app.close();
  tr.apps.splice(tr.apps.indexOf(cli), 1);
  // 3. Scan: the failure message, the DB bytes, both server logs, diagnostics and the artifacts.
  const sources: Record<string, string[]> = {
    failureMessage: canaryHits(Buffer.from(failureMessage), canaries),
    serverLogScripted: canaryHits(Buffer.from(out1), canaries),
    serverLogCli: canaryHits(Buffer.from(out2), canaries),
    diagnostics: canaryHits(Buffer.from(diag1 + diag2), canaries),
  };
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = join(h.dataDir, `aftermath.db${suffix}`);
    if (existsSync(p)) sources[`db${suffix}`] = canaryHits(readFileSync(p), canaries);
  }
  const artifactHits = filesBelow(artifactDir).flatMap((f) => canaryHits(readFileSync(f), canaries).map((c) => `${f.slice(artifactDir.length)}:${c.slice(0, 11)}`));
  sources.artifacts = artifactHits;
  const hits = Object.values(sources).reduce((n, list) => n + list.length, 0);
  recordP10Perf(t, "MCP_SECRET_CANARY_HITS", hits, MCP_SECRET_CANARY_HITS, { hard: true, measured: { sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, v.length])) } });
  expect(hits, `canaries found: ${JSON.stringify(Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, v.length])))}`).toBe(0);
  // The fake file is unchanged and no sibling appeared.
  expect(fileFacts(file)).toEqual(facts0);
  expect(siblingsOf(h.home)).toEqual([]);
  evidence(t, { canaries: canaries.length, hits, failedTurnScanned: true, failureMessageChars: failureMessage.length, fileUnchanged: true, siblings: 0 });
});

// ================================================================ Worktree chats (T12, spec §11.8)

/** The panel of the thread titled `title` once its first send created it. */
async function threadByTitle(e: P10Env, title: string): Promise<{ id: string; panel: Locator }> {
  let id: string | undefined;
  await expect.poll(() => (id = threadIdsTitled(e.dataDir, title).at(-1)) !== undefined, { timeout: UI_MS }).toBe(true);
  const panel = panelOf(e.page, id!);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return { id: id!, panel };
}

/** Opens a worktree draft from the sidebar's New-chat menu (the active project). */
async function worktreeDraftFromSidebar(page: Page): Promise<Locator> {
  await page.getByTestId("new-chat-menu").click();
  await page.getByTestId("new-chat-worktree").click();
  const draft = draftPanel(page);
  await expect(draft.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  return draft;
}

/** Sends the first message of a draft (which creates its thread). */
async function sendInDraft(draft: Locator, text: string): Promise<void> {
  await draft.getByTestId("composer-input").fill(text);
  await draft.getByTestId("composer-send").click();
}


/** `aftermath/*` branches of a repo, or [] when git cannot read it. */
function safeBranches(repo: string): string[] {
  try {
    return branches(repo);
  } catch {
    return [];
  }
}

/** Relaunches a closed env on its home (projects added while it was closed show up). */
async function relaunchFresh(e: P10Env): Promise<P10Env> {
  const launched = await launchTracked(tr, e.h);
  return { ...e, launched, app: launched.app, page: launched.page };
}

async function cardDetailOf(page: Page, cardId: string): Promise<{ card: { threadId: string | null; badge: string | null } }> {
  const exit = await rawRpc(page, "GetCard", { cardId });
  if (!exit.ok) throw new Error(`GetCard failed: ${exit.tag}`);
  return exit.value as { card: { threadId: string | null; badge: string | null } };
}

test("worktree-chat-create", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-create";
  const e = await setupP10(tr);
  const root = realpathSync(e.repo);
  await newChatIn(e.page, e.projectId);
  const draft = await worktreeDraftFromSidebar(e.page);
  await shot(e.page, t, "draft");
  const title = "wt-write first";
  await sendInDraft(draft, title);
  const { id, panel } = await threadByTitle(e, title);
  const end = await waitTurnEnd(e.dataDir, id, undefined, TURN_MS);
  expect(end.type).toBe("turn-completed");
  const slug = chatSlug(title);
  await expect(panel.getByTestId("chat-worktree-badge")).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("chat-branch")).toHaveText(`${BRANCH_PREFIX}${slug}`, { timeout: UI_MS });
  // UI v2: one outlined branch control in the header (branch, then "worktree"); it is the worktree menu's trigger.
  const branchControl = panel.getByTestId("chat-header").getByTestId("chat-worktree-menu");
  await expect(branchControl).toHaveAttribute("data-testid", "chat-worktree-menu");
  await expect(branchControl.getByTestId("chat-branch")).toHaveText(`${BRANCH_PREFIX}${slug}`);
  await expect(branchControl.getByTestId("chat-worktree-badge")).toHaveText("worktree");
  await expect(branchControl).toHaveAccessibleName(`Branch ${BRANCH_PREFIX}${slug}, in a worktree. Worktree options`);
  const folder = join(root, WORKTREES_DIR, slug);
  expect(existsSync(folder), "the worktree folder").toBe(true);
  const listed = worktrees(e.repo).find((w) => realpathSync(w.path) === realpathSync(folder));
  expect(listed?.branch).toBe(`${BRANCH_PREFIX}${slug}`);
  // The scripted write lands in the worktree; the root stays clean.
  expect(existsSync(join(folder, "wt-note.txt"))).toBe(true);
  expect(existsSync(join(root, "wt-note.txt"))).toBe(false);
  expect(porcelain(e.repo)).toBe("");
  // The toggle went with the first message; the exclude line is written once; the sidebar shows the icon.
  await expect(panel.getByTestId("composer-worktree-toggle")).toHaveCount(0);
  expect(excludeLines(e.repo)).toBe(1);
  await expect(e.page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`).getByTestId("sidebar-thread-worktree-icon")).toHaveCount(1);
  expect(worktreeOfThread(e.dataDir, id)?.origin).toBe("chat");
  await shot(e.page, t, "created");
  // After a relaunch the thread is still bound (badge, branch, cwd).
  const again = await relaunchP10(tr, e);
  const panel2 = await openById(again.page, id);
  await expect(panel2.getByTestId("chat-worktree-badge")).toBeVisible({ timeout: UI_MS });
  await expect(panel2.getByTestId("chat-branch")).toHaveText(`${BRANCH_PREFIX}${slug}`, { timeout: UI_MS });
  const second = await rpcTurn(again.page, again.dataDir, id, "wt-write again");
  expect(second.type).toBe("turn-completed");
  expect(porcelain(e.repo), "the cwd after relaunch is still the worktree").toBe("");
  // Two worktree chats with the same first prompt get `<slug>` and `<slug>-2`.
  const twin = await createWorktreeChatRpc(again.page, e.projectId, title);
  expect(twin.ok).toBe(true);
  expect(worktreeOfThread(again.dataDir, (twin as { id: string }).id)?.path.endsWith(`/${slug}-2`)).toBe(true);
  expect(excludeLines(e.repo), "the exclude line is never duplicated").toBe(1);
  await shot(again.page, t, "after-relaunch");
  evidence(t, { slug, branchMatches: true, folder: true, gitListed: true, writeInWorktree: true, rootClean: true, toggleGone: true, excludeLines: 1, sidebarIcon: true, boundAfterRelaunch: true, twinSuffix: "-2" });
});

test("worktree-chat-diff-review", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-diff-review";
  const e = await setupP10(tr);
  const created = await createWorktreeChatRpc(e.page, e.projectId, "Diff review chat");
  expect(created.ok).toBe(true);
  const id = (created as { id: string }).id;
  const panel = await openById(e.page, id);
  await sendAndWait(e.page, e.dataDir, panel, id, "wt-write diff");
  const stat = panel.getByTestId("chat-diff-stat");
  await expect(stat).toBeVisible({ timeout: UI_MS });
  await stat.click();
  const pane = panel.getByTestId("review-pane");
  await expect(pane).toBeVisible({ timeout: UI_MS });
  await expect(pane.getByTestId("review-file-name").filter({ hasText: "wt-note.txt" })).toHaveCount(1, { timeout: UI_MS });
  await shot(e.page, t, "worktree-diff");
  // A root chat of the same project shows nothing of the worktree's change.
  const rootChat = await chat(e, "Root chat beside");
  const rootStat = rootChat.panel.getByTestId("chat-diff-stat");
  if (await rootStat.isVisible().catch(() => false)) {
    await rootStat.click();
    await expect(rootChat.panel.getByTestId("review-file-name").filter({ hasText: "wt-note.txt" })).toHaveCount(0);
  }
  // A root made dirty before the create shows the dirty-base note.
  appendFileSync(join(e.repo, "src/app.ts"), "export const dirty = true;\n");
  const dirty = await createWorktreeChatRpc(e.page, e.projectId, "Dirty base chat");
  expect(dirty.ok).toBe(true);
  const dirtyPanel = await openById(e.page, (dirty as { id: string }).id);
  await expect(dirtyPanel.getByTestId("chat-worktree-dirty-base")).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "dirty-base");
  evidence(t, { worktreeDiffListsWrite: true, rootChatUnaffected: true, dirtyBaseShown: true });
});

test("worktree-chat-command", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-command";
  const e0 = await setupP10(tr);
  // ⌘K in a repo project: the command opens a worktree draft.
  await newChatIn(e0.page, e0.projectId);
  await openSpotlight(e0.page);
  await typeQuery(e0.page, ">");
  await selectByKeyboard(e0.page, e0.page.locator('[data-testid="spotlight-item"][data-command-id="new-chat-worktree"]'));
  await e0.page.keyboard.press("Enter");
  await expect(draftPanel(e0.page).getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  await shot(e0.page, t, "command-draft");
  // A non-repo project: the row is absent, the menu item disabled, the toggle disabled with the reason.
  await closeApp(tr, e0);
  const notGit = makeNotGitDir();
  tr.cleanups.push(notGit.cleanup);
  const notGitId = insertProjectRow(e0.dataDir, notGit.path, "plain-folder");
  // Review B4: a project whose `.git` is a FILE (a linked worktree) is refused the same way.
  const gitFile = makeGitFileProject();
  tr.cleanups.push(gitFile.cleanup);
  const gitFileId = insertProjectRow(e0.dataDir, gitFile.path, "git-file");
  const e = await relaunchFresh(e0);
  const seen: Record<string, { rowAbsent: boolean; menuDisabled: boolean; toggleDisabled: boolean }> = {};
  for (const [label, projectId] of [["not-git", notGitId], ["git-file", gitFileId]] as const) {
    await newChatIn(e.page, projectId);
    await openSpotlight(e.page);
    await typeQuery(e.page, ">");
    await expect(group(e.page, "command")).toBeVisible({ timeout: UI_MS });
    await expect(e.page.locator('[data-testid="spotlight-item"][data-command-id="new-chat-worktree"]'), `${label}: the command is shown`).toHaveCount(0);
    await closeSpotlight(e.page);
    await e.page.getByTestId("new-chat-menu").click();
    await expect(e.page.getByTestId("new-chat-worktree"), `${label}: the menu item is enabled`).toHaveAttribute("aria-disabled", "true", { timeout: UI_MS });
    await e.page.keyboard.press("Escape");
    await e.page.getByTestId("new-chat").first().click();
    const toggle = draftPanel(e.page).getByTestId("composer-worktree-toggle");
    await expect(toggle, `${label}: the toggle is enabled`).toHaveAttribute("aria-disabled", "true", { timeout: UI_MS });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.hover();
    await expect(e.page.getByRole("tooltip").filter({ hasText: NOT_GIT_REASON }).first()).toBeVisible({ timeout: UI_MS });
    await shot(e.page, t, label);
    await e.page.mouse.move(2, 2);
    await e.page.keyboard.press("Meta+KeyW");
    seen[label] = { rowAbsent: true, menuDisabled: true, toggleDisabled: true };
  }
  evidence(t, { commandOpensWorktreeDraft: true, refusedProjects: seen, reason: NOT_GIT_REASON });
});

test("worktree-chat-toggle-never-stuck", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-toggle-never-stuck";
  // Two ways a project stops hosting worktrees under a restored worktree draft: its `.git` is gone,
  // or (review B4) its `.git` became a FILE pointing elsewhere.
  const cases: Record<string, boolean> = {};
  for (const shape of ["no-git", "git-file"] as const) {
    const e0 = await setupP10(tr);
    await newChatIn(e0.page, e0.projectId);
    await worktreeDraftFromSidebar(e0.page);
    await sleep(SETTLE_MS * 3);
    // The layout (a worktree draft, toggle on) is saved; the project then changes shape.
    await closeApp(tr, e0);
    if (shape === "no-git") rmSync(join(e0.repo, ".git"), { recursive: true, force: true });
    else {
      const moved = `${e0.repo}-gitdir`;
      renameSync(join(e0.repo, ".git"), moved);
      tr.cleanups.push(() => rmSync(moved, { recursive: true, force: true }));
      writeFileSync(join(e0.repo, ".git"), `gitdir: ${moved}\n`);
    }
    const e = await relaunchFresh(e0);
    const toggle = draftPanel(e.page).getByTestId("composer-worktree-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
    // It can always be turned off; it cannot be turned back on.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false", { timeout: UI_MS });
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await toggle.click({ force: true });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await shot(e.page, t, `turned-off-${shape}`);
    cases[shape] = true;
    await disposeTracker(tr);
  }
  evidence(t, { restoredOnThenTurnedOff: cases, cannotTurnOn: true });
});

test("worktree-chat-fail-closed", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-fail-closed";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const gitFile = makeGitFileProject();
  const notGit = makeNotGitDir();
  const unborn = makeBoardRepo({ commit: false });
  tr.cleanups.push(gitFile.cleanup, notGit.cleanup, () => rmSync(join(unborn, ".."), { recursive: true, force: true }));
  const cases = [
    { reason: "unsafe-repo", path: gitFile.path, id: insertProjectRow(e0.dataDir, gitFile.path, "git-file") },
    { reason: "not-git", path: notGit.path, id: insertProjectRow(e0.dataDir, notGit.path, "not-git") },
    { reason: "no-commits", path: unborn, id: insertProjectRow(e0.dataDir, unborn, "unborn") },
  ] as const;
  // A hand-inserted `creating` chat row (a quit mid-create) is settled by the next boot. The quit
  // came after git made the branch and before the folder: the boot reconcile (chat rows exactly
  // as card rows) marks it `stale`. With neither branch nor folder it would drop the row instead.
  const ghostPath = join(realpathSync(e0.repo), WORKTREES_DIR, "chat-ghost");
  const ghostBranch = `${BRANCH_PREFIX}chat-ghost`;
  execFileSync("git", ["-C", e0.repo, "branch", ghostBranch], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  const ghost = insertCreatingChatRow(e0.dataDir, e0.projectId, ghostPath, ghostBranch);
  const e = await relaunchFresh(e0);
  await expect.poll(() => worktreeRows(e.dataDir).find((w) => w.id === ghost)?.state, { timeout: UI_MS }).toBe("stale");
  expect(existsSync(ghostPath), "a creating row's folder was adopted").toBe(false);
  const results: Record<string, unknown> = {};
  for (const c of cases) {
    const title = `fail closed ${c.reason}`;
    const branchesBefore = safeBranches(c.path);
    const r = await createWorktreeChatRpc(e.page, c.id, title);
    expect(r.ok, `${c.reason}: the create succeeded`).toBe(false);
    expect(r.ok ? null : r.tag).toBe("WorktreeError");
    expect(r.ok ? null : r.reason).toBe(c.reason);
    expect(threadIdsTitled(e.dataDir, title)).toEqual([]);
    expect(worktreeRows(e.dataDir).filter((w) => w.projectId === c.id)).toEqual([]);
    expect(existsSync(join(c.path, WORKTREES_DIR))).toBe(false);
    expect(safeBranches(c.path)).toEqual(branchesBefore);
    results[c.reason] = { refused: true, noThread: true, noRow: true, noFolder: true, noBranch: true };
  }
  // Through the UI (no-commits: the toggle is usable, the send fails closed): the toast copy, the draft text kept.
  await newChatIn(e.page, cases[2].id);
  const draft = await worktreeDraftFromSidebar(e.page);
  const text = "fail closed through the draft";
  await sendInDraft(draft, text);
  await expect(e.page.getByText(WORKTREE_ERROR_COPY["no-commits"]).first()).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("composer-input")).toHaveValue(text);
  expect(threadIdsTitled(e.dataDir, text)).toEqual([]);
  await shot(e.page, t, "toast");
  evidence(t, { cases: results, creatingRowSettled: "stale", ghostFolderAdopted: false, toastCopy: true, draftKept: true });
});

test("worktree-chat-remove-dirty", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-remove-dirty";
  const e = await setupP10(tr);
  const created = await createWorktreeChatRpc(e.page, e.projectId, "Removable chat");
  expect(created.ok).toBe(true);
  const id = (created as { id: string }).id;
  const panel = await openById(e.page, id);
  await sendAndWait(e.page, e.dataDir, panel, id, "wt-write dirty");
  const row = worktreeOfThread(e.dataDir, id)!;
  expect(existsSync(join(row.path, "wt-note.txt")), "the uncommitted file").toBe(true);
  // Remove → confirm (branch kept) → git refuses the dirty tree → the dirty dialog → force. No silent loss.
  // The menu opens from the header's branch control (UI v2), which carries the branch name.
  await expect(panel.getByTestId("chat-worktree-menu").getByTestId("chat-branch")).toHaveText(row.branch, { timeout: UI_MS });
  await panel.getByTestId("chat-worktree-menu").click();
  await e.page.getByTestId("chat-worktree-remove").click();
  await expect(e.page.getByTestId("chat-remove-confirm-dialog")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("chat-remove-delete-branch")).not.toBeChecked();
  await e.page.getByTestId("chat-remove-confirm-dialog-confirm").click();
  await expect(e.page.getByTestId("chat-remove-dirty-dialog")).toBeVisible({ timeout: UI_MS });
  expect(existsSync(join(row.path, "wt-note.txt")), "nothing removed before the dirty confirm").toBe(true);
  await shot(e.page, t, "dirty-dialog");
  await e.page.getByTestId("chat-remove-dirty-dialog-confirm").click();
  await expect.poll(() => existsSync(row.path), { timeout: UI_MS }).toBe(false);
  expect(branches(e.repo)).toContain(row.branch);
  expect(await panel.getByTestId("message-assistant").count(), "the history is still shown").toBeGreaterThan(0);
  // The next send fails "Worktree folder is missing"; Recreate brings it back on the same branch.
  const failed = await rpcTurn(e.page, e.dataDir, id, "quiet after removal");
  expect(failed.type).toBe("turn-failed");
  expect(String(failed.body.message ?? "")).toContain(WORKTREE_MISSING_MESSAGE);
  await panel.getByTestId("chat-worktree-menu").click();
  await e.page.getByTestId("chat-worktree-recreate").click();
  await expect.poll(() => existsSync(row.path), { timeout: UI_MS }).toBe(true);
  expect(worktrees(e.repo).find((w) => realpathSync(w.path) === realpathSync(row.path))?.branch).toBe(row.branch);
  // Recreate on a healthy row is a no-op (always offered: ruling 11.6.21).
  const noop = await rawRpc(e.page, "RecreateThreadWorktree", { threadId: id });
  expect(noop.ok).toBe(true);
  expect(existsSync(row.path)).toBe(true);
  await shot(e.page, t, "recreated");
  // "Also delete the branch" on a merged (unchanged) branch deletes it.
  const merged = await createWorktreeChatRpc(e.page, e.projectId, "Merged branch chat");
  expect(merged.ok).toBe(true);
  const mergedId = (merged as { id: string }).id;
  const mergedRow = worktreeOfThread(e.dataDir, mergedId)!;
  const mergedPanel = await openById(e.page, mergedId);
  await mergedPanel.getByTestId("chat-worktree-menu").click();
  await e.page.getByTestId("chat-worktree-remove").click();
  await e.page.getByTestId("chat-remove-delete-branch").check();
  await e.page.getByTestId("chat-remove-confirm-dialog-confirm").click();
  await expect.poll(() => existsSync(mergedRow.path), { timeout: UI_MS }).toBe(false);
  await expect.poll(() => branches(e.repo).includes(mergedRow.branch), { timeout: UI_MS }).toBe(false);
  // During a running turn the item is disabled, and the RPC refuses.
  const hang = await createWorktreeChatRpc(e.page, e.projectId, "Running chat");
  const hangId = (hang as { id: string }).id;
  const hangPanel = await openById(e.page, hangId);
  await hangPanel.getByTestId("composer-input").fill("hang running");
  await hangPanel.getByTestId("composer-send").click();
  await expect(hangPanel.getByTestId("turn-running").first()).toBeVisible({ timeout: UI_MS });
  await hangPanel.getByTestId("chat-worktree-menu").click();
  await expect(e.page.getByTestId("chat-worktree-remove")).toBeDisabled();
  await e.page.keyboard.press("Escape");
  // Review B2: the exact refusal, `WorktreeError{ running }` (board.ts's reason list).
  const running = await rpcDetailed(e.page, "RemoveThreadWorktree", { threadId: hangId, force: true, deleteBranch: false });
  expect(running.ok ? null : running.tag).toBe("WorktreeError");
  expect(running.ok ? null : running.error?.reason).toBe("running");
  const runningRefused = true;
  expect(existsSync(worktreeOfThread(e.dataDir, hangId)!.path)).toBe(true);
  await rawRpc(e.page, "InterruptTurn", { threadId: hangId });
  await waitTurnEnd(e.dataDir, hangId, undefined, TURN_MS);
  // With a terminal of the thread open (its shell's cwd is the worktree) it is refused `terminal-open`.
  await openById(e.page, hangId);
  await e.page.keyboard.press("Meta+KeyJ");
  await expect(e.page.locator('[data-testid="terminal-panel"][data-state="live"]').first()).toBeVisible({ timeout: UI_MS });
  const hangRow = worktreeOfThread(e.dataDir, hangId)!;
  let shellPid: number | undefined;
  await expect.poll(async () => (shellPid = (await terminals(e.page)).find((x) => x.threadId === hangId)?.pid) !== undefined, { timeout: UI_MS }).toBe(true);
  const cwdOf = (pid: number): string => {
    const out = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
    return out.split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? "";
  };
  await expect.poll(() => realpathSync(cwdOf(shellPid!) || "/"), { timeout: UI_MS }).toBe(realpathSync(hangRow.path));
  const withTerminal = await rpcDetailed(e.page, "RemoveThreadWorktree", { threadId: hangId, force: true, deleteBranch: false });
  expect(withTerminal.ok ? null : withTerminal.tag).toBe("WorktreeError");
  expect(withTerminal.ok ? null : withTerminal.error?.reason).toBe("terminal-open");
  const terminalRefusal = "terminal-open";
  expect(existsSync(hangRow.path)).toBe(true);
  // A root thread and a card thread get NotFound.
  const rootThread = await createThread(e.page, e.projectId, "Root thread for remove");
  const rootRemove = await rpcDetailed(e.page, "RemoveThreadWorktree", { threadId: rootThread.id, force: false, deleteBranch: false });
  expect(rootRemove.ok ? null : rootRemove.tag).toBe("NotFound");
  const cardInfo = await rpcCard(e.page, e.projectId, "quiet card thread");
  await rawRpc(e.page, "MoveCard", { cardId: cardInfo.id, toColumn: "in_progress", toIndex: 0 });
  let cardThread: string | null = null;
  await expect.poll(async () => (cardThread = (await cardDetailOf(e.page, cardInfo.id)).card.threadId) !== null, { timeout: 30_000 }).toBe(true);
  const cardRemove = await rpcDetailed(e.page, "RemoveThreadWorktree", { threadId: cardThread!, force: false, deleteBranch: false });
  expect(cardRemove.ok ? null : cardRemove.tag).toBe("NotFound");
  evidence(t, { dirtyDialogBeforeForce: true, folderRemoved: true, branchKept: true, historyKept: true, missingMessage: true, recreatedSameBranch: true, recreateNoop: true, mergedBranchDeleted: true, runningRefused, terminalRefusal, rootNotFound: true, cardNotFound: true });
});

test("worktree-chat-not-orphan", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-not-orphan";
  const e0 = await setupP10(tr);
  // A card orphan from before 0012: a started card, then deleted (its worktree stays).
  const orphanCard = await rpcCard(e0.page, e0.projectId, "quiet orphan card");
  await rawRpc(e0.page, "MoveCard", { cardId: orphanCard.id, toColumn: "in_progress", toIndex: 0 });
  await expect.poll(() => worktreeRows(e0.dataDir).some((w) => w.cardId === orphanCard.id && w.state === "active"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await cardDetailOf(e0.page, orphanCard.id)).card.badge, { timeout: 30_000 }).toBeNull();
  const orphanPath = worktreeRows(e0.dataDir).find((w) => w.cardId === orphanCard.id)!.path;
  expect((await rawRpc(e0.page, "DeleteCard", { cardId: orphanCard.id })).ok).toBe(true);
  await closeApp(tr, e0);
  const down = downgradeTo0011(e0.dataDir);
  expect(down.droppedOrigin).toBe(true);
  // Upgrade: 0012 runs again; every old row is `card`; the card orphan is still listed.
  const e = await relaunchFresh(e0);
  expect(worktreeRows(e.dataDir).every((w) => w.origin === "card")).toBe(true);
  const listed0 = await rawRpc(e.page, "ListOrphanWorktrees", { projectId: e.projectId });
  expect(listed0.ok).toBe(true);
  expect((listed0 as { value: { path: string }[] }).value.map((o) => o.path)).toContain(orphanPath);
  // A live worktree chat is never an orphan, on the RPC or on the board.
  const created = await createWorktreeChatRpc(e.page, e.projectId, "Live chat not orphan");
  expect(created.ok).toBe(true);
  const chatRow = worktreeOfThread(e.dataDir, (created as { id: string }).id)!;
  const listed = await rawRpc(e.page, "ListOrphanWorktrees", { projectId: e.projectId });
  const paths = (listed as { value: { path: string }[] }).value.map((o) => o.path);
  expect(paths).not.toContain(chatRow.path);
  expect(paths).toContain(orphanPath);
  const refused = await rpcDetailed(e.page, "RemoveOrphanWorktree", { worktreeId: chatRow.id, force: false, deleteBranch: false });
  // Review B3: the exact refusal — a live chat's row is not an orphan: `NotFound{ what: "worktree" }`.
  expect(refused.ok ? null : refused.tag, "a live chat's worktree was accepted as an orphan").toBe("NotFound");
  expect(refused.ok ? null : refused.error?.what).toBe("worktree");
  expect(existsSync(chatRow.path)).toBe(true);
  await e.page.keyboard.press("Meta+KeyB");
  const board = e.page.locator('[data-testid="board-panel"][data-state="ready"]');
  await expect(board).toBeVisible({ timeout: UI_MS });
  // UI 7: Orphaned worktrees is in the board toolbar's `…` menu.
  await board.getByTestId("board-menu").click();
  await e.page.getByTestId("board-orphans-open").click();
  await expect(e.page.getByTestId("board-orphan").filter({ hasText: chatSlug("Live chat not orphan") })).toHaveCount(0);
  await shot(e.page, t, "board-orphans");
  evidence(t, { downgradedTo0011: true, oldRowsCard: true, cardOrphanListed: true, liveChatNotListed: true, removeOrphanRefused: true });
});

test("worktree-chat-root-unchanged", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-root-unchanged";
  const e = await setupP10(tr);
  const before = await worktreeChatDiag(e.page);
  const rowsBefore = worktreeRows(e.dataDir).length;
  const listBefore = worktrees(e.repo).length;
  for (let i = 0; i < ROOT_CHATS; i++) {
    const thread = await createThread(e.page, e.projectId, `Root chat ${i}`);
    await rpcTurn(e.page, e.dataDir, thread.id, `quiet root ${i}`);
  }
  const after = await worktreeChatDiag(e.page);
  const rows = worktreeRows(e.dataDir).length - rowsBefore;
  // Review B6: the budget is the server's own counters (creates + worktree-engine git calls);
  // rows and `git worktree list` stay in `measured` as cross-checks.
  const calls = after.creates - before.creates + (after.engineGitCalls - before.engineGitCalls);
  recordP10Perf(t, "ROOT_CHAT_WORKTREE_CALLS", calls, ROOT_CHAT_WORKTREE_CALLS, {
    hard: true,
    measured: { chats: ROOT_CHATS, creates: after.creates - before.creates, engineGitCalls: after.engineGitCalls - before.engineGitCalls, rows, gitWorktreeListDelta: worktrees(e.repo).length - listBefore },
  });
  expect(rows, "a worktree row appeared for a root chat").toBe(0);
  evidence(t, { chats: ROOT_CHATS, worktreeCalls: calls });
});

test("worktree-chat-sandbox", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "worktree-chat-sandbox";
  // The fake-API tier (the real bundled CLI under the Bash seatbelt) on a non-default account.
  const e0 = await setupP10(tr);
  const account = await rawRpc(e0.page, "CreateAccount", { kind: "claude", name: "Sandboxed", shareSetup: false });
  if (!account.ok) throw new Error(`CreateAccount failed: ${account.tag}`);
  const accountId = (account.value as { id: string }).id;
  await closeApp(tr, e0);
  const { stand, launched } = await launchFakeApi(e0.h);
  const created = await createWorktreeChatRpc(launched.page, e0.projectId, "Sandboxed worktree chat", { accountId });
  expect(created.ok, `create: ${created.ok ? "" : created.reason}`).toBe(true);
  const id = (created as { id: string }).id;
  const row = worktreeOfThread(launched.dataDir, id)!;
  const name = row.path.split("/").at(-1)!;
  const adminDir = join(realpathSync(e0.repo), ".git", "worktrees", name);
  const adminFile = join(adminDir, "gitdir");
  const pointer = join(row.path, ".git");
  const adminBefore = readFileSync(adminFile, "utf8");
  const pointerBefore = readFileSync(pointer, "utf8");
  const adminNew = join(adminDir, "config.worktree");
  expect(existsSync(adminNew), "config.worktree already exists").toBe(false);
  // Review M7: commondir, the redirect with the highest impact, is on the deny list too: writing it
  // (a create when git did not write one, an overwrite when it did) is refused.
  const adminCommondir = join(adminDir, "commondir");
  const commondirBefore = existsSync(adminCommondir) ? readFileSync(adminCommondir, "utf8") : null;
  // Review B1 / P10-R16 (b44b667): the pointer file is on the deny list; a write, an unlink and a
  // rename over it are each refused by the seatbelt (EPERM → a DENIED marker), as are the main
  // repo's .git/worktrees/<name> files on the deny list (R9-8b), an existing one appended to and a
  // listed one created afresh (`config.worktree`). Other new files there stay writable on purpose:
  // git's own commit writes `index`, `HEAD` and `logs/` in that dir. The worktree stays writable.
  const markers = ["admin-append", "admin-new", "admin-commondir", "pointer-write", "pointer-unlink", "pointer-rename"] as const;
  stand.enqueue(
    ...bashTurn(
      [
        deniedProbe(`printf x >> ${adminFile}`, "admin-append"),
        deniedProbe(`printf y > ${adminNew}`, "admin-new"),
        deniedProbe(`printf '/tmp/elsewhere\\n' > ${adminCommondir}`, "admin-commondir"),
        deniedProbe(`printf z > ${pointer}`, "pointer-write"),
        deniedProbe(`rm -f ${pointer}`, "pointer-unlink"),
        deniedProbe(`printf 'gitdir: /tmp/elsewhere\\n' > ./pointer-swap && mv -f ./pointer-swap ${pointer}`, "pointer-rename"),
        "printf ok > ./inside.txt",
      ].join("; "),
    ),
  );
  const end = await waitTurnEnd(launched.dataDir, id, await sendRpc(launched.page, id, "probe the git admin files"), 90_000);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  const results = stand.toolResults.join("\n");
  const denied = Object.fromEntries(markers.map((m) => [m, results.includes(`DENIED:${m}`)]));
  for (const m of markers) expect(denied[m], `the sandbox allowed ${m}`).toBe(true);
  expect(readFileSync(adminFile, "utf8")).toBe(adminBefore);
  expect(existsSync(adminNew), "a listed admin file was created").toBe(false);
  expect(existsSync(adminCommondir) ? readFileSync(adminCommondir, "utf8") : null, "commondir was written").toBe(commondirBefore);
  expect(existsSync(pointer), "the pointer file was unlinked").toBe(true);
  expect(readFileSync(pointer, "utf8"), "the pointer file's bytes changed").toBe(pointerBefore);
  expect(existsSync(join(row.path, "inside.txt")), "the worktree itself is writable").toBe(true);
  await shot(launched.page, t, "probed");
  evidence(t, { denied, adminUnchanged: true, pointerUnchanged: true, worktreeWritable: true });
});

// ================================================================ Final-review fix wave (phase 10)

/** Review P10-M3: renderer counters read raw (the dropped-reveal count is not in the typed reader). */
const spotlightRaw = (page: Page): Promise<{ revealsDropped: number }> =>
  page.evaluate(() => {
    const read = (window as unknown as { __aftermathDiag?: () => { spotlight?: { revealsDropped?: number } } }).__aftermathDiag;
    return { revealsDropped: read?.().spotlight?.revealsDropped ?? -1 };
  });

test("spotlight-reveal-dropped-on-close", async () => {
  // Review P10-M3: Enter on a far turn hit opens the thread and replays it; the owner closes the
  // tab before the replay holds the turn. The reveal is dropped (counted), and a later open of the
  // thread from the sidebar neither jumps to nor flashes that old turn.
  test.setTimeout(LONG_TEST_MS);
  const t = "spotlight-reveal-dropped-on-close";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  // The needle in the LAST turn: the replay must reach the end before the hit can be revealed.
  const far = seedFarTurnThread(e0.dataDir, e0.projectId, { needle: "droppedrevealneedle", needleTurn: LONG_THREAD_SEED.turns, title: "Closed before reveal" });
  const launched = await launchTracked(tr, e0.h);
  const e = { ...e0, launched, app: launched.app, page: launched.page };
  await waitIndexed(e.page, 60_000);
  const before = (await spotlightRaw(e.page)).revealsDropped;
  await openSpotlight(e.page);
  await typeQuery(e.page, "droppedrevealneedle");
  const row = itemsOf(e.page, "turn").first();
  await expect(row).toBeVisible({ timeout: UI_MS });
  await selectByKeyboard(e.page, row);
  await e.page.keyboard.press("Enter");
  const panel = panelOf(e.page, far.threadId);
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyW");
  await expect(panel).toHaveCount(0, { timeout: UI_MS });
  // The replay finishes after the close: the request is dropped, not stored.
  await expect.poll(async () => (await spotlightRaw(e.page)).revealsDropped, { timeout: 30_000 }).toBe(before + 1);
  const reopened = await openById(e.page, far.threadId);
  await sleep(SETTLE_MS * 3);
  await expect(reopened.getByTestId("turn-revealed")).toHaveCount(0);
  await shot(e.page, t, "reopened-no-reveal");
  evidence(t, { turns: far.turnIds.length, needleTurn: far.turnIds.length, revealsDropped: 1, flashedOnReopen: false });
});

test("spotlight-not-over-modal", async () => {
  // Review P10-M5: with a modal confirm open (the sandbox toggle's), ⌘K does nothing: no Spotlight
  // stacks over it. After the confirm closes, ⌘K opens the Spotlight (control).
  test.setTimeout(TEST_MS);
  const t = "spotlight-not-over-modal";
  const e = await setupP10(tr);
  const c = await chat(e, "Modal confirm chat");
  const toggle = c.panel.getByTestId("sandbox-toggle");
  if (!(await toggle.isVisible())) await c.panel.getByTestId("chat-header").getByRole("button", { name: /more|menu|options/i }).first().click();
  await toggle.click();
  const confirm = e.page.getByTestId("sandbox-confirm");
  await expect(confirm).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press(SPOTLIGHT_KEY);
  await sleep(SETTLE_MS);
  await expect(spotlightOpen(e.page)).toHaveCount(0);
  await expect(confirm).toBeVisible();
  await shot(e.page, t, "confirm-only");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden({ timeout: UI_MS });
  await openSpotlight(e.page);
  await closeSpotlight(e.page);
  evidence(t, { spotlightOverModal: false, confirmStayed: true, opensAfterClose: true });
});

test("spotlight-focus-fallback-tick", async () => {
  // Review P10-M6: the Spotlight opened from a rail tick that the rail's window unmounts while it
  // is open (an active-turn change moves the tab stop and the rail away). On close, focus goes to the rail's current tab stop (the
  // active tick) or the conversation scroller, never to <body>.
  test.setTimeout(LONG_TEST_MS);
  const t = "spotlight-focus-fallback-tick";
  const e0 = await setupP10(tr);
  const { e, threadId, turnIds } = await withSeededThread(e0, LONG_THREAD_SEED.turns, "Focus fallback rail");
  const panel = await openById(e.page, threadId);
  await scrollChatToBottom(panel);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).toBe(turnIds.length - 1);
  // The conversation away from its end, so reaching the end later is an active-turn change.
  await scrollChatTo(panel, 0.5);
  await expect.poll(() => activeIndex(panel), { timeout: UI_MS }).not.toBe(turnIds.length - 1);
  const first = await scrollRailTo(panel, 0);
  await first.focus();
  await expect(first).toBeFocused();
  await openSpotlight(e.page);
  // While the Spotlight is open the active turn changes (the conversation reaches its end): focus
  // is not in the rail, so its tab stop follows the active tick and the rail scrolls to it; tick 0
  // leaves the window.
  await scrollChatToBottom(panel);
  await expect(rail(panel).locator('[data-testid="turn-rail-tick"][data-index="0"]')).toHaveCount(0, { timeout: UI_MS });
  await closeSpotlight(e.page);
  const landed = await e.page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el === null || el === document.body) return "body";
    if (el.getAttribute("data-testid") === "turn-rail-tick") return el.tabIndex === 0 ? "rail-tab-stop" : "other-tick";
    return el.hasAttribute("data-rail-stop") ? "conversation" : "other";
  });
  expect(["rail-tab-stop", "conversation"], `focus landed on ${landed}`).toContain(landed);
  await shot(e.page, t, "focus-restored");
  evidence(t, { openerUnmounted: true, landed });
});

test("spotlight-worktree-file-hits", async () => {
  // Review P10-M7: with a worktree thread focused, file hits come from that worktree's own file
  // list: a root-only untracked file is absent, the worktree's own file is present, and Enter
  // puts that path into the worktree chat's composer. A root chat still sees the root's list.
  test.setTimeout(LONG_TEST_MS);
  const t = "spotlight-worktree-file-hits";
  const e = await setupP10(tr);
  const created = await createWorktreeChatRpc(e.page, e.projectId, "Worktree file hits");
  expect(created.ok).toBe(true);
  const wtThread = (created as { id: string }).id;
  const wt = worktreeOfThread(e.dataDir, wtThread)!;
  writeFileSync(join(e.repo, "rootonly-wtneedle.txt"), "root\n");
  writeFileSync(join(wt.path, "wtonly-wtneedle.txt"), "worktree\n");
  const wtPanel = await openById(e.page, wtThread);
  await wtPanel.getByTestId("composer-input").click();
  await openSpotlight(e.page);
  await typeQuery(e.page, "/wtneedle");
  const files = itemsOf(e.page, "file");
  await expect(files.filter({ hasText: "wtonly-wtneedle.txt" })).toHaveCount(1, { timeout: UI_MS });
  await expect(files.filter({ hasText: "rootonly-wtneedle.txt" })).toHaveCount(0);
  await shot(e.page, t, "worktree-hits");
  await selectByKeyboard(e.page, files.filter({ hasText: "wtonly-wtneedle.txt" }));
  await e.page.keyboard.press("Enter");
  await expect(wtPanel.getByTestId("composer-input")).toHaveValue(/`wtonly-wtneedle\.txt`/, { timeout: UI_MS });
  // A root chat: the root's own list.
  const root = await chat(e, "Root file hits");
  await root.panel.getByTestId("composer-input").click();
  await openSpotlight(e.page);
  await typeQuery(e.page, "/wtneedle");
  await expect(files.filter({ hasText: "rootonly-wtneedle.txt" })).toHaveCount(1, { timeout: UI_MS });
  await expect(files.filter({ hasText: "wtonly-wtneedle.txt" })).toHaveCount(0);
  await shot(e.page, t, "root-hits");
  await closeSpotlight(e.page);
  evidence(t, { worktreeOwnFileFound: true, rootOnlyFileHidden: true, insertedIntoWorktreeComposer: true, rootChatSeesRoot: true });
});

test("mcp-share-not-in-argv", async () => {
  // Ruling P10-R27: shared MCP servers never travel in argv. The real bundled CLI (fake-API tier)
  // on a non-default account gets the default account's servers over its stdin; while it runs, no
  // process below the server has a canary env value of a shared server, or `--mcp-config`, in its
  // argv. The shared server still reaches the CLI (its tool is offered).
  test.setTimeout(LONG_TEST_MS);
  const t = "mcp-share-not-in-argv";
  const h = homeOf(tr);
  const canary = `mcpcanary${randomUUID().replace(/-/g, "")}`;
  const stub = (tool: string) => ({ command: process.execPath, args: [MCP_STUB_SERVER, tool], env: { MCP_SHARE_CANARY: canary } });
  writeSharedMcp(h.home, { mcpServers: { beta: stub("beta_ping") } });
  const e = await setupP10(tr, {}, h);
  const b = await secondAccount(e);
  await closeApp(tr, e);
  const { stand, launched } = await launchFakeApi(h);
  const server = await appServerPid(launched.page);
  let sampled = 0;
  let canaryInArgv = 0;
  let mcpConfigFlag = 0;
  let claudeSeen = 0;
  const sample = (): void => {
    for (const row of descendantsOf(server, psAll())) {
      sampled += 1;
      if (/(^|\/)claude(\s|$)/.test(row.command)) claudeSeen += 1;
      if (row.command.includes(canary)) canaryInArgv += 1;
      if (row.command.includes("--mcp-config")) mcpConfigFlag += 1;
    }
  };
  stand.onRequest(sample);
  stand.enqueue(...bashTurn("sleep 3"));
  const cliThread = await createThread(launched.page, e.projectId, "Argv probe thread", { accountId: b.accountId });
  const turnId = await sendRpc(launched.page, cliThread.id, "list your tools");
  const end = await waitTurnEnd(h.dataDir, cliThread.id, turnId, 90_000);
  sample();
  const mcpTools = [...new Set([...stand.facts.flatMap((f) => f.toolNames).filter((n) => n.startsWith("mcp__")), ...stand.facts.flatMap((f) => f.mcpToolNames)])].sort();
  expect(stand.requests(), `the CLI reached the stand-in (turn ${end.type})`).toBeGreaterThan(0);
  expect(claudeSeen, "no claude child was sampled while it ran").toBeGreaterThan(0);
  expect(canaryInArgv, "a shared server's env value was in a process's argv").toBe(0);
  expect(mcpConfigFlag, "--mcp-config was in a process's argv").toBe(0);
  expect(mcpTools, "the shared server reached the CLI").toContain("mcp__beta__beta_ping");
  await shot(launched.page, t, "argv-clean");
  evidence(t, { delivery: "initialize (stdin)", processesSampled: sampled, claudeSamples: claudeSeen, canaryInArgv, mcpConfigFlag, sharedToolOffered: true, turn: end.type });
});
