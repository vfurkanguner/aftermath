import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page } from "@playwright/test";
import WebSocket from "ws";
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
const AUTOSCROLL_EDGE_PX = 6;
const AUTOSCROLL_WAIT_MS = 120;
const AUTOSCROLL_TRIES = 60;
const SETTLE_MS = 120;
/** Re-aims at a slot that an auto-scroll moved, until it holds still. */
const REAIM_TRIES = 6;
/** Past the board's `DRAG_CLICK_GUARD_MS` (250). */
const DRAG_CLICK_GUARD_MS = 300;
/** A press that shows no drag overlay within this is let go and tried again (up to PRESS_TRIES presses). */
const PRESS_WAIT_MS = 3_000;
const PRESS_TRIES = 3;
const KEY_GAP_MS = 150;
const BELOW_LAST_PX = 24;
/** `slotPoint` aims this far down the card now at the slot. */
const SLOT_AIM_FRACTION = 0.25;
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
  card: CardInfo & { worktree: string; queuePosition: number | null; imageCount: number; permissionMode: string; model: string };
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

/** Where to release so the card lands at `toIndex` (the dragged card left out), or null when off screen. */
async function slotPoint(page: Page, title: string, toColumn: string, toIndex: number): Promise<{ x: number; y: number } | null> {
  const cols = await boxOf(page.getByTestId("board-columns").first());
  const body = await boxOf(column(page, toColumn).getByTestId("board-column-body"));
  if (cols === null || body === null) return null;
  const x = body.x + body.width / 2;
  if (x < cols.x + EDGE_MARGIN_PX || x > cols.x + cols.width - EDGE_MARGIN_PX) return null;
  const others = column(page, toColumn)
    .locator('[data-testid="board-card"]')
    .filter({ hasNot: page.locator('[data-testid="card-title"]').getByText(title, { exact: true }) });
  const n = await others.count();
  if (n === 0) return { x, y: body.y + EMPTY_BODY_PX };
  if (toIndex < n) {
    const b = await boxOf(others.nth(toIndex));
    if (b === null) return null;
    return { x, y: b.y + b.height * SLOT_AIM_FRACTION };
  }
  const last = await boxOf(others.nth(n - 1));
  if (last === null) return null;
  return { x, y: Math.min(last.y + last.height + BELOW_LAST_PX, body.y + body.height - 4) };
}

/**
 * Scrolls `toColumn`'s body (vertically only) so the card now at `toIndex` (the dragged card left
 * out) starts at the body's top when the point `slotPoint` aims at is out of the body's view, as
 * an owner scrolls a column before dropping into a slot of it. An earlier drag can leave the
 * column scrolled past its first cards (a handle's `scrollIntoViewIfNeeded`): `slotPoint` would
 * then aim above the body, over the column's header, where no owner can drop, and whether the
 * drop lands is luck.
 */
async function revealSlot(page: Page, title: string, toColumn: string, toIndex: number): Promise<void> {
  const others = column(page, toColumn)
    .locator('[data-testid="board-card"]')
    .filter({ hasNot: page.locator('[data-testid="card-title"]').getByText(title, { exact: true }) });
  if (toIndex >= (await others.count())) return;
  await others.nth(toIndex).evaluate((card, fraction) => {
    const body = card.closest('[data-testid="board-column-body"]');
    if (body === null) return;
    const c = card.getBoundingClientRect();
    const b = body.getBoundingClientRect();
    const aim = c.top + c.height * fraction;
    if (aim < b.top || aim > b.bottom) body.scrollTop += c.top - b.top;
  }, SLOT_AIM_FRACTION);
}

/**
 * Whether the column under `pt` (the drag overlay and its contents left out) is `toColumn`'s: the
 * column a drop there lands in.
 */
async function pointerOverColumn(page: Page, pt: { x: number; y: number }, toColumn: string): Promise<boolean> {
  return page.evaluate(
    ({ x, y, col }) => {
      for (const el of document.elementsFromPoint(x, y)) {
        if (el.closest('[data-testid="board-card-overlay"]') !== null) continue;
        const found = el.closest('[data-testid="board-column"]');
        if (found !== null) return found.getAttribute("data-column") === col;
      }
      return false;
    },
    { x: pt.x, y: pt.y, col: toColumn },
  );
}

/**
 * A real pointer drag: press on the card's handle, move past the 4 px activation, bring the
 * target column into view (the board's auto-scroll at its edge when it is narrow), move onto
 * the slot in `DRAG_STEPS` steps and release. `beforeDrop` runs with the pointer over the slot.
 */
export async function dragCard(
  page: Page,
  title: string,
  toColumn: string,
  toIndex: number,
  opts: { beforeDrop?: () => Promise<void> } = {},
  /** This is the one retry of a drop that missed its column (below). */
  retried = false,
): Promise<number> {
  // A drop's overlay animates back before the next drag can start: wait for it to go.
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="board-card"][data-drag-source="true"]')).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  const handle = handleOf(page, title);
  await revealSlot(page, title, toColumn, toIndex);
  const overlay = page.getByTestId("board-card-overlay");
  // A press that starts no drag changes nothing, so it is tried again: something drawn over the
  // handle for a moment (a start toast, a card chat opening in the dock) can take the press (seen
  // under load: no overlay after the press, the card never dragged).
  for (let attempt = 1; ; attempt++) {
    await handle.scrollIntoViewIfNeeded();
    const hb = await handle.boundingBox();
    if (hb === null) throw new Error(`dragCard: ${title} has no box`);
    // At the handle's centre: the drop is judged by the dragged shape's centre, so it must sit under the pointer.
    const start = { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + ACTIVATE_PX, start.y + 2, { steps: 4 });
    if (attempt >= PRESS_TRIES) {
      await expect(overlay).toBeVisible({ timeout: UI_TIMEOUT_MS });
      break;
    }
    const started = await overlay.waitFor({ state: "visible", timeout: PRESS_WAIT_MS }).then(
      () => true,
      () => false,
    );
    if (started) break;
    // Let go away from whatever took the press (a toast's Undo, say): no click lands anywhere.
    await page.mouse.move(0, 0, { steps: 2 });
    await page.mouse.up();
    await page.waitForTimeout(DRAG_CLICK_GUARD_MS);
  }
  /** The slot's point, auto-scrolling the strip (pointer at its edge) until the column is in view. */
  const bringIntoView = async (): Promise<{ x: number; y: number }> => {
    let target = await slotPoint(page, title, toColumn, toIndex);
    for (let i = 0; target === null && i < AUTOSCROLL_TRIES; i++) {
      const cols = (await boxOf(page.getByTestId("board-columns").first()))!;
      const body = (await boxOf(column(page, toColumn).getByTestId("board-column-body")))!;
      const right = body.x + body.width / 2 > cols.x + cols.width / 2;
      const edgeX = right ? cols.x + cols.width - AUTOSCROLL_EDGE_PX : cols.x + AUTOSCROLL_EDGE_PX;
      await page.mouse.move(edgeX, cols.y + cols.height / 2, { steps: 4 });
      await page.waitForTimeout(AUTOSCROLL_WAIT_MS);
      target = await slotPoint(page, title, toColumn, toIndex);
    }
    if (target === null) throw new Error(`dragCard: ${toColumn} never came into view`);
    return target;
  };
  const target = await bringIntoView();
  await page.mouse.move(target.x, target.y, { steps: DRAG_STEPS });
  await page.waitForTimeout(SETTLE_MS);
  // The slot may move under an auto-scroll (a narrow board's 200 px columns put a card close to
  // the strip's scroll edge): aim again until it holds still and the pointer is over the target
  // column. A slot pushed out of view by the scroll is brought back first: dropping at the old
  // point then would land in the neighbouring column (seen: a drop meant for In progress in Review).
  let aimed = target;
  for (let i = 0; i < REAIM_TRIES * 2; i++) {
    const again = (await slotPoint(page, title, toColumn, toIndex)) ?? (await bringIntoView());
    const still = Math.abs(again.x - aimed.x) <= 2 && Math.abs(again.y - aimed.y) <= 2;
    if (still && (await pointerOverColumn(page, aimed, toColumn))) break;
    await page.mouse.move(again.x, again.y, { steps: 5 });
    await page.waitForTimeout(SETTLE_MS);
    aimed = again;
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
    if (said !== null && !confirming && missedDrop(said, title, label)) return dragCard(page, title, toColumn, toIndex, opts, true);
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

/**
 * A "Dropped “<title>” in <column>…" announcement of this card naming another column than `label`
 * (another card's line is an earlier drag's, not yet replaced: no miss).
 */
export const missedDrop = (announced: string, title: string, label: string): boolean =>
  announced.startsWith(`Dropped “${title}” in `) && !announced.includes(` in ${label}, `) && !announced.endsWith(` in ${label}.`);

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
