import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page, test } from "@playwright/test";
import WebSocket from "ws";
import { aimCycle, aimOf, dragVerdict, indicatorMatches, missedDrop, SLOT_AIM_FRACTION } from "./drag-rules.mjs";
import { type Launched, SCRATCH_GITCONFIG_TEXT } from "./launch";
import { rawRpc, rpcSession, type RpcDetailedExit } from "./observe";
import { launchTerminalApp } from "./terminal";

/*
 * Phase 6 board helpers. Every git call of the tests runs with a scratch HOME, XDG_CONFIG_HOME
 * and GIT_CONFIG_GLOBAL (and no system config): the owner's real home and global git config are
 * never read or written. The app gets the same global/XDG config, so its git never sees the
 * owner's filters or hooks either. Evidence built from these holds ids, states and counts only.
 */

const UI_TIMEOUT_MS = 10_000;
const STREAM_TIMEOUT_MS = 5_000;
const DRAG_STEPS = 20;
const ACTIVATE_PX = 12;
/** A drop point must sit at least this far inside the visible part of the board's columns. */
const EDGE_MARGIN_PX = 40;
const SETTLE_MS = 120;
/** Aims again (scroll the target into the calm middle, move onto the slot) at most this often. */
const AIM_TRIES = 8;
/** The strip and the target column hold still for this many animation frames and this long. */
const STILL_FRAMES = 8;
const STILL_MIN_MS = 150;
const STILL_TIMEOUT_MS = 5_000;
/** Past the board's `DRAG_CLICK_GUARD_MS` (250). */
const DRAG_CLICK_GUARD_MS = 300;
const KEY_GAP_MS = 150;
const BELOW_LAST_PX = 24;
// The aim fractions, the indicator check and the verdict are drag-rules.mjs's (unit-tested).
/** `@dnd-kit`'s AutoScroller edge zone (its default `threshold`, 0.2 of the strip's width). */
const AUTOSCROLL_ZONE = 0.2;
/** How deep into that zone the pointer sits while auto-scrolling: shallow, so the strip scrolls slowly. */
const AUTOSCROLL_DEPTH = 0.15;
const AUTOSCROLL_POLL_MS = 50;
const AUTOSCROLL_TRIES = 120;
/** Presses on the source handle before giving up, and how long each may take to start a drag. */
const PRESS_TRIES = 3;
const PRESS_ACTIVATE_MS = 3_000;
/** How long the board's drop indicator may take to follow the pointer. */
const INDICATOR_MS = 2_000;
const EMPTY_BODY_PX = 30;

// ---------------------------------------------------------------- scratch git

let scratch: { home: string; xdg: string; gitconfig: string } | null = null;

/** The scratch home of this worker: never the owner's. */
export function gitScratch(): { home: string; xdg: string; gitconfig: string } {
  if (scratch !== null) return scratch;
  const home = mkdtempSync(join(tmpdir(), "aftermath-e2e-home-"));
  const xdg = join(home, ".config");
  mkdirSync(join(xdg, "git"), { recursive: true });
  const gitconfig = join(home, "gitconfig");
  writeFileSync(gitconfig, SCRATCH_GITCONFIG_TEXT);
  scratch = { home, xdg, gitconfig };
  return scratch;
}

const STRIPPED_GIT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];

/** The env of every test git call: scratch HOME/XDG/global config, no system config. */
export function gitEnv(): NodeJS.ProcessEnv {
  const s = gitScratch();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: s.home, XDG_CONFIG_HOME: s.xdg, GIT_CONFIG_GLOBAL: s.gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of STRIPPED_GIT_VARS) delete env[k];
  return env;
}

/** The app's git config env (not HOME: the terminal's shell keeps its own). */
export function appGitEnv(): Record<string, string> {
  const s = gitScratch();
  return { GIT_CONFIG_GLOBAL: s.gitconfig, XDG_CONFIG_HOME: s.xdg, GIT_CONFIG_NOSYSTEM: "1" };
}

/** `git -C repo ...args` in the test process only; stdout, trimmed. */
export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

/**
 * A repo with `src/app.ts`, a committed `.gitignore` and one commit on `main`, one level inside
 * its own temp dir. `commit: false` leaves an unborn HEAD (a bare `git init` work tree).
 */
export function makeBoardRepo(opts: { commit?: boolean } = {}): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-repo-"));
  const repo = mkdtempSync(join(parent, "proj-"));
  git(repo, "init", "-q");
  if (opts.commit === false) return repo;
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

export type WorktreeEntry = { path: string; branch: string | null; head: string | null; detached: boolean; prunable: boolean };

/** `git worktree list --porcelain`, parsed. */
export function worktrees(repo: string): WorktreeEntry[] {
  const out = git(repo, "worktree", "list", "--porcelain");
  const entries: WorktreeEntry[] = [];
  for (const block of out.split(/\n\n+/)) {
    const lines = block.split("\n").filter(Boolean);
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (path === undefined) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice("branch refs/heads/".length) ?? null;
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length) ?? null;
    entries.push({ path, branch, head, detached: lines.includes("detached"), prunable: lines.some((l) => l.startsWith("prunable")) });
  }
  return entries;
}

/** The app's branches (`aftermath/*`), sorted. */
export function branches(repo: string): string[] {
  const out = git(repo, "branch", "--list", "aftermath/*", "--format=%(refname:short)");
  return out === "" ? [] : out.split("\n").sort();
}

// ---------------------------------------------------------------- launch

/**
 * The scripted agent, the diagnostics probes, a predictable shell (phase 5's terminal launch)
 * and the scratch git config. Windows stay hidden (`launchApp`).
 */
export function launchBoard(
  opts: { dataDir?: string; env?: Record<string, string> } = {},
): Promise<Launched & { zdotdir: string }> {
  return launchTerminalApp({
    ...(opts.dataDir === undefined ? {} : { dataDir: opts.dataDir }),
    env: { AFTERMATH_TEST_DIAGNOSTICS: "1", ...appGitEnv(), ...opts.env },
  });
}

// ---------------------------------------------------------------- locators

export const boardPanel = (page: Page, projectId?: string): Locator =>
  projectId === undefined
    ? page.locator('[data-testid="board-panel"]')
    : page.locator(`[data-testid="board-panel"][data-project-id="${projectId}"]`);

export const readyBoard = (page: Page, projectId?: string): Locator =>
  projectId === undefined
    ? page.locator('[data-testid="board-panel"][data-state="ready"]')
    : page.locator(`[data-testid="board-panel"][data-state="ready"][data-project-id="${projectId}"]`);

export const boardTabs = (page: Page): Locator => page.locator('[data-testid="dock-tab"][data-kind="board"]');

/** `⌘B`, then a ready board. */
export async function openBoardViaKey(page: Page, projectId?: string): Promise<Locator> {
  await page.keyboard.press("Meta+KeyB");
  const board = readyBoard(page, projectId);
  await expect(board).toBeVisible({ timeout: UI_TIMEOUT_MS });
  return board;
}

/** The card titled `title` (exact). */
export const card = (page: Page, title: string): Locator =>
  page
    .locator('[data-testid="board-card"]')
    .filter({ has: page.locator('[data-testid="card-title"]').getByText(title, { exact: true }) });

export const handleOf = (page: Page, title: string): Locator => card(page, title).getByTestId("board-card-handle");

export const column = (page: Page, id: string): Locator => page.locator(`[data-testid="board-column"][data-column="${id}"]`);

/** UI 5: the card drawer's tabs (`overview`, `review`, `tests`, `activity`). */
export type DrawerTabId = "overview" | "review" | "tests" | "activity";

/** Shows one of the open card drawer's tabs (the drawer opens on the one its card's state calls for). */
export async function drawerTab(page: Page, tab: DrawerTabId): Promise<void> {
  const drawer = page.getByTestId("card-drawer");
  await drawer.locator(`[data-testid="drawer-tab"][data-tab="${tab}"]`).click();
  await expect(drawer).toHaveAttribute("data-tab", tab);
}

/**
 * UI 5: an action of the drawer's `…` menu (Delete card, and Stop / Remove worktree when they are
 * not the header's one action). Opens the menu; the item lives in a portal, outside the drawer.
 */
export async function drawerMenuItem(page: Page, testId: string): Promise<Locator> {
  await page.getByTestId("card-drawer").getByTestId("drawer-more").click();
  const item = page.getByTestId("drawer-more-menu").getByTestId(testId);
  await expect(item).toBeVisible();
  return item;
}

/** Closes the drawer's `…` menu when it is open (Escape goes to the menu, not the drawer). */
export async function closeDrawerMenu(page: Page): Promise<void> {
  const menu = page.getByTestId("drawer-more-menu");
  if (await menu.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
}

/**
 * UI 5: a drawer action wherever it is: the header's one action for the card's state, or an item
 * of `…` (a Done card that can merge shows Merge now first and Remove worktree in the menu).
 * Waits until it is in one of them; an opened menu stays open (the item is clickable).
 */
export async function drawerAction(page: Page, testId: string, timeout = 10_000): Promise<Locator> {
  const drawer = page.getByTestId("card-drawer");
  const inline = drawer.getByTestId(testId);
  const menu = page.getByTestId("drawer-more-menu");
  const item = menu.getByTestId(testId);
  let found: Locator | null = null;
  await expect
    .poll(
      async () => {
        if (await inline.isVisible()) {
          found = inline;
          return true;
        }
        if (!(await menu.isVisible())) await drawer.getByTestId("drawer-more").click();
        await expect(menu).toBeVisible();
        if ((await item.count()) > 0) {
          found = item;
          return true;
        }
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
        return false;
      },
      { timeout, intervals: [250] },
    )
    .toBe(true);
  return found!;
}

/** Titles in a column, in order. */
export function cardsIn(page: Page, col: string): Promise<string[]> {
  return column(page, col)
    .locator('[data-testid="card-title"]')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? "").trim()));
}

export async function badgeOf(page: Page, title: string): Promise<string> {
  return (await card(page, title).getAttribute("data-badge")) ?? "";
}

// ---------------------------------------------------------------- cards

/** `+` in the column, the title, Enter; waits for the card. */
export async function createCard(page: Page, col: "backlog" | "todo", title: string): Promise<void> {
  await column(page, col).getByTestId("new-card").click();
  const input = column(page, col).getByTestId("new-card-input");
  await input.fill(title);
  await input.press("Enter");
  await expect(column(page, col).locator('[data-testid="card-title"]').getByText(title, { exact: true })).toBeVisible({
    timeout: UI_TIMEOUT_MS,
  });
}

export type CardInfo = { id: string; title: string; column: string; threadId: string | null; badge: string | null };

/** One card through `CreateCard` (top of the column). */
export async function rpcCard(
  page: Page,
  projectId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<CardInfo> {
  const exit = await rawRpc(page, "CreateCard", { projectId, column: "todo", title, ...extra });
  if (!exit.ok) throw new Error(`CreateCard failed: ${exit.tag}`);
  return exit.value as CardInfo;
}

/** `n` cards through `CreateCard`, titled `seed NNN`. */
export async function seedCards(page: Page, projectId: string, n: number): Promise<CardInfo[]> {
  const out: CardInfo[] = [];
  for (let i = 0; i < n; i++) out.push(await rpcCard(page, projectId, `seed ${String(i).padStart(3, "0")}`));
  return out;
}

export type CardDetailView = {
  card: CardInfo & {
    worktree: string;
    queuePosition: number | null;
    imageCount: number;
    permissionMode: string;
    model: string;
    /** The run whose undo window is open on the server, else null. */
    undoRunId: string | null;
  };
  description: string;
  images: { id: string; name: string }[];
  worktree: { branch: string; path: string; baseRef: string | null; baseSha: string; baseDirty: boolean; state: string } | null;
  runs: { id: string; kind: string; state: string; error: string | null; turnId: string | null }[];
  lastError: string | null;
  /** C1 §7: the card's progress note (`board_set_progress`); null: none. */
  progress: string | null;
  editedSinceLastRun: boolean;
};

/** `GetCard`. */
export async function cardDetail(page: Page, cardId: string): Promise<CardDetailView> {
  const exit = await rawRpc(page, "GetCard", { cardId });
  if (!exit.ok) throw new Error(`GetCard failed: ${exit.tag}`);
  return exit.value as CardDetailView;
}

/** One RPC whose failure fields (`reason`) matter. */
export async function rpcDetailed(page: Page, tag: string, payload: unknown): Promise<RpcDetailedExit> {
  const s = await rpcSession(page);
  try {
    return await s.call(tag, payload);
  } finally {
    s.close();
  }
}

/** `MoveCard` straight to the server (no toast, no renderer placement). */
export async function rpcMove(page: Page, cardId: string, toColumn: string, toIndex = 0, confirmInterrupt = false): Promise<void> {
  const exit = await rawRpc(page, "MoveCard", { cardId, toColumn, toIndex, ...(confirmInterrupt ? { confirmInterrupt: true } : {}) });
  if (!exit.ok) throw new Error(`MoveCard failed: ${exit.tag}`);
}

// ---------------------------------------------------------------- streams

/**
 * Opens a stream RPC on its own socket and collects its values until `until` holds or `ms`
 * passes (acking every chunk). The token stays in this process.
 */
export async function streamValues(
  page: Page,
  tag: string,
  payload: unknown,
  opts: { until?: (values: unknown[]) => boolean; ms?: number } = {},
): Promise<unknown[]> {
  const { serverUrl, token } = await page.evaluate(() => {
    const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
    return { serverUrl: a.serverUrl, token: a.token };
  });
  const url = new URL("/rpc", serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  const ws = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const values: unknown[] = [];
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => resolve(values), opts.ms ?? STREAM_TIMEOUT_MS);
      ws.on("message", (data) => {
        const parsed = JSON.parse(data.toString()) as unknown;
        for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
          const m = msg as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag: string } };
          if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
          if (m._tag === "Chunk") {
            values.push(...(m.values ?? []));
            ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
            if (opts.until?.(values)) {
              clearTimeout(timer);
              resolve(values);
            }
          }
          if (m._tag === "Exit") {
            clearTimeout(timer);
            if (m.exit?._tag === "Success") resolve(values);
            else reject(new Error(`${tag} failed: ${JSON.stringify(m.exit).slice(0, 200)}`));
          }
        }
      });
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    });
  } finally {
    ws.close();
  }
}

export type BoardView = { projectId: string; maxRunning: number; runningAll: number; cards: (CardInfo & { queuePosition: number | null })[] };

/** The first `WatchBoard` frame. */
export async function boardSnapshot(page: Page, projectId: string): Promise<BoardView> {
  const values = await streamValues(page, "WatchBoard", { projectId }, { until: (v) => v.length > 0 });
  if (values.length === 0) throw new Error("WatchBoard: no frame");
  return values[0] as BoardView;
}

export type WorkspaceView = {
  projects: {
    project: { id: string; name: string; path: string };
    threads: { id: string; status: string; permissionMode: string; worktree?: { branch: string; cardId: string | null } }[];
  }[];
};

/** The first `WatchWorkspace` frame. */
export async function workspace(page: Page): Promise<WorkspaceView> {
  const values = await streamValues(page, "WatchWorkspace", {}, { until: (v) => v.length > 0 });
  if (values.length === 0) throw new Error("WatchWorkspace: no frame");
  return values[0] as WorkspaceView;
}

export const threadsOf = (ws: WorkspaceView, projectId: string) =>
  ws.projects.find((p) => p.project.id === projectId)?.threads ?? [];

export type ThreadEventView = { seq: number; turnId: string; body: { type: string } & Record<string, unknown> };

/** Every persisted event of a thread (the replay of `SubscribeThread`, collected for `ms`). */
export async function threadEvents(page: Page, threadId: string, ms = 1_000): Promise<ThreadEventView[]> {
  return (await streamValues(page, "SubscribeThread", { threadId, afterSeq: 0 }, { ms })) as ThreadEventView[];
}

/** `turn-started` events of a thread. */
export async function turnsOf(page: Page, threadId: string): Promise<number> {
  return (await threadEvents(page, threadId)).filter((e) => e.body.type === "turn-started").length;
}

/** The newest `user-message` of a thread. */
export async function lastUserMessage(page: Page, threadId: string): Promise<{ text: string; attachments: { name: string }[] }> {
  const msgs = (await threadEvents(page, threadId)).filter((e) => e.body.type === "user-message");
  const last = msgs.at(-1);
  if (last === undefined) throw new Error("no user-message");
  return { text: String(last.body.text ?? ""), attachments: (last.body.attachments as { name: string }[] | undefined) ?? [] };
}

export type Diag = { turns: number; board: { watchers: number; timers: number; pending: number; queued: number; running: number } };

/** `GetDiagnostics` (the app runs with the probes on). */
export async function diag(page: Page): Promise<Diag> {
  const exit = await rawRpc(page, "GetDiagnostics", { gc: false });
  if (!exit.ok) throw new Error(`GetDiagnostics failed: ${exit.tag}`);
  return exit.value as Diag;
}

// ---------------------------------------------------------------- toasts

export const startToast = (page: Page, title?: string): Locator =>
  title === undefined
    ? page.getByTestId("start-toast")
    : page.getByTestId("start-toast").filter({ hasText: `“${title}”` });

export async function waitToastGone(page: Page, runId: string): Promise<void> {
  await expect(page.locator(`[data-testid="start-toast"][data-run-id="${runId}"]`)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

// ---------------------------------------------------------------- recorders

/**
 * Records every change of each card's column and badge in the page (a MutationObserver), so a
 * badge that lasts one frame is still seen. Read with `cardTimeline`.
 */
export async function recordCards(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __cardLog?: Record<string, string[]> };
    if (w.__cardLog !== undefined) return;
    const log: Record<string, string[]> = {};
    w.__cardLog = log;
    const read = (): void => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-testid="board-card"]')) {
        const title = el.querySelector('[data-testid="card-title"]')?.textContent?.trim() ?? "";
        const entry = `${el.getAttribute("data-column") ?? ""}:${el.getAttribute("data-badge") ?? ""}`;
        const list = (log[title] ??= []);
        if (list.at(-1) !== entry) list.push(entry);
      }
    };
    read();
    new MutationObserver(read).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-badge", "data-column"],
    });
  });
}

/** `column:badge` entries of a card, in order (`in_progress:running`). */
export function cardTimeline(page: Page, title: string): Promise<string[]> {
  return page.evaluate((t) => (window as unknown as { __cardLog?: Record<string, string[]> }).__cardLog?.[t] ?? [], title);
}

/** Records every text the drag-and-drop live region announces. */
export async function recordAnnouncements(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __announced?: string[] };
    if (w.__announced !== undefined) return;
    const said: string[] = [];
    w.__announced = said;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[id^="dnd-kit-announcement"]')) {
        const text = el.textContent ?? "";
        if (text !== "" && said.at(-1) !== text) said.push(text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}

export const announcements = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __announced?: string[] }).__announced ?? []);

// ---------------------------------------------------------------- drag

type Box = { x: number; y: number; width: number; height: number };

const boxOf = async (l: Locator): Promise<Box | null> => l.boundingBox();

type Aim = {
  /** Where the pointer goes. */
  x: number;
  y: number;
  /** Where that puts the dragged card's centre, which the board judges a slot by. */
  centreY: number;
  /** The card the slot is judged against: before it (`toIndex` < n) or after it (the last). */
  ref: Box | null;
  /** The cards in the target column, the dragged one left out (a `toIndex` past them is the end, n). */
  n: number;
};

/**
 * Where to release so the card lands at `toIndex` (the dragged card left out), or null when off
 * screen. The board (`computeDrop` in board-view.tsx) judges the slot by the dragged card's
 * centre, not the pointer: before a card when that centre is above the card's middle, after it
 * when below; over the column's empty space, at its end. `offsetY` is the dragged card's centre
 * minus the pointer. `attempt` picks another point inside the same valid zone: for a slot before
 * card k, the centre at 25 %, 10 % or 40 % of card k's height; for the end, below the last card,
 * or the centre at 75 % or 90 % of the last card. The pointer stays over the card it is judged
 * against, so that card is the drop target.
 */
async function slotPoint(page: Page, title: string, toColumn: string, toIndex: number, attempt = 0, offsetY = 0): Promise<Aim | null> {
  const cols = await boxOf(page.getByTestId("board-columns").first());
  const body = await boxOf(column(page, toColumn).getByTestId("board-column-body"));
  if (cols === null || body === null) return null;
  const x = body.x + body.width / 2;
  if (x < cols.x + EDGE_MARGIN_PX || x > cols.x + cols.width - EDGE_MARGIN_PX) return null;
  const others = column(page, toColumn)
    .locator('[data-testid="board-card"]')
    .filter({ hasNot: page.locator('[data-testid="card-title"]').getByText(title, { exact: true }) });
  const n = await others.count();
  const aim = aimOf(toIndex, n, attempt);
  if (aim.kind === "empty") return { x, y: body.y + EMPTY_BODY_PX, centreY: body.y + EMPTY_BODY_PX + offsetY, ref: null, n };
  const onto = (b: Box, fraction: number): Aim => {
    const centreY = b.y + b.height * fraction;
    const y = Math.min(Math.max(centreY - offsetY, b.y + 2), b.y + b.height - 2);
    return { x, y, centreY: y + offsetY, ref: b, n };
  };
  const b = await boxOf(others.nth(aim.kind === "before" ? toIndex : n - 1));
  if (b === null) return null;
  if (aim.kind !== "below") return onto(b, aim.fraction);
  const y = Math.min(b.y + b.height + BELOW_LAST_PX, body.y + body.height - 4);
  return { x, y, centreY: y + offsetY, ref: b, n };
}

/**
 * The board's drop indicator: the column it is in and its index there (the dragged card left
 * out), or null when no column shows one. A column still mounting its cards in steps
 * (board-column.tsx) draws a line past its mounted cards after the last mounted one, so the index
 * then reads as the mounted count; `slotPoint` counts the same rendered cards, and the steps end
 * within a few tasks of the board's first render, long before a drag.
 */
function dropIndicator(page: Page): Promise<{ column: string | null; index: number | null } | null> {
  return page.evaluate(() => {
    const col = document.querySelector('[data-testid="board-column"][data-drop-target="true"]');
    if (col === null) return null;
    const body = col.querySelector('[data-testid="board-column-body"]');
    let index: number | null = null;
    let i = 0;
    for (const el of body?.querySelectorAll('[data-testid="board-card"], [data-testid="board-drop-indicator"]') ?? []) {
      if (el.getAttribute("data-testid") === "board-drop-indicator") {
        index = i;
        break;
      }
      if (el.getAttribute("data-drag-source") !== "true") i += 1;
    }
    return { column: col.getAttribute("data-column"), index };
  });
}

/**
 * Before the press (nothing is dragging yet), as an owner arranges the board before a drag:
 * scrolls the strip so the source and `toColumn` both sit in its middle 60 % when they fit, else
 * so the source's column sits in the middle; scrolls the source's column body so the card sits in
 * its middle, and `toColumn`'s body so the point `slotPoint` aims at does (its end, for a slot
 * below the last card). A reorder in the card's own column centres the midpoint of the card and
 * the slot when both fit in the body's middle 60 %, else the card (the press needs it; the body's
 * own auto-scroll brings the slot in). The browser clamps every scroll at its ends. Why the middle: `@dnd-kit`'s
 * AutoScroller scrolls a container while the pointer is within 20 % of its width (or height) of an
 * edge it can still scroll towards (its default `threshold`, 0.2); the middle 60 % never scrolls.
 *
 * The strip is never scrolled by code during a drag: a column scrolled in that way (`scrollLeft`
 * while holding a card) showed the board's drop line at the column's end while the pointer held
 * still on the card at slot 0, eight tries running. A column that does not fit beside the source
 * is brought in by the board's own auto-scroll instead (`autoScrollToMiddle`), as an owner does.
 */
async function centreForPress(page: Page, title: string, toColumn: string, toIndex: number): Promise<void> {
  await card(page, title).evaluate(
    (el, { toColumn, title, toIndex, fraction, belowLast }) => {
      const strip = el.closest('[data-testid="board-columns"]');
      const col = el.closest('[data-testid="board-column"]');
      const body = el.closest('[data-testid="board-column-body"]');
      const target = strip?.querySelector(`[data-testid="board-column"][data-column="${toColumn}"]`) ?? null;
      const tBody = target?.querySelector('[data-testid="board-column-body"]') ?? null;
      const othersIn = (b: Element): Element[] =>
        [...b.querySelectorAll('[data-testid="board-card"]')].filter(
          (c) => c.querySelector('[data-testid="card-title"]')?.textContent?.trim() !== title,
        );
      if (strip !== null && col !== null) {
        const s = strip.getBoundingClientRect();
        const c = col.getBoundingClientRect();
        const sx = c.left + c.width / 2;
        const t = target?.getBoundingClientRect();
        const tx = t === undefined ? sx : t.left + t.width / 2;
        // Both centres inside the middle 60 % once the midpoint is centred?
        const fits = Math.abs(tx - sx) / 2 <= s.width * 0.3;
        strip.scrollLeft += (fits ? (sx + tx) / 2 : sx) - (s.left + s.width / 2);
      }
      if (body !== null) {
        const b = body.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const cardY = r.top + r.height / 2;
        let goal = cardY;
        if (tBody === body) {
          // A reorder in the card's own column: the slot's aim point too, when both fit.
          const others = othersIn(body);
          const k = others[Math.min(toIndex, others.length - 1)]?.getBoundingClientRect();
          const slotY = k === undefined ? null : toIndex < others.length ? k.top + k.height * fraction : k.bottom + belowLast;
          if (slotY !== null && Math.abs(slotY - cardY) / 2 <= b.height * 0.3) goal = (slotY + cardY) / 2;
        }
        body.scrollTop += goal - (b.top + b.height / 2);
      }
      if (tBody === null || tBody === body) return;
      const others = othersIn(tBody);
      if (toIndex >= others.length) {
        tBody.scrollTop = tBody.scrollHeight;
        return;
      }
      const r = others[toIndex]!.getBoundingClientRect();
      const b = tBody.getBoundingClientRect();
      tBody.scrollTop += r.top + r.height * fraction - (b.top + b.height / 2);
    },
    { toColumn, title, toIndex, fraction: SLOT_AIM_FRACTION, belowLast: BELOW_LAST_PX },
  );
}

/**
 * During a drag: brings `toColumn`'s centre into the strip's middle band (30-70 % of its width)
 * with the board's own auto-scroll, the pointer held just inside the edge zone on that side (slow,
 * so it stops near the band), then parks the pointer back in the strip's middle, where nothing
 * scrolls. True when the column is in the band, or the strip can scroll no further that way.
 */
async function autoScrollToMiddle(page: Page, toColumn: string, park: () => Promise<void>): Promise<boolean> {
  for (let i = 0; i < AUTOSCROLL_TRIES; i++) {
    const st = await column(page, toColumn).evaluate((col) => {
      const strip = col.closest('[data-testid="board-columns"]');
      if (strip === null) return null;
      const s = strip.getBoundingClientRect();
      const c = col.getBoundingClientRect();
      const cx = c.left + c.width / 2;
      const canLeft = strip.scrollLeft > 0;
      const canRight = strip.scrollLeft < strip.scrollWidth - strip.clientWidth - 1;
      const dir = cx < s.left + s.width * 0.3 && canLeft ? -1 : cx > s.right - s.width * 0.3 && canRight ? 1 : 0;
      return { dir, x: s.left, y: s.top, w: s.width, h: s.height };
    });
    if (st === null) return false;
    if (st.dir === 0) {
      if (i > 0) await park();
      return true;
    }
    const zone = st.w * AUTOSCROLL_ZONE;
    const x = st.dir > 0 ? st.x + st.w - zone * (1 - AUTOSCROLL_DEPTH) : st.x + zone * (1 - AUTOSCROLL_DEPTH);
    await page.mouse.move(x, st.y + st.h / 2, { steps: 3 });
    await page.waitForTimeout(AUTOSCROLL_POLL_MS);
  }
  await park();
  return false;
}

/**
 * Resolves true once the strip's and `toColumn`'s scroll offsets and boxes stay the same for
 * `STILL_FRAMES` frames and `STILL_MIN_MS`; false when they still move after `STILL_TIMEOUT_MS`.
 */
async function holdsStill(page: Page, toColumn: string): Promise<boolean> {
  return column(page, toColumn).evaluate(
    async (col, { frames, minMs, timeoutMs }) => {
      const strip = col.closest('[data-testid="board-columns"]');
      const body = col.querySelector('[data-testid="board-column-body"]');
      if (strip === null || body === null) return false;
      const read = (): string => {
        const c = col.getBoundingClientRect();
        const b = body.getBoundingClientRect();
        return [strip.scrollLeft, body.scrollTop, c.left, c.width, b.top, b.height].map((v) => Math.round(v)).join(":");
      };
      const t0 = performance.now();
      let last = read();
      let since = t0;
      let same = 0;
      while (performance.now() - t0 < timeoutMs) {
        // A timer, not requestAnimationFrame: an unfocused test window may throttle frames to none.
        await new Promise((r) => setTimeout(r, 16));
        const now = read();
        if (now !== last) {
          last = now;
          since = performance.now();
          same = 0;
          continue;
        }
        same += 1;
        if (same >= frames && performance.now() - since >= minMs) return true;
      }
      return false;
    },
    { frames: STILL_FRAMES, minMs: STILL_MIN_MS, timeoutMs: STILL_TIMEOUT_MS },
  );
}

/** The `data-column` of the board column under a viewport point (the drag overlay left out). */
function columnAt(page: Page, at: { x: number; y: number }): Promise<string | null> {
  return page.evaluate(({ x, y }) => {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.closest('[data-testid="board-card-overlay"]') !== null) continue;
      const col = el.closest('[data-testid="board-column"]');
      if (col !== null) return col.getAttribute("data-column");
    }
    return null;
  }, at);
}

/**
 * A real pointer drag: arrange the strip before the press (`centreForPress`: source and target in
 * its middle when they fit); press on the card's handle and move past the 4 px activation; park
 * the pointer in the strip's middle (out of every auto-scroll zone); bring the target column to
 * the strip's middle with the board's own auto-scroll (`autoScrollToMiddle`, only when it is not
 * there already) and wait until nothing moves; move onto the
 * slot in `DRAG_STEPS` steps; then, before releasing, check that nothing moves any more, that the
 * slot is still where the pointer is, and that the column under the pointer is `toColumn`, else
 * aim again (`AIM_TRIES`). Independent of the window and sidebar widths and of where the strip
 * was scrolled. The aim allows for the dragged card's centre sitting off the pointer (the board
 * judges a slot by that centre). Last, the board's own drop indicator must show `toColumn` at
 * `toIndex` before the release; if not, it aims again at another point of the same valid zone
 * (`slotPoint`'s attempts). When every try put the dragged card's centre where the board's rule
 * means that slot and the board still showed another one, the error says "product drag bug?":
 * reported as one, not re-aimed away. `beforeDrop` runs with the pointer over the slot. `anySlot`:
 * the indicator only has to show `toColumn` (for a spec that checks the column, not the slot).
 */
export async function dragCard(
  page: Page,
  title: string,
  toColumn: string,
  toIndex: number,
  opts: { beforeDrop?: () => Promise<void>; anySlot?: boolean } = {},
  /** This is the one retry of a drop that missed its column (below). */
  retried = false,
): Promise<number> {
  // A drop's overlay animates back before the next drag can start: wait for it to go.
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="board-card"][data-drag-source="true"]')).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  const handle = handleOf(page, title);
  const cardId = await card(page, title).getAttribute("data-card-id", { timeout: UI_TIMEOUT_MS });
  // The column it is shown in: Verify (`review`) also shows the cards in `test`.
  const fromColumn = await card(page, title).evaluate(
    (el) => el.closest('[data-testid="board-column"]')?.getAttribute("data-column") ?? null,
    undefined,
    { timeout: UI_TIMEOUT_MS },
  );
  if (cardId === null || fromColumn === null) throw new Error(`dragCard: ${title} has no id or column`);
  // Press in the strip's calm middle, on the handle itself: the strip and the source's column are
  // scrolled before the press (`centreForPress`), nothing may move, and the
  // element under the press point must be this card's handle. `scrollIntoViewIfNeeded` alone
  // could leave the handle clipped at the strip's edge after an earlier drag scrolled it away, and
  // the press then started no drag (no overlay). A press that starts no drag is released off the
  // card (no click, so no drawer opens) and tried again; the error says what was under it.
  let start: { x: number; y: number } | null = null;
  const pressMisses: string[] = [];
  for (let i = 0; start === null && i < PRESS_TRIES; i++) {
    await centreForPress(page, title, toColumn, toIndex);
    if (!(await holdsStill(page, fromColumn))) {
      pressMisses.push("the strip kept moving before the press");
      continue;
    }
    const hb = await handle.boundingBox();
    if (hb === null) {
      pressMisses.push("the handle has no box");
      continue;
    }
    // At the handle's centre: the drop is judged by the dragged shape's centre, so it must sit under the pointer.
    const at = { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 };
    const hit = await page.evaluate(
      ({ x, y, id }) => {
        const el = document.elementFromPoint(x, y);
        const handleId = el?.closest('[data-testid="board-card-handle"]')?.getAttribute("data-card-id") ?? null;
        const what = el === null ? "nothing" : `${el.tagName.toLowerCase()}${el.getAttribute("data-testid") ? `[${el.getAttribute("data-testid")}]` : ""}`;
        return { ok: handleId === id, what };
      },
      { ...at, id: cardId },
    );
    if (!hit.ok) {
      pressMisses.push(`the press point (${Math.round(at.x)}, ${Math.round(at.y)}) is over ${hit.what}, not the handle`);
      continue;
    }
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + ACTIVATE_PX, at.y + 2, { steps: 4 });
    const started = await expect(page.getByTestId("board-card-overlay"))
      .toBeVisible({ timeout: PRESS_ACTIVATE_MS })
      .then(() => true)
      .catch(() => false);
    if (started) {
      start = at;
      break;
    }
    // Release over the source column's label: a click there opens nothing.
    const header = await boxOf(column(page, fromColumn).getByTestId("board-column-header"));
    if (header !== null) await page.mouse.move(header.x + 12, header.y + header.height / 2, { steps: 2 });
    await page.mouse.up();
    // Escape only when a drag did start late (its overlay is up): with no drag, it would go to
    // whatever has focus and close a drawer or dialog the spec opened.
    if ((await page.getByTestId("board-card-overlay").count()) > 0) await page.keyboard.press("Escape");
    await page.waitForTimeout(DRAG_CLICK_GUARD_MS);
    pressMisses.push(`a press on the handle at (${Math.round(at.x)}, ${Math.round(at.y)}) started no drag`);
  }
  if (start === null) throw new Error(`dragCard: could not pick up "${title}" in ${PRESS_TRIES} tries: ${pressMisses.join("; ")}`);
  const park = async (steps: number): Promise<void> => {
    const strip = await boxOf(column(page, toColumn).locator('xpath=ancestor::*[@data-testid="board-columns"][1]'));
    if (strip === null) throw new Error(`dragCard: the board's columns have no box`);
    await page.mouse.move(strip.x + strip.width / 2, strip.y + strip.height / 2, { steps });
  };
  // The dragged card's centre minus the pointer: the board judges a slot by that centre.
  const offsetY = async (pointerY: number): Promise<number> => {
    const o = await boxOf(page.getByTestId("board-card-overlay"));
    return o === null ? 0 : o.y + o.height / 2 - pointerY;
  };
  let offset = await offsetY(start.y + 2);
  let aimed: Aim | null = null;
  const misses: string[] = [];
  /** Tries where the pointer held still over toColumn, the dragged card's centre sat in the zone that means slot toIndex, and the board still showed another drop. */
  let boardDisagreed = 0;
  /** How many different aims `slotPoint` cycles through for this slot (the verdict needs that many disagreements). */
  let cycle = 0;
  for (let i = 0; aimed === null && i < AIM_TRIES; i++) {
    // Out of every auto-scroll zone first; then the board's own auto-scroll brings the target in.
    await park(4);
    if (!(await autoScrollToMiddle(page, toColumn, () => park(4)))) {
      misses.push(`the board's auto-scroll did not bring ${toColumn} to the strip's middle`);
      continue;
    }
    if (!(await holdsStill(page, toColumn))) {
      misses.push("the strip kept scrolling with the pointer parked in its middle");
      continue;
    }
    const target = await slotPoint(page, title, toColumn, toIndex, i, offset);
    if (target === null) {
      misses.push(`${toColumn} is not in the strip's view after scrolling it to the middle`);
      continue;
    }
    await page.mouse.move(target.x, target.y, { steps: i === 0 ? DRAG_STEPS : 5 });
    await page.waitForTimeout(SETTLE_MS);
    if (!(await holdsStill(page, toColumn))) {
      misses.push(`the strip kept scrolling with the pointer on the slot (${Math.round(target.x)}, ${Math.round(target.y)})`);
      continue;
    }
    const again = await slotPoint(page, title, toColumn, toIndex, i, offset);
    if (again === null || Math.abs(again.x - target.x) > 2 || Math.abs(again.y - target.y) > 2) {
      misses.push("the slot moved away from the pointer");
      continue;
    }
    const under = await columnAt(page, target);
    if (under !== toColumn) {
      misses.push(`the pointer is over ${under ?? "no column"}`);
      continue;
    }
    // Where the dragged card's centre really is now; a different offset than assumed: aim again with it.
    const measured = await offsetY(target.y);
    const centreY = target.y + measured;
    // The board's own drop indicator must show toColumn at toIndex (the end, n, for any toIndex
    // past the column's cards; any index with `anySlot`).
    const want = opts.anySlot === true ? "any" : toIndex;
    let shown = await dropIndicator(page);
    const until = Date.now() + INDICATOR_MS;
    while (!indicatorMatches(shown, toColumn, want, target.n) && Date.now() < until) {
      await page.waitForTimeout(50);
      shown = await dropIndicator(page);
    }
    if (indicatorMatches(shown, toColumn, want, target.n)) {
      aimed = target;
      break;
    }
    cycle = aimCycle(toIndex, target.n);
    const ref = target.ref;
    const inZone =
      ref === null ||
      (toIndex < (await cardsIn(page, toColumn)).filter((t) => t !== title).length
        ? centreY > ref.y && centreY < ref.y + ref.height / 2
        : centreY > ref.y + ref.height / 2);
    if (inZone && Math.abs(measured - offset) <= 2) boardDisagreed += 1;
    misses.push(
      `pointer (${Math.round(target.x)}, ${Math.round(target.y)}) over ${toColumn}, dragged card's centre at y=${Math.round(centreY)}` +
        (ref === null ? "" : ` (judged card y=${Math.round(ref.y)}..${Math.round(ref.y + ref.height)})`) +
        `, board's drop indicator at ${shown === null ? "none" : `${shown.column ?? "?"}[${shown.index ?? "?"}]`}`,
    );
    offset = measured;
  }
  if (aimed === null) {
    await page.keyboard.press("Escape");
    await page.mouse.up();
    // Every try put the dragged card's centre where the board's own rule means toColumn[toIndex]
    // and the board showed another slot: a product bug, reported, not re-aimed away.
    const verdict = dragVerdict(boardDisagreed, cycle);
    throw new Error(`dragCard: ${verdict}could not drop "${title}" at ${toColumn}[${toIndex}] in ${AIM_TRIES} tries: ${misses.join("; ")}`);
  }
  if (opts.beforeDrop !== undefined) await opts.beforeDrop();
  const label = ((await column(page, toColumn).getByRole("heading").first().textContent()) ?? "").trim();
  // Every board appends its own live region and an earlier board's stays in the document, so the
  // drop's line is the one that changed, not the last region's.
  const before = await announcementTexts(page);
  await page.mouse.up();
  const droppedAt = Date.now();
  // The board ignores a click this soon after a drop (its drag-click guard, 250 ms).
  await page.waitForTimeout(DRAG_CLICK_GUARD_MS);
  // The pointer missed: the board announces a drop into another column than the one aimed at
  // (seen under a loaded whole-suite run: "Dropped “hang d” in To do", its own column). An owner
  // would drag again; so does this, once. Never after `beforeDrop` (it may cancel on purpose), and
  // never on a drop into the right column the board then refuses or asks to confirm.
  if (opts.beforeDrop === undefined && !retried && label !== "") {
    const said = await dropAnnouncement(page, title, before);
    // A drop the board asks to confirm holds the board behind its dialog: no second drag under it.
    const confirming = await page.getByTestId("confirm-dialog").isVisible().catch(() => false);
    if (said !== null && !confirming && missedDrop(said, title, label)) {
      // Not silently absorbed: a board that really drops into the wrong column shows up in the
      // report (and the run's log) every time this fires.
      noteMissedDrop(`"${title}" aimed at ${label}: ${said} (dragged again once)`);
      return dragCard(page, title, toColumn, toIndex, opts, true);
    }
  }
  return droppedAt;
}

/** The text of every drag-and-drop live region, by its id. */
const announcementTexts = (page: Page): Promise<Record<string, string>> =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('[id^="dnd-kit-announcement"]')].map((el) => [el.id, (el.textContent ?? "").trim()]),
    ),
  );

/** How long the board may take to announce a drop (the library schedules the live region's update). */
const DROP_ANNOUNCE_MS = 1_500;

/**
 * This drop's announcement: a live region whose text changed since `before` to a line about
 * `title` ("Dropped “…” in …" or "Cancelled. …"), or null when none came in time.
 */
async function dropAnnouncement(page: Page, title: string, before: Record<string, string>): Promise<string | null> {
  const until = Date.now() + DROP_ANNOUNCE_MS;
  for (;;) {
    const now = await announcementTexts(page);
    const said = Object.entries(now).find(
      ([id, text]) => text !== before[id] && (text.startsWith(`Dropped “${title}” in `) || text.startsWith("Cancelled.")),
    );
    if (said !== undefined) return said[1];
    if (Date.now() >= until) return null;
    await page.waitForTimeout(100);
  }
}

/** The annotation `dragCard` adds to the running test when a drop missed its column and it dragged again. */
export const MISSED_DROP_ANNOTATION = "dragCard-missed-drop";

function noteMissedDrop(description: string): void {
  console.warn(`dragCard: missed drop: ${description}`);
  try {
    test.info().annotations.push({ type: MISSED_DROP_ANNOTATION, description });
  } catch {
    // Outside a test (a script driving the board): the log line above is the record.
  }
}

export { missedDrop };

/** Focuses the card's handle and presses `keys` one by one. */
export async function keyboardMove(page: Page, title: string, keys: readonly string[]): Promise<void> {
  const handle = handleOf(page, title);
  await handle.focus();
  for (const key of keys) {
    await page.keyboard.press(key);
    await page.waitForTimeout(KEY_GAP_MS);
  }
}

/**
 * C1 §5: writes `board.resumeAfterRestart` straight into the data dir's database (no UI or route
 * yet). The engine reads it once, when it requeues the runs a restart interrupted, so writing it
 * any time before the next boot (app open or closed) is enough. Off: those runs stay `interrupted`.
 */
export function setResumeAfterRestart(dataDir: string, on: boolean): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('board.resumeAfterRestart', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(on ? "true" : "false");
  } finally {
    db.close();
  }
}
