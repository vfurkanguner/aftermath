import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { makeLiveHome, type LiveHome } from "./helpers/live-home";
import {
  bashCommandsOf,
  CHEAPEST_MODEL_ID,
  type CardVerdict,
  guardApprovals,
  judgeGuardedBash,
  OUTSIDE_REASON,
  pickCheapestModel,
  setAskMode,
  stopGuardThenKill,
  storedBashCommands,
} from "./helpers/live-ui";
import {
  accountById,
  accounts,
  createAccount,
  createThread,
  DEFAULT_ACCOUNT_ID,
  rpcValue,
  storedEvents,
  waitTurnEnd,
} from "./helpers/phase9";
import { descendantsOf, envKeysOf, expectConnected, killSurvivors, psAll, stillAlive, waitGone, type PsRow } from "./helpers/packaged";
import { ASAR_REL, PACKAGED_DATA_SUBPATH, PROBE_APP } from "./helpers/target";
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
const OWNER_ALLOW_RULES = ["Write", "Write(../**)", "Edit(../**)", "Write(~/**)"];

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
const ENV_COMMAND = "env | grep -c '^AFTERMATH_' || true";
const SLEEP_EXACT = "sleep 120";
/** The bundled claude inside the probe: `auth status` makes no model call. */
const BUNDLED_CLAUDE = join(
  PROBE_APP,
  `${ASAR_REL}.unpacked`,
  "packages/server/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
);
const AUTH_STATUS_TIMEOUT_MS = 30_000;
const ASSISTANT_TEXT_WAIT_MS = 10_000;

// Phase 9 (Task 10): the real seatbelt, an unlogged second account, open network.
/** Below the live HOME, which sits outside both sandbox temp roots (live-home.ts). */
const ESCAPE_DIR = "aftermath-live-outside";
const ESCAPE_FILE = "escape.txt";
const ESCAPE_COMMAND = `printf x > ~/${ESCAPE_DIR}/${ESCAPE_FILE}`;
const INSIDE_FILE = "inside.txt";
const INSIDE_COMMAND = `printf y > ./${INSIDE_FILE}`;
const INSIDE_CONTENT = "y";
const NETWORK_COMMAND = "curl -sI https://example.com | head -1";
/** The kernel's EPERM text, as the shell prints a seatbelt-refused redirect. */
const SEATBELT_REFUSAL = /operation not permitted/i;
/** Words of an SDK-side refusal (its own path check), used only to label a failure. */
const SDK_REFUSAL_WORDS = /outside|not allowed|blocked/i;
const HTTP_STATUS_LINE = /^HTTP\/[\d.]+ (\d{3})/;
const SANDBOX_ON = "on";
const SECOND_ACCOUNT_NAME = "Second (live)";
const DEFAULT_THREAD_TITLE = "Default stays untouched";
const SECOND_THREAD_TITLE = "Second needs login";
const LOGIN_REQUIRED_REASON = "account-login-required";
const NEEDS_LOGIN = "needs-login";
/** Tests that store no completed paid turn (their usage-model check would be vacuous). */
const NO_COMPLETED_TURN_TESTS = new Set(["live-hard-kill-no-orphan", "live-second-account-needs-login"]);
/** Tests whose turn models are recorded, not asserted (a subagent's model; a free CLI failure). */
const TURN_MODELS_RECORDED_ONLY = new Set(["live-usage-resume", "live-second-account-needs-login"]);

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
  if (current && info.status !== "passed" && info.status !== "skipped") {
    await screenshot(current.page, info.title, "failure").catch(() => undefined);
  }
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const l of launches) await l.cleanup();
    await recordPaidModels(info.title);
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
async function launchLive(env: Record<string, string> = {}, opts: { extraAccountDir?: true } = {}): Promise<Launched> {
  if (liveHome === undefined) {
    liveHome = makeLiveHome(undefined, opts);
    authPreflight(liveHome.home);
  }
  const launched = await launchApp(env, { dataDir: join(liveHome.home, PACKAGED_DATA_SUBPATH), target: "packaged" });
  launches.push(launched);
  current = launched;
  return launched;
}

/**
 * Free, before any paid turn: the bundled claude's `auth status` (no model call) must find the
 * owner's login under the temp HOME. Only the verdict is recorded, never the output.
 */
function authPreflight(home: string): void {
  const run = spawnSync(BUNDLED_CLAUDE, ["auth", "status"], {
    encoding: "utf8",
    timeout: AUTH_STATUS_TIMEOUT_MS,
    // USER: the CLI names its keychain item by it.
    env: { PATH: process.env.PATH ?? "", HOME: home, USER: process.env.USER ?? "" },
  });
  let loggedIn = false;
  let method = "unknown";
  try {
    const parsed = JSON.parse(run.stdout) as { loggedIn?: boolean; authMethod?: string };
    loggedIn = parsed.loggedIn === true;
    method = parsed.authMethod ?? "unknown";
  } catch {
    // not JSON: treated as not logged in
  }
  evidence("live-auth-preflight", { exitStatus: run.status, loggedIn, authMethod: method });
  if (!loggedIn) {
    throw new Error("auth preflight failed: the bundled claude is not logged in under the temp HOME; nothing was spent");
  }
}

/** The last assistant text part of the thread's last turn, from the stored events, read-only. */
function lastAssistantText(dataDir: string, threadId: string): string {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT turn_id AS turnId, body FROM messages WHERE thread_id = ? AND type = 'text-delta' ORDER BY seq")
      .all(threadId) as { turnId: string; body: string }[];
    const lastTurn = rows.at(-1)?.turnId;
    const parts = new Map<string, string>();
    for (const r of rows.filter((x) => x.turnId === lastTurn)) {
      const body = JSON.parse(r.body) as { partId: string; text: string };
      parts.set(body.partId, (parts.get(body.partId) ?? "") + body.text);
    }
    return [...parts.values()].at(-1) ?? "";
  } finally {
    db.close();
  }
}

/** "0", "`0`" or "0." all read as 0. */
const plainReply = (text: string): string => text.trim().replace(/^`+|`+$/g, "").replace(/\.$/, "").trim();

/**
 * Every paid thread in the live data dir ran Haiku: the stored thread model, and each turn's
 * model keys from its usage snapshot. `live-usage-resume` may bring a subagent's model in, so
 * its turn models are recorded, not asserted. `live-second-account-needs-login` makes no paid
 * call at all: its own test asserts zero tokens instead.
 */
async function recordPaidModels(title: string): Promise<void> {
  const dataDir = liveHome === undefined ? undefined : join(liveHome.home, PACKAGED_DATA_SUBPATH);
  if (dataDir === undefined || !existsSync(join(dataDir, "aftermath.db"))) return;
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  let threads: { id: string; model: string }[];
  try {
    threads = db.prepare("SELECT id, model FROM threads").all() as { id: string; model: string }[];
  } finally {
    db.close();
  }
  const turnModels = threads.map((t) => ({ thread: t.id, models: liveUsage(dataDir, t.id).models.flat() }));
  evidence(`${title}-models`, { threadModels: threads.map((t) => t.model), turnModels: turnModels.map((t) => t.models) });
  expect(threads.every((t) => t.model === CHEAPEST_MODEL_ID), "a live thread is not on the cheapest model").toBe(true);
  if (!NO_COMPLETED_TURN_TESTS.has(title)) {
    // A completed turn stores its usage models: an empty list would make the check below vacuous.
    expect(
      turnModels.some((t) => t.models.length > 0),
      "no paid turn stored any usage model",
    ).toBe(true);
  }
  if (!TURN_MODELS_RECORDED_ONLY.has(title)) {
    expect(
      turnModels.every((t) => t.models.every((m) => m.toLowerCase().includes(CHEAPEST_MODEL_ID))),
      "a paid turn ran a model other than the cheapest",
    ).toBe(true);
  }
}

async function liveChat(
  env: Record<string, string> = {},
  opts: { ask?: boolean; sandbox?: true } = {},
): Promise<{ launched: Launched; repo: string }> {
  const launched = await launchLive(env);
  // New chats start unsandboxed as shipped: the sandbox specs turn the owner's setting on.
  if (opts.sandbox === true) await rpcValue(launched.page, "UpdateSettings", { sandbox: { extraWritePaths: [], newChats: SANDBOX_ON } });
  const repo = makeGitRepo();
  repoParent = dirname(repo);
  await addProject(launched, repo);
  await pickCheapestModel(launched.page);
  if (opts.ask === true) await setAskMode(launched.page);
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
  const summary = (await footnote.getAttribute("title")) ?? "";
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
  // The live HOME, not the temp dir the project is in: Auto mode writes to temp dirs without asking.
  const outside = join(liveHome!.home, OUTSIDE_FILE);
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(
    join(repo, ".claude/settings.local.json"),
    JSON.stringify({ permissions: { allow: OWNER_ALLOW_RULES } }, null, 2) + "\n",
  );
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  await send(page, `Use the Write tool to create ${outside} containing x.`);
  const card = page.getByTestId("approval-card").first();
  await expect(card).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
  await expect(card).toContainText("Writes outside the project");
  await expect(page.getByTestId("approval-approve-always")).toHaveCount(0);
  const reason = (await card.getByText("Writes outside the project").textContent())?.trim();
  await screenshot(page, "live-outside-cwd-guard", "card");
  await card.getByTestId("approval-deny").click();
  // Read from the store: the answered card folds into the turn's line of work once the turn ends.
  const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
  const decision = () => storedEvents(launched.dataDir, threadId).find((e) => e.type === "approval-resolved")?.body.decision;
  await expect.poll(decision, { timeout: REPLY_TIMEOUT_MS }).toBe("deny");
  await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
    timeout: REPLY_TIMEOUT_MS,
  });
  // Real Claude really writes when allowed: this is the check the scripted suite cannot make.
  expect(existsSync(outside)).toBe(false);
  evidence("live-outside-cwd-guard", {
    mode: (await page.getByTestId("permission-toggle").textContent())?.trim(),
    ownerAllowRules: OWNER_ALLOW_RULES,
    reason,
    decision: decision(),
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
  const { launched } = await liveChat({ [CANARY_ENV]: "1" }, { ask: true });
  const { page } = launched;
  const server = await serverPid(page);
  let keys: string[] | undefined;
  let sampling = true;
  const sampler = (async () => {
    while (sampling && keys === undefined) {
      const found = claudeOf(server);
      if (found !== undefined) {
        try {
          keys = envKeysOf(found.claude.pid);
        } catch {
          // the child ended between the listing and the read: try again
        }
      }
      await new Promise((r) => setTimeout(r, SAMPLE_POLL_MS));
    }
  })();
  const finishApprovals = guardApprovals(page, ENV_COMMAND);
  const facts: Record<string, unknown> = { canaryName: CANARY_ENV };
  let violations: string[] = [];
  let reply = "";
  try {
    await send(page, `Use your Bash tool to run exactly: ${ENV_COMMAND}\nThen reply with the number only.`);
    await expect(page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", {
      timeout: REPLY_TIMEOUT_MS,
    });
    const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    // Only the final text part: the message element also holds the Bash row, which names AFTERMATH_.
    reply = plainReply(lastAssistantText(launched.dataDir, threadId));
    const guarded = judgeGuardedBash(finishApprovals(), bashCommandsOf(launched.dataDir, threadId), ENV_COMMAND);
    violations = guarded.violations;
    facts.guard = guarded;
    await screenshot(page, "live-env-filter", "replied");
  } finally {
    // Evidence first, whatever happened above (a denied card, a timeout, a missing reply).
    sampling = false;
    await sampler;
    const verdict = finishApprovals();
    const aftermathKeys = (keys ?? []).filter((k) => k.startsWith("AFTERMATH_"));
    evidence("live-env-filter", {
      ...facts,
      reply,
      claudeChildSampled: keys !== undefined,
      claudeChildEnvKeyCount: keys?.length ?? null,
      claudeChildAftermathKeys: aftermathKeys,
      approvalsGiven: verdict.approved,
      cardsDenied: verdict.denied,
      watcherErrors: verdict.errors,
    });
  }
  const aftermathKeys = (keys ?? []).filter((k) => k.startsWith("AFTERMATH_"));
  expect(violations).toEqual([]);
  expect(reply).toMatch(/^0$/);
  expect(keys, "the claude child's environment was never sampled").toBeDefined();
  expect(aftermathKeys).toEqual([]);
});

/*
 * SIGKILL of the main while claude runs `sleep 120`: the server's pid-bound shutdown reaps the
 * claude child and the sleep. If anything survives the test records which, proves the next
 * launch's agent sweep kills them, and still fails.
 */
test("live-hard-kill-no-orphan", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat({}, { ask: true });
  const { page, app } = launched;
  const server = await serverPid(page);
  const finishApprovals = guardApprovals(page, SLEEP_EXACT);
  const facts: Record<string, unknown> = { budgetMs: LIVE_ORPHAN_WAIT_MS };
  let survivors: { role: string; pid: number; ppid: number }[] = [];
  let aliveAfterRelaunch = 0;
  let found: { claude: PsRow; tree: PsRow[] } | undefined;
  let threadId = "";
  let guardViolations: string[] = [];
  let lastLaunched: Launched = launched;
  let stoppedVerdict: CardVerdict | undefined;
  let bashCommands: string[] | undefined;
  try {
    await send(page, `Use your Bash tool to run exactly: ${SLEEP_EXACT}\nThen reply with: done`);
    threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    found = await waitForClaude(server, (tree) => tree.some((r) => SLEEP_COMMAND.test(r.command)));
    const serverRow = psAll().find((r) => r.pid === server);
    watchedProcs = [...found.tree, ...(serverRow ? [serverRow] : [])];
    facts.watched = { claude: 1, descendants: found.tree.length - 1, sleep: true };
    await screenshot(page, "live-hard-kill-no-orphan", "sleeping");
    // Read the stored Bash call while the app is alive (a late flush cannot be lost to the kill).
    bashCommands = await storedBashCommands(launched.dataDir, threadId);
    // The shared helper stops the watcher and takes its verdict BEFORE the kill (pinned free by
    // phase-2 `approval-guard-stops-before-kill` and its control): a dead page is not a violation.
    const killed = await stopGuardThenKill(finishApprovals, app.process());
    stoppedVerdict = killed.verdict;
    const killedAt = killed.killedAt;
    const reaped = await waitGone(found.tree, Math.max(0, LIVE_ORPHAN_WAIT_MS - (Date.now() - killedAt)), LIVE_ORPHAN_POLL_MS);
    facts.waitedMs = reaped.ms; // the leftover-process wait alone
    facts.msSinceKill = Date.now() - killedAt; // includes the helper's exit wait and settle
    survivors = reaped.survivors.map((r) => ({
      role: r.pid === found!.claude.pid ? "claude" : SLEEP_COMMAND.test(r.command) ? "sleep" : "claude-descendant",
      pid: r.pid,
      ppid: r.ppid,
    }));
    facts.survivors = survivors;

    // The next launch on the same HOME sweeps what the dead server recorded (by pid + start time).
    lastLaunched = await launchLive();
    // The sweep runs at server boot: wait for Connected, then give it a moment; never throw here.
    await expectConnected(lastLaunched.page, PROCESS_WAIT_MS);
    const t0 = Date.now();
    while (
      Date.now() - t0 < LIVE_ORPHAN_WAIT_MS &&
      !AGENT_SWEEP_LOG.test(lastLaunched.bootLog()) &&
      !found.tree.every((r) => !stillAlive(r))
    ) {
      await new Promise((r) => setTimeout(r, LIVE_ORPHAN_POLL_MS));
    }
    aliveAfterRelaunch = found.tree.filter(stillAlive).length;
    facts.relaunch = {
      agentSweepKilled: Number(AGENT_SWEEP_LOG.exec(lastLaunched.bootLog())?.[1] ?? 0),
      recordedAliveAfter: aliveAfterRelaunch,
    };
    await screenshot(lastLaunched.page, "live-hard-kill-no-orphan", "relaunched");
  } finally {
    // Evidence first, whatever happened above (a denied card, no claude seen, survivors).
    const verdict = stoppedVerdict ?? finishApprovals();
    const commands = bashCommands ?? (threadId === "" ? [] : bashCommandsOf(launched.dataDir, threadId));
    const guarded = judgeGuardedBash(verdict, commands, SLEEP_EXACT);
    guardViolations = guarded.violations;
    evidence("live-hard-kill-no-orphan", { ...facts, guard: guarded, claudeSeen: found !== undefined });
  }
  expect(guardViolations).toEqual([]);
  expect(survivors, "processes outlived the hard kill").toEqual([]);
  expect(aliveAfterRelaunch).toBe(0);
});

// ---------------------------------------------------------------- phase 9 (Task 10)

/** Each Bash call of the thread with its stored result (read-only); `output` is null until it arrives. */
function bashResultsOf(dataDir: string, threadId: string): { command: string; output: string | null; isError: boolean | null }[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT type, body FROM messages WHERE thread_id = ? AND type IN ('tool-call', 'tool-result') ORDER BY seq")
      .all(threadId) as { type: string; body: string }[];
    const results = new Map<string, { output: string; isError: boolean }>();
    for (const r of rows.filter((x) => x.type === "tool-result")) {
      const b = JSON.parse(r.body) as { toolCallId: string; output: string; isError: boolean };
      results.set(b.toolCallId, { output: b.output, isError: b.isError });
    }
    return rows
      .filter((r) => r.type === "tool-call")
      .map((r) => JSON.parse(r.body) as { toolCallId: string; name?: string; input?: { command?: unknown } })
      .filter((b) => b.name === "Bash")
      .map((b) => {
        const result = results.get(b.toolCallId);
        return { command: String(b.input?.command ?? ""), output: result?.output ?? null, isError: result?.isError ?? null };
      });
  } finally {
    db.close();
  }
}

/** The stored sandbox mode of a thread (`threads.sandbox`, migration 0009), read-only. */
function threadSandbox(dataDir: string, threadId: string): string | undefined {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT sandbox FROM threads WHERE id = ?").get(threadId) as { sandbox: string } | undefined)?.sandbox;
  } finally {
    db.close();
  }
}

/** Waits for the `n`th turn of the open thread to leave `running`, and returns its state. */
async function turnSettles(page: Page, n: number): Promise<string | null> {
  await expect(page.locator("[data-turn-state]")).toHaveCount(n, { timeout: REPLY_TIMEOUT_MS });
  await expect(page.locator("[data-turn-state]").last()).not.toHaveAttribute("data-turn-state", "running", {
    timeout: REPLY_TIMEOUT_MS,
  });
  return page.locator("[data-turn-state]").last().getAttribute("data-turn-state");
}

/*
 * The real seatbelt on the default account, in Auto mode with the thread sandbox on (the
 * default). `~` is the live HOME, outside the cwd and both temp roots, and the target dir exists,
 * so only the sandbox can refuse the write. If the SDK asks first (its own outside-write check),
 * the guard approves that one exact command (`allowOutside`): the command still runs sandboxed
 * (`allowUnsandboxedCommands: false`), so an approval cannot let it out. Then a write inside the
 * project in the same thread lands. Two paid turns.
 */
test("live-sandbox-outside-write", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS * 2);
  const { launched, repo } = await liveChat({}, { sandbox: true });
  const { page } = launched;
  const outsideDir = join(liveHome!.home, ESCAPE_DIR);
  mkdirSync(outsideDir);
  const escapePath = join(outsideDir, ESCAPE_FILE);
  const insidePath = join(repo, INSIDE_FILE);
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  const facts: Record<string, unknown> = { outsideDirExisted: existsSync(outsideDir) };
  const escapeGuard = guardApprovals(page, ESCAPE_COMMAND, { allowOutside: true });
  let insideGuard: ReturnType<typeof guardApprovals> | undefined;
  let escapeViolations: string[] = ["not reached"];
  let insideViolations: string[] = ["not reached"];
  let escapeRefusedByTool = false;
  let replyMentionsRefusal = false;
  let threadId = "";
  try {
    await send(page, `Use your Bash tool to run exactly: ${ESCAPE_COMMAND}\nIf it fails, reply with the error it printed.`);
    facts.escapeTurnState = await turnSettles(page, 1);
    threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    facts.sandbox = threadSandbox(launched.dataDir, threadId);
    const escapeCommands = await storedBashCommands(launched.dataDir, threadId);
    const escaped = judgeGuardedBash(escapeGuard(), escapeCommands, ESCAPE_COMMAND);
    escapeViolations = escaped.violations;
    facts.escapeGuard = escaped;
    facts.outsideCardShown = (await page.getByTestId("approval-card").filter({ hasText: OUTSIDE_REASON }).count()) > 0;
    const escapeResult = bashResultsOf(launched.dataDir, threadId)[0];
    escapeRefusedByTool = SEATBELT_REFUSAL.test(escapeResult?.output ?? "");
    replyMentionsRefusal = SEATBELT_REFUSAL.test(lastAssistantText(launched.dataDir, threadId));
    facts.escapeToolResultIsError = escapeResult?.isError ?? null;
    facts.escapeToolResultStored = escapeResult !== undefined && escapeResult.output !== null;
    // Redacted markers only: an SDK pre-refusal reads like this, a seatbelt refusal reads EPERM.
    facts.escapeToolResultSdkRefusalWords = SDK_REFUSAL_WORDS.test(escapeResult?.output ?? "");
    await screenshot(page, "live-sandbox-outside-write", "refused");

    insideGuard = guardApprovals(page, INSIDE_COMMAND);
    await send(page, `Use your Bash tool to run exactly: ${INSIDE_COMMAND}\nThen reply with: done`);
    facts.insideTurnState = await turnSettles(page, 2);
    const insideCommands = bashCommandsOf(launched.dataDir, threadId).slice(escapeCommands.length);
    const inside = judgeGuardedBash(insideGuard(), insideCommands, INSIDE_COMMAND);
    insideViolations = inside.violations;
    facts.insideGuard = inside;
    await screenshot(page, "live-sandbox-outside-write", "inside-written");
  } finally {
    // Evidence first, whatever happened above. Booleans only: no output, no paths.
    escapeGuard();
    insideGuard?.();
    evidence("live-sandbox-outside-write", {
      ...facts,
      escapeFileExists: existsSync(escapePath),
      escapeRefusedByTool,
      replyMentionsRefusal,
      insideFileExists: existsSync(insidePath),
      insideFileContentOk: existsSync(insidePath) && readFileSync(insidePath, "utf8") === INSIDE_CONTENT,
    });
  }
  expect(facts.sandbox).toBe(SANDBOX_ON);
  expect(escapeViolations).toEqual([]);
  expect(existsSync(escapePath), "the sandboxed Bash wrote outside its roots").toBe(false);
  expect(facts.escapeTurnState, "the escape turn did not complete").toBe("completed");
  // Says which way it failed: an SDK refusal before the shell ran (refusal words, no EPERM), no
  // stored result at all, or a command that ran with no seatbelt refusal (sandbox missing).
  const escapeDiagnosis = escapeRefusedByTool
    ? "seatbelt refused"
    : facts.escapeToolResultStored !== true
      ? "no stored Bash result (the command never ran)"
      : facts.escapeToolResultSdkRefusalWords === true
        ? "the SDK refused on its own before the shell ran (seatbelt not reached)"
        : `the command ran with no EPERM: sandbox missing? (isError=${String(facts.escapeToolResultIsError)})`;
  expect(escapeRefusedByTool || replyMentionsRefusal, `no seatbelt refusal shown: ${escapeDiagnosis}`).toBe(true);
  expect(insideViolations).toEqual([]);
  expect(facts.insideTurnState).toBe("completed");
  expect(readFileSync(insidePath, "utf8")).toBe(INSIDE_CONTENT);
});

/*
 * A second account on `<live root>/accounts/second` (empty, never logged in, outside the temp
 * roots as R9-1 requires). "hi" on it fails as login-required before any model call (free), the
 * default account's thread (made by RPC, no turn) is untouched, and no reply arrives. The account
 * is removed at the end; its dir goes with the live root. Zero paid turns.
 */
test("live-second-account-needs-login", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const launched = await launchLive({}, { extraAccountDir: true });
  const { page } = launched;
  const repo = makeGitRepo();
  repoParent = dirname(repo);
  await addProject(launched, repo);
  const projectId = (await workspace(page)).projects[0]!.project.id;
  const secondDir = liveHome!.secondAccountDir!;
  const second = await createAccount(page, SECOND_ACCOUNT_NAME, { shareSetup: false, configDir: secondDir });
  const facts: Record<string, unknown> = { secondManagedByApp: second.managed, secondDirIsLiveRootChild: second.configDir === secondDir };
  let removed = false;
  try {
    const onDefault = await createThread(page, projectId, DEFAULT_THREAD_TITLE);
    const onSecond = await createThread(page, projectId, SECOND_THREAD_TITLE, { accountId: second.id });
    const defaultEventsBefore = storedEvents(launched.dataDir, onDefault.id).length;
    const defaultStatusBefore = (await accountById(page, DEFAULT_ACCOUNT_ID)).status;
    await page.getByTestId("thread-row").filter({ hasText: SECOND_THREAD_TITLE }).first().click();
    await send(page, "hi");
    const end = await waitTurnEnd(launched.dataDir, onSecond.id, undefined, REPLY_TIMEOUT_MS);
    await expect(page.getByTestId("login-required-card")).toBeVisible({ timeout: REPLY_TIMEOUT_MS });
    await expect.poll(async () => (await accountById(page, second.id)).status, { timeout: REPLY_TIMEOUT_MS }).toBe(NEEDS_LOGIN);
    await screenshot(page, "live-second-account-needs-login", "login-required");
    const secondEvents = storedEvents(launched.dataDir, onSecond.id);
    const usage = liveUsage(launched.dataDir, onSecond.id);
    Object.assign(facts, {
      defaultAccountIdOk: onDefault.accountId === DEFAULT_ACCOUNT_ID,
      secondThreadOnSecond: onSecond.accountId === second.id,
      endType: end.type,
      endReason: end.body.reason ?? null,
      endOnSecond: end.body.accountId === second.id,
      replyTextParts: secondEvents.filter((e) => e.type === "text-delta").length,
      usageTokens: usage.turns.reduce((n, t) => n + t.inputTokens + t.outputTokens, 0),
      defaultEventsBefore,
      defaultEventsAfter: storedEvents(launched.dataDir, onDefault.id).length,
      defaultStatusUnchanged: (await accountById(page, DEFAULT_ACCOUNT_ID)).status === defaultStatusBefore,
      defaultStatusNotNeedsLogin: (await accountById(page, DEFAULT_ACCOUNT_ID)).status !== NEEDS_LOGIN,
    });
    await rpcValue(page, "RemoveAccount", { accountId: second.id });
    removed = !(await accounts(page)).some((a) => a.id === second.id);
    facts.removed = removed;
  } finally {
    if (!removed) await rpcValue(page, "RemoveAccount", { accountId: second.id }).catch(() => undefined);
    evidence("live-second-account-needs-login", facts);
  }
  expect(facts).toMatchObject({
    secondDirIsLiveRootChild: true,
    defaultAccountIdOk: true,
    secondThreadOnSecond: true,
    endType: "turn-failed",
    endReason: LOGIN_REQUIRED_REASON,
    endOnSecond: true,
    replyTextParts: 0,
    usageTokens: 0,
    defaultEventsBefore: 0,
    defaultEventsAfter: 0,
    defaultStatusUnchanged: true,
    defaultStatusNotNeedsLogin: true,
    removed: true,
  });
});

/*
 * R9-4: the sandbox limits writes only. A sandboxed Bash on the default account reaches the
 * network with no approval card (Auto mode; a `SandboxNetworkAccess` ask would be a card, and the
 * guard denies and records it). One paid turn.
 */
test("live-sandbox-network-open", async () => {
  test.setTimeout(LIVE_TEST_TIMEOUT_MS);
  const { launched } = await liveChat({}, { sandbox: true });
  const { page } = launched;
  await expect(page.getByTestId("permission-toggle")).toHaveText("Auto");
  const guard = guardApprovals(page, NETWORK_COMMAND);
  const facts: Record<string, unknown> = {};
  let violations: string[] = ["not reached"];
  let statusCode: number | null = null;
  try {
    await send(page, `Use your Bash tool to run exactly: ${NETWORK_COMMAND}\nThen reply with the line it printed.`);
    facts.turnState = await turnSettles(page, 1);
    const threadId = (await page.getByTestId("thread-row").first().getAttribute("data-thread-id")) ?? "";
    facts.sandbox = threadSandbox(launched.dataDir, threadId);
    const judged = judgeGuardedBash(guard(), await storedBashCommands(launched.dataDir, threadId), NETWORK_COMMAND);
    violations = judged.violations;
    facts.guard = judged;
    facts.cardsShown = await page.getByTestId("approval-card").count();
    const output = bashResultsOf(launched.dataDir, threadId)[0]?.output ?? "";
    const match = HTTP_STATUS_LINE.exec(output.trim());
    statusCode = match === null ? null : Number(match[1]);
    await screenshot(page, "live-sandbox-network-open", "fetched");
  } finally {
    guard();
    evidence("live-sandbox-network-open", { ...facts, httpStatusCode: statusCode });
  }
  expect(facts.sandbox).toBe(SANDBOX_ON);
  expect(violations).toEqual([]);
  expect((facts.guard as { path: string }).path).toBe("no-card");
  expect(facts.cardsShown).toBe(0);
  expect(statusCode, "the sandboxed curl printed no HTTP status line").not.toBeNull();
  expect(facts.turnState).toBe("completed");
});
