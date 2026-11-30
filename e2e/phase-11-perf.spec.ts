// Phase 11 (side panels), Task 4: the perf and leak proof of the two toggles and the column's
// terminal tabs. One soak on a fresh scratch home (phase 10's `setupP10`, scripted agent, no live
// Claude, hidden window): 20 open/close cycles of the column by key, 20 sidebar toggles by key,
// then 20 A↔B chat switches with two terminal tabs per chat, three rounds (medians judged).
// Frames are budgeted through `budgets.json`'s `perf-side.*` rows (`assertBudgets`, phase-4b's
// evidence shape so `compare.mjs` lists them); leaks are DOM nodes, JS heap and listeners after
// forced GCs, in the same state before and after the soak. The PTYs are counted on the server.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
import {
  assertBudgets,
  type FrameReport,
  type HeapSample,
  medianOf,
  openCdp,
  perfConditions,
  perfEvidence,
  settleHeap,
  startFrameProbe,
  stopFrameProbe,
  toMb,
} from "./helpers/perf";
import { PERF_ROUNDS, sleep } from "./helpers/phase10";
import { run, terminals, waitForLine, waitForPrompt } from "./helpers/terminal";
import {
  disposeTracker,
  receivedUnits,
  REAPER_EVERY_MS,
  sideHolds,
  TERMINAL_DETACHED_TTL_MS,
  liveSideTerminal,
  newTracker,
  openColumn,
  openThreadPanel,
  p11,
  setupP10,
  setWindowSize,
  settled,
  sideTerminal,
  terminalOpening,
  threadOf,
  TOGGLE_COMBOS,
  UI_MS,
  WIDE_WINDOW,
  type P10Env,
} from "./helpers/phase11";

const { screenshot, evidence, record, writeReport } = p11;
const tr = newTracker();

/** The `budgets.json` test key of every row this soak is judged by (`perf-side.<metric>`). */
const BUDGET_TEST = "perf-side";
const T = "side-panels-soak";
const SOAK_TEST_MS = 600_000;
/** The brief's counts: open/close cycles of the column, sidebar toggles, A↔B switches. */
const COLUMN_CYCLES = 20;
const SIDEBAR_TOGGLES = 20;
const CHAT_SWITCHES = 20;
/** Terminal tabs per chat. */
const TABS_PER_CHAT = 2;
const CHATS = 2;
/** Warm-up before the reference snapshot (JIT, first mounts, xterm's lazy pieces), as perf-soak does. */
const WARMUP = { cycles: 3, toggles: 4, switches: 4 } as const;
/** Phase 4b's idle calibration window. */
const IDLE_CALIBRATION_MS = 3_000;
/** Quiet time before each leak snapshot (late timers, xterm's deferred work). */
const SNAPSHOT_SETTLE_MS = 1_000;
const PERCENT = 100;
/**
 * A sustained output flood in chat A's first tab, which is never shown during the soak: about
 * 10 MB/s of `y` lines until the tab closes. Its output must reach the server's ring only.
 */
const floodCommand = (stopFile: string, stoppedFile: string): string =>
  `sleep 2; while [ ! -e '${stopFile}' ]; do yes | head -c 1000000; sleep 0.1; done; : > '${stoppedFile}'`;
/** Where the pointer rests during the toggles: the column's body, which never moves under it. */
const NEUTRAL_POINTER_INSET_PX = 40;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const sidePanel = (page: Page) => page.getByTestId("side-panel");
const sidebar = (page: Page) => page.getByTestId("sidebar");
const dockTab = (page: Page, threadId: string) => page.locator(`[data-testid="dock-tab"][data-thread-id="${threadId}"]`);

/** Presses a side key and waits until its side reads `open` and no width transition runs. */
async function toggleBy(page: Page, combo: string, side: ReturnType<typeof sidePanel>, open: boolean): Promise<void> {
  await page.keyboard.press(combo);
  await expect(side).toHaveAttribute("data-open", String(open), { timeout: UI_MS });
  await settled(page);
}

/** `n` open/close cycles of the column by ⌘⌥J (it starts and ends open). */
async function columnCycles(page: Page, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await toggleBy(page, TOGGLE_COMBOS.sidePanel, sidePanel(page), false);
    await toggleBy(page, TOGGLE_COMBOS.sidePanel, sidePanel(page), true);
    // Open again on a chat with a terminal tab: its view mounts and goes live.
    await expect(sideTerminal(page)).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  }
}

/** `n` sidebar toggles by ⌘⌥S (`n` even: it starts and ends open). */
async function sidebarToggles(page: Page, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await toggleBy(page, TOGGLE_COMBOS.sidebar, sidebar(page), i % 2 === 1);
}

type Chat = { id: string; title: string; terminalIds: string[] };

/** `n` switches between the two chats' dock tabs (`n` even: it ends on `chats[0]`); each waits for that chat's active terminal to be live. */
async function chatSwitches(page: Page, chats: readonly [Chat, Chat], n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const to = chats[(i + 1) % CHATS]!;
    await dockTab(page, to.id).click();
    await expect(sideTerminal(page)).toHaveAttribute("data-terminal-id", to.terminalIds.at(-1)!, { timeout: UI_MS });
    await expect(sideTerminal(page)).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  }
}

/** Opens a terminal tab in the column (through the New tab page) and returns its live terminal id. */
async function openTerminalTab(page: Page): Promise<string> {
  await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="terminal"]').click();
  const id = await liveSideTerminal(page);
  await waitForPrompt(sideTerminal(page));
  return id;
}

type Snapshot = { heap: HeapSample; mountedSideTerminals: number; xterms: number; sideTabs: number };

test(T, { tag: PERF_TAG }, async () => {
  test.setTimeout(SOAK_TEST_MS);
  const e: P10Env = await setupP10(tr);
  const { page } = e;
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(page, e.projectId, "soak-a");
  const b = await threadOf(page, e.projectId, "soak-b");
  await openThreadPanel(page, a);
  await openThreadPanel(page, b);
  const serverBaseline = (await terminals(page)).length;

  // The flood stops when the test asks (a file), and says so (another file): the shell, not the view, ends it.
  const floodDir = mkdtempSync(join(tmpdir(), "aftermath-p11-perf-"));
  tr.cleanups.push(() => rmSync(floodDir, { recursive: true, force: true }));
  const stopFile = join(floodDir, "stop");
  const stoppedFile = join(floodDir, "stopped");

  // Two terminal tabs per chat; the second stays active.
  const chats: [Chat, Chat] = [
    { ...a, terminalIds: [] },
    { ...b, terminalIds: [] },
  ];
  await dockTab(page, a.id).click();
  await openColumn(page);
  for (const [i, chat] of chats.entries()) {
    if (i > 0) await dockTab(page, chat.id).click();
    for (let t = 0; t < TABS_PER_CHAT; t++) {
      chat.terminalIds.push(await openTerminalTab(page));
      if (i === 0 && t === 0) await run(sideTerminal(page), floodCommand(stopFile, stoppedFile));
    }
  }
  const flooder = chats[0].terminalIds[0]!;
  await dockTab(page, a.id).click();
  await expect(sideTerminal(page)).toHaveAttribute("data-terminal-id", chats[0].terminalIds.at(-1)!, { timeout: UI_MS });
  expect((await terminals(page)).length).toBe(serverBaseline + CHATS * TABS_PER_CHAT);
  await screenshot(page, T, "two-chats-two-terminals");
  // From here on the first tab of each chat is never shown again: only its background hold keeps it past the TTL.
  const unseenSince = Date.now();

  const cdp = await openCdp(page);
  const conditions = await perfConditions(page);

  // The idle frame interval this window paints at, measured here: the frame budgets are factors of it.
  await startFrameProbe(page, cdp);
  await sleep(IDLE_CALIBRATION_MS);
  const idle = await stopFrameProbe(page);
  const idleFrameMs = idle.frameP50Ms ?? undefined;

  const snapshot = async (): Promise<Snapshot> => {
    await sleep(SNAPSHOT_SETTLE_MS);
    const heap = await settleHeap(cdp);
    return {
      heap,
      mountedSideTerminals: await sideTerminal(page).count(),
      xterms: await page.evaluate(() => document.querySelectorAll(".xterm").length),
      sideTabs: await page.getByTestId("side-tab").count(),
    };
  };

  // The pointer rests on the column's body. Left on the dock's tab strip (the last dock-tab click),
  // the sidebar's width transition slides the strip under it and dockview's horizontal tab-strip
  // scrollbar (`.dv-scrollbar-horizontal`) runs its 1 s hover background-color fade, which kept
  // `settled()` waiting ~1 s per sidebar toggle (fix round 1, M2: confirmed by listing the running
  // CSS transitions; with the pointer here only the sidebar's 180 ms width transition runs).
  const columnBox = await sidePanel(page).boundingBox();
  if (columnBox === null) throw new Error("the column has no box");
  await page.mouse.move(columnBox.x + columnBox.width - NEUTRAL_POINTER_INSET_PX, columnBox.y + columnBox.height / 2);

  await columnCycles(page, WARMUP.cycles);
  await sidebarToggles(page, WARMUP.toggles);
  await chatSwitches(page, chats, WARMUP.switches);
  const reference = await snapshot();
  const floodUnitsAtReference = await receivedUnits(page, flooder);

  type Round = { column: FrameReport; sidebar: FrameReport; switches: FrameReport };
  const rounds: Round[] = [];
  for (let r = 0; r < PERF_ROUNDS; r++) {
    // Off the strip the switches clicked, and the scrollbar's fade-out over before the probe starts.
    await page.mouse.move(columnBox.x + columnBox.width - NEUTRAL_POINTER_INSET_PX, columnBox.y + columnBox.height / 2);
    await settled(page);
    await startFrameProbe(page, cdp);
    await columnCycles(page, COLUMN_CYCLES);
    const column = await stopFrameProbe(page, { idleFrameMs });
    await startFrameProbe(page, cdp);
    await sidebarToggles(page, SIDEBAR_TOGGLES);
    const side = await stopFrameProbe(page, { idleFrameMs });
    await startFrameProbe(page, cdp);
    await chatSwitches(page, chats, CHAT_SWITCHES);
    const switches = await stopFrameProbe(page, { idleFrameMs });
    rounds.push({ column, sidebar: side, switches });
  }
  // The unseen tabs outlive the server's detached TTL plus a reaper pass (waits only when the soak was shorter).
  const unseenMinMs = TERMINAL_DETACHED_TTL_MS + REAPER_EVERY_MS;
  const unseenSoFar = Date.now() - unseenSince;
  if (unseenSoFar < unseenMinMs) await sleep(unseenMinMs - unseenSoFar);
  const unseenMs = Date.now() - unseenSince;
  const final = await snapshot();
  const floodUnitsAtEnd = await receivedUnits(page, flooder);
  await screenshot(page, T, "after-soak");
  await cdp.detach().catch(() => undefined);

  // The PTYs: two per chat while the tabs exist, back to the baseline once every tab is closed.
  const idsAfterSoak = (await terminals(page)).map((x) => x.terminalId).sort();
  const serverAfterSoak = idsAfterSoak.length;
  const openingAfterSoak = await terminalOpening(page);
  const holdsAfterSoak = await sideHolds(page);

  // The unseen flood ran all soak long (its shell, unseen, still runs the loop): stop it from outside.
  expect(existsSync(stoppedFile), "the flood was still running at the end of the soak").toBe(false);
  writeFileSync(stopFile, "");
  await expect.poll(() => existsSync(stoppedFile), { timeout: UI_MS }).toBe(true);
  // Every unseen first tab comes back: its view replays and its shell answers.
  for (const [i, chat] of chats.entries()) {
    await dockTab(page, chat.id).click();
    await expect(sideTerminal(page)).toHaveAttribute("data-terminal-id", chat.terminalIds.at(-1)!, { timeout: UI_MS });
    await page.getByTestId("side-tab").first().click();
    await expect(sideTerminal(page)).toHaveAttribute("data-terminal-id", chat.terminalIds[0]!, { timeout: UI_MS });
    await expect(sideTerminal(page)).toHaveAttribute("data-state", "live", { timeout: UI_MS });
    await run(sideTerminal(page), `echo back-${i}`);
    await waitForLine(sideTerminal(page), `back-${i}`);
  }
  await screenshot(page, T, "unseen-tabs-back");
  for (const chat of chats) {
    await dockTab(page, chat.id).click();
    // The strip follows the chat a render later: wait for this chat's own tabs before closing them
    // (the revisit above left each chat's first tab active).
    await expect(sideTerminal(page)).toHaveAttribute("data-terminal-id", chat.terminalIds[0]!, { timeout: UI_MS });
    await expect(page.getByTestId("side-tab")).toHaveCount(TABS_PER_CHAT, { timeout: UI_MS });
    for (let left = TABS_PER_CHAT - 1; left >= 0; left--) {
      await page.getByTestId("side-tab-close").first().click();
      await expect(page.getByTestId("side-tab")).toHaveCount(left, { timeout: UI_MS });
    }
  }
  await expect.poll(async () => (await terminals(page)).length, { timeout: UI_MS }).toBe(serverBaseline);
  const serverAfterClose = (await terminals(page)).length;
  const holdsAfterClose = await sideHolds(page);
  await expect(sideTerminal(page)).toHaveCount(0);
  await screenshot(page, T, "all-tabs-closed");

  const growthPct = (now: number, was: number) => (was === 0 ? 0 : ((now - was) / was) * PERCENT);
  const columnP95 = medianOf(rounds, (x) => x.column.frameP95Ms);
  const sidebarP95 = medianOf(rounds, (x) => x.sidebar.frameP95Ms);
  const metrics = {
    idleFrameP50Ms: idle.frameP50Ms,
    // The worse of the two toggles' medians.
    toggleFrameP95Ms: columnP95 === null || sidebarP95 === null ? null : Math.max(columnP95, sidebarP95),
    columnToggleFrameP95Ms: columnP95,
    sidebarToggleFrameP95Ms: sidebarP95,
    toggleLongTasks50: medianOf(rounds, (x) => x.column.longTasks50 + x.sidebar.longTasks50),
    toggleDroppedFramePct: medianOf(rounds, (x) => (x.column.droppedFramePct === null || x.sidebar.droppedFramePct === null ? null : Math.max(x.column.droppedFramePct, x.sidebar.droppedFramePct))),
    switchFrameP95Ms: medianOf(rounds, (x) => x.switches.frameP95Ms),
    switchLongTasks50: medianOf(rounds, (x) => x.switches.longTasks50),
    switchLongTaskMaxMs: medianOf(rounds, (x) => x.switches.longTaskMaxMs),
    domNodesGrowthPct: growthPct(final.heap.nodes, reference.heap.nodes),
    heapGrowthPct: growthPct(final.heap.usedBytes, reference.heap.usedBytes),
    heapGrowthMb: toMb(final.heap.usedBytes - reference.heap.usedBytes),
    listenersGrowth: final.heap.jsEventListeners - reference.heap.jsEventListeners,
    listenersBaseline: reference.heap.jsEventListeners,
    mountedSideTerminals: final.mountedSideTerminals,
    xterms: final.xterms,
    serverTerminalsBaseline: serverBaseline,
    serverTerminalsAfterSoak: serverAfterSoak,
    serverTerminalsAfterCloseGrowth: serverAfterClose - serverBaseline,
    terminalOpeningAfterSoak: openingAfterSoak,
    sideHoldsAfterSoak: holdsAfterSoak,
    floodUnitsWhileUnseen: floodUnitsAtEnd - floodUnitsAtReference,
    sideHoldsAfterClose: holdsAfterClose,
    unseenTabsMs: unseenMs,
  };
  const summary = (f: FrameReport) => ({
    frames: f.frames,
    durationMs: f.durationMs,
    frameP50Ms: f.frameP50Ms,
    frameP95Ms: f.frameP95Ms,
    droppedFramePct: f.droppedFramePct,
    longTasks50: f.longTasks50,
    longTaskMaxMs: f.longTaskMaxMs,
    mainBusyPct: f.mainBusyPct,
  });
  const roundsOut = rounds.map((x) => ({ column: summary(x.column), sidebar: summary(x.sidebar), switches: summary(x.switches) }));
  const counts = { columnCycles: COLUMN_CYCLES, sidebarToggles: SIDEBAR_TOGGLES, chatSwitches: CHAT_SWITCHES, tabsPerChat: TABS_PER_CHAT, rounds: PERF_ROUNDS, warmup: WARMUP };
  const snapshots = {
    reference: { ...reference.heap, mountedSideTerminals: reference.mountedSideTerminals, xterms: reference.xterms, sideTabs: reference.sideTabs },
    final: { ...final.heap, mountedSideTerminals: final.mountedSideTerminals, xterms: final.xterms, sideTabs: final.sideTabs },
  };
  perfEvidence(BUDGET_TEST, [{ idle: summary(idle), counts, snapshots }, ...roundsOut], metrics, conditions);
  evidence(T, { counts, metrics, snapshots, rounds: roundsOut });

  // Exact facts (not budgets): the column mounts the active tab's body only, and every tab holds its own PTY.
  expect(reference.mountedSideTerminals, "one side terminal mounted before the soak").toBe(1);
  expect(final.mountedSideTerminals, "one side terminal mounted after the soak").toBe(1);
  expect(final.xterms, "one xterm in the page after the soak (no dock terminal is open)").toBe(1);
  expect(final.sideTabs, "the active chat still shows its two tabs").toBe(TABS_PER_CHAT);
  expect(serverAfterSoak, "two PTYs per chat after the soak").toBe(serverBaseline + CHATS * TABS_PER_CHAT);
  expect(idsAfterSoak, "the same PTYs the tabs opened").toEqual(chats.flatMap((c) => c.terminalIds).sort());
  expect(openingAfterSoak, "no terminal open left in flight").toBe(0);
  expect(unseenMs, "the unseen tabs outlived the detached TTL and a reaper pass").toBeGreaterThanOrEqual(unseenMinMs);
  expect(holdsAfterSoak, "every column PTY is held while its tab exists").toBe(CHATS * TABS_PER_CHAT);
  expect(floodUnitsAtReference, "the received-output counter exists").toBeGreaterThanOrEqual(0);
  expect(floodUnitsAtEnd - floodUnitsAtReference, "no byte of the unseen flood reached the renderer").toBe(0);
  expect(holdsAfterClose, "closed tabs hold nothing").toBe(0);
  expect(serverAfterClose, "closing every tab ends every PTY").toBe(serverBaseline);
  assertBudgets(BUDGET_TEST, metrics);
});
