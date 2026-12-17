// AFT-564, driven through the real app: the project's "Worktree setup command", the "Ready,
// auto-pull is off: Start" hint, and a goal's progress counting merged cards apart from closed ones.
//
// How this can fail (written before the test):
// - the setup command never runs in a card's new worktree (its build output is missing), or runs
//   in the main checkout instead;
// - a failing setup still hands the agent the half-built tree (a turn runs), or fails silently
//   (no harness error on the card, no output to read);
// - with auto-pull off, a Todo card whose dependencies are all met shows nothing, or a card whose
//   dependency is not met shows the hint too; Start does not start it;
// - a goal whose card merged but still sits in Merge reads "0/1", as if nothing had landed.
//
// Unit coverage (the stamp, a tree with the card's own work, the suggestions, the dispatcher's
// `ready`, the goal counts) is in packages/server/src/kanban/worktree-setup.test.ts,
// dispatcher.test.ts, reachable.test.ts, goals.test.ts and apps/web/src/board/*-view.test.ts; the
// Merge-column dependency with real git is in aft-564-merged-dependency.spec.ts.
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, column, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { closeP13, detailOf, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, runsOf } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** The dispatcher's pass runs on board changes and at least every minute: the hint lands within this. */
const DISPATCH_MS = 90_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

function worktreeOf(dataDir: string, cardId: string): string | null {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT path FROM worktrees WHERE card_id = ?").get(cardId) as { path: string } | undefined;
    return row?.path ?? null;
  } finally {
    db.close();
  }
}

/** `SetTestSettings` with the project's worktree setup command; throws on any failure. */
async function setWorktreeSetup(e: P13Env, command: string): Promise<void> {
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, worktreeSetup: command });
  if (!exit.ok) throw new Error(`SetTestSettings failed: ${exit.tag}`);
  expect((exit.value as { worktreeSetup: string }).worktreeSetup).toBe(command);
}

/** The board card's badge and the start of its note, as `badge|note`. */
const badgeOf = async (e: P13Env, title: string): Promise<string | null> => {
  const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as {
    cards: Array<{ title: string; badge: string | null; attentionNote?: string | null }>;
  };
  const found = snap.cards.find((x) => x.title === title);
  return found === undefined ? null : `${found.badge}|${found.attentionNote ?? ""}`;
};

test("worktree-setup-runs-in-the-new-worktree-before-the-agent", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await setWorktreeSetup(e, "mkdir -p .aft564-built && echo built-by-setup > .aft564-built/out.txt");

  const c = await rpcCard(e.page, e.projectId, "echo-options worktree setup passes");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:completed");

  // The build output is in the card's worktree, never in the main checkout.
  const wt = worktreeOf(e.dataDir, c.id);
  expect(wt).not.toBeNull();
  expect(readFileSync(join(wt!, ".aft564-built", "out.txt"), "utf8")).toBe("built-by-setup\n");
  expect(existsSync(join(e.repo, ".aft564-built"))).toBe(false);
  // No harness error on the card.
  expect(await badgeOf(e, "echo-options worktree setup passes")).not.toMatch(/^harness-error/);

  evidence("worktree-setup-runs-in-the-new-worktree-before-the-agent", { worktree: wt, built: true });
});

test("worktree-setup-failing-stops-the-card-as-a-harness-error", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await setWorktreeSetup(e, "echo aft564-setup-broke >&2; exit 7");

  const title = "echo-options worktree setup fails";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);

  // The run failed before any turn: the card shows the harness error with the setup's words.
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:failed");
  await expect.poll(() => badgeOf(e, title), { timeout: UI_MS * 2, ...POLL }).toMatch(/^harness-error\|/);
  const detail = await detailOf(e, c.id);
  // No agent turn was ever started on the half-built tree.
  expect(detail.runs).toHaveLength(1);
  expect(detail.runs[0]?.turnId ?? null).toBeNull();
  const lastError = (detail as unknown as { lastError: string | null }).lastError ?? "";
  expect(lastError).toMatch(/[Ww]orktree setup/);
  expect(lastError).toContain("aft564-setup-broke");
  // On the board: the card's badge says it needs the owner.
  await expect(card(e.page, title).getByTestId("card-badge")).toHaveAttribute("data-kind", "harness-error", { timeout: UI_MS });

  await screenshot(e.page, "worktree-setup-failing-stops-the-card-as-a-harness-error", "board");
  evidence("worktree-setup-failing-stops-the-card-as-a-harness-error", { runs: await runsOf(e, c.id), lastError });
});

test("ready-hint-on-a-todo-card-whose-dependencies-are-met-while-auto-pull-is-off", async () => {
  test.setTimeout(DISPATCH_MS + PIPELINE_TURN_MS * 4);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  // Auto-pull is off by default.
  await expect(e.page.getByTestId("board-auto-pull")).toHaveAttribute("aria-checked", "false", { timeout: UI_MS });

  // A: Done (it never ran: no branch, so Done is enough). C: still in Backlog.
  const a = await rpcCard(e.page, e.projectId, "aft564 dep done", { column: "backlog" });
  await rpcMove(e.page, a.id, "done", 0);
  const c = await rpcCard(e.page, e.projectId, "aft564 dep open", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "echo-options aft564 ready", { dependsOn: [a.id] });
  await rpcCard(e.page, e.projectId, "aft564 blocked", { dependsOn: [c.id] });
  await rpcCard(e.page, e.projectId, "aft564 free");

  const hint = card(e.page, "echo-options aft564 ready").getByTestId("card-ready-hint");
  await expect(hint).toBeVisible({ timeout: DISPATCH_MS });
  await expect(hint).toContainText("Ready, auto-pull is off:");
  await expect(hint.getByTestId("card-start-ready")).toHaveText("Start");
  // Not met, or no dependencies at all: no hint.
  await expect(card(e.page, "aft564 blocked").getByTestId("card-ready-hint")).toHaveCount(0);
  await expect(card(e.page, "aft564 free").getByTestId("card-ready-hint")).toHaveCount(0);
  await screenshot(e.page, "ready-hint-on-a-todo-card-whose-dependencies-are-met-while-auto-pull-is-off", "hint");

  // Start moves it into In progress (and nothing else starts).
  await hint.getByTestId("card-start-ready").click();
  await expect(column(e.page, "in_progress").getByText("echo-options aft564 ready")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "todo").getByText("aft564 blocked")).toBeVisible();
  await expect(column(e.page, "todo").getByText("aft564 free")).toBeVisible();

  evidence("ready-hint-on-a-todo-card-whose-dependencies-are-met-while-auto-pull-is-off", { started: "echo-options aft564 ready" });
});

test("goal-progress-counts-a-merged-card-apart-from-closed", async () => {
  test.setTimeout(120_000);
  let e = await setupP13(tr);
  const goal = await rpcCard(e.page, e.projectId, "aft564 goal", { column: "backlog", kind: "goal" });
  const child = await rpcCard(e.page, e.projectId, "aft564 goal card", { column: "backlog", parentId: goal.id });
  const chip = () => e.page.getByTestId("goal-chip").filter({ hasText: "aft564 goal" });
  await expect(chip().getByTestId("goal-chip-progress")).toHaveText("0/1", { timeout: UI_MS });

  // The card's code merged, but the card still sits in Merge (not closed).
  await closeP13(tr, e);
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.prepare("UPDATE cards SET column_id = 'merge', merge_state = 'merged' WHERE id = ?").run(child.id);
  } finally {
    db.close();
  }
  e = await relaunchP13(tr, e);
  await expect(chip().getByTestId("goal-chip-progress")).toHaveText("1/1 merged, 0/1 closed", { timeout: UI_MS });
  await screenshot(e.page, "goal-progress-counts-a-merged-card-apart-from-closed", "chip");
  evidence("goal-progress-counts-a-merged-card-apart-from-closed", { goal: goal.id, child: child.id });
});
