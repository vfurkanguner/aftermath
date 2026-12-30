import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page } from "@playwright/test";
import { gitScratch, streamValues } from "./board";
import { HOME_GITCONFIG, launchApp, makeTempRoot, removeTempRoot, type Launched } from "./launch";
import { rawRpc, rpcSession, type RpcDetailedExit } from "./observe";
import { median, percentile, rendererCounters, type RendererCounters } from "./perf";
import { outsideScratchRoot } from "./outside-scratch";
import { createReporter, mergePerf, perfOk, type PerfMetric } from "./report";
import { addDaysTo, localTimeIso, seedUsageTurns, type SeedTurn } from "./usage";
import { mulberry32, USAGE_HISTORY, USAGE_SERVER_QUERY_MAX_MS } from "./usage-perf";
import { target } from "./target";

/*
 * Phase 9 helpers: the scratch home every launch runs on, accounts and settings through the
 * page's own RPC client, the scripted agent's echo of the adapter's options, turn waits read from
 * the app's SQLite file, the per-account 10k usage seed and the budget constants.
 *
 * Safety (Global Constraints): every launch passes `home` (launchApp sets HOME, XDG_CONFIG_HOME,
 * GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM=1 from it). The owner's real `~/.claude` is only ever
 * `lstat`ed, read-only, by `ownerClaudeStat`. The default account is never spawned: the scripted
 * agent never spawns a CLI, and the fake-API tier refuses the default account.
 * Evidence holds booleans, counts, modes, hashes and scratch-relative paths only.
 */

const here = dirname(fileURLToPath(import.meta.url));

export const PHASE = "phase-9";
export const p9 = createReporter(PHASE);

/** The phase-9 fixtures (the first word of a message picks `<word>.json`; `echo.json` is the fallback). */
export const P9_FIXTURES_DIR = resolve(here, "../fixtures/agent/phase-9");
/** `AFTERMATH_TEST_ACCOUNT_CLI`: prints its config dir, argv and env key names; exits with `.fake-status`. */
export const FAKE_CLAUDE_AUTH = resolve(here, "../fixtures/bin/fake-claude-auth.sh");
export const FAKE_STATUS_FILE = ".fake-status";
/**
 * The "outside" dir of the real-seatbelt tests: below `e2e/test-results` (git-ignored), or
 * `/Users/Shared/aftermath-e2e` when the checkout itself is under the home or a temp root (a card's
 * worktree), so outside BOTH temp roots (`os.tmpdir()` and `/private/tmp`, which the sandbox lets
 * Bash write, R6), outside the scratch home's caches and never under the owner's home.
 */
export const OUTSIDE_ROOT = outsideScratchRoot("phase-9-outside");

// ---------------------------------------------------------------- names (mirror the contracts)

export const DEFAULT_ACCOUNT_ID = "claude-default";
/** The seeded name, and how the UI says it. */
export const DEFAULT_ACCOUNT_STORED_NAME = "Claude (default)";
export const DEFAULT_ACCOUNT_NAME = "Claude";
export const ACCOUNT_NAME_MAX = 40;
export const ACCOUNTS_MAX = 8;
export const SHARED_SETUP_ENTRIES = ["CLAUDE.md", "settings.json", "agents", "commands", "skills", "hooks", "output-styles", "plugins"] as const;
/** What `seedHome` creates; the other shared entries stay `absent`. */
export const SEEDED_ENTRIES = ["CLAUDE.md", "settings.json", "agents", "commands", "skills"] as const;
export const UNSEEDED_ENTRIES = ["hooks", "output-styles", "plugins"] as const;
export const NEVER_LINKED = [".credentials.json", ".claude.json", "projects"] as const;
export const FAKE_API_KEY = "aftermath-e2e-fake-key";
export const CREDENTIAL_ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const;
export const SETTING_SOURCES = ["user", "project", "local"] as const;
/** `CACHE_WRITE_DIRS` (relative to the server's home) and `TEMP_WRITE_DIRS`. */
export const CACHE_WRITE_DIRS = [".cache", "Library/Caches", "Library/pnpm", ".local/share/pnpm"] as const;
export const TEMP_WRITE_DIRS = [tmpdir(), "/private/tmp"] as const;
export const NOTIFY_WINDOW_MS = 10_000;
export const NOTIFY_MAX_PER_WINDOW = 4;
export const NOTIFY_THREAD_COOLDOWN_MS = 3_000;
export const NOTIFY_TARGETS_MAX = 64;
export const MAIN_NOTIFICATIONS_MAX = 16;
export const NOTIFY_DEFAULTS = { enabled: true, approval: true, turnCompleted: true, turnFailed: true, sound: true, when: "background-or-hidden" } as const;
export type NotifyPrefs = { enabled: boolean; approval: boolean; turnCompleted: boolean; turnFailed: boolean; sound: boolean; when: "background" | "background-or-hidden" };

/** R5's fixed copy. */
export const COPY = {
  approval: "Claude needs your approval",
  completed: "Claude finished",
  movedToReview: "Ready for code review",
  failed: "Claude stopped with an error",
  loginRequired: "Account needs login",
  testTitle: "Aftermath",
  testBody: "Notifications are on.",
} as const;
/** T6's summary: n = every suppressed notification, k = the approvals among them (so updates = n − k). */
export const SUMMARY_TEXT = /^(\d+) more updates?(?: · (\d+) needs? approval)?$/;
export const ACCOUNT_REMOVED_TEXT = "This thread's account was removed.";
export const SANDBOX_UNAVAILABLE_TEXT = "The Bash sandbox could not start. This chat can be switched to Unsandboxed.";
export const ACCOUNT_LOGIN_LAST_ERROR = "Account needs login";

// ---------------------------------------------------------------- budgets (Global Constraints table)

export const NOTIFY_LATENCY_P95_MS = 250;
export const NOTIFY_LATENCY_TURNS = 20;
/** H */
export const NOTIFY_BURST_SHOWN_MAX = NOTIFY_MAX_PER_WINDOW + 1;
/** H: the summary's counts equal the suppressed events (exact, so the budget is a 0 difference). */
export const NOTIFY_SUMMARY_COUNT_EXACT = 0;
/** H */
export const PRESENCE_IDLE_FRAMES = 0;
/** H */
export const SHELL_EVENTS_IDLE_FRAMES = 0;
export const IDLE_WINDOW_MS = 5_000;
/** H */
export const NOTIFY_TIMERS_AFTER_IDLE = 0;
/** H */
export const MAIN_NOTIFICATIONS_LIVE = 0;
export const MAIN_NOTIFICATIONS_SHOWN = 50;
export const TURN_SETUP_MAX_MS = 5;
export const TURN_SETUP_TURNS = 20;
/** H (phase 5b's), unfiltered and filtered. */
export { USAGE_SERVER_QUERY_MAX_MS };
export const USAGE_SERVER_QUERIES = 10;
export const ACCOUNT_MIGRATION_10K_MAX_MS = 2_000;
export const SETTINGS_OPEN_MAX_MS = 300;
export const SETTINGS_OPEN_ROUNDS = 5;
export const SETTINGS_CYCLES = 20;
/** H */
export const LEAK_LISTENERS_SLACK = 10;
export const LEAK_NODES_SLACK = 500;
export const LEAK_HEAP_SLACK_BYTES = 4_194_304;
/** The 10k-turn history over three accounts (phase 5b's generator and shape). */
export const USAGE_10K_ACCOUNTS = 3;
export { USAGE_HISTORY, median, percentile };

/**
 * Records one metric through phase 8's single perf writer (`mergePerf`, A24) and expects it
 * within budget (soft, so one miss still records every row). `hard` is the plan's H.
 */
export function recordP9Perf(
  test: string,
  metric: string,
  value: number | null,
  budget: number | null,
  opts: { hard?: boolean; informational?: true; measured?: Record<string, unknown> } = {},
): void {
  const row: PerfMetric = {
    value,
    budget,
    ok: perfOk(value, budget, opts.informational === true),
    hard: opts.hard === true,
    ...(opts.informational ? { informational: true as const } : {}),
  };
  mergePerf(PHASE, test, { [metric]: row }, opts.measured ?? {});
  if (opts.informational) return;
  expect.soft(value, `${test}.${metric} was not measured`).not.toBeNull();
  if (value !== null && budget !== null) expect.soft(value, `${test}.${metric} = ${value} over budget ≤ ${budget}`).toBeLessThanOrEqual(budget);
}

// ---------------------------------------------------------------- scratch home

export type Canary = { rel: string; path: string; size: number; mtimeMs: number; mode: number };
export type ScratchHome = {
  /** The temp root holding the home (and, for dev/payload launches, the data dir). */
  root: string;
  home: string;
  claudeDir: string;
  /** Where the app keeps its data for this home (dev/payload: `<root>/data`; packaged: below the home). */
  dataDir: string;
  canaries: Canary[];
  cleanup: () => void;
};

const CANARY_BYTES = 64;
const CANARY_MODE = 0o000;
const SEED_FILES: Readonly<Record<string, string>> = {
  "CLAUDE.md": "# Scratch CLAUDE.md (Aftermath phase 9 E2E)\n",
  "settings.json": `${JSON.stringify({ $comment: "scratch settings (Aftermath phase 9 E2E)" }, null, 2)}\n`,
  "skills/demo/SKILL.md": "---\nname: demo\ndescription: scratch skill\n---\n",
};
const SEED_DIRS = ["agents", "commands"] as const;
/** The credential canaries: random bytes, mode 000; only their size and mtime are ever read. */
const CANARY_FILES = [".claude/.credentials.json", ".claude/.claude.json", ".claude.json"] as const;
const PACKAGED_DATA_SUBPATH = "Library/Application Support/Aftermath";

/**
 * A fresh scratch home for ONE test: `~/.claude` with CLAUDE.md, settings.json, skills/demo,
 * agents/ and commands/ (hooks, output-styles and plugins deliberately absent), the mode-000
 * credential canaries, and phase 6's scratch gitconfig copied to `~/.gitconfig` (A13).
 */
export function seedHome(opts: { under?: string } = {}): ScratchHome {
  // `under`: a root outside both temp roots (review I3), so a refusal can only come from its own rule.
  let made: { root: string; dataDir: string };
  if (opts.under === undefined) made = makeTempRoot();
  else {
    mkdirSync(opts.under, { recursive: true });
    const root = mkdtempSync(join(opts.under, "home-"));
    made = { root, dataDir: join(root, "data") };
  }
  const home = join(made.root, "home");
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  for (const [rel, body] of Object.entries(SEED_FILES)) {
    mkdirSync(dirname(join(claudeDir, rel)), { recursive: true });
    writeFileSync(join(claudeDir, rel), body);
  }
  for (const dir of SEED_DIRS) mkdirSync(join(claudeDir, dir), { recursive: true });
  copyFileSync(gitScratch().gitconfig, join(home, HOME_GITCONFIG));
  const canaries: Canary[] = [];
  for (const rel of CANARY_FILES) {
    const path = join(home, rel);
    writeFileSync(path, randomBytes(CANARY_BYTES));
    chmodSync(path, CANARY_MODE);
    canaries.push({ rel, path, ...canaryStat(path) });
  }
  const dataDir = target() === "packaged" ? join(home, PACKAGED_DATA_SUBPATH) : made.dataDir;
  return {
    root: made.root,
    home,
    claudeDir,
    dataDir,
    canaries,
    cleanup: () => (opts.under === undefined ? removeTempRoot(made.root) : rmSync(made.root, { recursive: true, force: true })),
  };
}

/** `lstat` only: size, mtime and permission bits (never the contents). */
export function canaryStat(path: string): { size: number; mtimeMs: number; mode: number } {
  const st = lstatSync(path);
  return { size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
}

/** Each canary still mode 000 with its size and mtime unchanged. */
export function canariesUntouched(h: ScratchHome): { rel: string; untouched: boolean; mode: string }[] {
  return h.canaries.map((c) => {
    const now = canaryStat(c.path);
    return { rel: c.rel, untouched: now.size === c.size && now.mtimeMs === c.mtimeMs && now.mode === CANARY_MODE, mode: now.mode.toString(8).padStart(3, "0") };
  });
}

/** `<home>`-relative spelling of a path inside the scratch root (evidence never holds absolute paths). */
export const scratchRel = (h: ScratchHome, path: string): string =>
  path.startsWith(`${h.root}/`) ? `<scratch>/${path.slice(h.root.length + 1)}` : path.startsWith(`${realpathSync(h.root)}/`) ? `<scratch>/${path.slice(realpathSync(h.root).length + 1)}` : "<outside scratch>";

/**
 * Every symlink below `dir` with its target (review M2: instead of touching the owner's real
 * `~/.claude`, prove every link the app made points into the scratch home's `.claude`).
 * Electron's own profile dir (`<dataDir>/electron`) is skipped: its `Singleton*` lock links point
 * at a host-pid name or a socket, never at a file, and are not links the app made.
 */
const ELECTRON_PROFILE_DIR = "electron";
export function symlinksBelow(dir: string): { path: string; target: string }[] {
  const out: { path: string; target: string }[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(d, name);
      if (d === dir && name === ELECTRON_PROFILE_DIR) continue;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.push({ path: p, target: readlinkSync(p) });
      else if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

/** A fresh "outside" dir (see `OUTSIDE_ROOT`); asserts it is under neither temp root. */
export function makeOutsideDir(): string {
  mkdirSync(OUTSIDE_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OUTSIDE_ROOT, "out-"));
  const real = realpathSync(dir);
  for (const t of TEMP_WRITE_DIRS) {
    const root = realpathSync(t);
    if (real === root || real.startsWith(`${root}/`)) throw new Error(`the outside dir sits under a temp root (${root})`);
  }
  if (real.startsWith(`${realpathSync(homedir())}/`)) throw new Error("the outside dir sits under the owner's home");
  return dir;
}

/**
 * The shell body of a logging `security` shim (exit 44 = "not found"). It logs EVERY invocation:
 * the subcommand and the `-s` (service), `-l` (label) and `-a` (account) values, tab-separated,
 * never a password (review M-c). Shared by every CLI-spawning launch.
 */
export const securityShimScript = (log: string): string =>
  [
    "#!/bin/sh",
    'sub="$1"; s=""; l=""; a=""',
    'while [ $# -gt 0 ]; do case "$1" in -s) s="$2";; -l) l="$2";; -a) a="$2";; esac; shift; done',
    `printf 'cmd=%s\\ts=%s\\tl=%s\\ta=%s\\tcfg=%s\\n' "$sub" "$s" "$l" "$a" "$CLAUDE_CONFIG_DIR" >> ${JSON.stringify(log)}`,
    "exit 44",
    "",
  ].join("\n");

/** A logging `security` shim: put its dir first on PATH of any CLI-spawning launch. */
export function securityShim(root: string): { dir: string; log: string } {
  const dir = join(root, "security-shim");
  const log = join(root, "security-shim.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "security"), securityShimScript(log), { mode: 0o755 });
  return { dir, log };
}

/** The only `security` subcommands a test CLI may run, each on one named, hashed item. */
const ALLOWED_SUBCOMMANDS = ["find-generic-password", "add-generic-password", "delete-generic-password"];
/** A per-config-dir item: `Claude Code-<8 hex>` or `Claude Code-credentials-<8 hex>` (never the bare default). */
const HASHED_CLAUDE_ITEM = /^Claude Code(?:-credentials)?-[0-9a-f]{8}$/;
/** The default account's items (no config dir). */
const DEFAULT_CLAUDE_ITEM = /^Claude Code(?:-credentials)?$/;

/**
 * Allow-list check of every `security` call the shim logged: the subcommand must be one of
 * `ALLOWED_SUBCOMMANDS` (a flag-first form such as `security -i` or `-v dump-keychain` logs the
 * flag as the subcommand and fails), and the call must name a hashed item by `-s`; a nameless
 * lookup fails. Returns a redacted summary.
 *
 * `defaultAccount`: the launch also has the default account, which has no config dir and so reads the
 * bare item. Such a call passes only when its CLI ran with no `CLAUDE_CONFIG_DIR` and only looks
 * (`find`); a CLI of any other account that asks for the bare item still fails.
 */
export function expectHashedKeychainOnly(log: string, opts: { defaultAccount?: true } = {}): string[] {
  let lines: string[] = [];
  try {
    lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    lines = [];
  }
  const out: string[] = [];
  for (const line of lines) {
    const f = Object.fromEntries(line.split("\t").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
    expect(ALLOWED_SUBCOMMANDS, `security subcommand not allowed: ${f.cmd}`).toContain(f.cmd);
    if (opts.defaultAccount === true && f.cfg === "" && f.cmd === "find-generic-password" && DEFAULT_CLAUDE_ITEM.test(f.s ?? "") && (f.l ?? "") === "") continue;
    expect(f.s ?? "", "a security call without a hashed -s item").toMatch(HASHED_CLAUDE_ITEM);
    if ((f.l ?? "") !== "") expect(f.l, "a security label that is not a hashed item").toMatch(HASHED_CLAUDE_ITEM);
    out.push(`${f.cmd}:<hashed item>`);
  }
  return out;
}

/** The first PATH entry of a live process (read locally, never recorded). */
export function pathHeadOf(pid: number): string | undefined {
  const out = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return /(?:^| )PATH=([^: ]*)/.exec(out)?.[1];
}

/** Bash that prints `DENIED:<k>` only when `cmd` failed with EPERM ("Operation not permitted"). */
export const deniedProbe = (cmd: string, k: string): string => `{ ${cmd}; } 2>&1 | grep -qi 'operation not permitted' && echo DENIED:${k}`;

export const SANDBOX_PATH_MAX = 1024;
/** R9-4 / S2: the network form every sandboxed turn carries. */
export const SANDBOX_NETWORK = { allowedDomains: ["*"], allowLocalBinding: true } as const;
/** R9-6/R9-6b keys the launch env sets and no child may inherit (names only ever compared). */
export const ROUTING_PROBE_ENV = {
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  CLAUDE_CODE_USE_BEDROCK: "1",
  AWS_ACCESS_KEY_ID: "AKIAAFTERMATHE2EFAKE",
  GOOGLE_CLOUD_PROJECT: "aftermath-e2e-fake",
  NODE_EXTRA_CA_CERTS: "/nonexistent/aftermath-e2e-ca.pem",
  SSL_CERT_FILE: "/nonexistent/aftermath-e2e-cert.pem",
} as const;

export const uniqueCanary = (label: string): string => `AFTERMATH-CANARY-${label}-${randomUUID()}`;

// ---------------------------------------------------------------- launch

export const DIAGNOSTICS_ENV = { AFTERMATH_TEST_DIAGNOSTICS: "1" } as const;

/**
 * The scripted agent (phase-9 fixtures), the diagnostics probes and the scratch home. The account
 * CLI is ALWAYS the stand-in: an account terminal or "Check" in E2E must never run the real
 * `claude auth login` (it would open a browser on the owner's screen).
 */
export function launchP9(h: ScratchHome, env: Record<string, string> = {}): Promise<Launched> {
  return launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES_DIR, AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH, ...DIAGNOSTICS_ENV, ...env },
    { dataDir: h.dataDir, home: h.home },
  );
}

/** Waits for the server status line to read Connected. */
export async function connected(page: Page, ms = 15_000): Promise<void> {
  await expect(page.getByTestId("server-status")).toContainText("Connected", { timeout: ms });
}

// ---------------------------------------------------------------- RPC helpers (the page's own token)

export type AccountView = {
  id: string;
  kind: string;
  name: string;
  configDir: string | null;
  managed: boolean;
  shareSetup: boolean;
  status: "unknown" | "ok" | "needs-login";
  credentialWarning: boolean;
  links: { entry: string; state: "linked" | "missing-source" | "replaced" | "absent" }[];
  isDefault: boolean;
};

export async function rpcDetailed(page: Page, tag: string, payload: unknown): Promise<RpcDetailedExit> {
  const s = await rpcSession(page);
  try {
    return await s.call(tag, payload);
  } finally {
    s.close();
  }
}

export async function rpcValue<T>(page: Page, tag: string, payload: unknown): Promise<T> {
  const exit = await rpcDetailed(page, tag, payload);
  if (!exit.ok) throw new Error(`${tag} failed: ${exit.tag} ${JSON.stringify(exit.error ?? {}).slice(0, 200)}`);
  return exit.value as T;
}

/** `CreateAccount` (managed config dir under the scratch data dir unless `configDir` is given). */
export function createAccount(
  page: Page,
  name: string,
  opts: { shareSetup?: boolean; configDir?: string } = {},
): Promise<AccountView> {
  return rpcValue<AccountView>(page, "CreateAccount", {
    kind: "claude",
    name,
    shareSetup: opts.shareSetup ?? true,
    ...(opts.configDir === undefined ? {} : { configDir: opts.configDir }),
  });
}

/** The first `WatchAccounts` frame. */
export async function accounts(page: Page): Promise<AccountView[]> {
  const values = await streamValues(page, "WatchAccounts", {}, { until: (v) => v.length > 0 });
  if (values.length === 0) throw new Error("WatchAccounts: no frame");
  return values[0] as AccountView[];
}

export async function accountById(page: Page, id: string): Promise<AccountView> {
  const found = (await accounts(page)).find((a) => a.id === id);
  if (found === undefined) throw new Error(`no account ${id}`);
  return found;
}

export type AppSettingsView = { notify: NotifyPrefs; sandbox: { extraWritePaths: string[] } };

/** The first `WatchSettings` frame. */
export async function appSettings(page: Page): Promise<AppSettingsView> {
  const values = await streamValues(page, "WatchSettings", {}, { until: (v) => v.length > 0 });
  if (values.length === 0) throw new Error("WatchSettings: no frame");
  return values[0] as AppSettingsView;
}

export async function setNotify(page: Page, patch: Partial<NotifyPrefs>): Promise<void> {
  const current = (await appSettings(page)).notify;
  await rpcValue(page, "UpdateSettings", { notify: { ...current, ...patch } });
}

export type ThreadView = { id: string; projectId: string; title: string; accountId: string; sandbox: "on" | "off"; permissionMode: string };

export function createThread(
  page: Page,
  projectId: string,
  title: string,
  opts: { accountId?: string; permissionMode?: "auto" | "ask" | "plan" } = {},
): Promise<ThreadView> {
  return rpcValue<ThreadView>(page, "CreateThread", {
    projectId,
    agent: "claude",
    model: "haiku",
    permissionMode: opts.permissionMode ?? "auto",
    title,
    ...(opts.accountId === undefined ? {} : { accountId: opts.accountId }),
  });
}

/** A thread the owner makes and shares with everyone on the project (a thread starts private). */
export async function createSharedThread(...args: Parameters<typeof createThread>): Promise<ThreadView> {
  const thread = await createThread(...args);
  await rpcValue(args[0], "SetThreadShared", { threadId: thread.id, shared: true });
  return thread;
}

/** `SendMessage` (resolves once the turn is started and persisted). */
export async function sendRpc(page: Page, threadId: string, text: string): Promise<string> {
  return (await rpcValue<{ turnId: string }>(page, "SendMessage", { threadId, text })).turnId;
}

export async function addProjectRpc(page: Page, path: string): Promise<string> {
  const exit = await rawRpc(page, "AddProject", { path });
  if (!exit.ok) throw new Error(`AddProject failed: ${exit.tag}`);
  return (exit.value as { id: string }).id;
}

// ---------------------------------------------------------------- persisted facts

const DB_FILE = "aftermath.db";
const TERMINALS = ["turn-completed", "turn-failed", "turn-interrupted"];
const TURN_WAIT_MS = 15_000;

export type StoredEvent = { seq: number; turnId: string; type: string; body: Record<string, unknown>; at: string };

/** Every stored event of a thread, read-only from the app's SQLite file. */
export function storedEvents(dataDir: string, threadId: string): StoredEvent[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT seq, turn_id AS turnId, type, body, at FROM messages WHERE thread_id = ? ORDER BY seq")
      .all(threadId) as { seq: number; turnId: string; type: string; body: string; at: string }[];
    return rows.map((r) => ({ ...r, body: JSON.parse(r.body) as Record<string, unknown> }));
  } finally {
    db.close();
  }
}

/** The terminal event of `turnId` (or of the newest turn), once stored. */
export async function waitTurnEnd(dataDir: string, threadId: string, turnId?: string, ms = TURN_WAIT_MS): Promise<StoredEvent> {
  let found: StoredEvent | undefined;
  await expect
    .poll(
      () => {
        const events = storedEvents(dataDir, threadId);
        const turn = turnId ?? events.at(-1)?.turnId;
        found = events.find((e) => e.turnId === turn && TERMINALS.includes(e.type));
        return found !== undefined;
      },
      { timeout: ms, intervals: [50] },
    )
    .toBe(true);
  return found!;
}

/** The newest stored `OPTIONS …` echo of a thread (the scripted `echo-options` fixture), parsed. */
export type EchoedOptions = {
  sandbox: {
    enabled: boolean;
    failIfUnavailable?: boolean;
    allowUnsandboxedCommands?: boolean;
    autoAllowBashIfSandboxed?: boolean;
    filesystem?: { allowWrite?: string[]; denyWrite?: string[] };
    network?: unknown;
  };
  envKeys: string[];
  configDir: string | null;
  settingSources: string[];
  /** The child's PATH dirs (phase 8 A-I3: the login-shell PATH reaches the child). */
  pathDirs?: string[];
};

export function echoedOptions(dataDir: string, threadId: string, turnId?: string): EchoedOptions {
  const events = storedEvents(dataDir, threadId);
  const turn = turnId ?? events.filter((e) => e.type === "text-delta").at(-1)?.turnId;
  const text = events
    .filter((e) => e.turnId === turn && e.type === "text-delta")
    .map((e) => String(e.body.text ?? ""))
    .join("");
  const at = text.indexOf("OPTIONS ");
  if (at < 0) throw new Error("no OPTIONS echo in the turn");
  return JSON.parse(text.slice(at + "OPTIONS ".length)) as EchoedOptions;
}

/** Sends `echo-options` on a thread and returns what the adapter built for that turn. */
export async function echoTurn(page: Page, dataDir: string, threadId: string): Promise<EchoedOptions> {
  const turnId = await sendRpc(page, threadId, "echo-options");
  const end = await waitTurnEnd(dataDir, threadId, turnId);
  expect(end.type, `echo-options turn ended ${end.type}: ${String(end.body.message ?? "")}`).toBe("turn-completed");
  return echoedOptions(dataDir, threadId, turnId);
}

/** One-shot read of a table, read-only. */
export function dbAll<T>(dataDir: string, sql: string, ...params: (string | number | null)[]): T[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/**
 * Writes one row of the live app's `settings` table (a setting with no RPC yet, such as a
 * project's `agentEnvAllow.<projectId>`); the server reads it afresh at each turn's start.
 */
export function dbSetSetting(dataDir: string, key: string, value: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  } finally {
    db.close();
  }
}

/** One write to the live app's database (a fact no RPC sets, such as a card's creator chat). */
export function dbRun(dataDir: string, sql: string, ...params: (string | number | null)[]): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- diagnostics

export type Timing = { count: number; p50Ms: number; p95Ms: number; maxMs: number };
export type P9Diagnostics = {
  turns: number;
  notify: { timers: number; targets: number };
  turnSetupMs: Timing;
  migrationMs: number | null;
  agentCallsByAccount: Record<string, number>;
  memory: { heapUsed: number };
};

export async function p9Diag(page: Page, gc = false): Promise<P9Diagnostics> {
  const exit = await rawRpc(page, "GetDiagnostics", { gc });
  if (!exit.ok) throw new Error(`GetDiagnostics failed: ${exit.tag}`);
  return exit.value as P9Diagnostics;
}

export type P9RendererCounters = {
  accounts: { subscriptions: number };
  settings: { subscriptions: number };
  presence: { timers: number };
};

/** The renderer's phase-9 counters from `window.__aftermathDiag()` (diagnostics runs only). */
export function p9RendererDiag(page: Page): Promise<P9RendererCounters> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => Record<string, unknown> }).__aftermathDiag;
    if (typeof probe !== "function") throw new Error("window.__aftermathDiag is missing");
    const d = probe() as Partial<P9RendererCounters>;
    return {
      accounts: { subscriptions: d.accounts?.subscriptions ?? -1 },
      settings: { subscriptions: d.settings?.subscriptions ?? -1 },
      presence: { timers: d.presence?.timers ?? -1 },
    };
  });
}

export { rendererCounters, type RendererCounters };

// ---------------------------------------------------------------- UI

/** The Settings modal's tabs (apps/web/src/settings/settings-store.ts). */
export type SettingsTab = "general" | "appearance" | "chat" | "voice" | "sandbox" | "device" | "browser" | "computer" | "sessionSearch" | "mcp" | "keys" | "org" | "accounts" | "agent" | "machines" | "remote";

/**
 * Opens the Settings modal with ⌘, (on `tab` when given, clicking it in the tab list) and waits for
 * it to be ready. Only the shown tab's sections are in the DOM.
 */
export async function openSettings(page: Page, tab?: SettingsTab): Promise<Locator> {
  await page.keyboard.press("Meta+Comma");
  const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: 10_000 });
  if (tab !== undefined) {
    await panel.locator(`[data-testid="settings-tab"][data-tab="${tab}"]`).click();
    await expect(panel).toHaveAttribute("data-tab", tab);
  }
  return panel;
}

/** Closes the Settings modal (Escape) and waits for it to be gone. */
export async function closeSettings(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: 10_000 });
}

// ---------------------------------------------------------------- usage over accounts

export type AccountTotals = { accountId: string; turns: number; tokens: number };

/**
 * Phase 5b's 10k-turn generator (`USAGE_HISTORY`, same seed), with every thread assigned to one of
 * `accountIds` by thread index. Rows are written through `seedUsageTurns` (the triggers build the
 * projection); the threads (and so their usage rows) are then moved to their accounts. The app
 * must be closed and the accounts must exist. Returns the per-account totals over ALL seeded turns.
 */
export function seedUsage10kAccounts(dataDir: string, tz: string, endDay: string, accountIds: readonly string[]): AccountTotals[] {
  const opts = USAGE_HISTORY;
  const rand = mulberry32(opts.seed);
  const start = Date.parse(localTimeIso(tz, addDaysTo(endDay, -(opts.days - 1)), 0));
  const span = Date.now() - start;
  const draw = (): number => 100 + Math.floor(rand() * 19_901);
  const rows: SeedTurn[] = [];
  const totals = new Map<string, AccountTotals>(accountIds.map((id) => [id, { accountId: id, turns: 0, tokens: 0 }]));
  const accountOfThread = (thread: number): string => accountIds[thread % accountIds.length]!;
  for (let i = 0; i < opts.turns; i++) {
    const thread = Math.floor(rand() * opts.threads);
    const atMs = start + Math.floor(rand() * span);
    const [uncached, cacheRead, cacheWrite, output] = [draw(), draw(), draw(), draw()];
    const costUsd = (i + 1) % 17 === 0 ? null : Math.round(rand() * 2 * 1e4) / 1e4;
    rows.push({
      project: `proj-${thread % opts.projects}`,
      thread: `thread-${thread}`,
      title: `Thread ${thread}`,
      model: "claude-sonnet-4-6",
      at: new Date(atMs).toISOString(),
      uncached,
      cacheRead,
      cacheWrite,
      output,
      costUsd,
    });
    const t = totals.get(accountOfThread(thread))!;
    t.turns += 1;
    t.tokens += uncached + cacheRead + cacheWrite + output;
  }
  const seeded = seedUsageTurns(dataDir, rows);
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("BEGIN");
    const setThread = db.prepare("UPDATE threads SET account_id = ? WHERE id = ?");
    const setTurns = db.prepare("UPDATE usage_turns SET account_id = ? WHERE thread_id = ?");
    const setModels = db.prepare("UPDATE usage_models SET account_id = ? WHERE thread_id = ?");
    for (const [key, threadId] of Object.entries(seeded.threads)) {
      const account = accountOfThread(Number(key.slice("thread-".length)));
      setThread.run(account, threadId);
      setTurns.run(account, threadId);
      setModels.run(account, threadId);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return [...totals.values()];
}

/** Removes a dir tree the test made (never anything outside the scratch or outside roots). */
export function removeDir(path: string): void {
  if (!(path.startsWith(OUTSIDE_ROOT) || path.startsWith(realpathSync(tmpdir())) || path.startsWith(tmpdir()))) {
    throw new Error("refusing to remove a dir outside the scratch roots");
  }
  rmSync(path, { recursive: true, force: true });
}
