import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { makeLiveHome, type LiveHome } from "./helpers/live-home";
import { descendantsOf, envKeysOf, killSurvivors, psAll, stillAlive, waitGone, type PsRow } from "./helpers/packaged";
import { PACKAGED_DATA_SUBPATH } from "./helpers/target";
import { threadFacts } from "./helpers/observe";
import { addProject, makeGitRepo, send, serverPid } from "./helpers/project";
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

/** Every live turn uses this model (the cheapest the picker offers). */
const CHEAPEST_MODEL_LABEL = "Haiku";
/** After a hard kill of the main, nothing the claude child started may be alive within this. */
const LIVE_ORPHAN_WAIT_MS = 10_000;
const LIVE_ORPHAN_POLL_MS = 100;
const PROCESS_WAIT_MS = 120_000;
const SAMPLE_POLL_MS = 150;
const APPROVE_POLL_MS = 400;
/** The SDK's `claude` child: the binary is named `claude` (not `claude-*` helpers or paths that merely contain it). */
const CLAUDE_CHILD = /(?:^|\/)claude(?:\s|$)/;
const SLEEP_COMMAND = /(?:^|[\s/])sleep 120(?:\s|$)/;
/** The server's own log line for one stale-resume retry (chat-service). */
const RESUME_RETRY_LOG = /resume session not found; retrying with a fresh session/g;
const AGENT_SWEEP_LOG = /agent sweep killed (\d+) recorded leftover/;
const CANARY_ENV = "AFTERMATH_LIVE_CANARY";

let current: Launched | undefined;
let repoParent: string | undefined;
/** The packaged app's `HOME`: symlinks to the owner's Claude login, nothing copied. */
let liveHome: LiveHome | undefined;
/** Every app a test launched (a relaunch keeps the first one's record for cleanup). */
let launches: Launched[] = [];
/** Processes a test recorded; any still alive at the end are killed, never left behind. */
let watchedProcs: PsRow[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (current && info.status !== "passed") {
    await screenshot(current.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const l of launches) await l.cleanup();
  } finally {
    killSurvivors(watchedProcs);
    liveHome?.cleanup();
    if (repoParent) rmSync(repoParent, { recursive: true, force: true });
    current = undefined;
    repoParent = undefined;
    liveHome = undefined;
    launches = [];
    watchedProcs = [];
  }
});
test.afterAll(() => writeReport());

/**
 * The packaged probe on the live `HOME`, whatever the run's target is. The data dir is the one
 * below that HOME, so a relaunch on `liveHome` sees the same database.
 */
async function launchLive(env: Record<string, string> = {}): Promise<Launched> {
  liveHome ??= makeLiveHome();
  const launched = await launchApp(env, { dataDir: join(liveHome.home, PACKAGED_DATA_SUBPATH), target: "packaged" });
  launches.push(launched);
  current = launched;
  return launched;
}

/** Draft threads only: picks the cheapest model the picker offers. */
async function pickCheapestModel(page: Page): Promise<void> {
  await page.getByTestId("model-picker").click();
  await page.getByRole("option", { name: CHEAPEST_MODEL_LABEL, exact: true }).click();
  await expect(page.getByTestId("model-picker")).toContainText(CHEAPEST_MODEL_LABEL);
}

/**
 * Approves every tool approval card that shows up (the turns here run the owner's own Bash
 * command), until stopped. Returns how many it approved.
 */
function autoApprove(page: Page): () => number {
  let approved = 0;
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const button = page.getByTestId("approval-approve").first();
      if (await button.isVisible().catch(() => false)) {
        await button.click({ timeout: 2_000 }).then(
          () => (approved += 1),
          () => undefined,
        );
      }
      await new Promise((r) => setTimeout(r, APPROVE_POLL_MS));
    }
  })();
  return () => {
    stopped = true;
    return approved;
  };
}

async function liveChat(env: Record<string, string> = {}): Promise<{ launched: Launched; repo: string }> {
  const launched = await launchLive(env);
  const repo = makeGitRepo();
  repoParent = dirname(repo);
  await addProject(launched, repo);
  await pickCheapestModel(launched.page);
  return { launched, repo };
}

/** The first `claude` descendant of the server, and the server's whole subtree at that moment. */
const claudeOf = (server: number): { claude: PsRow; tree: PsRow[] } | undefined => {
  const rows = psAll();
  const claude = descendantsOf(server, rows).find((r) => CLAUDE_CHILD.test(r.command));
  return claude === undefined ? undefined : { claude, tree: [claude, ...descendantsOf(claude.pid, rows)] };
};

/** Polls until `claudeOf` finds a claude child; a `check` that must hold of the tree can narrow it. */
async function waitForClaude(
  server: number,
  check: (tree: PsRow[]) => boolean = () => true,
): Promise<{ claude: PsRow; tree: PsRow[] }> {
  const t0 = Date.now();
  for (;;) {
    const found = claudeOf(server);
    if (found !== undefined && check(found.tree)) return found;
    if (Date.now() - t0 > PROCESS_WAIT_MS) throw new Error("no claude child of the server appeared in time");
    await new Promise((r) => setTimeout(r, SAMPLE_POLL_MS));
  }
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
  const launched = await launchLive(appGitEnv());
  await addProject(launched, repo);
  const { page } = launched;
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

/*
 * Phase 8, in the packaged app. The stored session is replaced with one that does not exist: the
 * server must retry once with a fresh session and the turn must still complete, with no failure
 * shown.
 */
test("live-stale-resume", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS * 2);
  const { launched } = await liveChat();
  await send(launched.page, "Reply with exactly: first");
  await expect(launched.page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout: REPLY_TIMEOUT_MS,
  });
  const threadId = (await launched.page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
  const storedBefore = threadFacts(launched.dataDir, threadId).agentSessionId;
  expect(storedBefore).not.toBeNull();
  // The app is closed before its database is rewritten.
  await launched.cleanup();
  const bogus = randomUUID();
  const db = new DatabaseSync(join(launched.dataDir, "aftermath.db"));
  try {
    db.prepare("UPDATE threads SET agent_session_id = ? WHERE id = ?").run(bogus, threadId);
  } finally {
    db.close();
  }

  const again = await launchLive();
  await again.page.getByTestId("thread-row").first().click();
  await send(again.page, "Reply with exactly: again");
  const reply = again.page.getByTestId("message-assistant").last();
  await expect(reply).toContainText("again", { timeout: REPLY_TIMEOUT_MS });
  await expect(again.page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
    timeout: REPLY_TIMEOUT_MS,
  });
  const retries = (again.output().match(RESUME_RETRY_LOG) ?? []).length;
  const failedTurnsShown = await again.page.locator('[data-turn-state="failed"]').count();
  const facts = threadFacts(again.dataDir, threadId);
  evidence("live-stale-resume", {
    storedSessionBeforeRewrite: storedBefore !== null,
    replyContainsAgain: ((await reply.textContent()) ?? "").includes("again"),
    turnState: await lastTurnState(again),
    resumeNotFoundRetries: retries,
    failedTurnsShown,
    turnFailedEvents: facts.eventTypes["turn-failed"] ?? 0,
    sessionAfterIsNotTheBogusOne: facts.agentSessionId !== null && facts.agentSessionId !== bogus,
  });
  await screenshot(again.page, "live-stale-resume", "retried");
  expect(retries).toBe(1);
  expect(failedTurnsShown).toBe(0);
  expect(facts.eventTypes["turn-failed"] ?? 0).toBe(0);
});

/*
 * The packaged app strips every AFTERMATH_* variable before the server and claude child start.
 * The canary is set on the app, and Claude's own Bash tool counts what it can see.
 */
test("live-env-filter", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat({ [CANARY_ENV]: "1" });
  const { page } = launched;
  const server = await serverPid(page);
  let keys: string[] | undefined;
  let claudePid: number | undefined;
  let sampling = true;
  const sampler = (async () => {
    while (sampling && keys === undefined) {
      const found = claudeOf(server);
      if (found !== undefined) {
        try {
          keys = envKeysOf(found.claude.pid);
          claudePid = found.claude.pid;
        } catch {
          // the child ended between the listing and the read: try again
        }
      }
      await new Promise((r) => setTimeout(r, SAMPLE_POLL_MS));
    }
  })();
  const stopApproving = autoApprove(page);
  try {
    await send(
      page,
      "Use your Bash tool to run exactly: env | grep -c '^AFTERMATH_' || true\nThen reply with the number only.",
    );
    const reply = page.getByTestId("message-assistant").last();
    await expect(page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
      timeout: REPLY_TIMEOUT_MS,
    });
    const text = ((await reply.textContent()) ?? "").trim();
    sampling = false;
    await sampler;
    const aftermathKeys = (keys ?? []).filter((k) => k.startsWith("AFTERMATH_"));
    evidence("live-env-filter", {
      canaryName: CANARY_ENV,
      reply: text,
      claudeChildSampled: keys !== undefined,
      claudeChildEnvKeyCount: keys?.length ?? null,
      claudeChildAftermathKeys: aftermathKeys,
      approvalsGiven: stopApproving(),
    });
    await screenshot(page, "live-env-filter", "replied");
    expect(text).toBe("0");
    expect(keys, "the claude child's environment was never sampled").toBeDefined();
    expect(aftermathKeys).toEqual([]);
    expect(claudePid).toBeDefined();
  } finally {
    sampling = false;
    stopApproving();
  }
});

/*
 * SIGKILL of the main while claude runs `sleep 120`: the server's pid-bound shutdown reaps the
 * claude child and the sleep. If anything survives the test records which, proves the next
 * launch's agent sweep kills them, and still fails.
 */
test("live-hard-kill-no-orphan", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat();
  const { page, app } = launched;
  const server = await serverPid(page);
  const mainPid = app.process().pid!;
  const stopApproving = autoApprove(page);
  let found: { claude: PsRow; tree: PsRow[] };
  try {
    await send(page, "Use your Bash tool to run exactly: sleep 120\nThen reply with: done");
    found = await waitForClaude(server, (tree) => tree.some((r) => SLEEP_COMMAND.test(r.command)));
  } finally {
    stopApproving();
  }
  const serverRow = psAll().find((r) => r.pid === server);
  watchedProcs = [...found.tree, ...(serverRow ? [serverRow] : [])];
  await screenshot(page, "live-hard-kill-no-orphan", "sleeping");

  const killedAt = Date.now();
  process.kill(mainPid, "SIGKILL");
  const reaped = await waitGone(found.tree, LIVE_ORPHAN_WAIT_MS, LIVE_ORPHAN_POLL_MS);
  const survivors = reaped.survivors.map((r) => ({
    role: r.pid === found.claude.pid ? "claude" : SLEEP_COMMAND.test(r.command) ? "sleep" : "claude-descendant",
    pid: r.pid,
    ppid: r.ppid,
  }));

  // The next launch on the same HOME sweeps what the dead server recorded (by pid + start time).
  const relaunched = await launchLive();
  const sweepKilled = Number(AGENT_SWEEP_LOG.exec(relaunched.output())?.[1] ?? 0);
  const aliveAfterRelaunch = found.tree.filter(stillAlive).length;
  evidence("live-hard-kill-no-orphan", {
    watched: { claude: 1, descendants: found.tree.length - 1, sleep: found.tree.some((r) => SLEEP_COMMAND.test(r.command)) },
    waitedMs: reaped.ms,
    budgetMs: LIVE_ORPHAN_WAIT_MS,
    msSinceKill: Date.now() - killedAt,
    survivors,
    relaunch: { agentSweepKilled: sweepKilled, recordedAliveAfter: aliveAfterRelaunch },
  });
  await screenshot(relaunched.page, "live-hard-kill-no-orphan", "relaunched");
  expect(survivors, "processes outlived the hard kill").toEqual([]);
  expect(aliveAfterRelaunch).toBe(0);
});
