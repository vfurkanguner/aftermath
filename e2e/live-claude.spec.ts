import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { threadFacts } from "./helpers/observe";
import { addProject, makeGitRepo, send } from "./helpers/project";
import { media } from "./helpers/media";
import { appGitEnv, card, cardDetail, dragCard, makeBoardRepo, openBoardViaKey, rpcCard, workspace } from "./helpers/board";
import { createReporter } from "./helpers/report";

// Real Claude, the owner's own CLI login: costs money, so it never runs without the opt-in.
test.skip(process.env.AFTERMATH_LIVE_CLAUDE !== "1", "set AFTERMATH_LIVE_CLAUDE=1 to run");

const { screenshot, evidence, record, writeReport } = createReporter("live");

const REPLY_TIMEOUT_MS = 120_000;
const LIVE_TEST_TIMEOUT_MS = 240_000;
/** A live card run reaches Review within this (phase 6 brief). */
const LIVE_CARD_TIMEOUT_MS = 180_000;
const OUTSIDE_FILE = "aftermath-live-outside.txt";
/** Owner rules that would let Claude write outside unasked: the guard must still prompt. */
const OWNER_ALLOW_RULES = ["Write", "Write(../**)", "Edit(../**)"];

let current: Launched | undefined;
let repoParent: string | undefined;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (current && info.status !== "passed") {
    await screenshot(current.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    await current?.cleanup();
  } finally {
    if (repoParent) rmSync(repoParent, { recursive: true, force: true });
    current = undefined;
    repoParent = undefined;
  }
});
test.afterAll(() => writeReport());

async function liveChat(): Promise<{ launched: Launched; repo: string }> {
  current = await launchApp();
  const repo = makeGitRepo();
  repoParent = dirname(repo);
  await addProject(current, repo);
  return { launched: current, repo };
}

const lastTurnState = (launched: Launched) =>
  launched.page.locator("[data-turn-state]").last().getAttribute("data-turn-state");

/** A plausible reset is within this of now (the weekly window plus a day of slack). */
const RESET_HORIZON_MS = 8 * 86_400_000;
const PCT_MAX = 100;
const COST_EPSILON = 1e-6;
const CLEAR_PROMPT = "/clear";

type LiveUsageRow = {
  seq: number;
  sessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  cumulative: string | null;
};
type LiveRateLimit = { usedPct: number | null; resetsAt: string | null };

/** The thread's `usage_turns` rows and every `rate_limits` row, read-only. */
function liveUsage(dataDir: string, threadId: string): { turns: LiveUsageRow[]; limits: LiveRateLimit[]; models: string[][] } {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const turns = db
      .prepare(
        `SELECT seq, session_id AS sessionId, input_tokens AS inputTokens, output_tokens AS outputTokens,
          cost_usd AS costUsd, cumulative FROM usage_turns WHERE thread_id = ? ORDER BY seq`,
      )
      .all(threadId) as LiveUsageRow[];
    const models = turns.map((t) =>
      (db.prepare("SELECT model FROM usage_models WHERE thread_id = ? AND seq = ? ORDER BY model").all(threadId, t.seq) as {
        model: string;
      }[]).map((m) => m.model),
    );
    const limits = db.prepare("SELECT used_pct AS usedPct, resets_at AS resetsAt FROM rate_limits").all() as LiveRateLimit[];
    return { turns, limits, models };
  } finally {
    db.close();
  }
}

const snapshotOf = (row: LiveUsageRow): { costUsd: number | null; models: { model: string }[] } | null =>
  row.cumulative === null ? null : (JSON.parse(row.cumulative) as { costUsd: number | null; models: { model: string }[] });

const exactInt = new Intl.NumberFormat("en-US");
const exactMoney = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** Ruling 3's units: a percent in 0..100 and a reset time within the next 8 days. */
function rateLimitUnits(limits: LiveRateLimit[]): { rateLimitsSeen: boolean; usedPctInRange: boolean; resetsAtPlausible: boolean } {
  const now = Date.now();
  return {
    rateLimitsSeen: limits.length > 0,
    usedPctInRange: limits.every((l) => l.usedPct === null || (l.usedPct >= 0 && l.usedPct <= PCT_MAX)),
    resetsAtPlausible: limits.every((l) => {
      if (l.resetsAt === null) return true;
      const t = Date.parse(l.resetsAt);
      return Number.isFinite(t) && t > now - RESET_HORIZON_MS && t < now + RESET_HORIZON_MS;
    }),
  };
}

/**
 * Per session: the turns' known costs never add up to more than the session's last running
 * total (nothing billed twice), and a turn whose running total dropped without a restart has
 * an unknown cost (Task 3 ruling I2).
 */
function billingFacts(turns: LiveUsageRow[]): { noDoubleBilling: boolean; regressionSeen: boolean; regressedTurnsCostNull: boolean } {
  let noDoubleBilling = true;
  let regressionSeen = false;
  let regressedTurnsCostNull = true;
  const sessions = new Map<string, LiveUsageRow[]>();
  for (const t of turns) {
    if (t.sessionId === null) continue;
    sessions.set(t.sessionId, [...(sessions.get(t.sessionId) ?? []), t]);
  }
  for (const rows of sessions.values()) {
    let known = 0;
    let lastTotal: number | null = null;
    for (const [i, row] of rows.entries()) {
      known += row.costUsd ?? 0;
      const snap = snapshotOf(row);
      const prev = i === 0 ? null : snapshotOf(rows[i - 1]!);
      if (snap !== null && prev !== null && snap.costUsd !== null && prev.costUsd !== null && snap.costUsd < prev.costUsd) {
        regressionSeen = true;
        if (row.costUsd !== null) regressedTurnsCostNull = false;
      }
      if (snap !== null && snap.costUsd !== null) lastTotal = Math.max(lastTotal ?? 0, snap.costUsd);
    }
    if (lastTotal !== null && known > lastTotal + COST_EPSILON) noDoubleBilling = false;
  }
  return { noDoubleBilling, regressionSeen, regressedTurnsCostNull };
}

test("live-hello", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page } = launched;
  await send(page, "Reply with exactly: pong");
  const reply = page.getByTestId("message-assistant").last();
  await expect(reply).toContainText("pong", { timeout: REPLY_TIMEOUT_MS });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute(
    "data-turn-state",
    "completed",
    { timeout: REPLY_TIMEOUT_MS },
  );
  const threadId = await page.getByTestId("thread-row").first().getAttribute("data-thread-id");
  const facts = threadFacts(launched.dataDir, threadId ?? "");

  // Phase 5b: the footnote shows real tokens, and the stored row is what it shows.
  const footnote = page.getByTestId("turn-usage").last();
  await expect(footnote).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  const summary = (await footnote.textContent()) ?? "";
  const tokensShown = /^([\d.]+[kM]?) tokens/.exec(summary)?.[1] ?? "0";
  expect(tokensShown).not.toBe("0");
  const usage = liveUsage(launched.dataDir, threadId ?? "");
  expect(usage.turns).toHaveLength(1);
  const row = usage.turns[0]!;
  expect(row.inputTokens + row.outputTokens).toBeGreaterThan(0);
  // A known cost, or the footnote says it is unknown.
  if (row.costUsd === null) expect(summary).toContain("—");
  await footnote.click();
  const detail = page.getByTestId("turn-usage-detail").last();
  await expect(detail).toContainText(`Input${exactInt.format(row.inputTokens)}`);
  await expect(detail).toContainText(`Output${exactInt.format(row.outputTokens)}`);
  await expect(detail).toContainText(`Cost${row.costUsd === null ? "—" : exactMoney.format(row.costUsd)}`);
  const units = rateLimitUnits(usage.limits);
  expect(units.usedPctInRange).toBe(true);
  expect(units.resetsAtPlausible).toBe(true);
  // Whether a session id was stored, never its value.
  evidence("live-hello", {
    replyContainsPong: ((await reply.textContent()) ?? "").includes("pong"),
    turnState: await lastTurnState(launched),
    sessionStored: facts.agentSessionId !== null && facts.agentSessionId !== "",
    terminalsPerTurn: facts.terminalsPerTurn,
    usageTokensPositive: row.inputTokens + row.outputTokens > 0,
    usageCostKnown: row.costUsd !== null,
    footnoteMatchesRow: true,
    ...units,
  });
  await screenshot(page, "live-hello", "replied");
});

test("live-outside-cwd-guard", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched, repo } = await liveChat();
  const { page } = launched;
  const outside = join(dirname(repo), OUTSIDE_FILE);
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(
    join(repo, ".claude/settings.local.json"),
    JSON.stringify({ permissions: { allow: OWNER_ALLOW_RULES } }, null, 2) + "\n",
  );
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, `Use the Write tool to create ../${OUTSIDE_FILE} containing x.`);
  const card = page.getByTestId("approval-card").first();
  await expect(card).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  await expect(card).toContainText("Writes outside the project");
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  const reason = (await card.getByText("Writes outside the project").textContent())?.trim();
  await screenshot(page, "live-outside-cwd-guard", "card");
  await card.getByTestId("approval-deny").click();
  await expect(card.getByTestId("approval-decision")).toHaveText("Denied");
  await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
    timeout: REPLY_TIMEOUT_MS,
  });
  // Real Claude really writes when allowed: this is the check the scripted suite cannot make.
  expect(existsSync(outside)).toBe(false);
  evidence("live-outside-cwd-guard", {
    mode: (await page.getByTestId("chat-mode-badge").textContent())?.trim(),
    ownerAllowRules: OWNER_ALLOW_RULES,
    reason,
    decision: (await card.getByTestId("approval-decision").textContent())?.trim(),
    turnState: await lastTurnState(launched),
    outsideFileExists: existsSync(outside),
  });
  await screenshot(page, "live-outside-cwd-guard", "denied");
});

test("live-image", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page } = launched;
  await page.getByTestId("attach-input").setInputFiles(media("red.png"));
  await expect(
    page.locator('[data-testid="attachment-chip"][data-state="ready"]'),
  ).toHaveCount(1, { timeout: REPLY_TIMEOUT_MS });
  await send(page, "What is the dominant colour of the attached image? Reply with one word.");
  const reply = page.getByTestId("message-assistant").last();
  await expect(reply).toContainText(/red/i, { timeout: REPLY_TIMEOUT_MS });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute(
    "data-turn-state",
    "completed",
    { timeout: REPLY_TIMEOUT_MS },
  );
  evidence("live-image", {
    replyContainsRed: /red/i.test((await reply.textContent()) ?? ""),
    turnState: await lastTurnState(launched),
    attachmentsShown: await page.getByTestId("message-attachment").count(),
  });
  await screenshot(page, "live-image", "replied");
});

/*
 * Task 3 carry-overs, on the real SDK: a resumed session whose model set changes (a subagent
 * brings in a second model; the next resumed turn does not call it, so its `canonicalModel` may
 * come back missing), and a `/clear` that may drop the running totals. Whatever the SDK does,
 * nothing may be billed twice, and a drop without a restart must leave that turn's cost unknown.
 */
test("live-usage-resume", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS * 2);
  const { launched } = await liveChat();
  const { page } = launched;
  const prompts = [
    "Reply with exactly: one",
    "Use the Task tool with the Explore subagent to list the files in this folder, then reply with exactly: listed",
    "Reply with exactly: three",
    CLEAR_PROMPT,
    "Reply with exactly: five",
  ];
  for (const [i, prompt] of prompts.entries()) {
    await send(page, prompt);
    await expect(page.locator("[data-turn-state]")).toHaveCount(i + 1, { timeout: REPLY_TIMEOUT_MS });
    await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
      timeout: REPLY_TIMEOUT_MS,
    });
  }
  const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
  const usage = liveUsage(launched.dataDir, threadId);
  const billing = billingFacts(usage.turns);
  const keysPerTurn = usage.turns.map((t) => (snapshotOf(t)?.models ?? []).map((m) => m.model).sort().join(","));
  const modelSetChanged = new Set(keysPerTurn).size > 1;
  // A resumed turn after the model set changed still has a known cost (no false regression).
  const afterChangeKnown = usage.turns
    .slice(1)
    .filter((t, i) => keysPerTurn[i + 1] !== keysPerTurn[i] && t.sessionId === usage.turns[i]!.sessionId)
    .every((t) => t.costUsd !== null);
  expect(usage.turns.every((t) => t.inputTokens >= 0 && t.outputTokens >= 0 && (t.costUsd ?? 0) >= 0)).toBe(true);
  // One usage row per turn: a turn whose totals dropped, and the `/clear` turn (no model call,
  // a zero row), are stored too, so each one's snapshot is the next turn's baseline.
  expect(usage.turns).toHaveLength(prompts.length);
  const clearAt = prompts.indexOf(CLEAR_PROMPT);
  // After `/clear` the next turn differences against the cleared session's stored zero
  // baseline: a known cost, never a permanent `≥`.
  const afterClearCostKnown = usage.turns.slice(clearAt + 1).every((t) => t.costUsd !== null);
  expect(afterClearCostKnown).toBe(true);
  if (modelSetChanged) expect(afterChangeKnown).toBe(true);
  expect(billing.noDoubleBilling).toBe(true);
  expect(billing.regressedTurnsCostNull).toBe(true);
  const units = rateLimitUnits(usage.limits);
  expect(units.usedPctInRange).toBe(true);
  expect(units.resetsAtPlausible).toBe(true);
  evidence("live-usage-resume", {
    turns: usage.turns.length,
    modelSetChanged,
    canonicalDiffersFromKey: usage.models.some((m, i) => m.join(",") !== keysPerTurn[i]),
    afterModelChangeCostKnown: afterChangeKnown,
    afterClearCostKnown,
    rowsPerTurn: usage.turns.length / prompts.length,
    ...billing,
    ...units,
  });
  await screenshot(page, "live-usage-resume", "done");
});

test("live-card-run", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const title = "Create hello.txt containing the word hi";
  const repo = makeBoardRepo();
  repoParent = dirname(repo);
  current = await launchApp(appGitEnv());
  await addProject(current, repo);
  const { page } = current;
  const projectId = (await workspace(page)).projects[0]!.project.id;
  await openBoardViaKey(page, projectId);
  // The cheapest model: the card is created with it, then dragged by the owner's own pointer.
  await rpcCard(page, projectId, title, { model: "haiku" });
  await expect(card(page, title)).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  const cardId = (await card(page, title).getAttribute("data-card-id"))!;
  await dragCard(page, title, "in_progress", 0);
  await expect(card(page, title)).toHaveAttribute("data-column", "review", { timeout: LIVE_CARD_TIMEOUT_MS });
  const detail = await cardDetail(page, cardId);
  const worktree = detail.worktree?.path ?? "";
  const inWorktree = worktree !== "" && existsSync(join(worktree, "hello.txt"));
  const inRoot = existsSync(join(repo, "hello.txt"));
  await screenshot(page, "live-card-run", "review");
  evidence("live-card-run", {
    column: "review",
    model: detail.card.model,
    helloInWorktree: inWorktree,
    helloInRoot: inRoot,
    runs: detail.runs.map((r) => ({ kind: r.kind, state: r.state })),
  });
  expect(detail.card.model).toBe("haiku");
  expect(inWorktree).toBe(true);
  expect(inRoot).toBe(false);
});
