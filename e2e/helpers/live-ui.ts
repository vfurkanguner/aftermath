import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";

/** Every live turn uses this model (the cheapest the picker offers). */
export const CHEAPEST_MODEL_LABEL = "Haiku (latest)";
/** The model id the picker stores for it (`CLAUDE_MODELS`). */
export const CHEAPEST_MODEL_ID = "haiku";

/**
 * AFT-650: picks `label` among `agent`'s models in the model chip's two-step menu (`chip` is the
 * chip; its menu opens when it is not open). The pointer hovers the provider's row, then slides
 * right along it into the submenu, as a hand does, before clicking the model: a one-step jump from
 * the row to a model lower down can read to Radix as leaving the row, which closes the submenu
 * under the click. A pick that missed so (the submenu closed) is tried again.
 */
export async function pickFromModelMenu(page: Page, chip: Locator, agent: string, label: string): Promise<void> {
  const menu = page.getByTestId("agent-model-menu");
  const row = page.locator(`[data-testid="agent-option"][data-agent="${agent}"]`);
  const models = page.locator(`[data-testid="model-menu"][data-agent="${agent}"]`);
  await expect(async () => {
    if (!(await menu.isVisible())) await chip.click();
    await row.hover();
    await expect(models).toBeVisible({ timeout: 2_000 });
    const r = (await row.boundingBox())!;
    const m = (await models.boundingBox())!;
    await page.mouse.move(m.x + 16, r.y + r.height / 2, { steps: 6 });
    await models.getByRole("menuitemradio", { name: label, exact: true }).click({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

/** Draft threads only: opens the model chip and picks the cheapest Claude model. */
export async function pickCheapestModel(page: Page): Promise<void> {
  await pickFromModelMenu(page, page.getByTestId("agent-picker").first(), "claude", CHEAPEST_MODEL_LABEL);
  await expect(page.getByTestId("model-picker")).toContainText(CHEAPEST_MODEL_LABEL);
}

/** Draft threads only: the permission toggle flips Auto and Ask; this leaves it on Ask. */
export async function setAskMode(page: Page): Promise<void> {
  const toggle = page.getByTestId("permission-toggle");
  if ((await toggle.textContent())?.trim() !== "Ask") await toggle.click();
  await expect(toggle).toHaveText("Ask");
}

// ---------------------------------------------------------------- the approval guard

export const OUTSIDE_REASON = "Writes outside the project";
/** The approval watcher's interval between page checks. */
export const GUARD_POLL_MS = 400;
const SUMMARY_MAX = 300;

export type CardVerdict = {
  /** Cards approved (never more than one). */
  approved: number;
  /** Every card that was denied, as one line of its text. */
  denied: string[];
  /** Unexpected errors of the watcher itself (never "the page went away" after it was stopped). */
  errors: string[];
};

type GuardArg = { expectedSummary: string; mayApprove: boolean; outside: string; allowOutside: boolean; summaryMax: number };
type GuardResult = { action: "approved" | "denied"; text: string } | null;

/**
 * Runs inside the page, so the check and the click are one synchronous step: the card that was
 * read is the card that is clicked. It is serialised into the page, so it uses no outer constants. Handles the first pending card not yet handled.
 */
function decideOneCard(arg: GuardArg): GuardResult {
  const w = window as unknown as { __guardHandled?: WeakSet<Element> };
  const handled = (w.__guardHandled ??= new WeakSet());
  for (const card of document.querySelectorAll('[data-testid="approval-card"]')) {
    const approve = card.querySelector<HTMLElement>('[data-testid="approval-approve"]');
    const deny = card.querySelector<HTMLElement>('[data-testid="approval-deny"]');
    if (approve === null || deny === null || handled.has(card)) continue;
    handled.add(card);
    const tool = card.querySelector('[data-testid="approval-title"]')?.getAttribute("data-tool") ?? "";
    const summary = (card.querySelector('[data-testid="approval-summary"]')?.textContent ?? "").trim();
    const whole = card.textContent ?? "";
    const ok =
      arg.mayApprove &&
      tool === "Bash" &&
      summary === arg.expectedSummary &&
      (arg.allowOutside || !whole.includes(arg.outside));
    (ok ? approve : deny).click();
    return { action: ok ? "approved" : "denied", text: whole.replace(/\s+/g, " ").trim().slice(0, arg.summaryMax) };
  }
  return null;
}

/**
 * Watches the approval cards of an Ask-mode thread. A card is approved only when it is a `Bash`
 * card with no outside-the-project reason whose summary is exactly "Run `<command>`", and only
 * once; every other card is denied and recorded. Call the returned function to stop and read the
 * verdict. The decision and the click happen in one page-side step, never a separate read and click.
 *
 * `allowOutside: true` (phase 9's `live-sandbox-outside-write` only) lifts the outside-the-project
 * clause and nothing else: the exact Bash command is still approved once, every other card is
 * still denied. It exists so the SDK's own outside-write ask cannot stop the command before the
 * seatbelt sees it; with `allowUnsandboxedCommands: false` the approved command still runs sandboxed.
 */
export type GuardHandle = (() => CardVerdict) & { peek(): CardVerdict };

export function guardApprovals(page: Page, command: string, opts: { allowOutside?: true } = {}): GuardHandle {
  const verdict: CardVerdict = { approved: 0, denied: [], errors: [] };
  const expectedSummary = `Run \`${command}\``;
  let stopped = false;
  void (async () => {
    while (!stopped) {
      try {
        const result = await page.evaluate(decideOneCard, {
          expectedSummary,
          mayApprove: verdict.approved === 0,
          outside: OUTSIDE_REASON,
          allowOutside: opts.allowOutside === true,
          summaryMax: SUMMARY_MAX,
        });
        if (result?.action === "approved") verdict.approved += 1;
        else if (result?.action === "denied") verdict.denied.push(result.text);
      } catch (error) {
        if (stopped) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[guardApprovals] ${message}`);
        verdict.errors.push(message);
        return;
      }
      await new Promise((r) => setTimeout(r, GUARD_POLL_MS));
    }
  })();
  const stop = () => {
    stopped = true;
    return verdict;
  };
  /** A copy of the verdict so far; the watcher keeps running. */
  const peek = (): CardVerdict => ({ approved: verdict.approved, denied: [...verdict.denied], errors: [...verdict.errors] });
  return Object.assign(stop, { peek });
}

/** How long a SIGKILLed main may take to be reported gone. */
const KILL_EXIT_WAIT_MS = 10_000;
const KILL_EXIT_POLL_MS = 50;
/** After the kill: several watcher polls long, so a watcher still running would hit the dead page. */
export const KILL_SETTLE_MS = GUARD_POLL_MS * 4;

/**
 * SIGKILLs the main process, waits until it is reported gone, then waits `KILL_SETTLE_MS` so any
 * watcher call in flight (or a watcher still polling) meets the dead page. Returns the kill time.
 */
export async function killAndSettle(main: ChildProcess): Promise<number> {
  const killedAt = Date.now();
  process.kill(main.pid!, "SIGKILL");
  const gone = () => main.exitCode !== null || main.signalCode !== null;
  while (!gone()) {
    if (Date.now() - killedAt > KILL_EXIT_WAIT_MS) throw new Error(`main ${main.pid} still running ${KILL_EXIT_WAIT_MS} ms after SIGKILL`);
    await new Promise((r) => setTimeout(r, KILL_EXIT_POLL_MS));
  }
  await new Promise((r) => setTimeout(r, KILL_SETTLE_MS));
  return killedAt;
}

/**
 * The only hard-kill order: stop the approval watcher and take its verdict FIRST, then kill and
 * settle. The verdict is the live object, so anything the watcher recorded after the kill still
 * shows in it; a stopped watcher records nothing for the dead page.
 */
export async function stopGuardThenKill(guard: GuardHandle, main: ChildProcess): Promise<{ verdict: CardVerdict; killedAt: number }> {
  const verdict = guard();
  const killedAt = await killAndSettle(main);
  return { verdict, killedAt };
}

const STORED_BASH_WAIT_MS = 5_000;
const STORED_BASH_POLL_MS = 100;

/** `bashCommandsOf`, retried briefly until at least one Bash call is stored (returns what it has at the deadline). */
export async function storedBashCommands(dataDir: string, threadId: string): Promise<string[]> {
  const t0 = Date.now();
  for (;;) {
    const commands = bashCommandsOf(dataDir, threadId);
    if (commands.length > 0 || Date.now() - t0 > STORED_BASH_WAIT_MS) return commands;
    await new Promise((r) => setTimeout(r, STORED_BASH_POLL_MS));
  }
}

/** The `command` of every Bash tool call stored for the thread, in order (read-only). */
export function bashCommandsOf(dataDir: string, threadId: string): string[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT body FROM messages WHERE thread_id = ? AND type = 'tool-call' ORDER BY seq")
      .all(threadId) as { body: string }[];
    return rows
      .map((r) => JSON.parse(r.body) as { name?: string; input?: { command?: unknown } })
      .filter((b) => b.name === "Bash")
      .map((b) => String(b.input?.command ?? ""));
  } finally {
    db.close();
  }
}

export type GuardedBashFacts = {
  /** `approved-card`: one Ask card for the expected command was approved. `no-card`: the SDK never asked (an owner allow rule) and the command still ran once. */
  path: "approved-card" | "no-card";
  approved: number;
  denied: string[];
  errors: string[];
  bashCommands: string[];
  /** Empty when the outcome is exactly what the test expects. Record the facts first, then assert this is empty. */
  violations: string[];
};

/**
 * The outcome of a guarded Bash turn: exactly one approval of the expected command, or no card at
 * all together with exactly that one Bash tool call stored; never a denied card or a watcher error.
 */
export function judgeGuardedBash(verdict: CardVerdict, bashCommands: string[], command: string): GuardedBashFacts {
  const violations: string[] = [];
  if (verdict.errors.length > 0) violations.push("the approval watcher failed");
  if (verdict.denied.length > 0) violations.push("an unexpected approval card was denied");
  if (verdict.approved > 1) violations.push("more than one approval");
  if (bashCommands.length !== 1 || bashCommands[0] !== command) violations.push("the Bash tool calls are not exactly the expected command");
  const path = verdict.approved >= 1 ? "approved-card" : "no-card";
  return { path, approved: verdict.approved, denied: verdict.denied, errors: verdict.errors, bashCommands, violations };
}
