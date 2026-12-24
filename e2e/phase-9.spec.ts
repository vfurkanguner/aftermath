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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PERF_TAG } from "./helpers/report";
import { downgradeTo0008 } from "./helpers/accounts-migration";
import { boardPanel, cardDetail, git, makeBoardRepo, openBoardViaKey, rpcCard, rpcMove, type CardDetailView } from "./helpers/board";
import { panelOf, tabOf, openUsageFromStatusBar } from "./helpers/dock";
import { launchApp, type Launched } from "./helpers/launch";
import { makeLiveHome } from "./helpers/live-home";
import { clickNotification, liveNotifications, notificationsSince, notifyLog, setWindowState, waitForNotification, type NotifyEntry } from "./helpers/notify-sink";
import { rawRpc } from "./helpers/observe";
import { descendantsOf, envKeysOf, psAll } from "./helpers/packaged";
import { appServerPid, rendererAtRest } from "./helpers/perf";
import { repoName, stubFolderDialog } from "./helpers/project";
import { showSidebarTab } from "./helpers/sidebar-tab";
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
  dbRun,
  DIAGNOSTICS_ENV,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_NAME,
  DEFAULT_ACCOUNT_STORED_NAME,
  echoedOptions,
  echoTurn,
  FAKE_CLAUDE_AUTH,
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
  closeSettings,
  openSettings,
  OUTSIDE_ROOT,
  P9_FIXTURES_DIR,
  ROUTING_PROBE_ENV,
  SANDBOX_NETWORK,
  SANDBOX_PATH_MAX,
  symlinksBelow,
  p9,
  p9Diag,
  p9RendererDiag,
  percentile,
  PRESENCE_IDLE_FRAMES,
  recordP9Perf,
  rpcDetailed,
  makeOutsideDir,
  rpcValue,
  SANDBOX_UNAVAILABLE_TEXT,
  scratchRel,
  securityShim,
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
import { openEndedSteps } from "./helpers/steps";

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
const STATUS_TEXT = { ok: "Signed in", "needs-login": "Not signed in", unknown: "Unknown" } as const;

/** One item of an account row's menu. */
const accountMenu = async (page: Page, id: string, item: "check" | "login" | "logout" | "setup" | "remove" | "rename-item" | "key"): Promise<void> => {
  await page.getByTestId(`account-more-${id}`).click();
  await page.getByTestId(`account-${item}-${id}`).click();
};
/** The sign-in dialog's way to the agent's own login: Continue on its first method. */
const continueSignIn = (page: Page): Promise<void> => page.getByTestId("account-sign-in-dialog").getByTestId("account-add-start").click();

const BURST_THREADS = 4;
const BURST_TURNS = 5;
const BURST_WITHIN_MS = 2_000;
const LATENCY_THREADS = 4;
/** One notification per 2.6 s (paced from each notification) keeps every turn under the 4-per-10-s window and past each thread's cooldown. */
const LATENCY_PACE_MS = 2_600;
const SUMMARY_WAIT_MS = NOTIFY_WINDOW_MS + 3_000;
const MAIN_SHOWN_MAX_MS = 180_000;
const MIGRATION_SETTLE_MS = 60_000;
/** `fixtures/agent/phase-9/echo-slow.json`'s `echoDelayMs`: long enough for the toggle to land mid-turn. */
const ECHO_SLOW_DELAY_MS = 4_000;
const TERMINAL_TYPES = ["turn-completed", "turn-failed", "turn-interrupted"];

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
  await showSidebarTab(launched.page, "projects");
  await expect(launched.page.locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`)).toBeAttached({ timeout: UI_MS });
  await showSidebarTab(launched.page, "recents");
  return { h, launched, page: launched.page, dataDir: launched.dataDir, repo, projectId, project: repoName(repo) };
}

const shot = (page: Page, t: string, step: string): Promise<void> => screenshot(page, t, step);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const real = (p: string): string => realpathSync(p);
/** The dock's account-terminal tabs: counted by tab, since dockview unmounts a hidden panel. */
const accountTerminalTabs = (page: Page) => page.locator('[data-testid="dock-tab"][data-kind="account-terminal"]');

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

/**
 * A notification about the chat named `name`: a finished turn that wrote a reply has the chat's
 * name as its title (and quotes the reply); every other one starts its body with the name.
 */
const forChat = (n: { title: string; body: string }, name: string): boolean => n.title.startsWith(name) || n.body.startsWith(name);

test("accounts-default-seeded", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-default-seeded";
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
  const all = await accounts(page);
  // Beside Claude's default, the seeded default Codex (0074), Antigravity (0078) and Muse (0082)
  // accounts; this test is about Claude's.
  expect(all.map((a) => a.id).sort()).toEqual(["antigravity-default", DEFAULT_ACCOUNT_ID, "codex-default", "muse-default"]);
  const list = all.filter((a) => a.id === DEFAULT_ACCOUNT_ID);
  expect(list[0]!.name).toBe(DEFAULT_ACCOUNT_STORED_NAME);
  expect(list[0]!.isDefault).toBe(true);
  expect(list[0]!.configDir).toBeNull();
  const defaultSetting = dbAll<{ value: string }>(h.dataDir, "SELECT value FROM settings WHERE key = 'accounts.default.claude'");
  expect(defaultSetting.map((r) => r.value)).toEqual([DEFAULT_ACCOUNT_ID]);
  const threadId = seeded.threads.S1!;
  expect(threadRow(h.dataDir, threadId).accountId).toBe(DEFAULT_ACCOUNT_ID);
  // The downgrade undid every later migration (0082..0088 included) and the boot re-ran them all:
  // their tables, trigger and columns are back.
  const objects = dbAll<{ name: string }>(
    h.dataDir,
    "SELECT name FROM sqlite_master WHERE name IN ('background_jobs', 'skill_uses', 'messages_skill_use_ai') ORDER BY name",
  );
  expect(objects.map((r) => r.name)).toEqual(["background_jobs", "messages_skill_use_ai", "skill_uses"]);
  const laterColumns = dbAll<{ col: string }>(
    h.dataDir,
    `SELECT 'projects.' || name AS col FROM pragma_table_info('projects') WHERE name IN ('archived_at', 'icon')
     UNION ALL SELECT 'threads.' || name FROM pragma_table_info('threads') WHERE name IN ('archived_at', 'pinned_files')
     UNION ALL SELECT 'cards.' || name FROM pragma_table_info('cards') WHERE name = 'column_def_id'`,
  );
  expect(laterColumns.map((r) => r.col).sort()).toEqual([
    "cards.column_def_id",
    "projects.archived_at",
    "projects.icon",
    "threads.archived_at",
    "threads.pinned_files",
  ]);
  await shot(page, t, "booted");

  const settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId(`account-row-${DEFAULT_ACCOUNT_ID}`)).toContainText(DEFAULT_ACCOUNT_NAME);
  await shot(page, t, "settings-default");
  await closeSettings(page);
  await openThread(page, "Seeded before accounts");
  // UI v2: the header no longer repeats the account; the thread's composer picker names it.
  await expect(page.locator('[data-panel-kind="thread"]').getByTestId("account-picker").first()).toContainText(DEFAULT_ACCOUNT_NAME);
  await shot(page, t, "thread-chip");

  // Review M2: the owner's real ~/.claude is never touched, not even stat-ed. Instead every symlink
  // the app makes (a shared-setup account) must point into the scratch home's .claude.
  await createAccount(page, "Shared probe", { shareSetup: true });
  const links = symlinksBelow(h.dataDir);
  expect(links.length).toBeGreaterThan(0);
  for (const l of links) expect(real(l.path).startsWith(`${real(h.claudeDir)}/`), "a link resolves outside the scratch ~/.claude").toBe(true);
  evidence(t, {
    accounts: list.map((a) => ({ id: a.id, isDefault: a.isDefault, configDirNull: a.configDir === null })),
    defaultSetting: defaultSetting.map((r) => r.value),
    seededThreadAccount: threadRow(h.dataDir, threadId).accountId,
    downgradedTo0008: { droppedColumns: undo.droppedColumns.length, restoredTriggers: undo.restoredTriggers.length },
    appSymlinks: links.length,
    appSymlinksIntoScratchClaudeOnly: true,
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
  for (const l of symlinksBelow(dataDir)) expect(real(l.path).startsWith(`${real(h.claudeDir)}/`), "a link resolves outside the scratch ~/.claude").toBe(true);
  await shot(page, t, "created");

  const settings = await openSettings(page, "accounts");
  await accountMenu(page, b.id, "setup");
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
  const settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId(`account-link-${b.id}-settings.json`)).toContainText(LINK_STATE_TEXT.replaced!);
  await shot(page, t, "replaced");
  await settings.getByTestId(`account-relink-${b.id}-settings.json`).click();
  // Mended: nothing to say about it any more.
  await expect(settings.getByTestId(`account-link-${b.id}-settings.json`)).toHaveCount(0, { timeout: UI_MS });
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
  // The picker belongs to a draft's composer: open one.
  await page.getByTestId("new-chat").first().click();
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
  // The thread keeps its picker (the owner switches a chat's account from it), showing B.
  await expect(page.locator('[data-panel-kind="thread"]').getByTestId("account-picker")).toContainText("B", { timeout: UI_MS });
  const [row] = dbAll<{ id: string; accountId: string }>(dataDir, "SELECT id, account_id AS accountId FROM threads ORDER BY created_at DESC LIMIT 1");
  expect(row!.accountId).toBe(b.id);
  await waitTurnEnd(dataDir, row!.id);
  const echoed = echoedOptions(dataDir, row!.id);
  expect(echoed.configDir).toBe(b.configDir);
  await shot(page, t, "locked");

  await rpcValue(page, "SetDefaultAccount", { kind: "claude", accountId: b.id });
  expect(threadRow(dataDir, row!.id).accountId).toBe(b.id);
  await page.getByTestId("new-chat").first().click();
  await expect(page.locator('[data-panel-kind="draft"]').getByTestId("account-picker")).toContainText("B", { timeout: UI_MS });
  await shot(page, t, "new-default");
  evidence(t, { pickerListed: [DEFAULT_ACCOUNT_NAME, "B"], defaultedTo: DEFAULT_ACCOUNT_NAME, chosen: "B", echoedConfigDirIsB: true, pickerKeptOnThread: true, newDraftDefault: "B", existingThreadKept: true });
});

/*
 * Switching a chat's account from its composer (owner request 2026-12-03): the next turn runs on
 * the new account's config dir, and the session transcript is copied there so it resumes.
 */
test("accounts-switch-thread", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-switch-thread";
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const c = await createAccount(page, "C", { shareSetup: false });
  const thread = await createThread(page, projectId, "Switch probe", { accountId: b.id });
  expect((await echoTurn(page, dataDir, thread.id)).configDir).toBe(b.configDir);
  const [stored] = dbAll<{ sessionId: string | null }>(dataDir, "SELECT agent_session_id AS sessionId FROM threads WHERE id = ?", thread.id);
  // A transcript where the CLI keeps it: `<config dir>/projects/<encoded cwd>/<session id>.jsonl`.
  const sessionId = stored?.sessionId ?? null;
  if (sessionId !== null) {
    mkdirSync(join(b.configDir!, "projects", "-e2e-switch"), { recursive: true });
    writeFileSync(join(b.configDir!, "projects", "-e2e-switch", `${sessionId}.jsonl`), "{\"probe\":true}\n");
  }

  await openThread(page, "Switch probe");
  const panel = page.locator('[data-panel-kind="thread"]');
  const picker = panel.getByTestId("account-picker");
  await expect(picker).toContainText("B", { timeout: UI_MS });
  await picker.click();
  await shot(page, t, "picker-open");
  await page.getByRole("option").filter({ hasText: /^C$/ }).click();
  await expect(picker).toContainText("C", { timeout: UI_MS });
  await expect.poll(() => threadRow(dataDir, thread.id).accountId, { timeout: UI_MS }).toBe(c.id);
  const copied = sessionId === null ? null : existsSync(join(c.configDir!, "projects", "-e2e-switch", `${sessionId}.jsonl`));
  if (sessionId !== null) expect(copied).toBe(true);
  await shot(page, t, "switched");

  // The next turn, sent from the composer as the owner does, runs on C's config dir. The send
  // must not move the chat back: the composer's form submit once reset every Select in it to its
  // first value, and the picker turned that into a move to B (owner report 2026-12-05).
  await panel.getByTestId("composer-input").fill("echo-options");
  await panel.getByTestId("composer-send").click();
  await expect
    .poll(() => storedEvents(dataDir, thread.id).filter((e) => e.type === "turn-started").length, { timeout: UI_MS })
    .toBe(2);
  await waitTurnEnd(dataDir, thread.id);
  expect(echoedOptions(dataDir, thread.id).configDir).toBe(c.configDir);
  expect(threadRow(dataDir, thread.id).accountId).toBe(c.id);
  await expect(picker).toContainText("C", { timeout: UI_MS });
  // An unknown account is refused and nothing moves.
  const refused = await rawRpc(page, "SetThreadAccount", { threadId: thread.id, accountId: "acc-missing" });
  expect(refused.ok).toBe(false);
  expect(threadRow(dataDir, thread.id).accountId).toBe(c.id);
  evidence(t, { startedOn: "B", switchedTo: "C", storedAccountIsC: true, nextTurnConfigDirIsC: true, sessionId: sessionId !== null, transcriptCopied: copied, unknownRefused: true });
});

/*
 * A root chat's cards follow it to another account (owner request 2026-12-05): the cards it or
 * its card chats made take the new account; a card the owner made, or another chat's, keeps its.
 */
test("accounts-switch-follows-cards", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-switch-follows-cards";
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const c = await createAccount(page, "C", { shareSetup: false });
  const root = await createThread(page, projectId, "Root chat", { accountId: b.id });
  const other = await createThread(page, projectId, "Other chat", { accountId: b.id });
  const card = async (title: string, creator: string | null): Promise<string> => {
    const created = await rawRpc(page, "CreateCard", { projectId, column: "backlog", title, accountId: b.id });
    expect(created.ok).toBe(true);
    const id = (created.value as { id: string }).id;
    // The board tools are the agent's; the creator chat is set as they would set it.
    if (creator !== null) dbRun(dataDir, "UPDATE cards SET created_by_thread_id = ?, created_by_agent = 'claude' WHERE id = ?", creator, id);
    return id;
  };
  const byRoot = await card("By root", root.id);
  const byOther = await card("By other", other.id);
  const byOwner = await card("By owner", null);
  const moved = await rawRpc(page, "SetThreadAccount", { threadId: root.id, accountId: c.id });
  expect(moved.ok).toBe(true);
  const accountOf = (id: string) =>
    dbAll<{ accountId: string }>(dataDir, "SELECT account_id AS accountId FROM cards WHERE id = ?", id)[0]?.accountId;
  expect(threadRow(dataDir, root.id).accountId).toBe(c.id);
  expect(accountOf(byRoot)).toBe(c.id);
  expect(accountOf(byOther)).toBe(b.id);
  expect(accountOf(byOwner)).toBe(b.id);
  evidence(t, { rootMoved: true, rootCardFollowed: true, otherChatCardKept: true, ownerCardKept: true });
});

/*
 * Owner report 2026-12-06: a root chat's move moved its cards but not the cards' chats, so their
 * runs kept failing on the old account's limit, and the card chat's own picker did not stick.
 * Now every chat of the card follows at once, a chat still on another account moves to its card's
 * before its next turn (a board run, or the owner typing in it), and the card chat's picker moves
 * the card with all its chats. `Continue.json` echoes the options of a card's continue run.
 */
test("accounts-switch-moves-card-chats", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-switch-moves-card-chats";
  const RUN_MS = 30_000;
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const c = await createAccount(page, "C", { shareSetup: false });
  // A completed run parks its card in Review, with no review run of its own.
  expect((await rawRpc(page, "SetBoardSettings", { autoPipeline: false })).ok).toBe(true);
  const root = await createThread(page, projectId, "Root chat", { accountId: b.id });
  const created = await rawRpc(page, "CreateCard", { projectId, column: "backlog", title: "echo-options follow", accountId: b.id });
  expect(created.ok).toBe(true);
  const cardId = (created.value as { id: string }).id;
  dbRun(dataDir, "UPDATE cards SET created_by_thread_id = ?, created_by_agent = 'claude' WHERE id = ?", root.id, cardId);
  const card = () =>
    dbAll<{ accountId: string; threadId: string | null; column: string }>(
      dataDir,
      "SELECT account_id AS accountId, thread_id AS threadId, column_id AS \"column\" FROM cards WHERE id = ?",
      cardId,
    )[0]!;
  const liveRuns = () =>
    dbAll<{ n: number }>(dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ? AND state IN ('pending','queued','running')", cardId)[0]!.n;
  /** Moves the card into In progress and waits out its run (the undo window, then the turn). */
  const runCard = async (): Promise<string | undefined> => {
    const before = dbAll<{ n: number }>(dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n;
    expect((await rawRpc(page, "MoveCard", { cardId, toColumn: "in_progress", toIndex: 0 })).ok).toBe(true);
    await expect
      .poll(() => dbAll<{ n: number }>(dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n, { timeout: UI_MS })
      .toBe(before + 1);
    await expect.poll(liveRuns, { timeout: RUN_MS }).toBe(0);
    const [run] = dbAll<{ state: string; turnId: string | null }>(
      dataDir,
      "SELECT state, turn_id AS turnId FROM card_runs WHERE card_id = ? ORDER BY seq DESC LIMIT 1",
      cardId,
    );
    expect(run!.state).toBe("completed");
    return run!.turnId ?? undefined;
  };

  // The first run makes the card's chat on B.
  const firstTurn = await runCard();
  const cardThread = card().threadId!;
  expect(cardThread).not.toBeNull();
  expect(echoedOptions(dataDir, cardThread, firstTurn).configDir).toBe(b.configDir);
  expect(threadRow(dataDir, cardThread).accountId).toBe(b.id);
  // A review run's own chat on B, as a review run records it.
  const review = await createThread(page, projectId, "Review chat", { accountId: b.id });
  dbRun(
    dataDir,
    `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, requested_at, thread_id)
     SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, 'review', 'completed', 'echo-options follow', '', 0, ?, ? FROM card_runs WHERE card_id = ?`,
    "e2e-review-run",
    cardId,
    new Date().toISOString(),
    review.id,
    cardId,
  );

  // The root chat moves to C: the card and every chat of it follow at once.
  expect((await rawRpc(page, "SetThreadAccount", { threadId: root.id, accountId: c.id })).ok).toBe(true);
  expect(card().accountId).toBe(c.id);
  await expect.poll(() => threadRow(dataDir, cardThread).accountId, { timeout: UI_MS }).toBe(c.id);
  await expect.poll(() => threadRow(dataDir, review.id).accountId, { timeout: UI_MS }).toBe(c.id);
  await shot(page, t, "root-moved");

  // A chat left behind on the old account (as before this fix) moves before the card's next run,
  // which runs on C.
  dbRun(dataDir, "UPDATE threads SET account_id = ? WHERE id = ?", b.id, cardThread);
  const secondTurn = await runCard();
  expect(echoedOptions(dataDir, cardThread, secondTurn).configDir).toBe(c.configDir);
  expect(threadRow(dataDir, cardThread).accountId).toBe(c.id);

  // The owner typing in the card chat: the same, on the card's account.
  dbRun(dataDir, "UPDATE threads SET account_id = ? WHERE id = ?", b.id, cardThread);
  expect((await echoTurn(page, dataDir, cardThread)).configDir).toBe(c.configDir);
  expect(threadRow(dataDir, cardThread).accountId).toBe(c.id);
  await expect.poll(liveRuns, { timeout: RUN_MS }).toBe(0);

  // The card chat's own picker (here the review chat's): it sticks, and the card and its other
  // chats move with it.
  expect((await rawRpc(page, "SetThreadAccount", { threadId: review.id, accountId: b.id })).ok).toBe(true);
  expect(threadRow(dataDir, review.id).accountId).toBe(b.id);
  expect(card().accountId).toBe(b.id);
  await expect.poll(() => threadRow(dataDir, cardThread).accountId, { timeout: UI_MS }).toBe(b.id);
  // The root chat keeps its own account.
  expect(threadRow(dataDir, root.id).accountId).toBe(c.id);
  evidence(t, {
    firstRunOn: "B",
    rootMovedTo: "C",
    cardChatFollowed: true,
    reviewChatFollowed: true,
    nextRunOn: "C",
    ownerTurnOn: "C",
    cardChatPickerMovedCard: true,
  });
});

/* Settings shows who an account is logged in as, from `auth status --json` (stand-in: `.fake-identity`). */
test("accounts-identity", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-identity";
  const { page } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "0\n");
  writeFileSync(
    join(b.configDir!, ".fake-identity"),
    JSON.stringify({ loggedIn: true, email: "b@example.test", orgName: "Example Org", subscriptionType: "max", authMethod: "claude.ai" }),
  );
  const settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId("account-add")).toHaveText("Add account");
  await accountMenu(page, b.id, "check");
  await expect(settings.getByTestId(`account-status-${b.id}`)).toHaveText("b@example.test", { timeout: UI_MS });
  // The row stays short; its title has the rest.
  await expect(settings.getByTestId(`account-details-${b.id}`)).toHaveText("Claude · b@example.test");
  await expect(settings.getByTestId(`account-details-${b.id}`)).toHaveAttribute("title", "Claude · b@example.test · Example Org · Max plan");
  await expect(settings.getByTestId(`account-name-${b.id}`)).toHaveText("B");
  // A cached profile of another login never names this one; this login's own does.
  writeFileSync(join(b.configDir!, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "other@example.test", fullName: "Not Bea" } }));
  await accountMenu(page, b.id, "check");
  await expect(settings.getByTestId(`account-status-${b.id}`)).toHaveText("b@example.test", { timeout: UI_MS });
  await expect(settings.getByTestId(`account-details-${b.id}`)).not.toHaveAttribute("title", /Not Bea/);
  writeFileSync(join(b.configDir!, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "B@example.test", fullName: "Bea Example" } }));
  await accountMenu(page, b.id, "check");
  await expect(settings.getByTestId(`account-details-${b.id}`)).toHaveAttribute("title", /Bea Example/, { timeout: UI_MS });
  await shot(page, t, "identity");

  // The composer's picker says whose login the account is (the Settings modal steps aside first).
  await closeSettings(page);
  await page.getByTestId("new-chat").first().click();
  const picker = page.locator('[data-panel-kind="draft"]').getByTestId("account-picker");
  await picker.click();
  await expect(page.getByRole("option").filter({ hasText: /^B/ }).filter({ hasText: "b@example.test" })).toHaveCount(1);
  await shot(page, t, "picker-email");
  await page.keyboard.press("Escape");

  // Logged out: no identity is shown.
  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "1\n");
  const again = await openSettings(page, "accounts");
  await accountMenu(page, b.id, "check");
  await expect(again.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT["needs-login"], { timeout: UI_MS });
  await expect(again.getByTestId(`account-details-${b.id}`)).toHaveAttribute("title", "Claude · Not signed in");
  evidence(t, { email: "b@example.test", details: "Example Org · Max plan", method: "Subscription", pickerShowsEmail: true, hiddenWhenLoggedOut: true });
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
  const settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT["needs-login"]);
  await shot(page, t, "status");
  evidence(t, { reason: end.body.reason, failedOnB: end.body.accountId === b.id, notifications: all.length, loginNotifications: 1, otherThreadTurns: 0, agentCallsDelta: { B: 1, others: 0 }, terminalOpened: true });
});

/*
 * Task 10's `live-second-account-needs-login`, proven free with the stand-ins: the app on the
 * live spec's HOME shape (`makeLiveHome`, linked to this test's scratch home, never the owner's),
 * a second account on `<live root>/accounts/second`, which R9-1 accepts because the live root is
 * outside both temp roots, a default-account thread made by RPC that stays untouched, the
 * login-required card on the second, then RemoveAccount and cleanup of the whole live root.
 */
test("accounts-live-second-account-flow", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-live-second-account-flow";
  const h = home();
  const live = makeLiveHome(h.home, { extraAccountDir: true });
  let liveCleaned = false;
  cleanups.push(() => {
    if (!liveCleaned) live.cleanup();
  });
  const launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES_DIR, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV },
    { home: live.home },
  );
  apps.push(launched);
  cleanups.push(() => launched.cleanup());
  await connected(launched.page);
  const { page, dataDir } = launched;
  const repo = makeBoardRepo();
  cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  const projectId = await addProjectRpc(page, repo);
  await showSidebarTab(page, "projects");
  await expect(page.locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`)).toBeAttached({ timeout: UI_MS });
  await showSidebarTab(page, "recents");

  const second = await createAccount(page, "Second (live)", { shareSetup: false, configDir: live.secondAccountDir! });
  const onDefault = await createThread(page, projectId, "Default stays untouched");
  const onSecond = await createThread(page, projectId, "Second needs login", { accountId: second.id });
  const defaultStatusBefore = (await accountById(page, DEFAULT_ACCOUNT_ID)).status;
  await openThread(page, "Second needs login");
  await page.getByTestId("composer-input").fill("auth-failed");
  await page.getByTestId("composer-send").click();
  const end = await waitTurnEnd(dataDir, onSecond.id);
  await expect(page.getByTestId("login-required-card")).toBeVisible({ timeout: UI_MS });
  await expect.poll(async () => (await accountById(page, second.id)).status, { timeout: UI_MS }).toBe("needs-login");
  await shot(page, t, "login-required");
  const facts = {
    configDirIsLiveSecond: second.configDir === live.secondAccountDir,
    defaultOnDefault: onDefault.accountId === DEFAULT_ACCOUNT_ID,
    defaultSandbox: onDefault.sandbox,
    endType: end.type,
    endReason: end.body.reason,
    endOnSecond: end.body.accountId === second.id,
    secondTextParts: storedEvents(dataDir, onSecond.id).filter((e) => e.type === "text-delta").length,
    defaultEvents: storedEvents(dataDir, onDefault.id).length,
    defaultStatusUnchanged: (await accountById(page, DEFAULT_ACCOUNT_ID)).status === defaultStatusBefore,
    removed: false,
    liveRootGone: false,
    scratchClaudeUntouched: false,
  };
  await rpcValue(page, "RemoveAccount", { accountId: second.id });
  facts.removed = !(await accounts(page)).some((a) => a.id === second.id);
  await launched.cleanup();
  live.cleanup();
  liveCleaned = true;
  facts.liveRootGone = !existsSync(live.root);
  facts.scratchClaudeUntouched = canariesUntouched(h).every((c) => c.untouched);
  evidence(t, facts);
  expect(facts).toEqual({
    configDirIsLiveSecond: true,
    defaultOnDefault: true,
    defaultSandbox: "on",
    endType: "turn-failed",
    endReason: "account-login-required",
    endOnSecond: true,
    secondTextParts: 0,
    defaultEvents: 0,
    defaultStatusUnchanged: true,
    removed: true,
    liveRootGone: true,
    scratchClaudeUntouched: true,
  });
});

test("accounts-login-terminal", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-login-terminal";
  const { h, page } = await setup({ ANTHROPIC_API_KEY: SHOULD_NOT_PASS_KEY });
  // Premise (review M3): the key really reached the server env (names only), so "absent" means something.
  expect(envKeysOf(await appServerPid(page))).toContain("ANTHROPIC_API_KEY");
  const b = await createAccount(page, "B", { shareSetup: false });
  const settings = await openSettings(page, "accounts");
  // Log in opens the account's terminal in the dock and closes the Settings modal.
  await settings.getByTestId(`account-login-${b.id}`).click();
  await continueSignIn(page);
  await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  const panel = page.locator('[data-testid="terminal-panel"]').last();
  await expect.poll(async () => (await termLines(panel)).includes("ENVKEYS-END"), { timeout: UI_MS }).toBe(true);
  const lines = await termLines(panel);
  // A row break may fall anywhere in the long line (the terminal's width follows the window
  // frame) and drops the space it falls on: compare with every space removed.
  const squash = (s: string): string => s.replace(/\s+/g, "");
  expect(squash(lines.join(""))).toContain(squash(`CONFIG=${b.configDir!}ARGS=auth login`));
  const keys = lines.filter((l) => l.startsWith("ENVKEY ")).map((l) => l.slice("ENVKEY ".length).trim());
  expect(keys.filter((k) => k.startsWith("AFTERMATH_"))).toEqual([]);
  expect(keys).not.toContain("ANTHROPIC_API_KEY");
  expect(keys).toContain("CLAUDE_CONFIG_DIR");
  await shot(page, t, "terminal");
  // The terminal's exit checks the account itself (no status file yet: exit 1). Let that land
  // first, so it cannot overwrite the checks below.
  await expect.poll(async () => (await accountById(page, b.id)).status, { timeout: UI_MS }).toBe("needs-login");

  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "0\n");
  const settingsAgain = await openSettings(page, "accounts");
  await accountMenu(page, b.id, "check");
  await expect(settingsAgain.getByTestId(`account-status-${b.id}`)).toContainText(STATUS_TEXT.ok, { timeout: UI_MS });
  await shot(page, t, "logged-in");
  writeFileSync(join(b.configDir!, FAKE_STATUS_FILE), "1\n");
  await accountMenu(page, b.id, "check");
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

/*
 * Adding an account from Settings opens the NEW account's login terminal (its own config dir and
 * Anthropic profile dir), and Log in on an account that is already logged in asks first: it would
 * replace that login, never add one.
 */
test("accounts-add-opens-login", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-add-opens-login";
  const { page } = await setup();
  const settings = await openSettings(page, "accounts");
  // UI 13: one flow, no name: pick the agent (Codex and Antigravity are live), pick how it signs
  // in, then its login opens on a new Claude account (the first agent).
  await settings.getByTestId("account-add").click();
  const dialog = page.getByTestId("account-sign-in-dialog");
  await expect(dialog.getByTestId("account-provider-codex")).toBeEnabled();
  await expect(dialog.getByTestId("account-provider-antigravity")).toBeEnabled();
  await dialog.getByTestId("account-add-next").click();
  // Its own login is the usual answer: already chosen.
  await expect(dialog.getByTestId("account-method-subscription")).toHaveAttribute("aria-checked", "true");
  expect((await accounts(page)).some((a) => a.name === "Claude 2")).toBe(false);
  await continueSignIn(page);
  await expect.poll(async () => (await accounts(page)).some((a) => a.name === "Claude 2"), { timeout: UI_MS }).toBe(true);
  const second = (await accounts(page)).find((a) => a.name === "Claude 2")!;
  expect(second.configDir).not.toBeNull();
  expect(second.shareSetup).toBe(true);

  const panel = page.locator('[data-testid="terminal-panel"]').last();
  await expect.poll(async () => (await termLines(panel)).includes("ENVKEYS-END"), { timeout: UI_MS }).toBe(true);
  const lines = await termLines(panel);
  // The terminal wraps the long line at its width (which follows the window frame's content card),
  // and a row break drops the space it falls on: compare with every space removed, so the wrap may
  // fall anywhere, inside "auth login" included.
  const squash = (s: string): string => s.replace(/\s+/g, "");
  expect(squash(lines.join(""))).toContain(squash(`CONFIG=${second.configDir!}ARGS=auth login`));
  const keys = lines.filter((l) => l.startsWith("ENVKEY ")).map((l) => l.slice("ENVKEY ".length).trim());
  expect(keys).toContain("CLAUDE_CONFIG_DIR");
  expect(keys).toContain("ANTHROPIC_CONFIG_DIR");
  await shot(page, t, "login-terminal");
  // The terminal's exit checks the account (no status file yet): let it land first.
  await expect.poll(async () => (await accountById(page, second.id)).status, { timeout: UI_MS }).toBe("needs-login");

  // Logged in: Log in asks before replacing the login, and Cancel opens nothing.
  writeFileSync(join(second.configDir!, FAKE_STATUS_FILE), "0\n");
  const again = await openSettings(page, "accounts");
  await accountMenu(page, second.id, "check");
  await expect(again.getByTestId(`account-status-${second.id}`)).toContainText(STATUS_TEXT.ok, { timeout: UI_MS });
  const terminals = await accountTerminalTabs(page).count();
  // UI v2: a signed-in account's Sign in again sits in its row's More menu.
  await accountMenu(page, second.id, "login");
  await expect(dialog).toContainText("replaces the login it has now");
  await shot(page, t, "relogin-confirm");
  await dialog.getByTestId("account-add-cancel").click();
  await expect(dialog).toHaveCount(0);
  expect(await accountTerminalTabs(page).count()).toBe(terminals);
  // Confirming does open the login terminal.
  await accountMenu(page, second.id, "login");
  await continueSignIn(page);
  await expect.poll(async () => accountTerminalTabs(page).count(), { timeout: UI_MS }).toBe(terminals + 1);
  evidence(t, { createdByForm: true, loginTerminalOnNewDir: true, envKeyNames: keys, reloginAsks: true, cancelOpensNothing: true, replaceOpensTerminal: true });
});

/*
 * UI 13: Settings › Accounts end to end with the scripted agent: add an account through the one
 * flow (agent → sign-in method → its own login), make it the default from its card, then move the
 * default back and remove it from its card. Nothing on the way to the login asks for a secret.
 */
test("accounts-ui13-add-default-remove", async () => {
  test.setTimeout(TEST_MS);
  const t = "accounts-ui13-add-default-remove";
  const { h, page } = await setup();
  writeFileSync(join(h.claudeDir, FAKE_STATUS_FILE), "0\n");
  const settings = await openSettings(page, "accounts");
  await accountMenu(page, DEFAULT_ACCOUNT_ID, "check");
  // The owner's Aftermath account leads, then one card per agent account; the default is marked.
  await expect(settings.getByTestId("settings-sign-in")).toBeVisible();
  await expect(settings.getByTestId(`account-default-badge-${DEFAULT_ACCOUNT_ID}`)).toHaveText("In use");
  await expect(settings.getByTestId(`account-default-${DEFAULT_ACCOUNT_ID}`)).toHaveCount(0);
  await expect(settings.getByTestId(`account-remove-${DEFAULT_ACCOUNT_ID}`)).toHaveCount(0);
  await shot(page, t, "list");

  // Add: agent, then method, then its login. No field takes a secret.
  await settings.getByTestId("account-add").click();
  const dialog = page.getByTestId("account-sign-in-dialog");
  await dialog.getByTestId("account-provider-claude").click();
  await dialog.getByTestId("account-add-next").click();
  await expect(dialog.locator("input")).toHaveCount(0);
  await shot(page, t, "add-method");
  await continueSignIn(page);
  await expect.poll(async () => (await accounts(page)).some((a) => a.name === "Claude 2"), { timeout: UI_MS }).toBe(true);
  const added = (await accounts(page)).find((a) => a.name === "Claude 2")!;
  // Its login opened in the dock, which closed Settings; the terminal's exit checks it: let it land.
  await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(async () => (await accountById(page, added.id)).status, { timeout: UI_MS }).toBe("needs-login");

  // Its card: needs a sign-in, says so, and offers Sign in.
  const again = await openSettings(page, "accounts");
  await expect(again.getByTestId(`account-status-${added.id}`)).toContainText(STATUS_TEXT["needs-login"], { timeout: UI_MS });
  await expect(again.getByTestId(`account-login-${added.id}`)).toHaveText("Sign in");

  // Signed in, it offers Use: the marker moves.
  writeFileSync(join(added.configDir!, FAKE_STATUS_FILE), "0\n");
  await accountMenu(page, added.id, "check");
  await again.getByTestId(`account-default-${added.id}`).click();
  await expect.poll(async () => (await accountById(page, added.id)).isDefault, { timeout: UI_MS }).toBe(true);
  await expect(again.getByTestId(`account-default-badge-${added.id}`)).toBeVisible({ timeout: UI_MS });
  await expect(again.getByTestId(`account-default-badge-${DEFAULT_ACCOUNT_ID}`)).toHaveCount(0);
  // The one in use and the seeded one never offer Remove (the server refuses both).
  await again.getByTestId(`account-more-${added.id}`).click();
  await expect(page.getByTestId(`account-rename-item-${added.id}`)).toBeVisible();
  await expect(page.getByTestId(`account-remove-${added.id}`)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await again.getByTestId(`account-more-${DEFAULT_ACCOUNT_ID}`).click();
  await expect(page.getByTestId(`account-rename-item-${DEFAULT_ACCOUNT_ID}`)).toBeVisible();
  await expect(page.getByTestId(`account-remove-${DEFAULT_ACCOUNT_ID}`)).toHaveCount(0);
  await shot(page, t, "default-moved");

  // Back to the first default, then Remove asks first and removes on Remove account.
  await page.keyboard.press("Escape");
  await rpcValue(page, "SetDefaultAccount", { kind: "claude", accountId: DEFAULT_ACCOUNT_ID });
  await expect.poll(async () => (await accountById(page, DEFAULT_ACCOUNT_ID)).isDefault, { timeout: UI_MS }).toBe(true);
  // Renamed in place, then removed.
  await accountMenu(page, added.id, "rename-item");
  await again.getByTestId(`account-rename-${added.id}`).fill("Lab");
  await page.keyboard.press("Enter");
  await expect(again.getByTestId(`account-name-${added.id}`)).toHaveText("Lab", { timeout: UI_MS });
  await accountMenu(page, added.id, "remove");
  await expect(again.getByTestId(`account-remove-confirm-${added.id}`)).toBeVisible();
  await shot(page, t, "remove-confirm");
  await again.getByTestId(`account-remove-confirm-yes-${added.id}`).click();
  await expect.poll(async () => (await accounts(page)).some((a) => a.id === added.id), { timeout: UI_MS }).toBe(false);
  await expect(again.getByTestId(`account-row-${added.id}`)).toHaveCount(0, { timeout: UI_MS });
  evidence(t, { addedByFlow: true, method: "subscription", secretFields: 0, defaultMoved: true, defaultRestored: true, removed: true });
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
  // The default Claude account stays, beside the seeded default Codex, Antigravity and Muse accounts.
  expect((await accounts(page)).map((a) => a.id).sort()).toEqual(["antigravity-default", DEFAULT_ACCOUNT_ID, "codex-default", "muse-default"]);
  evidence(t, { historyRowsKept: before, sendReason: end.body.reason, removeDefault: { refused: true, reason: "in-use" } });
});

test("accounts-credential-warning", async () => {
  // T3 carry (takeCredentialWarning → markStatus): an init apiKeySource that is not the account's
  // own login (here ANTHROPIC_API_KEY) on a non-default account sets the account's warning; the
  // turn itself still completes.
  test.setTimeout(TEST_MS);
  const t = "accounts-credential-warning";
  const { page, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  expect(b.credentialWarning).toBe(false);
  const thread = await createThread(page, projectId, "Warning chat", { accountId: b.id });
  const end = await waitTurnEnd(dataDir, thread.id, await sendRpc(page, thread.id, "credential-warning"));
  expect(end.type).toBe("turn-completed");
  await expect.poll(async () => (await accountById(page, b.id)).credentialWarning, { timeout: UI_MS }).toBe(true);
  expect((await accountById(page, DEFAULT_ACCOUNT_ID)).credentialWarning).toBe(false);
  await openThread(page, "Warning chat");
  await shot(page, t, "chip");
  const settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId(`account-row-${b.id}`)).toContainText(/Not this account's login/i);
  await shot(page, t, "settings-warning");
  evidence(t, { turn: end.type, warningOnB: true, warningOnDefault: false });
});

test("accounts-rpc-limits", async () => {
  test.setTimeout(TEST_MS);
  /** The accounts updates seeded beside Claude's default: Codex (0074), Antigravity (0078), Muse (0082). */
  const SEEDED_ACCOUNTS = 3;
  const t = "accounts-rpc-limits";
  const { page, projectId } = await setup();
  const outcomes: Record<string, string> = {};
  const expectRefused = async (label: string, tag: string, payload: unknown, reason?: string) => {
    const exit = await rpcDetailed(page, tag, payload);
    outcomes[label] = exit.ok ? "accepted" : `${exit.tag}${exit.error?.reason === undefined ? "" : `:${String(exit.error.reason)}`}`;
    expect(exit.ok, `${label} was accepted`).toBe(false);
    if (reason !== undefined) expect(exit.ok ? null : exit.error?.reason, label).toBe(reason);
  };
  await expectRefused("name-41", "CreateAccount", { kind: "claude", name: "x".repeat(ACCOUNT_NAME_MAX + 1), shareSetup: false }, "name");
  const first = await createAccount(page, "A1", { shareSetup: false });
  // The config-dir rules each get their own home outside the temp roots: `accounts-config-dir-rules`.
  // Claude's seeded default counts; the seeded Codex, Antigravity and Muse defaults (`codex-default`,
  // `antigravity-default`, `muse-default`, added by updates) do not, so an owner keeps every place
  // they had: ACCOUNTS_MAX counted, plus them.
  for (let i = 2; i < ACCOUNTS_MAX - 2; i++) await createAccount(page, `A${i}`, { shareSetup: false });
  // ACCOUNTS_MAX - 2 counted, the three seeded beside them: Settings still offers Add, with no limit note.
  expect(await accounts(page)).toHaveLength(ACCOUNTS_MAX - 2 + SEEDED_ACCOUNTS);
  let settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId("account-row-codex-default")).toBeVisible();
  await expect(settings.getByTestId("account-add")).toBeVisible();
  await expect(settings.getByTestId("account-limit")).toHaveCount(0);
  await closeSettings(page);
  await createAccount(page, `A${ACCOUNTS_MAX - 2}`, { shareSetup: false });
  await createAccount(page, `A${ACCOUNTS_MAX - 1}`, { shareSetup: false });
  expect(await accounts(page)).toHaveLength(ACCOUNTS_MAX + SEEDED_ACCOUNTS);
  // Now full: the limit note names ACCOUNTS_MAX and Add is gone.
  settings = await openSettings(page, "accounts");
  await expect(settings.getByTestId("account-limit")).toContainText(`(${ACCOUNTS_MAX})`);
  await expect(settings.getByTestId("account-add")).toHaveCount(0);
  await closeSettings(page);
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

  // An account of another kind: the seeded Codex account (`codex-default`) under a Claude thread.
  await expectRefused("thread-other-kind", "CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: "x", accountId: "codex-default" }, "kind");
  await shot(page, t, "other-kind");
  evidence(t, { outcomes });
});

test("accounts-config-dir-rules", async () => {
  // Review I3 / I7 containment: the home, data dir and project sit OUTSIDE both temp roots, so each
  // picked config dir can only be refused by its own rule; one picked dir is accepted (control).
  test.setTimeout(TEST_MS);
  const t = "accounts-config-dir-rules";
  const h = seedHome({ under: OUTSIDE_ROOT });
  homes.push(h);
  for (const tmp of TEMP_WRITE_DIRS) expect(real(h.root).startsWith(`${real(tmp)}/`), "the home is under a temp root").toBe(false);
  const launched = await launch(h);
  const { page } = launched;
  const projectParent = join(h.root, "projects-parent");
  mkdirSync(projectParent, { recursive: true });
  const repo = join(projectParent, "proj");
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  await addProjectRpc(page, repo);
  const other = await createAccount(page, "Other", { shareSetup: false });
  // Review M-e: a dir that holds ONLY an account's config dir (a picked account), not the data dir.
  const accountsParent = join(h.root, "accounts-parent");
  mkdirSync(join(accountsParent, "acct"), { recursive: true });
  const nestedPicked = await createAccount(page, "Nested picked", { shareSetup: false, configDir: join(accountsParent, "acct") });
  expect(nestedPicked.managed).toBe(false);
  mkdirSync(join(h.claudeDir, "inside"), { recursive: true });
  mkdirSync(join(other.configDir!, "nested"), { recursive: true });
  const tempPicked = join(TEMP_WRITE_DIRS[0], `aftermath-e2e-picked-${Date.now()}`);
  mkdirSync(tempPicked, { recursive: true });
  cleanups.push(() => rmSync(tempPicked, { recursive: true, force: true }));
  const cases: [label: string, configDir: string][] = [
    ["equals-home-claude", h.claudeDir],
    ["inside-home-claude", join(h.claudeDir, "inside")],
    ["inside-another-account", join(other.configDir!, "nested")],
    ["contains-home-claude", h.home],
    ["contains-an-account-dir", accountsParent],
    ["contains-a-project", projectParent],
    ["under-a-temp-root", tempPicked],
    ["relative", "relative/dir"],
  ];
  const outcomes: Record<string, string> = {};
  let n = 0;
  for (const [label, configDir] of cases) {
    const exit = await rpcDetailed(page, "CreateAccount", { kind: "claude", name: `c${++n}`, configDir, shareSetup: false });
    outcomes[label] = exit.ok ? "accepted" : `${exit.tag}:${String(exit.error?.reason ?? "")}`;
    expect(exit.ok, `${label} was accepted`).toBe(false);
    expect(exit.ok ? null : exit.error?.reason, label).toBe("config-dir");
  }
  const picked = join(h.root, "picked-config");
  mkdirSync(picked, { recursive: true });
  const accepted = await createAccount(page, "Picked", { shareSetup: false, configDir: picked });
  expect(accepted.managed).toBe(false);
  expect([picked, real(picked)]).toContain(accepted.configDir);
  outcomes["picked-outside-everything"] = "accepted";
  await shot(page, t, "rules");
  evidence(t, { homeOutsideTempRoots: true, outcomes });
});

// ================================================================ Sandbox

/** AFT-612: a card (board) run never reads the owner's user config, only the project's settings. */
const CARD_SETTING_SOURCES = ["project", "local"] as const;

/** `sources`: an owner chat reads the whole user setup; a card run (AFT-612) only the project's. */
function expectSandboxedBlock(o: EchoedOptions, sources: readonly string[] = SETTING_SOURCES): void {
  expect(o.sandbox.enabled).toBe(true);
  expect(o.sandbox.failIfUnavailable).toBe(true);
  expect(o.sandbox.allowUnsandboxedCommands).toBe(false);
  expect(o.sandbox.autoAllowBashIfSandboxed).toBe(false);
  expect(o.settingSources).toEqual([...sources]);
}

const containsEither = (list: readonly string[], ...spellings: string[]): boolean => spellings.some((s) => list.includes(s));

/**
 * AFT-597: a sandboxed turn's network option: open egress as before (`SANDBOX_NETWORK`), no unix
 * socket but under `cwd` (as the policy spells it) and the CLI's sandbox temp dir (the `TMPDIR` of
 * its sandboxed Bash), never all of them (docker.sock stays out).
 */
function expectSocketDirs(network: unknown, cwd: string | null): void {
  const n = network as { allowedDomains?: unknown; allowLocalBinding?: unknown; allowAllUnixSockets?: unknown; allowUnixSockets?: unknown };
  expect({ allowedDomains: n.allowedDomains, allowLocalBinding: n.allowLocalBinding }).toEqual(SANDBOX_NETWORK);
  expect(n.allowAllUnixSockets).toBe(false);
  // AFT-615: `cwd` null: a root chat's cwd is the owner's own checkout, never a socket dir.
  expect(n.allowUnixSockets).toEqual([...(cwd === null ? [] : [cwd]), `/private/tmp/claude-${userInfo().uid}`]);
  for (const wide of ["/private/tmp", real(tmpdir()), "/var/run"]) expect(n.allowUnixSockets).not.toContain(wide);
}
const spell = (p: string): string[] => (existsSync(p) ? [p, real(p)] : [p]);

/** R9-1 / T3-I3: ~/.claude, ~/.claude.json, every account dir (removed ones too) and the data dir are denied. */
function expectR91Denies(deny: readonly string[], h: ScratchHome, dataDir: string, accountDirs: readonly string[]): void {
  expect(containsEither(deny, ...spell(join(h.home, ".claude"))), "~/.claude denied").toBe(true);
  expect(containsEither(deny, ...spell(join(h.home, ".claude.json"))), "~/.claude.json denied").toBe(true);
  for (const d of accountDirs) expect(containsEither(deny, ...spell(d)), "an account dir is not denied").toBe(true);
  expect(containsEither(deny, ...spell(dataDir)), "the data dir is not denied").toBe(true);
}

test("sandbox-options-auto-root", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "sandbox-options-auto-root";
  const { h, page, dataDir, projectId, repo } = await setup({ ANTHROPIC_API_KEY: SHOULD_NOT_PASS_KEY, ...ROUTING_PROBE_ENV });
  // Premise (review M3): the keys really reached the server, so their absence below means something.
  const serverKeys = envKeysOf(await appServerPid(page));
  for (const k of ["ANTHROPIC_API_KEY", ...Object.keys(ROUTING_PROBE_ENV)]) expect(serverKeys, `premise: ${k} in the server env`).toContain(k);
  const b = await createAccount(page, "B", { shareSetup: false });
  const removed = await createAccount(page, "Removed", { shareSetup: false });
  await rpcValue(page, "RemoveAccount", { accountId: removed.id });
  const thread = await createThread(page, projectId, "Root sandbox");
  const o = await echoTurn(page, dataDir, thread.id);
  expectSandboxedBlock(o);
  const allow = o.sandbox.filesystem?.allowWrite ?? [];
  const deny = o.sandbox.filesystem?.denyWrite ?? [];
  expect(allow[0]).toBe(real(repo));
  for (const tmp of TEMP_WRITE_DIRS) expect(allow).toContain(real(tmp));
  for (const rel of CACHE_WRITE_DIRS) expect(containsEither(allow, join(h.home, rel), join(real(h.home), rel)), `cache ${rel}`).toBe(true);
  expect(deny).toContain(join(real(repo), ".aftermath"));
  expectR91Denies(deny, h, dataDir, [b.configDir!, removed.configDir!]);
  // AFT-615: a root chat's cwd (the owner's checkout) is no socket dir; only the sandbox's TMPDIR is.
  expectSocketDirs(o.sandbox.network, null);
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", ...Object.keys(ROUTING_PROBE_ENV)]) expect(o.envKeys).not.toContain(k);
  expect(o.configDir).toBeNull();
  // R9-6: the same strip for a non-default account; only its own CLAUDE_CONFIG_DIR is set.
  const onB = await createThread(page, projectId, "Root sandbox B", { accountId: b.id });
  const ob = await echoTurn(page, dataDir, onB.id);
  expect(ob.configDir).toBe(b.configDir);
  expect(ob.envKeys).toContain("CLAUDE_CONFIG_DIR");
  for (const k of ["ANTHROPIC_API_KEY", ...Object.keys(ROUTING_PROBE_ENV)]) expect(ob.envKeys).not.toContain(k);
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
    envKeysB: ob.envKeys,
    serverEnvPremise: true,
    network: o.sandbox.network,
    removedAccountDirDenied: true,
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
  expectSandboxedBlock(o, CARD_SETTING_SOURCES);
  const allow = o.sandbox.filesystem?.allowWrite ?? [];
  const deny = o.sandbox.filesystem?.denyWrite ?? [];
  const commonDir = real(join(repo, git(repo, "rev-parse", "--git-common-dir")));
  expect(allow[0]).toBe(real(d.worktree!.path));
  expect(allow[1]).toBe(commonDir);
  // AFT-597: a card's own test tooling may open unix sockets in its worktree and the sandbox's TMPDIR.
  expectSocketDirs(o.sandbox.network, allow[0]!);
  expect(deny).not.toContain(join(real(repo), ".aftermath"));
  expect(deny).not.toContain(real(repo));
  expectR91Denies(deny, h, dataDir, []);
  await boardPanel(page).first().isVisible();
  await shot(page, t, "card-echoed");
  evidence(t, { allowWrite0IsWorktree: true, allowWrite1IsCommonDir: true, network: o.sandbox.network, allowWrite: allow.map((p) => scratchRel(h, p)), denyWrite: deny.map((p) => scratchRel(h, p)), rootDenied: false });
});

test("sandbox-options-ask-mode", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-options-ask-mode";
  const { page, dataDir, projectId } = await setup();
  const auto = await createThread(page, projectId, "Auto chat");
  const ask = await createThread(page, projectId, "Ask chat", { permissionMode: "ask" });
  const a = await echoTurn(page, dataDir, auto.id);
  const k = await echoTurn(page, dataDir, ask.id);
  // Identical but for each turn's own attachment folder (`<dataDir>/attachments/<threadId>`,
  // re-allowed for reads per thread): with the thread id masked, the two match exactly.
  const masked = (sandbox: unknown, threadId: string) => JSON.parse(JSON.stringify(sandbox).replaceAll(threadId, "<thread>")) as unknown;
  expect(JSON.stringify(a.sandbox)).toContain(`attachments/${auto.id}`);
  expect(JSON.stringify(k.sandbox)).toContain(`attachments/${ask.id}`);
  expect(JSON.stringify(k.sandbox)).not.toContain(auto.id);
  expect(masked(k.sandbox, ask.id)).toEqual(masked(a.sandbox, auto.id));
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

  // Review M7: a turn running while the toggle flips keeps the options it started with. The
  // delayed echo (`echo-slow`, T3 bd1dfda) captures them at turn start and replies later.
  const slowFixture = JSON.parse(readFileSync(join(P9_FIXTURES_DIR, "echo-slow.json"), "utf8")) as { echoDelayMs?: number };
  expect(slowFixture.echoDelayMs, "echo-slow.json's delay and ECHO_SLOW_DELAY_MS disagree").toBe(ECHO_SLOW_DELAY_MS);
  const slowTurn = await sendRpc(e.page, thread.id, "echo-slow");
  await expect.poll(() => storedEvents(e.dataDir, thread.id).some((x) => x.turnId === slowTurn && x.type === "session"), { timeout: UI_MS }).toBe(true);
  await clickSandboxToggle(panel);
  await e.page.getByTestId("sandbox-confirm").getByRole("button", { name: "Turn off sandbox" }).click();
  await expect(panel.getByTestId("sandbox-chip")).toContainText("Unsandboxed", { timeout: UI_MS });
  // The toggle landed while the turn was still running: no reply and no terminal event yet.
  expect(threadRow(e.dataDir, thread.id).sandbox).toBe("off");
  expect(
    storedEvents(e.dataDir, thread.id).filter((x) => x.turnId === slowTurn && (x.type === "text-delta" || TERMINAL_TYPES.includes(x.type))),
    "the delayed turn ended before the toggle landed",
  ).toHaveLength(0);
  const slowEnd = await waitTurnEnd(e.dataDir, thread.id, slowTurn, ECHO_SLOW_DELAY_MS + UI_MS);
  expect(slowEnd.type).toBe("turn-completed");
  const inFlight = echoedOptions(e.dataDir, thread.id, slowTurn);
  expect(inFlight.sandbox.enabled, "the running turn lost its sandbox").toBe(true);
  expect(threadRow(e.dataDir, thread.id).sandbox).toBe("off");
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
  evidence(t, { cancelChangedNothing: true, offOptions: { enabled: false }, runningTurnKeptSandbox: true, survivedRelaunch: true, backOnEnabled: true });
});

test("sandbox-new-chats-setting", async () => {
  const t = "sandbox-new-chats-setting";
  // The shipped default, not the specs' "on" (`launch.ts`): new owner chats start unsandboxed.
  const { page, dataDir, projectId } = await setup({ AFTERMATH_TEST_NEW_CHAT_SANDBOX: "" });
  const first = await createThread(page, projectId, "Default chat");
  expect(threadRow(dataDir, first.id).sandbox).toBe("off");
  const settings = await openSettings(page, "sandbox");
  const toggle = settings.getByTestId("sandbox-new-chats");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.scrollIntoViewIfNeeded();
  await shot(page, t, "default-off");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await shot(page, t, "on");
  const second = await createThread(page, projectId, "Sandboxed chat");
  expect(threadRow(dataDir, second.id).sandbox).toBe("on");
  // A sandbox update without the field (the folder list's, an older client) keeps the choice.
  await rpcValue(page, "UpdateSettings", { sandbox: { extraWritePaths: [] } });
  expect((await appSettings(page)).sandbox).toMatchObject({ newChats: "on" });
  // The chat made before the switch keeps its own sandbox.
  expect(threadRow(dataDir, first.id).sandbox).toBe("off");
});

test("sandbox-extra-paths-validation", async () => {
  test.setTimeout(TEST_MS);
  const t = "sandbox-extra-paths-validation";
  const { h, page, launched, dataDir, projectId } = await setup();
  const b = await createAccount(page, "B", { shareSetup: false });
  const settings = await openSettings(page, "sandbox");
  const insideClaude = join(h.home, ".claude", "x");
  mkdirSync(insideClaude, { recursive: true });
  const reasons: Record<string, string> = {};
  const serverReasons: Record<string, string> = {};
  for (const [label, path] of [["root", "/"], ["home", h.home], ["claude-dir", insideClaude], ["account-dir", b.configDir!]] as const) {
    await stubFolderDialog(launched.app, path);
    await settings.getByTestId("sandbox-path-add").click();
    const error = settings.getByTestId("sandbox-path-error");
    // The server's own reason for this path (the UI must show it, not a stale one).
    const server = await rpcDetailed(page, "UpdateSettings", { sandbox: { extraWritePaths: [path] } });
    expect(server.ok, `${label} accepted by the server`).toBe(false);
    const serverReason = server.ok ? "" : String(server.error?.reason ?? "");
    serverReasons[label] = serverReason;
    const previousLabel = Object.keys(reasons).at(-1);
    const sameAsPrevious = previousLabel !== undefined && serverReasons[previousLabel] === serverReason;
    // Review M14: when the reason changed, wait for the text to change, not a stale error.
    await expect
      .poll(
        async () => {
          const text = (await error.isVisible()) ? ((await error.textContent()) ?? "") : "";
          return text !== "" && (sameAsPrevious || previousLabel === undefined || text !== reasons[previousLabel]);
        },
        { timeout: UI_MS },
      )
      .toBe(true);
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
  evidence(t, { serverReasons, refusedWithServerReason: Object.keys(reasons), reasonsShown: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, v.length > 0])), validInNextTurn: true });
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
  await expect(page.getByRole("alert").filter({ has: error }).getByRole("button", { name: /sandbox|unsandboxed/i })).toBeVisible();
  await shot(page, t, "failed");
  evidence(t, { reason: end.body.reason, toolCalls: 0, toggleButtonShown: true });
});

/**
 * Review M-d: `agentCallsByAccount` counts adapter `startTurn` calls, and T3's R9-3 check runs INSIDE
 * the adapter's turn, so a refused turn may count once. What must hold: at most one call, on the
 * thread's own account, and no other account touched (no retry, no fallback).
 */
function expectAtMostOneCall(before: Record<string, number>, after: Record<string, number>, accountId: string): Record<string, number> {
  const delta = Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]).filter(([, v]) => v !== 0));
  for (const [k, v] of Object.entries(delta)) {
    expect(k, "another account was called").toBe(accountId);
    expect(v, "the refused turn was retried").toBeLessThanOrEqual(1);
  }
  return delta;
}

test("sandbox-invalid-entry-at-turn-time", async () => {
  // R9-3: an allow-write entry that fails validation at turn time ends the turn as
  // sandbox-unavailable; it is never dropped or passed, so query() never gets the options (no
  // OPTIONS echo). Review M11: relative, empty, over SANDBOX_PATH_MAX and not normalised.
  test.setTimeout(LONG_TEST_MS);
  const t = "sandbox-invalid-entry-at-turn-time";
  let e = await setup();
  const thread = await createThread(e.page, e.projectId, "Bad entry chat");
  const bad: [label: string, entry: string][] = [
    ["relative", "relative/planted"],
    ["empty", ""],
    ["too-long", `/${"a".repeat(SANDBOX_PATH_MAX + 1)}`],
    ["not-normalised", "/tmp/a/../b"],
  ];
  const outcomes: Record<string, string> = {};
  for (const [label, entry] of bad) {
    await e.launched.app.close();
    apps = apps.filter((a) => a !== e.launched);
    writeDb(e.dataDir, [
      { name: "plant", sql: "INSERT INTO settings (key, value) VALUES ('sandbox', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [JSON.stringify({ extraWritePaths: [entry] })] },
    ]);
    const launched = await launch(e.h);
    e = { ...e, launched, page: launched.page };
    const callsBefore = (await p9Diag(e.page)).agentCallsByAccount;
    const turnId = await sendRpc(e.page, thread.id, "echo-options");
    const end = await waitTurnEnd(e.dataDir, thread.id, turnId);
    expectAtMostOneCall(callsBefore, (await p9Diag(e.page)).agentCallsByAccount, DEFAULT_ACCOUNT_ID);
    outcomes[label] = `${end.type}:${String(end.body.reason ?? "")}`;
    expect(end.type, label).toBe("turn-failed");
    expect(end.body.reason, label).toBe("sandbox-unavailable");
    const text = storedEvents(e.dataDir, thread.id).filter((x) => x.turnId === turnId && x.type === "text-delta").map((x) => String(x.body.text)).join("");
    expect(text, `${label}: the options reached query()`).not.toContain("OPTIONS ");
  }
  await openThread(e.page, "Bad entry chat");
  await shot(e.page, t, "failed");
  evidence(t, { outcomes, optionsEchoed: false });
});

test("sandbox-symlink-swap", async () => {
  // T1 carry (9684f05 / a54cca4): a path that was valid when saved and is later swapped for a
  // symlink into ~/.claude must end the next turn sandbox-unavailable, before query() gets options.
  test.setTimeout(TEST_MS);
  const t = "sandbox-symlink-swap";
  const { h, page, dataDir, projectId } = await setup();
  const extra = join(h.root, "extra-swapped");
  mkdirSync(extra, { recursive: true });
  await rpcValue(page, "UpdateSettings", { sandbox: { extraWritePaths: [extra] } });
  const thread = await createThread(page, projectId, "Swap chat");
  const before = await echoTurn(page, dataDir, thread.id);
  expect(containsEither(before.sandbox.filesystem?.allowWrite ?? [], ...spell(extra))).toBe(true);
  rmSync(extra, { recursive: true, force: true });
  symlinkSync(h.claudeDir, extra);
  const callsBefore = (await p9Diag(page)).agentCallsByAccount;
  const turnId = await sendRpc(page, thread.id, "echo-options");
  const end = await waitTurnEnd(dataDir, thread.id, turnId);
  expectAtMostOneCall(callsBefore, (await p9Diag(page)).agentCallsByAccount, DEFAULT_ACCOUNT_ID);
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("sandbox-unavailable");
  const text = storedEvents(dataDir, thread.id).filter((x) => x.turnId === turnId && x.type === "text-delta").map((x) => String(x.body.text)).join("");
  expect(text).not.toContain("OPTIONS ");
  await openThread(page, "Swap chat");
  await shot(page, t, "refused");
  evidence(t, { validBeforeSwap: true, afterSwap: `${end.type}:${String(end.body.reason)}`, optionsEchoed: false });
});

/** Review P9-M3: the copy of a refusal caused by the project's .git shape (verbatim from chat-service). */
const GIT_LINKED_CHECKOUT_TEXT =
  "This project's .git is a linked checkout or submodule, so the Bash sandbox can't protect it. Turn the sandbox off for this thread, or open the main checkout.";
const GIT_CONFIG_REDIRECT_TEXT =
  "This project's git config points git at another folder or runs a program from inside .git, so the Bash sandbox can't protect it. Remove that setting, or turn the sandbox off for this thread.";
const GIT_WORKTREE_LINK_TEXT =
  "This worktree's link to the project's .git is not the one git writes, so the Bash sandbox can't protect it. Remove and recreate the worktree, or turn the sandbox off for this thread.";
/** How often the no-CLI test samples the server's children for a `claude`. */
const CLI_SPAWN_POLL_MS = 20;

type AccountViewLite = { id: string; status: string };

/** One echo turn that the server refuses: its terminal, with nothing echoed (query() never ran). */
async function refusedTurn(page: Page, dataDir: string, threadId: string): Promise<{ reason: string; message: string; echoed: boolean }> {
  const turnId = await sendRpc(page, threadId, "echo-options");
  const end = await waitTurnEnd(dataDir, threadId, turnId);
  expect(end.type).toBe("turn-failed");
  const text = storedEvents(dataDir, threadId).filter((x) => x.turnId === turnId && x.type === "text-delta").map((x) => String(x.body.text)).join("");
  return { reason: String(end.body.reason ?? ""), message: String(end.body.message ?? ""), echoed: text.includes("OPTIONS ") };
}

test("sandbox-git-shape-refusals", async () => {
  // Review P9-I1 / P9-M3 / P9-M1, on the scripted tier (the refusal is the server's, before the
  // adapter): a .git shape the sandbox cannot protect refuses the turn with copy naming the cause.
  //  - root: a planted `.git/commondir` (git would follow it to another repository);
  //  - root: a `.git/config` include into a temp root holding a program setting (temp is
  //    sandbox-writable, so the include is refused, M1 and m-2);
  //  - card worktree: a planted `.git/worktrees/evil` with NO `commondir` (git treats it as its own
  //    common dir: its config and hooks would run), with the worktree's pointer repointed at it,
  //    is refused at the next turn (I1); restoring the pointer lets the next turn run (control).
  test.setTimeout(LONG_TEST_MS);
  const t = "sandbox-git-shape-refusals";
  const e = await setup();
  const gitDir = join(real(e.repo), ".git");
  const outcomes: Record<string, string> = {};
  const thread = await createThread(e.page, e.projectId, "Git shape chat");
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled, "premise: the root thread runs sandboxed").toBe(true);

  // Root: a commondir redirect.
  writeFileSync(join(gitDir, "commondir"), "/tmp/elsewhere\n");
  const commondir = await refusedTurn(e.page, e.dataDir, thread.id);
  rmSync(join(gitDir, "commondir"));
  expect(commondir.reason).toBe("sandbox-unavailable");
  expect(commondir.message.startsWith(`${GIT_LINKED_CHECKOUT_TEXT} `)).toBe(true);
  expect(commondir.message).toContain("Fix: rm ");
  expect(commondir.echoed).toBe(false);
  await expect.poll(() => e.launched.output().includes("sandbox refused (git commondir-present)"), { timeout: UI_MS }).toBe(true);
  outcomes.commondir = "linked-checkout copy";
  await openThread(e.page, "Git shape chat");
  await expect(e.page.getByTestId("turn-error").last()).toContainText(GIT_LINKED_CHECKOUT_TEXT, { timeout: UI_MS });
  // AFT-601: the owner sees which check failed and the command that fixes it.
  await expect(e.page.getByTestId("turn-error").last()).toContainText(`${join(gitDir, "commondir")} exists`, { timeout: UI_MS });
  await expect(e.page.getByTestId("turn-error").last()).toContainText("Fix: rm ", { timeout: UI_MS });
  await shot(e.page, t, "linked-checkout-copy");

  // Root: an include into a temp root (sandbox-writable) that sets a program.
  const tempDir = mkdtempSync(join(tmpdir(), "p9-include-"));
  cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
  const included = join(tempDir, "included.gitconfig");
  writeFileSync(included, "[core]\n\tfsmonitor = /bin/true\n");
  const configFile = join(gitDir, "config");
  const configBefore = readFileSync(configFile, "utf8");
  writeFileSync(configFile, `${configBefore}[include]\n\tpath = ${included}\n`);
  const include = await refusedTurn(e.page, e.dataDir, thread.id);
  writeFileSync(configFile, configBefore);
  expect(include.reason).toBe("sandbox-unavailable");
  expect(include.message.startsWith(`${GIT_CONFIG_REDIRECT_TEXT} `)).toBe(true);
  expect(include.message).toContain(`include.path = ${included}`);
  expect(include.echoed).toBe(false);
  await expect.poll(() => e.launched.output().includes("sandbox refused (git config-redirect)"), { timeout: UI_MS }).toBe(true);
  outcomes.tempInclude = "config copy";
  await expect(e.page.getByTestId("turn-error").last()).toContainText(GIT_CONFIG_REDIRECT_TEXT, { timeout: UI_MS });
  // AFT-601: the include setting, its file and the command that removes it are shown.
  await expect(e.page.getByTestId("turn-error").last()).toContainText("include.path = ", { timeout: UI_MS });
  await expect(e.page.getByTestId("turn-error").last()).toContainText(`Fix: git config --file '${configFile}' --fixed-value --unset 'include.path'`, { timeout: UI_MS });
  await shot(e.page, t, "config-copy");
  // Control: the include removed, the root thread runs again.
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled).toBe(true);

  // Card worktree: an admin dir with no commondir, the pointer repointed at it.
  const c = await rpcCard(e.page, e.projectId, "echo-options gitdir");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const cardThread = d.card.threadId!;
  const pointer = join(d.worktree!.path, ".git");
  const pointerBefore = readFileSync(pointer, "utf8");
  const evil = join(gitDir, "worktrees", "evil");
  mkdirSync(join(evil, "refs"), { recursive: true });
  mkdirSync(join(evil, "objects", "info"), { recursive: true });
  mkdirSync(join(evil, "hooks"), { recursive: true });
  writeFileSync(join(evil, "HEAD"), readFileSync(join(gitDir, "HEAD"), "utf8"));
  writeFileSync(join(evil, "objects", "info", "alternates"), `${join(gitDir, "objects")}\n`);
  writeFileSync(join(evil, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(evil, "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect(existsSync(join(evil, "commondir")), "premise: the planted admin dir has no commondir").toBe(false);
  writeFileSync(pointer, `gitdir: ${evil}\n`);
  const planted = await refusedTurn(e.page, e.dataDir, cardThread);
  expect(planted.reason).toBe("sandbox-unavailable");
  expect(planted.message.startsWith(`${GIT_WORKTREE_LINK_TEXT} `)).toBe(true);
  expect(planted.message).toContain("commondir is missing");
  expect(planted.echoed).toBe(false);
  await expect.poll(() => e.launched.output().includes("sandbox refused (git worktree-commondir)"), { timeout: UI_MS }).toBe(true);
  outcomes.worktreeNoCommondir = "worktree-link copy";
  // Control: git's own pointer back, the card thread runs.
  writeFileSync(pointer, pointerBefore);
  rmSync(evil, { recursive: true, force: true });
  expect((await echoTurn(e.page, e.dataDir, cardThread)).sandbox.enabled).toBe(true);
  outcomes.worktreeRestored = "ran";
  await shot(e.page, t, "card-refused-then-ran");
  evidence(t, { outcomes, copiesExact: true, controlsRan: true });
});

test("sandbox-git-include-writable-refused", async () => {
  // Review m-2: a `.git/config` include that points into ANY sandbox-writable root is refused,
  // not scanned, because the agent could fill it during a turn and nothing it writes there shows
  // in the review diff before the owner's next git call. Each include below would have passed a
  // scan (data-only content, or no file yet):
  //  - a temp root file holding only `user.name`;
  //  - a temp root path that does not exist yet (git skips a missing include);
  //  - a file in the owner's extra write path (outside temp and caches) holding only `user.name`.
  // A working-tree include with the same data-only content still runs (control), and the root
  // thread runs again once the include is gone.
  test.setTimeout(LONG_TEST_MS);
  const t = "sandbox-git-include-writable-refused";
  const e = await setup();
  const gitDir = join(real(e.repo), ".git");
  const configFile = join(gitDir, "config");
  const configBefore = readFileSync(configFile, "utf8");
  const thread = await createThread(e.page, e.projectId, "Writable include chat");
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled, "premise: the root thread runs sandboxed").toBe(true);
  const DATA_ONLY = "[user]\n\tname = Include Probe\n";
  const tempDir = mkdtempSync(join(tmpdir(), "p9-include-data-"));
  cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
  const extra = makeOutsideDir();
  cleanups.push(() => rmSync(extra, { recursive: true, force: true }));
  await rpcValue(e.page, "UpdateSettings", { sandbox: { extraWritePaths: [extra] } });
  const tempData = join(tempDir, "data.gitconfig");
  writeFileSync(tempData, DATA_ONLY);
  const extraData = join(extra, "data.gitconfig");
  writeFileSync(extraData, DATA_ONLY);
  const cases: Record<string, string> = {
    tempDataOnly: tempData,
    tempMissing: join(tempDir, "not-yet.gitconfig"),
    extraWritePathDataOnly: extraData,
  };
  const outcomes: Record<string, string> = {};
  for (const [k, includePath] of Object.entries(cases)) {
    writeFileSync(configFile, `${configBefore}[include]\n\tpath = ${includePath}\n`);
    const refused = await refusedTurn(e.page, e.dataDir, thread.id);
    writeFileSync(configFile, configBefore);
    expect(refused.reason, k).toBe("sandbox-unavailable");
    expect(refused.message.startsWith(`${GIT_CONFIG_REDIRECT_TEXT} `), k).toBe(true);
    expect(refused.message, k).toContain(`include.path = ${includePath}`);
    expect(refused.echoed, k).toBe(false);
    outcomes[k] = "refused (config copy)";
  }
  await expect.poll(() => e.launched.output().split("sandbox refused (git config-redirect)").length - 1, { timeout: UI_MS }).toBeGreaterThanOrEqual(Object.keys(cases).length);
  await openThread(e.page, "Writable include chat");
  await expect(e.page.getByTestId("turn-error").last()).toContainText(GIT_CONFIG_REDIRECT_TEXT, { timeout: UI_MS });
  // AFT-601: the include setting, its file and the command that removes it are shown.
  await expect(e.page.getByTestId("turn-error").last()).toContainText("include.path = ", { timeout: UI_MS });
  await expect(e.page.getByTestId("turn-error").last()).toContainText(`Fix: git config --file '${configFile}' --fixed-value --unset 'include.path'`, { timeout: UI_MS });
  await shot(e.page, t, "refused");
  // Control: the same data-only include inside the working tree is scanned and allowed.
  const inTree = join(real(e.repo), "data.gitconfig");
  writeFileSync(inTree, DATA_ONLY);
  writeFileSync(configFile, `${configBefore}[include]\n\tpath = ${inTree}\n`);
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled, "a working-tree data-only include was refused").toBe(true);
  writeFileSync(configFile, configBefore);
  rmSync(inTree);
  outcomes.workingTreeDataOnly = "ran";
  expect((await echoTurn(e.page, e.dataDir, thread.id)).sandbox.enabled).toBe(true);
  outcomes.noInclude = "ran";
  await shot(e.page, t, "controls-ran");
  evidence(t, { outcomes, copiesExact: true, controlsRan: true });
});

test("sandbox-extra-path-stale", async () => {
  // Review P9-M2: an extra write path valid when saved, later swapped for a symlink into a
  // protected location (the scratch home's `.ssh`), is re-validated at turn time: the turn names
  // the path (not the generic sandbox copy), and Settings marks the row with its reason.
  test.setTimeout(TEST_MS);
  const t = "sandbox-extra-path-stale";
  const { h, page, dataDir, projectId } = await setup();
  const extra = join(h.root, "extra-stale");
  mkdirSync(extra, { recursive: true });
  await rpcValue(page, "UpdateSettings", { sandbox: { extraWritePaths: [extra] } });
  const thread = await createThread(page, projectId, "Stale path chat");
  const before = await echoTurn(page, dataDir, thread.id);
  expect(containsEither(before.sandbox.filesystem?.allowWrite ?? [], ...spell(extra))).toBe(true);
  const ssh = join(h.home, ".ssh");
  mkdirSync(ssh, { recursive: true });
  rmSync(extra, { recursive: true, force: true });
  symlinkSync(ssh, extra);
  const refused = await refusedTurn(page, dataDir, thread.id);
  expect(refused.reason).toBe("sandbox-unavailable");
  expect(refused.message).toBe(`The extra write folder ${extra} is no longer allowed (see Settings → Sandbox). Remove it there, or turn the sandbox off for this thread.`);
  expect(refused.echoed).toBe(false);
  const stored = (await appSettings(page)) as { sandboxPathIssues?: (string | null)[] };
  expect(stored.sandboxPathIssues).toEqual(["protected"]);
  const settings = await openSettings(page, "sandbox");
  const row = settings.getByTestId("sandbox-path-row").filter({ hasText: "extra-stale" });
  await expect(row).toHaveAttribute("data-issue", "protected", { timeout: UI_MS });
  await expect(row.getByTestId("sandbox-path-issue")).toContainText("No longer allowed:");
  await shot(page, t, "row-marked");
  // Removing it clears the mark, and the next turn runs.
  await row.getByTestId("sandbox-path-remove").click();
  await expect(settings.getByTestId("sandbox-path-row")).toHaveCount(0, { timeout: UI_MS });
  expect((await echoTurn(page, dataDir, thread.id)).sandbox.enabled).toBe(true);
  evidence(t, { validBeforeSwap: true, turnNamedPath: true, genericCopy: false, settingsIssue: "protected", rowMarked: true, removedThenRan: true });
});

test("account-cli-scratch-home-no-switch", async () => {
  // Review P9-M4: a dev launch on a scratch HOME with NO test switch (no scripted agent, no
  // diagnostics, no test API, no stand-in CLI) never runs the real `claude auth` for the default
  // account: a scratch home does not isolate the Keychain. A logging `security` shim sits first
  // on PATH as a backstop, and its log must stay empty.
  test.setTimeout(TEST_MS);
  const t = "account-cli-scratch-home-no-switch";
  const h = home();
  const shim = securityShim(h.root);
  const launched = await launchApp({ PATH: `${shim.dir}:${process.env.PATH ?? ""}` }, { dataDir: h.dataDir, home: h.home });
  apps.push(launched);
  await connected(launched.page);
  const server = await appServerPid(launched.page);
  const spawned = new Set<string>();
  const existing = new Set(descendantsOf(server, psAll()).map((r) => r.pid));
  const timer = setInterval(() => {
    for (const r of descendantsOf(server, psAll())) if (!existing.has(r.pid) && /(^|\/)claude(\s|$)/.test(r.command)) spawned.add(String(r.pid));
  }, CLI_SPAWN_POLL_MS);
  let checked: AccountViewLite;
  try {
    checked = await rpcValue<AccountViewLite>(launched.page, "CheckAccountLogin", { accountId: DEFAULT_ACCOUNT_ID });
    await sleep(QUIET_MS);
  } finally {
    clearInterval(timer);
  }
  expect(checked.status, "the default account was checked by a CLI").toBe("unknown");
  await expect.poll(() => launched.output().includes("check skipped (no CLI may run)"), { timeout: UI_MS }).toBe(true);
  expect([...spawned], "a claude child was spawned").toEqual([]);
  const shimLines = existsSync(shim.log) ? readFileSync(shim.log, "utf8").split("\n").filter((l) => l !== "") : [];
  expect(shimLines, "a Keychain lookup ran").toEqual([]);
  await shot(launched.page, t, "no-cli");
  evidence(t, { testSwitches: 0, scratchHome: true, checkSkipped: true, claudeChildren: spawned.size, keychainLookups: shimLines.length, status: checked.status });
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

/**
 * Claude's AskUserQuestion in Auto mode (a question asks in every mode): the card in the composer's
 * tray, a single choice with its preview, a multi-select with "Other", the answers handed back as
 * the tool's result, the answered line after a reload; then a skipped one.
 */
test("question-card-answers", async () => {
  test.setTimeout(TEST_MS);
  const t = "question-card-answers";
  const { page, launched, projectId, dataDir, project } = await setup();
  const thread = await createThread(page, projectId, "Question chat");
  await openThread(page, "Question chat");
  const from = await logLength(launched);
  await setWindowState(launched.app, { focused: false, visible: false });
  const turnId = await sendRpc(page, thread.id, "ask-question");
  // Notified as a question, under the approval switch.
  const n = await waitForNotification(launched.app, (x) => x.title === "Claude has a question", { from });
  expect(n.body).toBe(`Question chat · ${project}`);
  await setWindowState(launched.app, { focused: true, visible: true });
  const panel = panelOf(page, thread.id);
  const card = panel.getByTestId("question-card");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("approval-title")).toHaveText("Claude has 2 questions");
  await expect(panel.getByTestId("turn-awaiting-approval")).toHaveText("Waiting for your answer");
  // One question at a time.
  const shown = card.getByTestId("question");
  const option = (label: string) => shown.locator(`[data-testid="question-option"][data-label="${label}"]`);
  await expect(card.getByTestId("question-progress")).toHaveText("1 of 2");
  await expect(shown).toHaveCount(1);
  await expect(shown).toContainText("Which date library should we use?");
  await expect(card.getByTestId("question-next")).toBeDisabled();
  await expect(card.getByTestId("question-submit")).toHaveCount(0);
  await shot(page, t, "step-1");
  // A single choice moves on by itself.
  await option("luxon").click();
  await expect(card.getByTestId("question-progress")).toHaveText("2 of 2", { timeout: UI_MS });
  await expect(shown).toContainText("Which features should ship first?");
  // Back keeps the pick (and its preview); Next returns.
  await card.getByTestId("question-back").click();
  await expect(option("luxon")).toHaveAttribute("aria-checked", "true");
  await expect(shown.getByTestId("question-preview")).toContainText("DateTime.now()");
  await shot(page, t, "step-1-picked");
  await card.getByTestId("question-next").click();
  await expect(card.getByTestId("question-progress")).toHaveText("2 of 2");
  // The last question: Submit waits for an answer.
  await expect(card.getByTestId("question-submit")).toBeDisabled();
  await option("Sync").click();
  await option("Dark mode").click();
  await option("Other").click();
  await shown.getByTestId("question-other-input").fill("Offline");
  await shot(page, t, "card");
  await card.getByTestId("question-submit").click();
  await waitTurnEnd(dataDir, thread.id, turnId);
  const events = storedEvents(dataDir, thread.id).filter((e) => e.turnId === turnId);
  const answers = {
    "Which date library should we use?": "luxon",
    "Which features should ship first?": "Dark mode, Sync, Offline",
  };
  expect(events.find((e) => e.type === "approval-resolved")?.body).toMatchObject({ decision: "approve", answers });
  const result = events.find((e) => e.type === "tool-result")?.body as { output: string; isError: boolean };
  expect(result.isError).toBe(false);
  expect(result.output).toContain('"Which date library should we use?"="luxon"');
  expect(result.output).toContain('"Which features should ship first?"="Dark mode, Sync, Offline"');
  // Answered: the tray is gone, and the turn keeps the questions and answers, through a reload.
  await expect(panel.getByTestId("pending-approvals")).toHaveCount(0);
  const answered = panel.locator('[data-testid="approval-card"][data-question]');
  await openEndedSteps(panel);
  await expect(answered.getByTestId("approval-decision")).toHaveText("Answered");
  await expect(answered.getByTestId("question-answer")).toHaveText(["Library: luxon", "Features: Dark mode, Sync, Offline"]);
  await page.reload();
  await expect(panelOf(page, thread.id).getByTestId("turn-steps-toggle").first()).toBeVisible({ timeout: UI_MS });
  await openEndedSteps(panelOf(page, thread.id));
  await expect(panelOf(page, thread.id).locator('[data-testid="approval-card"][data-question]').getByTestId("question-answer")).toHaveCount(2, {
    timeout: UI_MS,
  });
  await shot(page, t, "answered");

  // Skipped: the agent is told so (a denied call), and the turn reads "Skipped".
  const skipThread = await createThread(page, projectId, "Skip chat");
  await openThread(page, "Skip chat");
  const skipTurn = await sendRpc(page, skipThread.id, "ask-question");
  await panelOf(page, skipThread.id).getByTestId("question-skip").click();
  await waitTurnEnd(dataDir, skipThread.id, skipTurn);
  const skipped = storedEvents(dataDir, skipThread.id).filter((e) => e.turnId === skipTurn);
  expect(skipped.find((e) => e.type === "approval-resolved")?.body).toMatchObject({ decision: "deny" });
  expect(skipped.find((e) => e.type === "approval-resolved")?.body.answers).toBeUndefined();
  expect((skipped.find((e) => e.type === "tool-result")?.body as { isError: boolean }).isError).toBe(true);
  await openEndedSteps(panelOf(page, skipThread.id));
  await expect(panelOf(page, skipThread.id).locator('[data-testid="approval-card"][data-question]').getByTestId("approval-decision")).toHaveText("Skipped");
  evidence(t, { answers, notified: n.title, skipped: true, survivesReload: true });
});

/**
 * Plan mode: a thread in Plan hands its plan over (ExitPlanMode) in a card; "Start with Auto" moves
 * the thread to Auto and lets the agent go on; "Revise" sends the owner's words back and the thread
 * stays in Plan.
 */
test("plan-card-approve-and-revise", async () => {
  test.setTimeout(TEST_MS);
  const t = "plan-card-approve-and-revise";
  const { page, launched, projectId, dataDir, project } = await setup();
  const thread = await createThread(page, projectId, "Plan chat", { permissionMode: "plan" });
  await openThread(page, "Plan chat");
  const panel = panelOf(page, thread.id);
  await expect(panel.getByTestId("permission-toggle")).toHaveText("Plan");
  const from = await logLength(launched);
  await setWindowState(launched.app, { focused: false, visible: false });
  const turnId = await sendRpc(page, thread.id, "plan-mode");
  const n = await waitForNotification(launched.app, (x) => x.title === "Claude's plan is ready", { from });
  expect(n.body).toBe(`Plan chat · ${project}`);
  await setWindowState(launched.app, { focused: true, visible: true });
  const card = panel.getByTestId("plan-card");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("approval-title")).toHaveText("Claude's plan");
  // A plan of numbered steps is drawn as steps, in plain words; the whole text stays in its turn.
  await expect(card.getByTestId("plan-text").getByRole("listitem")).toHaveCount(4);
  await expect(card.getByTestId("plan-text")).toContainText("an Export… menu item with a date range.");
  await expect(panel.getByTestId("turn-awaiting-approval")).toHaveText("Waiting for you to review the plan");
  await shot(page, t, "plan");
  await card.getByTestId("plan-approve-auto").click();
  await waitTurnEnd(dataDir, thread.id, turnId);
  const events = storedEvents(dataDir, thread.id).filter((e) => e.turnId === turnId);
  expect(events.find((e) => e.type === "approval-resolved")?.body).toMatchObject({ decision: "approve", mode: "auto" });
  expect((events.find((e) => e.type === "tool-result")?.body as { isError: boolean }).isError).toBe(false);
  // The thread went on in Auto.
  await expect(panel.getByTestId("permission-toggle")).toHaveText("Auto", { timeout: UI_MS });
  const decided = panel.locator('[data-testid="approval-card"][data-plan]');
  await openEndedSteps(panel);
  await expect(decided.getByTestId("approval-decision")).toHaveText("Plan approved · started");
  await decided.getByTestId("plan-toggle").click();
  await expect(decided.getByRole("heading", { name: "Add CSV export" })).toBeVisible();
  await shot(page, t, "approved");

  // Revise: the owner's words go back to the agent; the thread stays in Plan.
  const second = await createThread(page, projectId, "Revise chat", { permissionMode: "plan" });
  await openThread(page, "Revise chat");
  const panel2 = panelOf(page, second.id);
  const turn2 = await sendRpc(page, second.id, "plan-mode");
  const card2 = panel2.getByTestId("plan-card");
  await expect(card2).toBeVisible({ timeout: UI_MS });
  await card2.getByTestId("plan-revise").click();
  await expect(card2.getByTestId("plan-feedback-send")).toBeDisabled();
  await card2.getByTestId("plan-feedback-input").fill("Add JSON too");
  await shot(page, t, "revise");
  await card2.getByTestId("plan-feedback-send").click();
  await waitTurnEnd(dataDir, second.id, turn2);
  const revised = storedEvents(dataDir, second.id).filter((e) => e.turnId === turn2);
  expect(revised.find((e) => e.type === "approval-resolved")?.body).toMatchObject({ decision: "deny", feedback: "Add JSON too" });
  const result = revised.find((e) => e.type === "tool-result")?.body as { output: string; isError: boolean };
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Add JSON too");
  await expect(panel2.getByTestId("permission-toggle")).toHaveText("Plan");
  const sentBack = panel2.locator('[data-testid="approval-card"][data-plan]');
  await openEndedSteps(panel2);
  await expect(sentBack.getByTestId("approval-decision")).toHaveText("Plan sent back");
  await expect(sentBack.getByTestId("plan-feedback")).toHaveText("“Add JSON too”");
  evidence(t, { approvedMode: "auto", feedbackReached: true, notified: n.title });
});

/**
 * Settings › Power: the Mac is kept awake while Claude works (a turn running), a grace after it
 * stops, never under "Never", always under "Always". (The sidebar's cup left with Sidebar panel
 * v2, 2026-12-13: the design's footer has no keep-awake mark; Settings › Power holds it.)
 */
test("keep-awake-modes", async () => {
  test.setTimeout(TEST_MS);
  const t = "keep-awake-modes";
  const { page, projectId, dataDir } = await setup();
  const settings = await openSettings(page);
  const now = settings.getByTestId("keep-awake-now");
  await expect(settings.getByTestId("keep-awake-mode")).toHaveText("While Claude is working");
  await expect(now).toHaveText("Not keeping the Mac awake now");
  // A turn runs: awake.
  const thread = await createThread(page, projectId, "Awake chat");
  const turnId = await sendRpc(page, thread.id, "hang");
  await expect(now).toHaveText("Keeping the Mac awake now", { timeout: UI_MS });
  await shot(page, t, "working");
  // It stops: still awake for the grace (two minutes), so a queued turn does not find it asleep.
  await rawRpc(page, "InterruptTurn", { threadId: thread.id });
  await waitTurnEnd(dataDir, thread.id, turnId);
  await sleep(1_000);
  await expect(now).toHaveText("Keeping the Mac awake now");
  // Never: asleep at once. Always: awake at once, with nothing running.
  await settings.getByTestId("keep-awake-mode").click();
  await page.getByTestId("keep-awake-off").click();
  await expect(now).toHaveText("Not keeping the Mac awake now", { timeout: UI_MS });
  await settings.getByTestId("keep-awake-mode").click();
  await page.getByTestId("keep-awake-always").click();
  await expect(now).toHaveText("Keeping the Mac awake now", { timeout: UI_MS });
  await shot(page, t, "always");
  // The design's sidebar footer has no keep-awake mark.
  await expect(page.getByTestId("keep-awake-mark")).toHaveCount(0);
  evidence(t, { whileWorking: true, grace: true, off: true, always: true });
});

test("notify-approval-by-toolcall", async () => {
  // T6 carry (I3): approvals are keyed by tool call. Two consecutive approvals on one thread:
  // answering the first closes only its notification, never the second's, and no resolved
  // approval reaches a summary.
  test.setTimeout(TEST_MS);
  const t = "notify-approval-by-toolcall";
  const { page, launched, projectId, dataDir } = await setup();
  const thread = await createThread(page, projectId, "Two approvals", { permissionMode: "ask" });
  const from = await logLength(launched);
  await sendRpc(page, thread.id, "ask-bash-twice");
  const n1 = await waitForNotification(launched.app, (x) => x.title === COPY.approval, { from });
  await openThread(page, "Two approvals");
  await page.getByTestId("approval-approve").first().click();
  await expect.poll(async () => (await notifyLog(launched.app)).find((x) => x.id === n1.id)?.closedAt !== undefined, { timeout: UI_MS }).toBe(true);
  const n2 = await waitForNotification(launched.app, (x) => x.title === COPY.approval && x.id !== n1.id, { from });
  await sleep(QUIET_MS);
  expect((await notifyLog(launched.app)).find((x) => x.id === n2.id)?.closedAt, "the second approval's notification was closed").toBeUndefined();
  await shot(page, t, "second-open");
  await page.getByTestId("approval-approve").last().click();
  await expect.poll(async () => (await notifyLog(launched.app)).find((x) => x.id === n2.id)?.closedAt !== undefined, { timeout: UI_MS }).toBe(true);
  await waitTurnEnd(dataDir, thread.id);
  const all = await notificationsSince(launched.app, from);
  expect(all.filter(isSummary)).toHaveLength(0);
  await shot(page, t, "both-answered");
  evidence(t, { approvals: 2, firstClosedOnItsAnswer: true, secondStayedOpen: true, secondClosedOnItsAnswer: true, summaries: 0 });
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
    const got = (await quietThen(page, launched, from)).filter((x) => forChat(x, "Visible chat"));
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
  await openThread(page, "Open thread");
  let from = await logLength(launched);
  await waitTurnEnd(dataDir, t2.id, await sendRpc(page, t2.id, "done"));
  const n2 = await waitForNotification(launched.app, (x) => forChat(x, "Closed chat"), { from });
  await clickNotification(launched.app, n2.id);
  await expect(tabOf(page, t2.id)).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  await shot(page, t, "chat-focused");

  // A card's chat opens beside its board when the board is open (phase 6): open it first.
  await openBoardViaKey(page, projectId);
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
  const stale = await waitForNotification(launched.app, (x) => forChat(x, "Open thread"), { from });
  const pid = await appServerPid(page);
  process.kill(pid, "SIGKILL");
  await expect.poll(async () => appServerPid(page).catch(() => pid), { timeout: 30_000 }).not.toBe(pid);
  await connected(page, 30_000);
  const activeBefore = await page.locator('[data-testid="dock-tab"][data-active="true"]').getAttribute("data-thread-id");
  // Review M6: the entry must still be live in the main, or the click is a sink no-op that never
  // reaches the respawned server.
  expect((await notifyLog(launched.app)).find((x) => x.id === stale.id)?.closedAt).toBeUndefined();
  expect(await liveNotifications(launched.app)).toBeGreaterThan(0);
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
    // A finished turn that wrote a reply is titled with its chat's name ("r2 done"), not the fixed title.
    if (key === "turnCompleted") expect(got.some((x) => /^r\d+ done/.test(x))).toBe(false);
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
  const silent = await waitForNotification(launched.app, (x) => forChat(x, "silent done"), { from });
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
  await waitForNotification(launched.app, (x) => forChat(x, "Privacy chat"), { from });
  const got = await quietThen(page, launched, from);
  // Review M10: the canaries really are in what the thread stored, so their absence below means something.
  const stored = JSON.stringify(storedEvents(dataDir, thread.id));
  for (const c of all) expect(stored, `premise: ${c.slice(0, 24)}… stored`).toContain(c);
  for (const n of got) for (const c of all) expect(`${n.title}\n${n.body}`).not.toContain(c);
  // The finished turn quotes its last reply ("Done."), never the prompt its first reply echoed.
  expect(got.find((n) => n.title === "Privacy chat")?.body).toBe('Claude replied: "Done."');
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
  // Review I1: T6 prints n = every suppressed notification and k = the approvals among them.
  const total = Number(m[1]);
  const approvals = m[2] === undefined ? 0 : Number(m[2]);
  return { updates: total - approvals, approvals };
};

/**
 * Review I2: closes every recorded notification still open (as clicks: the main closes it and the
 * server releases its target), then waits until the notifier holds no target and no timer.
 */
async function drainNotifier(launched: Launched): Promise<{ timers: number; targets: number }> {
  for (const n of await notifyLog(launched.app)) if (n.closedAt === undefined) await clickNotification(launched.app, n.id);
  let last = { timers: -1, targets: -1 };
  await expect
    .poll(
      async () => {
        last = (await p9Diag(launched.page)).notify;
        return last.timers === 0 && last.targets === 0;
      },
      { timeout: NOTIFY_WINDOW_MS + UI_MS, intervals: [250] },
    )
    .toBe(true)
    .catch(() => undefined);
  return last;
}

test("notify-burst-4-chats", { tag: PERF_TAG }, async () => {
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
  // Review M4: T6's literal expectation, not only the model's: each chat's first turn shows, every
  // later one falls inside its 3 s cooldown, so 4 shown and no summary.
  expect(got.filter((n) => !isSummary(n))).toHaveLength(BURST_THREADS);
  expect(summaries).toHaveLength(0);
  await shot(page, t, "burst");

  const drained = await drainNotifier(launched);
  const overCap = drained.timers + drained.targets + Math.max(0, drained.targets - NOTIFY_TARGETS_MAX);
  recordP9Perf(t, "NOTIFY_TIMERS_AFTER_IDLE", overCap, NOTIFY_TIMERS_AFTER_IDLE, { hard: true, measured: drained });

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
  const drainedAfter50 = await drainNotifier(launched);
  recordP9Perf(t, "NOTIFY_TIMERS_AFTER_IDLE.after50", drainedAfter50.timers + drainedAfter50.targets, NOTIFY_TIMERS_AFTER_IDLE, { hard: true, measured: drainedAfter50 });
  expect(shownTotal).toBeGreaterThanOrEqual(MAIN_NOTIFICATIONS_SHOWN);
  await shot(page, t, "closed-all");
  evidence(t, { burstMs, shown: got.length, summaries: summaries.length, model, summary, drained, drainedAfter50, variant: { shown: variant.length, model: vModel, summary: summaryCounts(vSummary!) }, mainShownTotal: shownTotal });
});

test("notify-latency", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "notify-latency";
  const { page, launched, projectId, dataDir } = await setup();
  const threads = await Promise.all(Array.from({ length: LATENCY_THREADS }, (_, i) => createThread(page, projectId, `latency ${i}`)));
  const latencies: number[] = [];
  for (let i = 0; i < NOTIFY_LATENCY_TURNS; i++) {
    const th = threads[i % LATENCY_THREADS]!;
    const from = await logLength(launched);
    const end = await waitTurnEnd(dataDir, th.id, await sendRpc(page, th.id, "done"));
    const n = await waitForNotification(launched.app, (x) => forChat(x, `latency ${i % LATENCY_THREADS} `), { from });
    latencies.push(n.at - Date.parse(end.at));
    // Paced from the notification itself, not the send: a slow turn followed by a fast one must
    // not put 5 notifications in one rate window (they would be summarised, not measured).
    await sleep(Math.max(0, n.at + LATENCY_PACE_MS - Date.now()));
  }
  recordP9Perf(t, "NOTIFY_LATENCY_P95_MS", percentile(latencies, 95), NOTIFY_LATENCY_P95_MS, { measured: { turns: latencies.length, medianMs: median(latencies), maxMs: Math.max(...latencies) } });
  await shot(page, t, "done");
  evidence(t, { turns: latencies.length, p95Ms: percentile(latencies, 95) });
});

test("presence-idle", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const t = "presence-idle";
  const { page, projectId } = await setup();
  await createThread(page, projectId, "Idle one");
  await createThread(page, projectId, "Idle two");
  await openThread(page, "Idle one");
  await openThread(page, "Idle two");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  // Review M5: every frame of the WatchShellEvents stream counts, so its request id is learnt from
  // the renderer's own Request, sent again on a reload with CDP already listening.
  const shellIds = new Set<string>();
  let presence = 0;
  let shell = 0;
  const frames = (payload: string): Record<string, unknown>[] => {
    try {
      const parsed = JSON.parse(payload) as unknown;
      return (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
    } catch {
      return [];
    }
  };
  cdp.on("Network.webSocketFrameSent", (e: { response: { payloadData: string } }) => {
    for (const f of frames(e.response.payloadData)) {
      if (f._tag === "Request" && f.tag === "WatchShellEvents") shellIds.add(String(f.id));
      if (f._tag === "Request" && f.tag === "ReportPresence") presence += 1;
    }
  });
  cdp.on("Network.webSocketFrameReceived", (e: { response: { payloadData: string } }) => {
    for (const f of frames(e.response.payloadData)) if (f._tag === "Chunk" && shellIds.has(String(f.requestId))) shell += 1;
  });
  await page.reload();
  await connected(page);
  await expect.poll(() => shellIds.size, { timeout: UI_MS }).toBeGreaterThan(0);
  await sleep(PRESENCE_SETTLE_MS * 2);
  presence = 0;
  shell = 0;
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
  await openBoardViaKey(page, projectId);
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

  // Review M1: one slot, and a second B card queued behind the failing one. After the login failure
  // the queued B card must not start in its place (its account needs login; nothing re-queues).
  await rpcValue(page, "SetBoardSettings", { maxRunning: 1 });
  const c2 = await rpcCard(page, projectId, "auth-failed on B", { accountId: b.id });
  const c3 = await rpcCard(page, projectId, "done queued on B", { accountId: b.id });
  await rpcMove(page, c2.id, "in_progress", 0);
  await rpcMove(page, c3.id, "in_progress", 1);
  const d2 = await waitCard(page, c2.id, (x) => x.lastError === ACCOUNT_LOGIN_LAST_ERROR);
  expect(d2.card.column).toBe("in_progress");
  expect(d2.runs).toHaveLength(1);
  await expect(page.getByTestId("board-card").filter({ hasText: "auth-failed on B" })).toContainText(ACCOUNT_LOGIN_LAST_ERROR, { timeout: UI_MS });
  await sleep(QUIET_MS);
  expect((await cardDetail(page, c2.id)).runs).toHaveLength(1);
  const d3 = await cardDetail(page, c3.id);
  expect(d3.runs.filter((r) => r.turnId !== null), "the queued B card started in the failed card's place").toHaveLength(0);
  expect(d3.card.threadId).toBeNull();
  const calls = (await p9Diag(page)).agentCallsByAccount;
  expect((calls[b.id] ?? 0) - (callsBefore[b.id] ?? 0)).toBe(2);
  expect((calls[DEFAULT_ACCOUNT_ID] ?? 0) - (callsBefore[DEFAULT_ACCOUNT_ID] ?? 0)).toBe(0);
  await shot(page, t, "needs-login-badge");
  evidence(t, { ranOnB: true, cardAccountDisabled: true, failedCardColumn: d2.card.column, failedRuns: 1, queuedBCardStarted: false, agentCallsOnB: 2, agentCallsOnDefault: 0 });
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
  type Summary = {
    tiles: { today: Totals };
    byAccount: { accountId: string; totals: Totals; models?: { agent: string; model: string; totals: Totals }[] }[];
    rateLimits: { accountId: string; window: string; usedPct: number | null }[];
  };
  const all = await rpcValue<Summary>(page, "GetUsageSummary", { timeZone: tz, endDay, range: "today" });
  const byId = Object.fromEntries(all.byAccount.map((r) => [r.accountId, r.totals]));
  expect(byId[a.id]).toMatchObject({ turns: 1, inputTokens: 3300, outputTokens: 400, costUsd: 0.0125 });
  expect(byId[b.id]).toMatchObject({ turns: 1, inputTokens: 7500, outputTokens: 900, costUsd: 0.0375 });
  // P8c: account × model, each account lists only the models its own turns used.
  const modelsOf = (id: string) => all.byAccount.find((r) => r.accountId === id)?.models?.map((m) => `${m.agent}:${m.model}`);
  expect(modelsOf(a.id)).toEqual(["claude:claude-sonnet-4-6"]);
  expect(modelsOf(b.id)).toEqual(["claude:claude-opus-4-7"]);
  const onlyB = await rpcValue<Summary>(page, "GetUsageSummary", { timeZone: tz, endDay, range: "today", accountId: b.id });
  expect(onlyB.tiles.today).toMatchObject({ turns: 1, inputTokens: 7500, outputTokens: 900 });
  const limits = Object.fromEntries(all.rateLimits.filter((r) => r.window === "five_hour").map((r) => [r.accountId, r.usedPct]));
  expect(limits).toEqual({ [a.id]: 21, [b.id]: 87 });

  await openUsageFromStatusBar(page);
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  const breakdown = page.getByTestId("usage-by-account");
  await expect(breakdown).toContainText("A");
  await expect(breakdown).toContainText("B");
  // P8c: an account's row names its own models, not every model its provider's turns used.
  await expect(breakdown.locator(`[data-account-id="${a.id}"]`).locator("[data-label]")).toHaveAttribute("title", /sonnet/i);
  await expect(breakdown.locator(`[data-account-id="${a.id}"]`).locator("[data-label]")).not.toHaveAttribute("title", /opus/i);
  await expect(breakdown.locator(`[data-account-id="${b.id}"]`).locator("[data-label]")).toHaveAttribute("title", /opus/i);
  await expect(breakdown.locator(`[data-account-id="${b.id}"]`).locator("[data-label]")).not.toHaveAttribute("title", /sonnet/i);
  // A plan limits card per account, the share LEFT.
  await expect(page.getByTestId(`rate-limits-account-${b.id}`)).toContainText("13% left");
  await expect(page.getByTestId(`rate-limits-account-${a.id}`)).toContainText("79% left");
  await expect(page.getByTestId(`rate-limits-account-${b.id}`).locator('[data-window="five_hour"]')).toHaveAttribute("data-tone", "danger");
  await expect(page.getByTestId(`rate-limits-account-${a.id}`).locator('[data-window="five_hour"]')).toHaveAttribute("data-tone", "success");
  // The status bar's usage chip shows the SELECTED account (the default, which ran no turn here):
  // "—", never A's or B's numbers. Selecting B shows B's.
  await expect(page.getByTestId("usage-five-hour-text")).toHaveText("—");
  await rpcValue(page, "SetDefaultAccount", { kind: "claude", accountId: b.id });
  await expect(page.getByTestId("usage-five-hour-text")).toHaveText("13%", { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-account-name")).toHaveText("B");
  await shot(page, t, "all-accounts");
  await page.getByTestId("usage-account-filter").click();
  await page.getByRole("option", { name: "B" }).click();
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "filtered-b");
  evidence(t, { byAccount: { A: byId[a.id], B: byId[b.id] }, filteredToB: onlyB.tiles.today, rateLimitsFiveHour: { A: 21, B: 87 } });
});

test("usage-migration-backfill", { tag: PERF_TAG }, async () => {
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
  await openUsageFromStatusBar(after.page);
  await expect(after.page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(after.page, t, "migrated");
  evidence(t, { turns: USAGE_HISTORY.turns, totalsEqual: true, rowsNotOnDefault: 0, rateLimitSurvived: true, migrationMs });
});

test("perf-usage-10k-accounts", { tag: PERF_TAG }, async () => {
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
  await openUsageFromStatusBar(page);
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  await shot(page, t, "panel");
  evidence(t, { turns: USAGE_HISTORY.turns, accounts: totals.map((x) => ({ turns: x.turns })), unfilteredMaxMs: Math.max(...unfiltered), filteredMaxMs: Math.max(...filtered) });
});

test("settings-open-close-20", { tag: PERF_TAG }, async () => {
  test.setTimeout(LONG_TEST_MS);
  const t = "settings-open-close-20";
  const { page } = await setup();
  const closeSettings = async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  };
  await openSettings(page);
  await closeSettings();
  // Base and end are read with the renderer at rest: full run 5 (2026-12-02) read the base at
  // 10.0 MB, before the post-launch highlighter preload took the idle heap to 24.2 MB, and charged
  // that climb to the cycles (6.7 MB). From rest, 20 cycles add ~1.5 MB and 100 add ~2.3 MB.
  const baseCounters = await rendererAtRest(page);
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
  const after = await rendererAtRest(page);
  const afterDiag = await p9RendererDiag(page);
  recordP9Perf(t, "LEAK_LISTENERS_SLACK", after.jsEventListeners - baseCounters.jsEventListeners, LEAK_LISTENERS_SLACK, { hard: true });
  recordP9Perf(t, "LEAK_NODES_SLACK", after.nodes - baseCounters.nodes, LEAK_NODES_SLACK, { hard: true });
  recordP9Perf(t, "LEAK_HEAP_SLACK_BYTES", after.heapUsed - baseCounters.heapUsed, LEAK_HEAP_SLACK_BYTES, { hard: true });
  expect(afterDiag).toEqual(baseDiag);
  recordP9Perf(t, "SETTINGS_CYCLES", SETTINGS_CYCLES, SETTINGS_CYCLES, { informational: true });
  await shot(page, t, "after-cycles");
  evidence(t, { opens, cycles: SETTINGS_CYCLES, counters: { before: baseCounters, after }, rendererDiag: { before: baseDiag, after: afterDiag } });
});
