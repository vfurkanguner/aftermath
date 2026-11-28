// Phase 9 (Task 9, written test-first in wave B, run in Task 11): notifications, the Bash sandbox's
// options and multiple Claude accounts, with the scripted agent on the payload target.
//
// Safety, for every test here:
// - every launch runs on a fresh scratch home (`seedHome` + `launchP9`: HOME, XDG_CONFIG_HOME,
//   GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM=1); the owner's real `~/.claude` is only `lstat`ed;
// - the scripted agent never spawns a CLI, so the default account (the owner's Keychain login) is
//   never run; account terminals and "Check" run the stand-in script `fake-claude-auth.sh`;
// - notifications go to the main's recording sink, never to Notification Center;
// - evidence holds booleans, counts, modes, hashes and scratch-relative paths only.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { downgradeTo0008 } from "./helpers/accounts-migration";
import { boardPanel, cardDetail, git, makeBoardRepo, rpcCard, rpcMove, type CardDetailView } from "./helpers/board";
import { panelOf, tabOf } from "./helpers/dock";
import { type Launched } from "./helpers/launch";
import { clickNotification, liveNotifications, notificationsSince, notifyLog, setWindowState, waitForNotification, type NotifyEntry } from "./helpers/notify-sink";
import { rawRpc } from "./helpers/observe";
import { appServerPid } from "./helpers/perf";
import { repoName, stubFolderDialog } from "./helpers/project";
import { termLines } from "./helpers/terminal";
import { seedUsageHistory } from "./helpers/usage-perf";
import { writeDb } from "./helpers/usage";
import {
  ACCOUNT_LOGIN_LAST_ERROR,
  ACCOUNT_MIGRATION_10K_MAX_MS,
  ACCOUNT_NAME_MAX,
  ACCOUNT_REMOVED_TEXT,
  ACCOUNTS_MAX,
  accountById,
  accounts,
  addProjectRpc,
  appSettings,
  CACHE_WRITE_DIRS,
  canariesUntouched,
  connected,
  COPY,
  createAccount,
  createThread,
  dbAll,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_NAME,
  echoedOptions,
  echoTurn,
  FAKE_STATUS_FILE,
  IDLE_WINDOW_MS,
  launchP9,
  LEAK_HEAP_SLACK_BYTES,
  LEAK_LISTENERS_SLACK,
  LEAK_NODES_SLACK,
  MAIN_NOTIFICATIONS_LIVE,
  MAIN_NOTIFICATIONS_SHOWN,
  median,
  NEVER_LINKED,
  NOTIFY_BURST_SHOWN_MAX,
  NOTIFY_LATENCY_P95_MS,
  NOTIFY_LATENCY_TURNS,
  NOTIFY_MAX_PER_WINDOW,
  NOTIFY_SUMMARY_COUNT_EXACT,
  NOTIFY_TARGETS_MAX,
  NOTIFY_THREAD_COOLDOWN_MS,
  NOTIFY_TIMERS_AFTER_IDLE,
  NOTIFY_WINDOW_MS,
  openSettings,
  ownerClaudeStat,
  p9,
  p9Diag,
  p9RendererDiag,
  percentile,
  PRESENCE_IDLE_FRAMES,
  recordP9Perf,
  rendererCounters,
  rpcDetailed,
  rpcValue,
  SANDBOX_UNAVAILABLE_TEXT,
  scratchRel,
  SEEDED_ENTRIES,
  seedHome,
  seedUsage10kAccounts,
  sendRpc,
  setNotify,
  SETTING_SOURCES,
  SETTINGS_CYCLES,
  SETTINGS_OPEN_MAX_MS,
  SETTINGS_OPEN_ROUNDS,
  SHELL_EVENTS_IDLE_FRAMES,
  storedEvents,
  SUMMARY_TEXT,
  TEMP_WRITE_DIRS,
  TURN_SETUP_MAX_MS,
  TURN_SETUP_TURNS,
  uniqueCanary,
  UNSEEDED_ENTRIES,
  USAGE_HISTORY,
  USAGE_SERVER_QUERIES,
  USAGE_SERVER_QUERY_MAX_MS,
  waitTurnEnd,
  type EchoedOptions,
  type ScratchHome,
} from "./helpers/phase9";

const { screenshot, evidence, record, writeReport, artifactDir } = p9;

const TEST_MS = 90_000;
const LONG_TEST_MS = 240_000;
const UI_MS = 10_000;
/** How long "no notification" is watched after a turn ends (past the 100 ms presence debounce). */
const QUIET_MS = 1_500;
const PRESENCE_SETTLE_MS = 600;
const CARD_RUN_MS = 30_000;
const SHOULD_NOT_PASS_KEY = "should-not-pass";
const LINK_STATE_TEXT: Readonly<Record<string, RegExp>> = { linked: /linked/i, "missing-source": /missing/i, replaced: /replaced/i, absent: /absent|not set up|none/i };
const STATUS_TEXT = { ok: "Logged in", "needs-login": "Needs login", unknown: "Unknown" } as const;
const BURST_THREADS = 4;
const BURST_TURNS = 5;
const BURST_WITHIN_MS = 2_000;
const LATENCY_THREADS = 4;
/** One turn per 2.6 s keeps every turn under the 4-per-10-s window and past each thread's cooldown. */
const LATENCY_PACE_MS = 2_600;
const SUMMARY_WAIT_MS = NOTIFY_WINDOW_MS + 3_000;
const MAIN_SHOWN_MAX_MS = 180_000;
const MIGRATION_SETTLE_MS = 60_000;

let apps: Launched[] = [];
let homes: ScratchHome[] = [];
let cleanups: (() => void | Promise<void>)[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.app.close().catch(() => undefined);
    for (const c of cleanups) await Promise.resolve(c()).catch(() => undefined);
    for (const h of homes) h.cleanup();
  } finally {
    apps = [];
    homes = [];
    cleanups = [];
  }
});
test.afterAll(() => writeReport());

// ---------------------------------------------------------------- setup

type Env = { h: ScratchHome; launched: Launched; page: Page; dataDir: string; repo: string; projectId: string; project: string };

function home(): ScratchHome {
  const h = seedHome();
  homes.push(h);
  return h;
}

async function launch(h: ScratchHome, env: Record<string, string> = {}): Promise<Launched> {
  const launched = await launchP9(h, env);
  apps.push(launched);
  await connected(launched.page);
  return launched;
}

async function relaunch(e: Env, env: Record<string, string> = {}): Promise<Env> {
  await e.launched.app.close();
  apps = apps.filter((a) => a !== e.launched);
  const launched = await launch(e.h, env);
  return { ...e, launched, page: launched.page };
}

/** A scratch home, the app on it, and one project (a scratch git repo). */
async function setup(env: Record<string, string> = {}, h: ScratchHome = home()): Promise<Env> {
  const launched = await launch(h, env);
  const repo = makeBoardRepo();
  cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  const projectId = await addProjectRpc(launched.page, repo);
  await expect(launched.page.getByTestId("project-row").filter({ hasText: repoName(repo) })).toBeVisible({ timeout: UI_MS });
  return { h, launched, page: launched.page, dataDir: launched.dataDir, repo, projectId, project: repoName(repo) };
}

const shot = (page: Page, t: string, step: string): Promise<void> => screenshot(page, t, step);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const real = (p: string): string => realpathSync(p);

/** Opens a thread's panel from its sidebar row (in the active group: an earlier one becomes a hidden tab). */
async function openThread(page: Page, title: string): Promise<void> {
  await page.getByTestId("thread-row").filter({ hasText: title }).first().click();
  await expect(page.getByTestId("composer-input").first()).toBeVisible({ timeout: UI_MS });
}

/** The sandbox toggle sits in the chat header's menu; opens the menu when the toggle is not shown. */
async function clickSandboxToggle(panel: Locator): Promise<void> {
  const toggle = panel.getByTestId("sandbox-toggle");
  if (!(await toggle.isVisible())) await panel.getByTestId("chat-header").getByRole("button", { name: /more|menu|options/i }).first().click();
  await toggle.click();
}

function threadRow(dataDir: string, threadId: string): { accountId: string; sandbox: string } {
  const rows = dbAll<{ accountId: string; sandbox: string }>(dataDir, "SELECT account_id AS accountId, sandbox FROM threads WHERE id = ?", threadId);
  if (rows.length !== 1) throw new Error("no thread row");
  return rows[0]!;
}

/** Waits until a card's detail satisfies `ok`. */
async function waitCard(page: Page, cardId: string, ok: (d: CardDetailView) => boolean, ms = CARD_RUN_MS): Promise<CardDetailView> {
  let last: CardDetailView | undefined;
  await expect
    .poll(
      async () => {
        last = await cardDetail(page, cardId);
        return ok(last);
      },
      { timeout: ms, intervals: [100] },
    )
    .toBe(true);
  return last!;
}

/** Exactly the notifications recorded after `from`, once `ms` passed with nothing new. */
async function quietThen(page: Page, launched: Launched, from: number, ms = QUIET_MS): Promise<NotifyEntry[]> {
  void page;
  await sleep(ms);
  return notificationsSince(launched.app, from);
}

const logLength = async (launched: Launched): Promise<number> => (await notifyLog(launched.app)).length;

// ================================================================ Accounts

test("accounts-default-seeded", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-default-seeded";
  const ownerBefore = ownerClaudeStat();
  const h = home();
  // A phase-5b seeded DB from before 0009 (pre-flight A5/A10: "at 0007" means at 0008).
  const first = await launch(h);
  await first.app.close();
  apps = apps.filter((a) => a !== first);
  const seededAt = new Date(Date.now() - 60_000).toISOString();
  const { seedUsageTurns } = await import("./helpers/usage");
  const seeded = seedUsageTurns(h.dataDir, [
    { project: "seeded", thread: "S1", title: "Seeded before accounts", model: "claude-sonnet-4-6", at: seededAt, uncached: 10, cacheRead: 0, cacheWrite: 0, output: 5, costUsd: 0.001 },
  ]);
  const undo = downgradeTo0008(h.dataDir);
  expect(undo.droppedColumns).toContain("threads.account_id");

  const launched = await launch(h);
  const { page } = launched;
  const list = await accounts(page);
  expect(list.map((a) => a.id)).toEqual([DEFAULT_ACCOUNT_ID]);
  expect(list[0]!.name).toBe(DEFAULT_ACCOUNT_NAME);
  expect(list[0]!.isDefault).toBe(true);
  expect(list[0]!.configDir).toBeNull();
  const defaultSetting = dbAll<{ value: string }>(h.dataDir, "SELECT value FROM settings WHERE key = 'accounts.default.claude'");
  expect(defaultSetting.map((r) => r.value)).toEqual([DEFAULT_ACCOUNT_ID]);
  const threadId = seeded.threads.S1!;
  expect(threadRow(h.dataDir, threadId).accountId).toBe(DEFAULT_ACCOUNT_ID);
  await shot(page, t, "booted");

  const settings = await openSettings(page);
  await expect(settings.getByTestId(`account-row-${DEFAULT_ACCOUNT_ID}`)).toContainText(DEFAULT_ACCOUNT_NAME);
  await shot(page, t, "settings-default");
  await openThread(page, "Seeded before accounts");
  await expect(page.getByTestId("account-chip").first()).toContainText(DEFAULT_ACCOUNT_NAME);
  await shot(page, t, "thread-chip");

  const ownerAfter = ownerClaudeStat();
  expect(ownerAfter).toEqual(ownerBefore);
  evidence(t, {
    accounts: list.map((a) => ({ id: a.id, isDefault: a.isDefault, configDirNull: a.configDir === null })),
    defaultSetting: defaultSetting.map((r) => r.value),
    seededThreadAccount: threadRow(h.dataDir, threadId).accountId,
    downgradedTo0008: { droppedColumns: undo.droppedColumns.length, restoredTriggers: undo.restoredTriggers.length },
    ownerClaudeDirStat: { exists: ownerBefore.exists, identicalBeforeAfter: JSON.stringify(ownerBefore) === JSON.stringify(ownerAfter), readOnly: "lstat only" },
  });
});

test("accounts-create-share-setup", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-create-share-setup";
  const { h, page, dataDir } = await setup();
  const b = await createAccount(page, "B", { shareSetup: true });
  expect(b.managed).toBe(true);
  const dir = b.configDir!;
  expect(dir.startsWith(`${dataDir}/`)).toBe(true);
  expect(lstatSync(dir).mode & 0o777).toBe(0o700);
  const links: Record<string, { symlink: boolean; target: string | null }> = {};
  for (const entry of SEEDED_ENTRIES) {
    const st = lstatSync(join(dir, entry));
    const target = st.isSymbolicLink() ? readlinkSync(join(dir, entry)) : null;
    links[entry] = { symlink: st.isSymbolicLink(), target: target === null ? null : scratchRel(h, target) };
    expect(st.isSymbolicLink(), `${entry} is a symlink`).toBe(true);
    expect(target).toBe(join(h.home, ".claude", entry));
  }
  for (const entry of UNSEEDED_ENTRIES) {
    expect(existsSync(join(dir, entry)), `${entry} not seeded`).toBe(false);
    expect(b.links.find((l) => l.entry === entry)?.state).toBe("absent");
  }
  for (const name of NEVER_LINKED) expect(existsSync(join(dir, name)), `${name} in the account dir`).toBe(false);
  const canaries = canariesUntouched(h);
  for (const c of canaries) expect(c.untouched, `${c.rel} untouched (mode ${c.mode})`).toBe(true);
  await shot(page, t, "created");

  const settings = await openSettings(page);
  for (const link of b.links) {
    await expect(settings.getByTestId(`account-link-${b.id}-${link.entry}`)).toContainText(LINK_STATE_TEXT[link.state]!);
  }
  await shot(page, t, "settings-links");
  evidence(t, {
    configDir: scratchRel(h, dir),
    mode: "0700",
    links,
    absent: [...UNSEEDED_ENTRIES],
    neverLinkedPresent: NEVER_LINKED.filter((n) => existsSync(join(dir, n))),
    linkStates: Object.fromEntries(b.links.map((l) => [l.entry, l.state])),
    canaries,
  });
});

test("accounts-relink", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-relink";
  const { h, page } = await setup();
  const b = await createAccount(page, "B", { shareSetup: true });
  const link = join(b.configDir!, "settings.json");
  const own = `{"own":"${uniqueCanary("relink")}"}\n`;
  unlinkSync(link);
  writeFileSync(link, own);
  expect((await accountById(page, b.id)).links.find((l) => l.entry === "settings.json")?.state).toBe("replaced");
  const settings = await openSettings(page);
  await expect(settings.getByTestId(`account-link-${b.id}-settings.json`)).toContainText(LINK_STATE_TEXT.replaced!);
  await shot(page, t, "replaced");
  await settings.getByTestId(`account-relink-${b.id}-settings.json`).click();
  await expect(settings.getByTestId(`account-link-${b.id}-settings.json`)).toContainText(LINK_STATE_TEXT.linked!, { timeout: UI_MS });
  const kept = readdirSync(b.configDir!).filter((f) => f.startsWith("settings.json.aftermath-unlinked-"));
  expect(kept).toHaveLength(1);
  // The test's own bytes, compared by hash.
  expect(sha256(readFileSync(join(b.configDir!, kept[0]!)))).toBe(sha256(own));
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(join(h.home, ".claude", "settings.json"));
  await shot(page, t, "relinked");
  evidence(t, { replacedShown: true, unlinkedFiles: kept.length, unlinkedNamePattern: "settings.json.aftermath-unlinked-<timestamp>", originalBytesKept: true, relinked: true });
});

test("accounts-composer-lock", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-composer-lock";
  const { page, dataDir } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const picker = page.getByTestId("account-picker");
  await expect(picker).toBeVisible({ timeout: UI_MS });
  await expect(picker).toContainText(DEFAULT_ACCOUNT_NAME);
  await picker.click();
  const options = page.getByRole("option");
  await expect(options.filter({ hasText: DEFAULT_ACCOUNT_NAME })).toHaveCount(1);
  await expect(options.filter({ hasText: /^B$/ })).toHaveCount(1);
  await shot(page, t, "picker-open");
  await options.filter({ hasText: /^B$/ }).click();
  await page.getByTestId("composer-input").fill("echo-options");
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("account-chip").first()).toContainText("B", { timeout: UI_MS });
  await expect(page.getByTestId("account-picker")).toHaveCount(0);
  const [row] = dbAll<{ id: string; accountId: string }>(dataDir, "SELECT id, account_id AS accountId FROM threads ORDER BY created_at DESC LIMIT 1");
  expect(row!.accountId).toBe(b.id);
  await waitTurnEnd(dataDir, row!.id);
  const echoed = echoedOptions(dataDir, row!.id);
  expect(echoed.configDir).toBe(b.configDir);
  await shot(page, t, "locked");

  await rpcValue(page, "SetDefaultAccount", { kind: "claude", accountId: b.id });
  expect(threadRow(dataDir, row!.id).accountId).toBe(b.id);
  await page.getByTestId("new-chat").first().click();
  await expect(page.getByTestId("account-picker")).toContainText("B", { timeout: UI_MS });
  await shot(page, t, "new-default");
  evidence(t, { pickerListed: [DEFAULT_ACCOUNT_NAME, "B"], defaultedTo: DEFAULT_ACCOUNT_NAME, chosen: "B", echoedConfigDirIsB: true, pickerGoneAfterFirstMessage: true, newDraftDefault: "B", existingThreadKept: true });
});

test("accounts-login-required-no-fallback", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-login-required-no-fallback";
  const { page, dataDir, projectId, launched } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const other = await createThread(page, projectId, "Other chat");
  const onB = await createThread(page, projectId, "Login probe", { accountId: b.id });
  const callsBefore = (await p9Diag(page)).agentCallsByAccount;
  const from = await logLength(launched);
  await openThread(page, "Login probe");
  await page.getByTestId("composer-input").fill("auth-failed");
  await page.getByTestId("composer-send").click();
  const end = await waitTurnEnd(dataDir, onB.id);
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("account-login-required");
  expect(end.body.accountId).toBe(b.id);
  await expect(page.getByTestId("login-required-card")).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "card");
  await expect.poll(async () => (await accountById(page, b.id)).status, { timeout: UI_MS }).toBe("needs-login");
  const n = await waitForNotification(launched.app, (e) => e.title === COPY.loginRequired, { from });
  expect(n.body).toBe(`B · Login probe`);
  const all = await quietThen(page, launched, from);
  expect(all.filter((e) => e.title === COPY.loginRequired)).toHaveLength(1);
  expect(storedEvents(dataDir, other.id).filter((e) => e.type === "turn-started")).toHaveLength(0);
  const calls = (await p9Diag(page)).agentCallsByAccount;
  const delta = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v - (callsBefore[k] ?? 0)]).filter(([, v]) => v !== 0));
  expect(delta).toEqual({ [b.id]: 1 });
  await page.getByTestId("login-required-open").click();
  await expect(page.locator('[data-testid="dock-tab"]').filter({ hasText: "Log in · B" })).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "terminal-opened");
  const settings = await openSettings(page);
  await expect(settings.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT["needs-login"]);
  await shot(page, t, "status");
  evidence(t, { reason: end.body.reason, failedOnB: end.body.accountId === b.id, notifications: all.length, loginNotifications: 1, otherThreadTurns: 0, agentCallsDelta: { B: 1, others: 0 }, terminalOpened: true });
});

test("accounts-login-terminal", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-login-terminal";
  const { h, page } = await setup({ ANTHROPIC_API_KEY: SHOULD_NOT_PASS_KEY });
  const b = await createAccount(page, "B", { shareSetup: false });
  const settings = await openSettings(page);
  await settings.getByTestId(`account-login-${b.id}`).click();
  const panel = page.locator('[data-testid="terminal-panel"]').last();
  await expect.poll(async () => (await termLines(panel)).includes("ENVKEYS-END"), { timeout: UI_MS }).toBe(true);
  const lines = await termLines(panel);
  const joined = lines.join("");
  const escaped = b.configDir!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(joined).toMatch(new RegExp(`CONFIG=${escaped}\\s?ARGS=auth login`));
  const keys = lines.filter((l) => l.startsWith("ENVKEY ")).map((l) => l.slice("ENVKEY ".length).trim());
  expect(keys.filter((k) => k.startsWith("AFTERMATH_"))).toEqual([]);
  expect(keys).not.toContain("ANTHROPIC_API_KEY");
  expect(keys).toContain("CLAUDE_CONFIG_DIR");
  await shot(page, t, "terminal");

  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "0\n");
  const settingsAgain = await openSettings(page);
  await settingsAgain.getByTestId(`account-check-${b.id}`).click();
  await expect(settingsAgain.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT.ok, { timeout: UI_MS });
  await shot(page, t, "logged-in");
  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "1\n");
  await settingsAgain.getByTestId(`account-check-${b.id}`).click();
  await expect(settingsAgain.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT["needs-login"], { timeout: UI_MS });
  await shot(page, t, "needs-login");
  evidence(t, {
    printedConfigDir: scratchRel(h, b.configDir!),
    printedArgs: "auth login",
    envKeyNames: keys,
    aftermathKeys: 0,
    anthropicApiKeyPassed: keys.includes("ANTHROPIC_API_KEY"),
    launchedWithAnthropicApiKey: true,
    checkStatus0: STATUS_TEXT.ok,
    checkStatus1: STATUS_TEXT["needs-login"],
  });
});

test("accounts-remove", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-remove";
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const thread = await createThread(page, projectId, "Removed account chat", { accountId: b.id });
  await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, "done"));
  const before = storedEvents(dataDir, thread.id).length;
  await rpcValue(page, "RemoveAccount", { accountId: b.id });
  expect(storedEvents(dataDir, thread.id).length).toBe(before);
  await openThread(page, "Removed account chat");
  await expect(page.getByTestId("message-assistant").first()).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "history-kept");
  await page.getByTestId("composer-input").fill("done");
  await page.getByTestId("composer-send").click();
  const end = await waitTurnEnd(dataDir, thread.id);
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("account-removed");
  await expect(page.getByText(ACCOUNT_REMOVED_TEXT)).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "send-fails");
  const refused = await rpcDetailed(page, "RemoveAccount", { accountId: DEFAULT_ACCOUNT_ID });
  expect(refused.ok).toBe(false);
  expect(refused.ok ? null : refused.tag).toBe("AccountInvalid");
  expect(refused.ok ? null : refused.error?.reason).toBe("in-use");
  expect((await accounts(page)).map((a) => a.id)).toEqual([DEFAULT_ACCOUNT_ID]);
  evidence(t, { historyRowsKept: before, sendReason: end.body.reason, removeDefault: { refused: true, reason: "in-use" } });
});

test("accounts-rpc-limits", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-rpc-limits";
  const { h, page, projectId, dataDir } = await setup();
  const outcomes: Record<string, string> = {};
  const expectRefused = async (label: string, tag: string, payload: unknown, reason?: string) => {
    const exit = await rpcDetailed(page, tag, payload);
    outcomes[label] = exit.ok ? "accepted" : `${exit.tag}${exit.error?.reason === undefined ? "" : `:${String(exit.error.reason)}`}`;
    expect(exit.ok, `${label} was accepted`).toBe(false);
    if (reason !== undefined) expect(exit.ok ? null : exit.error?.reason, label).toBe(reason);
  };
  await expectRefused("name-41", "CreateAccount", { kind: "claude", name: "x".repeat(ACCOUNT_NAME_MAX + 1), shareSetup: false }, "name");
  const first = await createAccount(page, "A1", { shareSetup: false });
  mkdirSync(join(h.home, ".claude", "inside"), { recursive: true });
  await expectRefused("config-dir-claude", "CreateAccount", { kind: "claude", name: "c1", configDir: join(h.home, ".claude"), shareSetup: false }, "config-dir");
  await expectRefused("config-dir-inside-claude", "CreateAccount", { kind: "claude", name: "c2", configDir: join(h.home, ".claude", "inside"), shareSetup: false }, "config-dir");
  mkdirSync(join(first.configDir!, "nested"), { recursive: true });
  await expectRefused("config-dir-inside-account", "CreateAccount", { kind: "claude", name: "c3", configDir: join(first.configDir!, "nested"), shareSetup: false }, "config-dir");
  await expectRefused("config-dir-relative", "CreateAccount", { kind: "claude", name: "c4", configDir: "relative/dir", shareSetup: false }, "config-dir");
  // R9-1: a config dir inside a sandbox allow-write root (a temp root) is refused.
  const underTmp = join(h.root, "under-temp-config");
  mkdirSync(underTmp, { recursive: true });
  await expectRefused("config-dir-under-temp", "CreateAccount", { kind: "claude", name: "c5", configDir: underTmp, shareSetup: false }, "config-dir");
  for (let i = 2; i < ACCOUNTS_MAX; i++) await createAccount(page, `A${i}`, { shareSetup: false });
  expect(await accounts(page)).toHaveLength(ACCOUNTS_MAX);
  await expectRefused("ninth-account", "CreateAccount", { kind: "claude", name: "A9", shareSetup: false }, "limit");
  await rpcValue(page, "RemoveAccount", { accountId: first.id });
  await expectRefused("thread-removed-account", "CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: "x", accountId: first.id }, "removed");
  await expectRefused("thread-unknown-account", "CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: "x", accountId: "no-such-account" });
  const live = (await accounts(page)).find((a) => !a.isDefault)!;
  const c = await rpcCard(page, projectId, "done card", { accountId: live.id });
  await rpcMove(page, c.id, "in_progress", 0);
  await waitCard(page, c.id, (d) => d.card.threadId !== null && d.card.column === "review");
  await expectRefused("card-account-after-thread", "UpdateCard", { cardId: c.id, accountId: DEFAULT_ACCOUNT_ID }, "in-use");
  await shot(page, t, "refusals");

  // An account of another kind: only claude exists, so the row is planted while the app is closed.
  const running = apps.at(-1)!;
  await running.app.close();
  apps = apps.filter((a) => a !== running);
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.prepare("INSERT INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at) VALUES ('other-kind', 'codex', 'Other kind', NULL, 0, 0, ?)").run(new Date().toISOString());
  } finally {
    db.close();
  }
  const third = await launch(h);
  await expectRefused("thread-other-kind", "CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: "x", accountId: "other-kind" });
  await shot(third.page, t, "other-kind");
  evidence(t, { outcomes });
});

// ================================================================ Sandbox

function expectSandboxedBlock(o: EchoedOptions): void {
  expect(o.sandbox.enabled).toBe(true);
  expect(o.sandbox.failIfUnavailable).toBe(true);
  expect(o.sandbox.allowUnsandboxedCommands).toBe(false);
  expect(o.sandbox.autoAllowBashIfSandboxed).toBe(false);
  expect(o.settingSources).toEqual([...SETTING_SOURCES]);
}

const containsEither = (list: readonly string[], ...spellings: string[]): boolean => spellings.some((s) => list.includes(s));

test("sandbox-options-auto-root", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "sandbox-options-auto-root";
  const { h, page, dataDir, projectId, repo } = await setup({ ANTHROPIC_API_KEY: SHOULD_NOT_PASS_KEY });
  const b = await createAccount(page, "B", { shareSetup: false });
  const thread = await createThread(page, projectId, "Root sandbox");
  const o = await echoTurn(page, dataDir, thread.id);
  expectSandboxedBlock(o);
  const allow = o.sandbox.filesystem?.allowWrite ?? [];
  const deny = o.sandbox.filesystem?.denyWrite ?? [];
  expect(allow[0]).toBe(real(repo));
  for (const tmp of TEMP_WRITE_DIRS) expect(allow).toContain(real(tmp));
  for (const rel of CACHE_WRITE_DIRS) expect(containsEither(allow, join(h.home, rel), join(real(h.home), rel)), `cache ${rel}`).toBe(true);
  expect(deny).toContain(join(real(repo), ".aftermath"));
  // R9-1: ~/.claude (real path), every account config dir and the data dir are write-denied.
  expect(containsEither(deny, join(real(h.home), ".claude"), join(h.home, ".claude"))).toBe(true);
  expect(containsEither(deny, b.configDir!, real(b.configDir!))).toBe(true);
  expect(containsEither(deny, dataDir, real(dataDir))).toBe(true);
  expect(o.envKeys).not.toContain("ANTHROPIC_API_KEY");
  expect(o.envKeys).not.toContain("CLAUDE_CONFIG_DIR");
  expect(o.configDir).toBeNull();
  await openThread(page, "Root sandbox");
  await shot(page, t, "echoed");
  for (let i = 1; i < TURN_SETUP_TURNS; i++) await echoTurn(page, dataDir, thread.id);
  const setupMs = (await p9Diag(page)).turnSetupMs;
  expect(setupMs.count).toBeGreaterThanOrEqual(TURN_SETUP_TURNS);
  recordP9Perf(t, "TURN_SETUP_MAX_MS", setupMs.maxMs, TURN_SETUP_MAX_MS, { measured: { turns: setupMs.count, p50Ms: setupMs.p50Ms } });
  await shot(page, t, "turns-done");
  evidence(t, {
    sandbox: { enabled: o.sandbox.enabled, failIfUnavailable: o.sandbox.failIfUnavailable, allowUnsandboxedCommands: o.sandbox.allowUnsandboxedCommands, autoAllowBashIfSandboxed: o.sandbox.autoAllowBashIfSandboxed },
    allowWrite0IsRealProject: allow[0] === real(repo),
    allowWrite: allow.map((p) => scratchRel(h, p)),
    denyWrite: deny.map((p) => scratchRel(h, p)),
    envKeys: o.envKeys,
    configDirNull: o.configDir === null,
    settingSources: o.settingSources,
    turnSetupMaxMs: setupMs.maxMs,
  });
});

test("sandbox-options-worktree", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-options-worktree";
  const { h, page, dataDir, projectId, repo } = await setup();
  const c = await rpcCard(page, projectId, "echo-options worktree");
  await rpcMove(page, c.id, "in_progress", 0);
  const d = await waitCard(page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const o = echoedOptions(dataDir, d.card.threadId!);
  expectSandboxedBlock(o);
  const allow = o.sandbox.filesystem?.allowWrite ?? [];
  const deny = o.sandbox.filesystem?.denyWrite ?? [];
  const commonDir = real(join(repo, git(repo, "rev-parse", "--git-common-dir")));
  expect(allow[0]).toBe(real(d.worktree!.path));
  expect(allow[1]).toBe(commonDir);
  expect(deny).not.toContain(join(real(repo), ".aftermath"));
  expect(deny).not.toContain(real(repo));
  await boardPanel(page).first().isVisible();
  await shot(page, t, "card-echoed");
  evidence(t, { allowWrite0IsWorktree: true, allowWrite1IsCommonDir: true, allowWrite: allow.map((p) => scratchRel(h, p)), denyWrite: deny.map((p) => scratchRel(h, p)), rootDenied: false });
});

test("sandbox-options-ask-mode", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-options-ask-mode";
  const { page, dataDir, projectId } = await setup();
  const auto = await createThread(page, projectId, "Auto chat");
  const ask = await createThread(page, projectId, "Ask chat", { permissionMode: "ask" });
  const a = await echoTurn(page, dataDir, auto.id);
  const k = await echoTurn(page, dataDir, ask.id);
  expect(k.sandbox).toEqual(a.sandbox);
  await openThread(page, "Ask chat");
  await page.getByTestId("composer-input").fill("ask-bash");
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "approval-prompts");
  await page.getByTestId("approval-approve").click();
  expect((await waitTurnEnd(dataDir, ask.id)).type).toBe("turn-completed");
  evidence(t, { sandboxIdenticalToAuto: true, bashApprovalPrompted: true });
});

test("sandbox-toggle-off-warns", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-toggle-off-warns";
  let e = await setup();
  const thread = await createThread(e.page, e.projectId, "Toggle chat");
  await openThread(e.page, "Toggle chat");
  const panel = panelOf(e.page, thread.id);
  await clickSandboxToggle(panel);
  const confirm = e.page.getByTestId("sandbox-confirm");
  await expect(confirm).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "confirm");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  expect(threadRow(e.dataDir, thread.id).sandbox).toBe("on");
  await expect(panel.getByTestId("sandbox-chip")).toHaveCount(0);

  // A turn running while the toggle flips keeps going (the change applies from the next turn).
  const slowTurn = await sendRpc(e.page, thread.id, "slow");
  await clickSandboxToggle(panel);
  await e.page.getByTestId("sandbox-confirm").getByRole("button", { name: "Turn off sandbox" }).click();
  await expect(panel.getByTestId("sandbox-chip")).toContainText("Unsandboxed", { timeout: UI_MS });
  expect((await waitTurnEnd(e.dataDir, thread.id, slowTurn)).type).toBe("turn-completed");
  await shot(e.page, t, "red-chip");
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox).toEqual({ enabled: false });

  e = await relaunch(e);
  await openThread(e.page, "Toggle chat");
  await expect(panelOf(e.page, thread.id).getByTestId("sandbox-chip")).toContainText("Unsandboxed", { timeout: UI_MS });
  expect(threadRow(e.dataDir, thread.id).sandbox).toBe("off");
  await shot(e.page, t, "after-relaunch");
  await clickSandboxToggle(panelOf(e.page, thread.id));
  await expect(panelOf(e.page, thread.id).getByTestId("sandbox-chip")).toHaveCount(0, { timeout: UI_MS });
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled).toBe(true);
  await shot(e.page, t, "back-on");
  evidence(t, { cancelChangedNothing: true, offOptions: { enabled: false }, runningTurnCompleted: true, survivedRelaunch: true, backOnEnabled: true });
});

test("sandbox-extra-paths-validation", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-extra-paths-validation";
  const { h, page, launched, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const settings = await openSettings(page);
  const insideClaude = join(h.home, ".claude", "x");
  mkdirSync(insideClaude, { recursive: true });
  const reasons: Record<string, string> = {};
  for (const [label, path] of [["root", "/"], ["home", h.home], ["claude-dir", insideClaude], ["account-dir", b.configDir!]] as const) {
    await stubFolderDialog(launched.app, path);
    await settings.getByTestId("sandbox-path-add").click();
    const error = settings.getByTestId("sandbox-path-error");
    await expect(error).toBeVisible({ timeout: UI_MS });
    reasons[label] = (await error.textContent()) ?? "";
    await shot(page, t, `refused-${label}`);
  }
  expect((await appSettings(page)).sandbox.extraWritePaths).toEqual([]);
  const relative = await rpcDetailed(page, "UpdateSettings", { sandbox: { extraWritePaths: ["relative/path"] } });
  expect(relative.ok).toBe(false);
  expect(relative.ok ? null : relative.error?.reason).toBe("relative");
  reasons.relative = "relative";
  const valid = join(h.root, "extra-write");
  mkdirSync(valid, { recursive: true });
  await stubFolderDialog(launched.app, valid);
  await settings.getByTestId("sandbox-path-add").click();
  await expect(settings.getByTestId("sandbox-path-list")).toContainText("extra-write", { timeout: UI_MS });
  await shot(page, t, "valid-added");
  const thread = await createThread(page, projectId, "Extra path chat");
  const o = await echoTurn(page, dataDir, thread.id);
  expect(containsEither(o.sandbox.filesystem?.allowWrite ?? [], valid, real(valid))).toBe(true);
  evidence(t, { refusedWithServerReason: Object.keys(reasons), reasonsShown: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, v.length > 0])), validInNextTurn: true });
});

test("sandbox-unavailable-visible", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-unavailable-visible";
  const { page, dataDir, projectId } = await setup();
  const thread = await createThread(page, projectId, "Sandbox failure");
  await openThread(page, "Sandbox failure");
  await page.getByTestId("composer-input").fill("sandbox-unavailable");
  await page.getByTestId("composer-send").click();
  const end = await waitTurnEnd(dataDir, thread.id);
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("sandbox-unavailable");
  const turn = storedEvents(dataDir, thread.id).filter((e) => e.turnId === end.turnId);
  expect(turn.filter((e) => e.type === "tool-call")).toHaveLength(0);
  const error = page.getByTestId("turn-error").last();
  await expect(error).toContainText(SANDBOX_UNAVAILABLE_TEXT, { timeout: UI_MS });
  await expect(error.getByRole("button", { name: /sandbox|unsandboxed/i })).toBeVisible();
  await shot(page, t, "failed");
  evidence(t, { reason: end.body.reason, toolCalls: 0, toggleButtonShown: true });
});

test("sandbox-invalid-entry-at-turn-time", async () => {
  // R9-3: an allow-write entry that fails validation at turn time ends the turn as
  // sandbox-unavailable; it is never dropped or passed, and the adapter is never called.
  test.setTimeout(TEST_MS);
  const t = "sandbox-invalid-entry-at-turn-time";
  let e = await setup();
  const thread = await createThread(e.page, e.projectId, "Bad entry chat");
  await e.launched.app.close();
  apps = apps.filter((a) => a !== e.launched);
  writeDb(e.dataDir, [
    { name: "plant", sql: "INSERT INTO settings (key, value) VALUES ('sandbox', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [JSON.stringify({ extraWritePaths: ["relative/planted"] })] },
  ]);
  const launched = await launch(e.h);
  e = { ...e, launched, page: launched.page };
  const callsBefore = (await p9Diag(e.page)).agentCallsByAccount;
  const turnId = await sendRpc(e.page, thread.id, "echo-options");
  const end = await waitTurnEnd(e.dataDir, thread.id, turnId);
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("sandbox-unavailable");
  const text = storedEvents(e.dataDir, thread.id).filter((x) => x.turnId === turnId && x.type === "text-delta").map((x) => String(x.body.text)).join("");
  expect(text).not.toContain("OPTIONS ");
  expect((await p9Diag(e.page)).agentCallsByAccount).toEqual(callsBefore);
  await openThread(e.page, "Bad entry chat");
  await shot(e.page, t, "failed");
  evidence(t, { reason: end.body.reason, optionsEchoed: false, agentCalled: false });
});

// ================================================================ Notifications

test("notify-approval-background", async () => {
  test.setTimeout(TEST_MS);
  const t = "notify-approval-background";
  const { page, launched, projectId, dataDir, project } = await setup();
  const thread = await createThread(page, projectId, "Approval chat", { permissionMode: "ask" });
  const from = await logLength(launched);
  await sendRpc(page, thread.id, "ask-bash");
  const n = await waitForNotification(launched.app, (x) => x.title === COPY.approval, { from });
  expect(n.body).toBe(`Approval chat · ${project}`);
  expect((await quietThen(page, launched, from)).filter((x) => x.title === COPY.approval)).toHaveLength(1);
  await openThread(page, "Approval chat");
  await shot(page, t, "approval");
  await page.getByTestId("approval-approve").click();
  await expect.poll(async () => (await notifyLog(launched.app)).find((x) => x.id === n.id)?.closedAt !== undefined, { timeout: UI_MS }).toBe(true);
  await waitTurnEnd(dataDir, thread.id);
  await shot(page, t, "approved");
  evidence(t, { notifications: 1, title: n.title, bodyIsTitleAndProject: true, closedAfterApproval: true });
});

test("notify-turn-end-visibility", async () => {
  test.setTimeout(TEST_MS);
  const t = "notify-turn-end-visibility";
  const { page, launched, projectId, dataDir } = await setup();
  const t1 = await createThread(page, projectId, "Visible chat");
  await createThread(page, projectId, "Covering chat");
  const results: Record<string, number> = {};
  const turnOn = async (label: string, fixture = "done", window: { focused: boolean; visible: boolean }, expected: number) => {
    await setWindowState(launched.app, window);
    await sleep(PRESENCE_SETTLE_MS);
    const from = await logLength(launched);
    const turnId = await sendRpc(page, t1.id, fixture);
    if (fixture === "hang") {
      await sleep(300);
      await rawRpc(page, "InterruptTurn", { threadId: t1.id });
    }
    await waitTurnEnd(dataDir, t1.id, turnId);
    const got = (await quietThen(page, launched, from)).filter((x) => x.body.startsWith("Visible chat"));
    results[label] = got.length;
    expect(got.length, label).toBe(expected);
    await shot(page, t, label);
    // Past the thread's cooldown before the next case.
    await sleep(NOTIFY_THREAD_COOLDOWN_MS + 200);
  };
  await openThread(page, "Visible chat");
  await turnOn("focused-visible", "done", { focused: true, visible: true }, 0);
  await openThread(page, "Covering chat");
  await turnOn("focused-hidden-tab", "done", { focused: true, visible: true }, 1);
  await setNotify(page, { when: "background" });
  await turnOn("background-only-hidden-tab", "done", { focused: true, visible: true }, 0);
  await setNotify(page, { when: "background-or-hidden" });
  await turnOn("unfocused", "done", { focused: false, visible: false }, 1);
  await turnOn("interrupted", "hang", { focused: false, visible: false }, 0);
  evidence(t, { notificationsPerCase: results });
});

test("notify-click-focuses-thread", async () => {
  test.setTimeout(TEST_MS);
  const t = "notify-click-focuses-thread";
  const { page, launched, projectId, dataDir } = await setup();
  const t1 = await createThread(page, projectId, "Open chat");
  const t2 = await createThread(page, projectId, "Closed chat");
  await openThread(page, "Open chat");
  let from = await logLength(launched);
  await waitTurnEnd(dataDir, t2.id, await sendRpc(page, t2.id, "done"));
  const n2 = await waitForNotification(launched.app, (x) => x.body.startsWith("Closed chat"), { from });
  await clickNotification(launched.app, n2.id);
  await expect(tabOf(page, t2.id)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  await shot(page, t, "chat-focused");

  from = await logLength(launched);
  const c = await rpcCard(page, projectId, "done card");
  await rpcMove(page, c.id, "in_progress", 0);
  const d = await waitCard(page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const nc = await waitForNotification(launched.app, (x) => x.title === COPY.movedToReview, { from });
  expect(nc.body.startsWith("done card")).toBe(true);
  await clickNotification(launched.app, nc.id);
  await expect(panelOf(page, d.card.threadId!)).toBeVisible({ timeout: UI_MS });
  await expect(boardPanel(page).first()).toBeVisible();
  await shot(page, t, "card-chat-beside-board");

  await sleep(NOTIFY_THREAD_COOLDOWN_MS + 200);
  from = await logLength(launched);
  await waitTurnEnd(dataDir, t1.id, await sendRpc(page, t1.id, "done"));
  const stale = await waitForNotification(launched.app, (x) => x.body.startsWith("Open chat"), { from });
  const pid = await appServerPid(page);
  process.kill(pid, "SIGKILL");
  await expect.poll(async () => appServerPid(page).catch(() => pid), { timeout: 30_000 }).not.toBe(pid);
  await connected(page, 30_000);
  const activeBefore = await page.locator('[data-testid="dock-tab"][data-active="true"]').getAttribute("data-thread-id");
  await clickNotification(launched.app, stale.id);
  await sleep(QUIET_MS);
  await expect(page.getByTestId("app-error")).toHaveCount(0);
  await connected(page);
  expect(await page.locator('[data-testid="dock-tab"][data-active="true"]').getAttribute("data-thread-id")).toBe(activeBefore);
  await shot(page, t, "after-respawn-click");
  evidence(t, { chatClickActivated: true, cardClickOpenedChatBesideBoard: true, staleClickIgnored: true });
});

test("notify-settings-per-kind", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "notify-settings-per-kind";
  const { page, launched, projectId, dataDir } = await setup();
  const settings = await openSettings(page);
  let round = 0;
  /** One approval, one completed and one failed turn on fresh threads; the titles recorded after. */
  const fire = async (): Promise<string[]> => {
    round += 1;
    const from = await logLength(launched);
    const ask = await createThread(page, projectId, `r${round} ask`, { permissionMode: "ask" });
    const done = await createThread(page, projectId, `r${round} done`);
    const fail = await createThread(page, projectId, `r${round} fail`);
    await sendRpc(page, ask.id, "ask-bash");
    await waitTurnEnd(dataDir, done.id, await sendRpc(page, done.id, "done"));
    await waitTurnEnd(dataDir, fail.id, await sendRpc(page, fail.id, "fail"));
    await expect.poll(() => storedEvents(dataDir, ask.id).some((e) => e.type === "approval-request"), { timeout: UI_MS }).toBe(true);
    const got = (await quietThen(page, launched, from)).map((x) => x.title);
    await rawRpc(page, "InterruptTurn", { threadId: ask.id });
    // Let the 4-per-10-s window drain so no round counts toward the next.
    await sleep(NOTIFY_WINDOW_MS + 500);
    return got;
  };
  const toggle = async (key: string) => settings.getByTestId(`notify-toggle-${key}`).click();
  const rounds: Record<string, string[]> = {};
  for (const [key, title] of [["approval", COPY.approval], ["turnCompleted", COPY.completed], ["turnFailed", COPY.failed]] as const) {
    await toggle(key);
    await expect.poll(async () => (await appSettings(page)).notify[key], { timeout: UI_MS }).toBe(false);
    const got = await fire();
    rounds[`${key}-off`] = got;
    expect(got).not.toContain(title);
    expect(got).toHaveLength(2);
    await shot(page, t, `${key}-off`);
    await toggle(key);
    await expect.poll(async () => (await appSettings(page)).notify[key], { timeout: UI_MS }).toBe(true);
  }
  await toggle("enabled");
  await expect.poll(async () => (await appSettings(page)).notify.enabled, { timeout: UI_MS }).toBe(false);
  rounds["master-off"] = await fire();
  expect(rounds["master-off"]).toEqual([]);
  await shot(page, t, "master-off");
  await toggle("enabled");
  await toggle("sound");
  await expect.poll(async () => (await appSettings(page)).notify.sound, { timeout: UI_MS }).toBe(false);
  const from = await logLength(launched);
  const quiet = await createThread(page, projectId, "silent done");
  await waitTurnEnd(dataDir, quiet.id, await sendRpc(page, quiet.id, "done"));
  const silent = await waitForNotification(launched.app, (x) => x.body.startsWith("silent done"), { from });
  expect(silent.silent).toBe(true);
  const fromTest = await logLength(launched);
  await settings.getByTestId("notify-test").click();
  const testN = await waitForNotification(launched.app, (x) => x.title === COPY.testTitle, { from: fromTest });
  expect(testN.body).toBe(COPY.testBody);
  await shot(page, t, "test-notification");
  evidence(t, { roundTitles: rounds, soundOffSilent: true, testNotification: { title: testN.title, body: testN.body } });
});

test("notify-privacy", async () => {
  test.setTimeout(TEST_MS);
  const t = "notify-privacy";
  const { page, launched, projectId, dataDir } = await setup();
  const canary = uniqueCanary("prompt");
  const fixtureCanaries = ["AFTERMATH-CANARY-tool-input-6b1f2c9e-phase9-privacy", "AFTERMATH-CANARY-tool-output-0d7a4e31-phase9-privacy"];
  const all = [canary, ...fixtureCanaries];
  const thread = await createThread(page, projectId, "Privacy chat");
  const from = await logLength(launched);
  await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, `privacy ${canary}`));
  const fail = await createThread(page, projectId, "Privacy fail");
  await waitTurnEnd(dataDir, fail.id, await sendRpc(page, fail.id, `fail ${canary}`));
  await waitForNotification(launched.app, (x) => x.body.startsWith("Privacy chat"), { from });
  const got = await quietThen(page, launched, from);
  for (const n of got) for (const c of all) expect(`${n.title}\n${n.body}`).not.toContain(c);
  await openThread(page, "Privacy chat");
  await shot(page, t, "turn");
  for (const c of all) expect(launched.output()).not.toContain(c);
  evidence(t, { notificationsChecked: got.length, canaries: all.length, inNotifications: 0, inLogs: 0 });
  // The evidence files of this phase written so far, this one included.
  for (const f of readdirSync(artifactDir).filter((x) => x.endsWith(".json"))) {
    const body = readFileSync(join(artifactDir, f), "utf8");
    for (const c of all) expect(body, `${f} holds a canary`).not.toContain(c);
  }
});

/**
 * The plan's notifier rules (R3, Task 6) applied to the stored terminal events and approvals in
 * time order: per-thread cooldown for completed/failed, then the 4-per-10-s window; what the window
 * refuses is pending until the summary.
 */
function modelNotifier(events: { threadId: string; at: number; approval: boolean }[]): { shown: number; updates: number; approvals: number } {
  const lastByThread = new Map<string, number>();
  const shownAt: number[] = [];
  let updates = 0;
  let approvals = 0;
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const last = lastByThread.get(e.threadId);
    if (!e.approval && last !== undefined && e.at - last < NOTIFY_THREAD_COOLDOWN_MS) continue;
    lastByThread.set(e.threadId, e.at);
    if (shownAt.filter((s) => e.at - s < NOTIFY_WINDOW_MS).length >= NOTIFY_MAX_PER_WINDOW) {
      if (e.approval) approvals += 1;
      else updates += 1;
      continue;
    }
    shownAt.push(e.at);
  }
  return { shown: shownAt.length, updates, approvals };
}

const terminalAts = (dataDir: string, threadIds: string[]) =>
  threadIds.flatMap((id) =>
    storedEvents(dataDir, id)
      .filter((e) => e.type === "turn-completed" || e.type === "approval-request")
      .map((e) => ({ threadId: id, at: Date.parse(e.at), approval: e.type === "approval-request" })),
  );

const isSummary = (n: NotifyEntry): boolean => SUMMARY_TEXT.test(n.body) || SUMMARY_TEXT.test(n.title);
const summaryCounts = (n: NotifyEntry): { updates: number; approvals: number } => {
  const m = SUMMARY_TEXT.exec(SUMMARY_TEXT.test(n.body) ? n.body : n.title)!;
  return { updates: Number(m[1]), approvals: m[2] === undefined ? 0 : Number(m[2]) };
};

test("notify-burst-4-chats", async () => {
  test.setTimeout(LONG_TEST_MS * 2);
  const t = "notify-burst-4-chats";
  const { page, launched, projectId, dataDir } = await setup();
  const threads = await Promise.all(Array.from({ length: BURST_THREADS }, (_, i) => createThread(page, projectId, `burst ${i}`)));
  const from = await logLength(launched);
  const started = Date.now();
  await Promise.all(
    threads.map(async (th) => {
      for (let i = 0; i < BURST_TURNS; i++) await waitTurnEnd(dataDir, th.id, await sendRpc(page, th.id, "done"));
    }),
  );
  const burstMs = Date.now() - started;
  await sleep(SUMMARY_WAIT_MS);
  const got = await notificationsSince(launched.app, from);
  const summaries = got.filter(isSummary);
  const model = modelNotifier(terminalAts(dataDir, threads.map((x) => x.id)));
  const summary = summaries.length === 0 ? { updates: 0, approvals: 0 } : summaryCounts(summaries.at(-1)!);
  const countDiff = Math.abs(summary.updates - model.updates) + Math.abs(summary.approvals - model.approvals);
  recordP9Perf(t, "NOTIFY_BURST_SHOWN_MAX", got.length, NOTIFY_BURST_SHOWN_MAX, { hard: true, measured: { burstMs, burstWithinMs: BURST_WITHIN_MS, turns: BURST_THREADS * BURST_TURNS } });
  recordP9Perf(t, "NOTIFY_SUMMARY_COUNT_EXACT", countDiff, NOTIFY_SUMMARY_COUNT_EXACT, { hard: true, measured: { model, summary } });
  expect(burstMs, "the burst finished within 2 s").toBeLessThanOrEqual(BURST_WITHIN_MS);
  await shot(page, t, "burst");

  const diag = await p9Diag(page);
  const overCap = diag.notify.timers + Math.max(0, diag.notify.targets - NOTIFY_TARGETS_MAX);
  recordP9Perf(t, "NOTIFY_TIMERS_AFTER_IDLE", overCap, NOTIFY_TIMERS_AFTER_IDLE, { hard: true, measured: { timers: diag.notify.timers, targets: diag.notify.targets } });

  // Variant: one approval among the suppressed.
  const fromVariant = await logLength(launched);
  const fillers = await Promise.all(Array.from({ length: NOTIFY_MAX_PER_WINDOW + 2 }, (_, i) => createThread(page, projectId, `fill ${i}`)));
  const asker = await createThread(page, projectId, "burst ask", { permissionMode: "ask" });
  for (const f of fillers) await waitTurnEnd(dataDir, f.id, await sendRpc(page, f.id, "done"));
  await sendRpc(page, asker.id, "ask-bash");
  await expect.poll(() => storedEvents(dataDir, asker.id).some((e) => e.type === "approval-request"), { timeout: UI_MS }).toBe(true);
  await sleep(SUMMARY_WAIT_MS);
  const variant = await notificationsSince(launched.app, fromVariant);
  const vSummary = variant.filter(isSummary).at(-1);
  expect(vSummary, "a summary was shown").toBeDefined();
  expect(`${vSummary!.title} ${vSummary!.body}`).toMatch(/· 1 needs? approval/);
  const vModel = modelNotifier(terminalAts(dataDir, [...fillers.map((f) => f.id), asker.id]));
  expect(summaryCounts(vSummary!)).toEqual({ updates: vModel.updates, approvals: vModel.approvals });
  await rawRpc(page, "InterruptTurn", { threadId: asker.id });
  await shot(page, t, "variant-summary");

  // MAIN_NOTIFICATIONS_LIVE: 50 shown, all closed, the main keeps no live reference.
  const deadline = Date.now() + MAIN_SHOWN_MAX_MS;
  while ((await logLength(launched)) - from < MAIN_NOTIFICATIONS_SHOWN && Date.now() < deadline) {
    await rawRpc(page, "SendTestNotification", {});
    await sleep(250);
    for (const n of await notifyLog(launched.app)) if (n.closedAt === undefined) await clickNotification(launched.app, n.id);
  }
  for (const n of await notifyLog(launched.app)) if (n.closedAt === undefined) await clickNotification(launched.app, n.id);
  const shownTotal = (await logLength(launched)) - from;
  await expect.poll(async () => liveNotifications(launched.app), { timeout: UI_MS }).toBe(0);
  recordP9Perf(t, "MAIN_NOTIFICATIONS_LIVE", await liveNotifications(launched.app), MAIN_NOTIFICATIONS_LIVE, { hard: true, measured: { shownTotal } });
  expect(shownTotal).toBeGreaterThanOrEqual(MAIN_NOTIFICATIONS_SHOWN);
  await shot(page, t, "closed-all");
  evidence(t, { burstMs, shown: got.length, summaries: summaries.length, model, summary, overCap, variant: { shown: variant.length, model: vModel, summary: summaryCounts(vSummary!) }, mainShownTotal: shownTotal });
});

test("notify-latency", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "notify-latency";
  const { page, launched, projectId, dataDir } = await setup();
  const threads = await Promise.all(Array.from({ length: LATENCY_THREADS }, (_, i) => createThread(page, projectId, `latency ${i}`)));
  const latencies: number[] = [];
  for (let i = 0; i < NOTIFY_LATENCY_TURNS; i++) {
    const th = threads[i % LATENCY_THREADS]!;
    const paced = Date.now() + LATENCY_PACE_MS;
    const from = await logLength(launched);
    const end = await waitTurnEnd(dataDir, th.id, await sendRpc(page, th.id, "done"));
    const n = await waitForNotification(launched.app, (x) => x.body.startsWith(`latency ${i % LATENCY_THREADS} `), { from });
    latencies.push(n.at - Date.parse(end.at));
    await sleep(Math.max(0, paced - Date.now()));
  }
  recordP9Perf(t, "NOTIFY_LATENCY_P95_MS", percentile(latencies, 95), NOTIFY_LATENCY_P95_MS, { measured: { turns: latencies.length, medianMs: median(latencies), maxMs: Math.max(...latencies) } });
  await shot(page, t, "done");
  evidence(t, { turns: latencies.length, p95Ms: percentile(latencies, 95) });
});

test("presence-idle", async () => {
  test.setTimeout(TEST_MS);
  const t = "presence-idle";
  const { page, projectId } = await setup();
  await createThread(page, projectId, "Idle one");
  await createThread(page, projectId, "Idle two");
  await openThread(page, "Idle one");
  await openThread(page, "Idle two");
  await sleep(PRESENCE_SETTLE_MS * 2);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  let presence = 0;
  let shell = 0;
  cdp.on("Network.webSocketFrameSent", (e: { response: { payloadData: string } }) => {
    if (e.response.payloadData.includes('"ReportPresence"')) presence += 1;
  });
  cdp.on("Network.webSocketFrameReceived", (e: { response: { payloadData: string } }) => {
    if (e.response.payloadData.includes('"focus-thread"')) shell += 1;
  });
  await sleep(IDLE_WINDOW_MS);
  await cdp.detach().catch(() => undefined);
  recordP9Perf(t, "PRESENCE_IDLE_FRAMES", presence, PRESENCE_IDLE_FRAMES, { hard: true });
  recordP9Perf(t, "SHELL_EVENTS_IDLE_FRAMES", shell, SHELL_EVENTS_IDLE_FRAMES, { hard: true });
  await shot(page, t, "idle");
  evidence(t, { windowMs: IDLE_WINDOW_MS, reportPresenceFrames: presence, shellEventFrames: shell });
});

// ================================================================ Board and usage

test("card-account-field", async () => {
  test.setTimeout(TEST_MS);
  const t = "card-account-field";
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const callsBefore = (await p9Diag(page)).agentCallsByAccount;
  const c1 = await rpcCard(page, projectId, "echo-options on B", { accountId: b.id });
  await rpcMove(page, c1.id, "in_progress", 0);
  const d1 = await waitCard(page, c1.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  expect(echoedOptions(dataDir, d1.card.threadId!).configDir).toBe(b.configDir);
  expect(threadRow(dataDir, d1.card.threadId!).accountId).toBe(b.id);
  await page.getByTestId("board-card").filter({ hasText: "echo-options on B" }).click();
  await expect(page.getByTestId("card-account")).toBeDisabled({ timeout: UI_MS });
  await shot(page, t, "locked");
  await page.keyboard.press("Escape");

  const c2 = await rpcCard(page, projectId, "auth-failed on B", { accountId: b.id });
  await rpcMove(page, c2.id, "in_progress", 0);
  const d2 = await waitCard(page, c2.id, (x) => x.lastError === ACCOUNT_LOGIN_LAST_ERROR);
  expect(d2.card.column).toBe("in_progress");
  expect(d2.runs).toHaveLength(1);
  await expect(page.getByTestId("board-card").filter({ hasText: "auth-failed on B" })).toContainText(ACCOUNT_LOGIN_LAST_ERROR, { timeout: UI_MS });
  await sleep(QUIET_MS);
  expect((await cardDetail(page, c2.id)).runs).toHaveLength(1);
  const calls = (await p9Diag(page)).agentCallsByAccount;
  expect((calls[b.id] ?? 0) - (callsBefore[b.id] ?? 0)).toBe(2);
  expect((calls[DEFAULT_ACCOUNT_ID] ?? 0) - (callsBefore[DEFAULT_ACCOUNT_ID] ?? 0)).toBe(0);
  await shot(page, t, "needs-login-badge");
  evidence(t, { ranOnB: true, cardAccountDisabled: true, failedCardColumn: d2.card.column, failedRuns: 1, agentCallsOnB: 2, agentCallsOnDefault: 0 });
});

test("usage-per-account", async () => {
  test.setTimeout(TEST_MS);
  const t = "usage-per-account";
  const { page, dataDir, projectId } = await setup();
  const a = await createAccount(page, "A", { shareSetup: false });
  const b = await createAccount(page, "B", { shareSetup: false });
  const ta = await createThread(page, projectId, "Usage A", { accountId: a.id });
  const tb = await createThread(page, projectId, "Usage B", { accountId: b.id });
  await waitTurnEnd(dataDir, ta.id, await sendRpc(page, ta.id, "usage-a"));
  await waitTurnEnd(dataDir, tb.id, await sendRpc(page, tb.id, "usage-b"));
  const { tz, endDay } = await page.evaluate(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { tz: zone, endDay: new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now()) };
  });
  type Totals = { turns: number; inputTokens: number; outputTokens: number; costUsd: number | null };
  type Summary = { tiles: { today: Totals }; byAccount: { accountId: string; totals: Totals }[]; rateLimits: { accountId: string; window: string; usedPct: number | null }[] };
  const all = await rpcValue<Summary>(page, "GetUsageSummary", { timeZone: tz, endDay, range: "today" });
  const byId = Object.fromEntries(all.byAccount.map((r) => [r.accountId, r.totals]));
  expect(byId[a.id]).toMatchObject({ turns: 1, inputTokens: 3300, outputTokens: 400, costUsd: 0.0125 });
  expect(byId[b.id]).toMatchObject({ turns: 1, inputTokens: 7500, outputTokens: 900, costUsd: 0.0375 });
  const onlyB = await rpcValue<Summary>(page, "GetUsageSummary", { timeZone: tz, endDay, range: "today", accountId: b.id });
  expect(onlyB.tiles.today).toMatchObject({ turns: 1, inputTokens: 7500, outputTokens: 900 });
  const limits = Object.fromEntries(all.rateLimits.filter((r) => r.window === "five_hour").map((r) => [r.accountId, r.usedPct]));
  expect(limits).toEqual({ [a.id]: 21, [b.id]: 87 });

  await page.getByTestId("open-usage").click();
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  const breakdown = page.getByTestId("usage-by-account");
  await expect(breakdown).toContainText("A");
  await expect(breakdown).toContainText("B");
  await expect(page.getByTestId(`rate-limits-account-${b.id}`)).toContainText("87");
  await expect(page.getByTestId(`rate-limits-account-${a.id}`)).toContainText("21");
  await shot(page, t, "all-accounts");
  await page.getByTestId("usage-account-filter").click();
  await page.getByRole("option", { name: "B" }).click();
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "filtered-b");
  evidence(t, { byAccount: { A: byId[a.id], B: byId[b.id] }, filteredToB: onlyB.tiles.today, rateLimitsFiveHour: { A: 21, B: 87 } });
});

test("usage-migration-backfill", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "usage-migration-backfill";
  const h = home();
  const first = await launch(h);
  const { tz, endDay } = await first.page.evaluate(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { tz: zone, endDay: new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now()) };
  });
  await first.app.close();
  apps = apps.filter((a) => a !== first);
  seedUsageHistory(h.dataDir, tz, endDay, USAGE_HISTORY);
  writeDb(h.dataDir, [
    { name: "rate", sql: `INSERT INTO rate_limits (agent, "window", status, used_pct, resets_at, observed_at) VALUES ('claude', 'five_hour', 'allowed', 33, NULL, ?)`, params: [new Date().toISOString()] },
  ]);
  type Summary = { tiles: unknown; byProject: unknown; byModel: unknown; rateLimits: { window: string; usedPct: number | null }[]; computing?: boolean };
  const summaryOf = async (page: Page): Promise<Summary> => {
    let s: Summary | undefined;
    await expect
      .poll(async () => {
        s = await rpcValue<Summary>(page, "GetUsageSummary", { timeZone: tz, endDay, range: "30d" });
        return s.computing !== true;
      }, { timeout: MIGRATION_SETTLE_MS, intervals: [250] })
      .toBe(true);
    return s!;
  };
  const before = await launch(h);
  const pre = await summaryOf(before.page);
  await before.app.close();
  apps = apps.filter((a) => a !== before);
  const undo = downgradeTo0008(h.dataDir);
  expect(undo.rateLimitsRebuilt).toBe(true);

  const after = await launch(h);
  const post = await summaryOf(after.page);
  const migrationMs = (await p9Diag(after.page)).migrationMs;
  expect(post.tiles).toEqual(pre.tiles);
  expect(post.byProject).toEqual(pre.byProject);
  expect(post.byModel).toEqual(pre.byModel);
  expect(post.rateLimits.find((r) => r.window === "five_hour")?.usedPct).toBe(33);
  const notDefault = dbAll<{ n: number }>(h.dataDir, "SELECT (SELECT COUNT(*) FROM usage_turns WHERE account_id <> 'claude-default') + (SELECT COUNT(*) FROM usage_models WHERE account_id <> 'claude-default') AS n");
  expect(notDefault[0]!.n).toBe(0);
  recordP9Perf(t, "ACCOUNT_MIGRATION_10K_MAX_MS", migrationMs, ACCOUNT_MIGRATION_10K_MAX_MS, { measured: { turns: USAGE_HISTORY.turns } });
  await after.page.getByTestId("open-usage").click();
  await expect(after.page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(after.page, t, "migrated");
  evidence(t, { turns: USAGE_HISTORY.turns, totalsEqual: true, rowsNotOnDefault: 0, rateLimitSurvived: true, migrationMs });
});

test("perf-usage-10k-accounts", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "perf-usage-10k-accounts";
  const h = home();
  const first = await launch(h);
  const a = await createAccount(first.page, "A", { shareSetup: false });
  const b = await createAccount(first.page, "B", { shareSetup: false });
  const { tz, endDay } = await first.page.evaluate(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { tz: zone, endDay: new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now()) };
  });
  await first.app.close();
  apps = apps.filter((x) => x !== first);
  const totals = seedUsage10kAccounts(h.dataDir, tz, endDay, [DEFAULT_ACCOUNT_ID, a.id, b.id]);
  const { page } = await launch(h);
  const ranges = ["30d", ...Array.from({ length: USAGE_SERVER_QUERIES - 1 }, (_, i) => (i % 2 === 0 ? "today" : "7d"))];
  const run = async (accountId?: string): Promise<number[]> => {
    const out: number[] = [];
    for (const range of ranges) {
      const s = await rpcValue<{ queryMs: number }>(page, "GetUsageSummary", { timeZone: tz, endDay, range, ...(accountId === undefined ? {} : { accountId }) });
      out.push(s.queryMs);
    }
    return out;
  };
  const unfiltered = await run();
  const filtered = await run(a.id);
  recordP9Perf(t, "USAGE_SERVER_QUERY_MAX_MS.unfiltered", Math.max(...unfiltered), USAGE_SERVER_QUERY_MAX_MS, { hard: true });
  recordP9Perf(t, "USAGE_SERVER_QUERY_MAX_MS.filtered", Math.max(...filtered), USAGE_SERVER_QUERY_MAX_MS, { hard: true });
  await page.getByTestId("open-usage").click();
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "panel");
  evidence(t, { turns: USAGE_HISTORY.turns, accounts: totals.map((x) => ({ turns: x.turns })), unfilteredMaxMs: Math.max(...unfiltered), filteredMaxMs: Math.max(...filtered) });
});

test("settings-open-close-20", async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "settings-open-close-20";
  const { page } = await setup();
  const closeSettings = async () => {
    await page.keyboard.press("Meta+KeyW");
    await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  };
  await openSettings(page);
  await closeSettings();
  const baseCounters = await rendererCounters(page);
  const baseDiag = await p9RendererDiag(page);
  const opens: number[] = [];
  for (let i = 0; i < SETTINGS_OPEN_ROUNDS; i++) {
    const timed = page.evaluate(
      () =>
        new Promise<number>((resolveOpen) => {
          let pressedAt = 0;
          const onKey = (e: KeyboardEvent) => {
            if (e.metaKey && e.key === ",") pressedAt = performance.now();
          };
          window.addEventListener("keydown", onKey, { capture: true });
          const observer = new MutationObserver(() => {
            if (pressedAt > 0 && document.querySelector('[data-testid="settings-panel"][data-state="ready"]') !== null) {
              observer.disconnect();
              window.removeEventListener("keydown", onKey, { capture: true });
              resolveOpen(performance.now() - pressedAt);
            }
          });
          observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
        }),
    );
    await page.waitForTimeout(50);
    await page.keyboard.press("Meta+Comma");
    opens.push(await timed);
    if (i === 0) await shot(page, t, "open");
    await closeSettings();
  }
  recordP9Perf(t, "SETTINGS_OPEN_MAX_MS", median(opens), SETTINGS_OPEN_MAX_MS, { measured: { opens } });
  for (let i = 0; i < SETTINGS_CYCLES; i++) {
    await openSettings(page);
    await closeSettings();
  }
  const after = await rendererCounters(page);
  const afterDiag = await p9RendererDiag(page);
  recordP9Perf(t, "LEAK_LISTENERS_SLACK", after.jsEventListeners - baseCounters.jsEventListeners, LEAK_LISTENERS_SLACK, { hard: true });
  recordP9Perf(t, "LEAK_NODES_SLACK", after.nodes - baseCounters.nodes, LEAK_NODES_SLACK, { hard: true });
  recordP9Perf(t, "LEAK_HEAP_SLACK_BYTES", after.heapUsed - baseCounters.heapUsed, LEAK_HEAP_SLACK_BYTES, { hard: true });
  expect(afterDiag).toEqual(baseDiag);
  recordP9Perf(t, "SETTINGS_CYCLES", SETTINGS_CYCLES, SETTINGS_CYCLES, { informational: true });
  await shot(page, t, "after-cycles");
  evidence(t, { opens, cycles: SETTINGS_CYCLES, counters: { before: baseCounters, after }, rendererDiag: { before: baseDiag, after: afterDiag } });
});
