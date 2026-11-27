import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import WebSocket from "ws";
import { press } from "./dock";
import { launchApp, type Launched } from "./launch";
import { rawRpc } from "./observe";
import { FIXTURES_DIR } from "./project";

/*
 * Terminal helpers. Terminal output is read from the DOM renderer's rows (real text), and is
 * never written to evidence beyond the fixed markers a test names.
 */

const UI_TIMEOUT_MS = 10_000;
const PID_POLL_MS = 50;
const RPC_TIMEOUT_MS = 15_000;
/** Variables of the test runner's own terminal that would change how the shell starts. */
/** The prompt is `<dir> % `. */
const ZSHRC = "PS1='%1~ %# '\n";
const RUNNER_SHELL_VARS = ["PS1", "TERM_PROGRAM", "TERM_SESSION_ID", "ZDOTDIR"] as const;

export type TerminalInfo = { terminalId: string; projectId: string; threadId: string | null; pid: number; shell: string };

/**
 * `launchChat` with a predictable shell: `/bin/zsh` (callers may override `SHELL`), `ZDOTDIR` at
 * a temp dir holding only a fixed prompt (the owner's rc files never run) and the runner's own `PS1` unset.
 */
export async function launchTerminalApp(
  opts: { dataDir?: string; env?: Record<string, string> } = {},
): Promise<Launched & { zdotdir: string }> {
  const zdotdir = mkdtempSync(join(tmpdir(), "aftermath-zdot-"));
  // Only a fixed prompt: macOS's /etc/zshrc prompt names the owner's user and host, which
  // would end up in committed screenshots.
  writeFileSync(join(zdotdir, ".zshrc"), ZSHRC);
  const saved = new Map<string, string | undefined>();
  for (const key of RUNNER_SHELL_VARS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    const launched = await launchApp(
      { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR, SHELL: "/bin/zsh", ZDOTDIR: zdotdir, ...opts.env },
      opts.dataDir === undefined ? {} : { dataDir: opts.dataDir },
    );
    return { ...launched, zdotdir };
  } finally {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

/** The rows xterm's DOM renderer shows, one string per row (non-breaking spaces as spaces, right-trimmed). */
export function termLines(panel: Locator): Promise<string[]> {
  return panel.evaluate((root) => {
    const rows = root.querySelector(".xterm-rows");
    if (rows === null) return [];
    return [...rows.children].map((r) => (r.textContent ?? "").replace(/ /g, " ").replace(/\s+$/, ""));
  });
}

export const termText = async (panel: Locator): Promise<string> => (await termLines(panel)).join("\n");

/** Clicks into xterm (so it has the keyboard focus), then types. */
export async function typeIn(panel: Locator, text: string): Promise<void> {
  await panel.locator(".xterm-screen").click();
  await expect
    .poll(() => panel.evaluate((root) => root.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA"), {
      timeout: UI_TIMEOUT_MS,
    })
    .toBe(true);
  await panel.page().keyboard.type(text);
}

/** Types `command` and presses Enter. */
export async function run(panel: Locator, command: string): Promise<void> {
  await typeIn(panel, command);
  await panel.page().keyboard.press("Enter");
}

export async function waitForTermText(panel: Locator, re: RegExp, ms = UI_TIMEOUT_MS): Promise<string> {
  await expect.poll(async () => re.test(await termText(panel)), { timeout: ms }).toBe(true);
  return termText(panel);
}

/** Waits for a line that is exactly `line`. */
export async function waitForLine(panel: Locator, line: string, ms = UI_TIMEOUT_MS): Promise<void> {
  await expect.poll(async () => (await termLines(panel)).includes(line), { timeout: ms }).toBe(true);
}

/** How many rows are exactly `line`. */
export const lineCount = async (panel: Locator, line: string): Promise<number> =>
  (await termLines(panel)).filter((l) => l === line).length;

/** The login zsh's prompt is up: the last non-empty row ends with `% ` or `%`. */
export async function waitForPrompt(panel: Locator, ms = UI_TIMEOUT_MS): Promise<void> {
  await expect
    .poll(
      async () => {
        const lines = (await termLines(panel)).filter((l) => l !== "");
        return /[%#$]$/.test(lines.at(-1) ?? "");
      },
      { timeout: ms },
    )
    .toBe(true);
}

export async function terminals(page: Page): Promise<TerminalInfo[]> {
  const exit = await rawRpc(page, "ListTerminals", {});
  if (!exit.ok) throw new Error(`ListTerminals failed: ${exit.tag}`);
  return exit.value as TerminalInfo[];
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // EPERM: it exists (someone else's process now holds the number): count it as alive.
    return true;
  }
}

/** Waits until every pid is gone; returns how long that took. Throws with the survivors. */
export async function waitPidsDead(pids: readonly number[], ms: number): Promise<number> {
  const t0 = Date.now();
  for (;;) {
    const alive = pids.filter(pidAlive);
    if (alive.length === 0) return Date.now() - t0;
    if (Date.now() - t0 > ms) throw new Error(`pids still alive after ${ms} ms: ${alive.join(", ")}`);
    await new Promise((r) => setTimeout(r, PID_POLL_MS));
  }
}

export const livePanel = (page: Page): Locator => page.locator('[data-testid="terminal-panel"][data-state="live"]');

/** `⌘J`, then waits for a live terminal panel (the newest one when several are mounted). */
export async function openTerminalViaKey(page: Page): Promise<Locator> {
  const before = await page.locator('[data-testid="dock-tab"][data-kind="terminal"]').count();
  await press(page, "Meta+KeyJ");
  await expect(page.locator('[data-testid="dock-tab"][data-kind="terminal"]')).toHaveCount(before + 1, {
    timeout: UI_TIMEOUT_MS,
  });
  const tab = page.locator('[data-testid="dock-tab"][data-kind="terminal"]').nth(before);
  await expect(tab).toHaveAttribute("data-terminal-id", /.+/, { timeout: UI_TIMEOUT_MS });
  const id = (await tab.getAttribute("data-terminal-id"))!;
  const panel = terminalPanel(page, id);
  await expect(panel).toHaveAttribute("data-state", "live", { timeout: UI_TIMEOUT_MS });
  return panel;
}

export const terminalPanel = (page: Page, terminalId: string): Locator =>
  page.locator(`[data-testid="terminal-panel"][data-terminal-id="${terminalId}"]`);

export const terminalTab = (page: Page, terminalId: string): Locator =>
  page.locator(`[data-testid="dock-tab"][data-kind="terminal"][data-terminal-id="${terminalId}"]`);

/** Terminal ids of every terminal tab, shown or hidden (a hidden panel is not in the DOM; its tab is). */
export const terminalTabIds = (page: Page): Promise<string[]> =>
  page
    .locator('[data-testid="dock-tab"][data-kind="terminal"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute("data-terminal-id") ?? ""));

// ---------------------------------------------------------------- raw terminal socket

export type RawTermEvent =
  | { type: "replay"; data: string; truncated: boolean; lastAppliedSeq: number }
  | { type: "data"; data: string }
  | { type: "exit"; exitCode: number | null; signal: number | null };

export type RawTermSession = {
  /** Sends a request and resolves with its exit; `send` alone does not wait. */
  call: (tag: string, payload: unknown) => Promise<{ ok: boolean; tag?: string; value?: unknown }>;
  /** Sends a request whose reply nobody waits for (a write lost with its socket). */
  send: (tag: string, payload: unknown) => void;
  /** Attaches and collects events (acking every chunk) until `exit` or `ms`. */
  attach: (terminalId: string, ms: number) => Promise<RawTermEvent[]>;
  close: () => void;
};

/**
 * One raw RPC socket with stream support (`Chunk` + `Ack`), for the terminal protocol itself.
 * The token stays in this process only.
 */
export async function rawTermSession(page: Page): Promise<RawTermSession> {
  const { serverUrl, token } = await page.evaluate(() => {
    const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
    return { serverUrl: a.serverUrl, token: a.token };
  });
  const url = new URL("/rpc", serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  const ws = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("raw terminal socket failed")), { once: true });
  });
  const exits = new Map<string, (exit: { ok: boolean; tag?: string; value?: unknown }) => void>();
  const chunks = new Map<string, (values: unknown[]) => void>();
  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data)) as unknown;
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = msg as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown } };
      if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (m._tag === "Chunk") {
        chunks.get(String(m.requestId))?.(m.values ?? []);
        ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
      }
      if (m._tag !== "Exit" || m.exit === undefined) continue;
      const id = String(m.requestId);
      const done = exits.get(id);
      exits.delete(id);
      if (done === undefined) continue;
      if (m.exit._tag === "Success") done({ ok: true, value: m.exit.value });
      else {
        const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as { _tag?: string; error?: { _tag?: string } }[];
        done({ ok: false, tag: causes.find((c) => c?._tag === "Fail")?.error?._tag ?? "unrecognised" });
      }
    }
  });
  let nextId = 0;
  const send = (tag: string, payload: unknown): string => {
    const id = String(++nextId);
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  };
  const call = (tag: string, payload: unknown) =>
    new Promise<{ ok: boolean; tag?: string; value?: unknown }>((resolve, reject) => {
      const id = String(nextId + 1);
      const timer = setTimeout(() => {
        exits.delete(id);
        reject(new Error(`rpc ${tag}: no Exit within ${RPC_TIMEOUT_MS} ms`));
      }, RPC_TIMEOUT_MS);
      exits.set(id, (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
      send(tag, payload);
    });
  const attach = (terminalId: string, ms: number) =>
    new Promise<RawTermEvent[]>((resolve) => {
      const events: RawTermEvent[] = [];
      const id = String(nextId + 1);
      const finish = (): void => {
        clearTimeout(timer);
        chunks.delete(id);
        exits.delete(id);
        resolve(events);
      };
      const timer = setTimeout(finish, ms);
      chunks.set(id, (values) => {
        for (const v of values) {
          events.push(v as RawTermEvent);
          if ((v as RawTermEvent).type === "exit") finish();
        }
      });
      exits.set(id, () => finish());
      send("AttachTerminal", { terminalId });
    });
  return {
    call,
    send: (tag, payload) => void send(tag, payload),
    attach,
    close: () => ws.close(),
  };
}
