// Task 3 (phase 8): the REAL `claude` binary through the adapter's `spawnClaudeCodeProcess`, and the
// boot sweep of `<dataDir>/agent-pids` by ownership. Runs on every target (dev, payload, packaged);
// the name matches global-setup's probe pattern so the packaged target gets its probe app.
//
// Strictly free and isolated:
// - The app's environment is an ALLOWLIST (`ALLOWED_ENV` from the test env, plus the isolation vars
//   below), never the test env minus a denylist: no credential, provider switch (Bedrock, Vertex,
//   Foundry, …), OAuth fd, custom header or socket variable can reach the server or the CLI.
// - Scratch HOME: the owner's ~/.claude and ~/.claude.json are never read.
// - Every turn runs on a NON-DEFAULT account (phase 9, pre-flight A1; T3's A1 steps). Since phase 9
//   the adapter drops CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY and the other credential keys from the
//   child env for EVERY account and sets only the account's own CLAUDE_CONFIG_DIR, so a
//   default-account turn would run with no config dir: the CLI would read the un-hashed Keychain
//   item (the owner's real login) and send its OAuth token to this test's listener. So:
//   - the account is a managed one (config dir created by Aftermath under the scratch data dir);
//   - its credential is a dummy `apiKeyHelper` AND the listener URL (`env.ANTHROPIC_BASE_URL`) in
//     `<configDir>/settings.json`: since R9-6 the child env drops every ANTHROPIC_* (and provider)
//     key for every account, so neither can come from the launch env; the CLI applies the user
//     settings `env` block from the account's own config home, in every target;
//   - a `security` shim (logs the `-s` name, exits 44) is FIRST on the app's PATH, so even a stray
//     default-account child could not read the real Keychain;
//   - FAIL CLOSED: before every turn, `assertSafeToSpawn` checks all three (the thread's account
//     row, the helper in that dir, the shim first on the launch PATH) and aborts otherwise; once a
//     child exists its env key NAMES must hold CLAUDE_CONFIG_DIR and no other credential key, and
//     the shim log must name only hashed Keychain items;
//   - `CreateAccount` must succeed (phase 9 T5 wired it): any failure fails the test before any
//     turn, so before any spawn. There is no skip.
// - ANTHROPIC_BASE_URL is a 127.0.0.1 listener this test owns, which records each request's head and
//   never answers. The listener MUST receive the request (else the CLI went to the real host with the
//   dummy key, and the test fails), and the request proves which credential it used: the dummy
//   `x-api-key`, and an `authorization` header that is absent or exactly `Bearer <dummy>` (R9-9: the
//   CLI sends an apiKeyHelper's value both ways), never another bearer, OAuth value or cookie.
// - The run refuses to start when any macOS managed-settings source of the CLI exists.
// A resume of an unknown session is answered by the CLI from disk ("No conversation found") before any
// request; the fresh retry that follows sends one request to the listener and waits on it, which is
// what keeps that child alive (not a retry loop).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import { launchApp, makeTempHome, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc, rpcSession } from "./helpers/observe";
import { expectHashedKeychainOnly, securityShimScript } from "./helpers/phase9";
import { envKeysOf } from "./helpers/packaged";
import { addProject, makeGitRepo, send, serverPid } from "./helpers/project";
import { createReporter } from "./helpers/report";
import { onlyProjectId } from "./helpers/seed";
import { ASAR_REL, PROBE_APP, repoRoot, SHIPPED_ASAR, target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = createReporter("phase-8");

const TEST_TIMEOUT_MS = 210_000;
const UI_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 20_000;
const GONE_TIMEOUT_MS = 15_000;
/** After a SIGKILL of the main: how long a real `claude` child gets to exit on stdin EOF by itself. */
const HARD_KILL_CLAUDE_GONE_MS = 5_000;
const POLL_MS = 20;
const LOOPBACK = "127.0.0.1";
const DB_FILE = "aftermath.db";
const AGENT_PIDS_FILE = "agent-pids";
const RECORD_MODE = 0o600;
const RECORD_VERSION = 1;
/** Further than the sweep's 2 s start-time tolerance. */
const START_OFFSET_MS = 5_000;
const ORPHAN_SECONDS = "600";
const SLEEP = "/bin/sleep";
const LAUNCHD_PID = 1;
const SDK_LOG = "[server] agent claude: sdk";
const SWEEP_ONE_LOG = "[server] agent sweep killed 1 recorded leftover(s)";
const FRESH_SESSION_LOG = "resume session not found; retrying with a fresh session";
const FRESH_SESSION_NOTICE = "Previous Claude session not found; started a fresh session.";
/** The adapter names which signal flagged the lost resume. */
const RESUME_VIA_LOG = /\[server\] agent claude: resume not found \(via ([^)]+)\)/g;
const GRACEFUL_LOG = "[server] graceful shutdown (SIGTERM)";
const PLATFORM_PACKAGE = "@anthropic-ai/claude-agent-sdk-darwin-arm64";
const PLATFORM_BINARY = `node_modules/${PLATFORM_PACKAGE}/claude`;
const MESSAGES_PATH = "/v1/messages";
/** The account's own (dummy) credential, from its config dir's settings.json. */
const DUMMY_API_KEY = "sk-ant-api03-INVALID-aftermath-e2e-dummy-key-never-valid";
const DEFAULT_ACCOUNT_ID = "claude-default";
/** The credential env keys the adapter strips for every account (`CREDENTIAL_ENV_KEYS`). */
const CREDENTIAL_ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"];
const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
const SHIM_DIR = "security-shim";
const SHIM_LOG = "security-shim.log";

/** Processes below `root` (any depth) whose command names a `claude` binary: none may exist before a turn. */
function claudeDescendantsOf(root: number): number {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } })
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
  const below = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (below.has(r.ppid) && !below.has(r.pid)) (below.add(r.pid), (grew = true));
  }
  return rows.filter((r) => r.pid !== root && below.has(r.pid) && /(^|\/)claude(\s|$)/.test(r.command)).length;
}
const SPAWN_ACCOUNT_NAME = "spawn probe";
const ACCOUNT_SETTINGS_FILE = "settings.json";
/** The only test-env variables the app (and so the server and the CLI) inherits. */
const ALLOWED_ENV = ["PATH", "TMPDIR", "LANG", "USER", "LOGNAME", "SHELL", "AFTERMATH_E2E_TARGET"];
/** Every macOS source of managed (admin) settings the CLI reads: the folder and the MDM profiles. */
const MANAGED_SETTINGS_DIR = "/Library/Application Support/ClaudeCode";
const MANAGED_PREFERENCES_DIR = "/Library/Managed Preferences";
const MDM_PROFILE = "com.anthropic.claudecode.plist";

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];
let listeners: Blackhole[] = [];
/** Orphans this file planted; the afterEach kills any still alive, after checking identity. */
let planted: { pid: number; startedAt: number }[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed" && info.status !== "skipped") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const listener of listeners) await listener.close();
    for (const orphan of planted) {
      const row = psRow(orphan.pid);
      if (row !== undefined && row.startedAt === orphan.startedAt && row.command.startsWith(`${SLEEP} `)) {
        process.kill(orphan.pid, "SIGKILL");
      }
    }
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
    listeners = [];
    planted = [];
  }
});
test.afterAll(() => writeReport());

type PsRow = { pid: number; ppid: number; startedAt: number; command: string };

/** `ps` for one pid (fixed locale, so `lstart` parses), or undefined when it is gone. */
function psRow(pid: number): PsRow | undefined {
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "pid=,ppid=,lstart=,command=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
  } catch {
    return undefined;
  }
  const m = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/m.exec(out);
  if (m === null) return undefined;
  return { pid: Number(m[1]), ppid: Number(m[2]), startedAt: Date.parse(m[3]!), command: m[4]!.trim() };
}

const recordedPids = (dataDir: string): number[] => {
  try {
    const body = JSON.parse(readFileSync(join(dataDir, AGENT_PIDS_FILE), "utf8")) as { pids?: { pid: number }[] };
    return (body.pids ?? []).map((p) => p.pid);
  } catch {
    return [];
  }
};

type RequestHead = { method: string; path: string; headers: Record<string, string> };
type Blackhole = {
  port: number;
  requests: RequestHead[];
  /** Connections accepted so far (each held open, never answered). */
  connections: () => number;
  close: () => Promise<void>;
};

/** A 127.0.0.1 listener that records each request head and never answers. */
async function blackhole(): Promise<Blackhole> {
  const requests: RequestHead[] = [];
  const sockets = new Set<Socket>();
  let accepted = 0;
  const server: Server = createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    let head = "";
    let parsed = false;
    socket.on("data", (chunk: Buffer) => {
      if (parsed) return;
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      parsed = true;
      const [requestLine = "", ...lines] = head.slice(0, end).split("\r\n");
      const [method = "", path = ""] = requestLine.split(" ");
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      requests.push({ method, path, headers });
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const hole: Blackhole = {
    port: address.port,
    requests,
    connections: () => accepted,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  listeners.push(hole);
  return hole;
}

/** Refuses to run when any managed-settings source exists; returns what was checked. */
function assertNoManagedSettings(): string[] {
  const checked = [MANAGED_SETTINGS_DIR, `${MANAGED_PREFERENCES_DIR}/**/${MDM_PROFILE}`];
  if (existsSync(MANAGED_SETTINGS_DIR)) throw new Error(`refusing to run: ${MANAGED_SETTINGS_DIR} exists`);
  if (existsSync(MANAGED_PREFERENCES_DIR)) {
    let entries: string[];
    try {
      entries = readdirSync(MANAGED_PREFERENCES_DIR, { recursive: true }) as string[];
    } catch (error) {
      // Fail closed: an unreadable (protected) subfolder could hold a profile.
      const code = (error as { code?: unknown } | null)?.code;
      throw new Error(
        `refusing to run: cannot read ${MANAGED_PREFERENCES_DIR} (${String(code ?? "unknown")}), so a managed ${MDM_PROFILE} cannot be ruled out`,
      );
    }
    const found = entries.filter((f) => f.endsWith(MDM_PROFILE));
    if (found.length > 0) throw new Error(`refusing to run: managed profile ${found.join(", ")}`);
  }
  return checked;
}

/** The target's locations: packaged data lives below its HOME; dev and payload use `<root>/data`. */
function locations(): { root: string; home: string; dataDir: string } {
  if (target() === "packaged") {
    const made = makeTempHome();
    tempRoots.push(made.root);
    return made;
  }
  const made = makeTempRoot();
  tempRoots.push(made.root);
  const home = join(made.root, "home");
  mkdirSync(home, { recursive: true });
  return { root: made.root, home, dataDir: made.dataDir };
}

/**
 * The app's env: scratch HOME, the listener, and the `security` shim first on PATH. No
 * CLAUDE_CONFIG_DIR or ANTHROPIC_API_KEY: the adapter strips both for every account, so they would
 * be inert here and only mislead (T3's A1 step 5).
 */
function isolatedEnv(root: string, home: string): Record<string, string> {
  const shimDir = join(root, SHIM_DIR);
  mkdirSync(shimDir, { recursive: true });
  const log = join(root, SHIM_LOG);
  writeFileSync(
    join(shimDir, "security"),
    securityShimScript(log),
    { mode: 0o755 },
  );
  return {
    HOME: home,
    PATH: `${shimDir}:${process.env.PATH ?? ""}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

/**
 * `launchApp` builds the app's env from `process.env` when it is called (synchronously, before its
 * first await), so the test env is cut to the allowlist for exactly that call and then restored.
 */
async function launch(env: Record<string, string>, dataDir: string): Promise<Launched> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (!ALLOWED_ENV.includes(key)) delete process.env[key];
  let pending: Promise<Launched>;
  try {
    pending = launchApp(env, { dataDir });
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  const launched = await pending;
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toContainText("Connected", { timeout: UI_TIMEOUT_MS });
  return launched;
}

/** The binary this target must spawn: the unpacked copy of its own app, or the workspace's in dev. */
function expectedClaude(): string {
  switch (target()) {
    case "payload":
      return join(`${SHIPPED_ASAR}.unpacked`, "packages/server", PLATFORM_BINARY);
    case "packaged":
      return join(PROBE_APP, `${ASAR_REL}.unpacked`, "packages/server", PLATFORM_BINARY);
    case "dev": {
      // Node's own resolution from the SDK's folder (what the SDK itself does), not the adapter's walk.
      const sdk = createRequire(join(repoRoot, "packages/agent-claude/package.json")).resolve(
        "@anthropic-ai/claude-agent-sdk",
      );
      return createRequire(sdk).resolve(`${PLATFORM_PACKAGE}/claude`);
    }
  }
}

/** Waits for a recorded pid that is alive, a child of the server and the expected `claude`. */
async function liveRecordedClaude(dataDir: string, server: number, exclude: Set<number>): Promise<PsRow> {
  let found: PsRow | undefined;
  await expect
    .poll(
      () => {
        for (const pid of recordedPids(dataDir)) {
          if (exclude.has(pid)) continue;
          const row = psRow(pid);
          if (row !== undefined) {
            found = row;
            return true;
          }
        }
        return false;
      },
      { timeout: CHILD_TIMEOUT_MS, intervals: [POLL_MS * 5] },
    )
    .toBe(true);
  const row = found!;
  expect(row.ppid).toBe(server);
  expect(row.command).not.toContain("/app.asar/");
  expect(row.command.startsWith(`${expectedClaude()} `)).toBe(true);
  return row;
}

async function gone(pid: number): Promise<void> {
  await expect.poll(() => psRow(pid) === undefined, { timeout: GONE_TIMEOUT_MS }).toBe(true);
}

/** Polls the record in the background and remembers every pid it ever held. */
function watchRecord(dataDir: string): { seen: Set<number>; stop: () => void } {
  const seen = new Set<number>();
  const timer = setInterval(() => {
    for (const pid of recordedPids(dataDir)) seen.add(pid);
  }, POLL_MS);
  return { seen, stop: () => clearInterval(timer) };
}

const openThread = async (page: Page): Promise<void> => {
  await page.getByTestId("thread-row").first().click();
  await expect(page.getByTestId("composer-input")).toBeVisible({ timeout: UI_TIMEOUT_MS });
};

/** The request the CLI sent: Messages API, the account's dummy key, no other credential. */
function expectDummyKeyRequest(request: RequestHead): void {
  expect(request.method).toBe("POST");
  expect(request.path.startsWith(MESSAGES_PATH)).toBe(true);
  expect(request.headers["x-api-key"]).toBe(DUMMY_API_KEY);
  // R9-9: no OAuth/Keychain token. The CLI sends an apiKeyHelper's value as a Bearer too, so the
  // header is absent or exactly the dummy; any other value (another bearer, an OAuth token) fails.
  const authorization = request.headers["authorization"];
  if (authorization !== undefined) expect(authorization).toBe(`Bearer ${DUMMY_API_KEY}`);
  expect(request.headers["cookie"]).toBeUndefined();
}

type SpawnAccount = { id: string; configDir: string; port: number };

/** The scratch account's own settings: the dummy credential and the listener, nothing else. */
const accountSettings = (port: number) => ({
  apiKeyHelper: `printf ${DUMMY_API_KEY}`,
  env: { ANTHROPIC_BASE_URL: `http://${LOOPBACK}:${port}` },
});

/**
 * A managed (Aftermath-created) non-default account: config dir under the scratch data dir, the
 * dummy `apiKeyHelper` in its settings.json. A failed CreateAccount fails the test here, before
 * any turn, so before any spawn.
 */
async function createSpawnAccount(page: Page, dataDir: string, port: number): Promise<SpawnAccount> {
  const session = await rpcSession(page);
  let exit;
  try {
    exit = await session.call("CreateAccount", { kind: "claude", name: SPAWN_ACCOUNT_NAME, shareSetup: false });
  } finally {
    session.close();
  }
  expect(exit.ok, `CreateAccount: ${exit.ok ? "" : exit.tag}`).toBe(true);
  const account = (exit as { ok: true; value: { id: string; configDir: string | null; isDefault: boolean } }).value;
  expect(account.id).not.toBe(DEFAULT_ACCOUNT_ID);
  expect(account.isDefault).toBe(false);
  expect(account.configDir).not.toBeNull();
  const configDir = account.configDir!;
  expect(configDir.startsWith(`${dataDir}/`), "the account's config dir is scratch (below the data dir)").toBe(true);
  writeFileSync(
    join(configDir, ACCOUNT_SETTINGS_FILE),
    JSON.stringify(accountSettings(port), null, 2) + "\n",
    { mode: RECORD_MODE },
  );
  return { id: account.id, configDir, port };
}

/**
 * FAIL CLOSED before any turn: (a) the thread runs on the scratch account (its stored row, not
 * just what we asked for), whose config dir exists below the data dir; (b) that dir's settings.json
 * holds the dummy helper; (c) the `security` shim is first on the PATH the app was launched with,
 * and executable. Any miss throws before a message is sent, so before any `claude` spawn.
 */
/** The first PATH entry of a live process (read locally, never recorded). */
function pathHeadOf(pid: number): string | undefined {
  const out = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return /(?:^| )PATH=([^: ]*)/.exec(out)?.[1];
}

function assertSafeToSpawn(env: Record<string, string>, root: string, dataDir: string, account: SpawnAccount, threadId: string, server: number): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  let row: { accountId: string } | undefined;
  try {
    row = db.prepare("SELECT account_id AS accountId FROM threads WHERE id = ?").get(threadId) as { accountId: string } | undefined;
  } finally {
    db.close();
  }
  if (row === undefined || row.accountId !== account.id || row.accountId === DEFAULT_ACCOUNT_ID) {
    throw new Error("refusing to spawn: the thread is not on the scratch account");
  }
  if (!account.configDir.startsWith(`${dataDir}/`) || !existsSync(account.configDir)) {
    throw new Error("refusing to spawn: the account's config dir is not a scratch dir");
  }
  const settings = readFileSync(join(account.configDir, ACCOUNT_SETTINGS_FILE), "utf8");
  if (JSON.stringify(JSON.parse(settings)) !== JSON.stringify(accountSettings(account.port))) {
    throw new Error("refusing to spawn: the account's settings.json is not exactly the dummy apiKeyHelper + the loopback listener");
  }
  const shimDir = join(root, SHIM_DIR);
  if ((env.PATH ?? "").split(":")[0] !== shimDir) throw new Error("refusing to spawn: the security shim is not first on PATH");
  accessSync(join(shimDir, "security"), fsConstants.X_OK);
  // Review M9: the server's LIVE PATH too, not only what the launch asked for.
  if (pathHeadOf(server) !== shimDir) throw new Error("refusing to spawn: the security shim is not first on the server's live PATH");
}

/** Once a child exists: its env key NAMES carry the account's config dir and no credential key. */
function expectChildEnv(pid: number): string[] {
  const keys = envKeysOf(pid);
  expect(keys).toContain(CONFIG_DIR_ENV);
  for (const k of CREDENTIAL_ENV_KEYS) expect(keys).not.toContain(k);
  return keys.filter((k) => k === CONFIG_DIR_ENV || CREDENTIAL_ENV_KEYS.includes(k) || k.startsWith("ANTHROPIC_"));
}

/** Every security call the shim logged (any subcommand) named only hashed items (re-review M-c). */
function expectHashedLookupsOnly(root: string): string[] {
  return expectHashedKeychainOnly(join(root, SHIM_LOG));
}

/** No thread of the data dir is on the default account. */
function expectNoDefaultThreads(dataDir: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM threads WHERE account_id = ?").get(DEFAULT_ACCOUNT_ID) as { n: number }).n;
    expect(n, "a thread runs on the default account").toBe(0);
  } finally {
    db.close();
  }
}

test("agent-spawn-real-claude-resume", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const managedChecked = assertNoManagedSettings();
  const { root, home, dataDir } = locations();
  const hole = await blackhole();
  const env = isolatedEnv(root, home);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));

  // Launch 1: a project and a thread, no turn.
  const first = await launch(env, dataDir);
  expect(first.bootLog()).toContain(SDK_LOG);
  await addProject(first, repo);
  const account = await createSpawnAccount(first.page, dataDir, hole.port);
  const created = await rawRpc(first.page, "CreateThread", {
    projectId: onlyProjectId(dataDir),
    accountId: account.id,
    agent: "claude",
    model: "haiku",
    permissionMode: "auto",
    title: "resume probe",
  });
  expect(created.ok).toBe(true);
  const threadId = (created as { ok: true; value: { id: string; accountId: string } }).value.id;
  expect((created as { ok: true; value: { accountId: string } }).value.accountId).toBe(account.id);
  await first.cleanup();
  expect(hole.connections()).toBe(0);

  // The thread now resumes a session the CLI has never had.
  const unknownSession = randomUUID();
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.prepare("UPDATE threads SET agent_session_id = ? WHERE id = ?").run(unknownSession, threadId);
  } finally {
    db.close();
  }

  // Launch 2: the resumed turn goes to the real binary.
  const second = await launch(env, dataDir);
  const { page } = second;
  const server = await serverPid(page);
  await openThread(page);
  assertSafeToSpawn(env, root, dataDir, account, threadId, server);
  expect(claudeDescendantsOf(server), "no claude child exists before the first turn").toBe(0);
  const watch = watchRecord(dataDir);
  await send(page, "resume probe");
  // The adapter flagged resumeNotFound: the engine logs its one retry and shows the notice.
  await expect.poll(() => second.output().includes(FRESH_SESSION_LOG), { timeout: RESUME_TIMEOUT_MS }).toBe(true);
  await expect(page.getByTestId("turn-notice").last()).toHaveText(FRESH_SESSION_NOTICE, { timeout: UI_TIMEOUT_MS });
  const resumeVia = [...second.output().matchAll(RESUME_VIA_LOG)].map((m) => m[1]);
  expect(resumeVia).toHaveLength(1);
  await screenshot(page, "agent-spawn-real-claude-resume", "resume-not-found");

  // The fresh retry sends one request to the listener and waits on it: that is what keeps it alive.
  // The listener MUST get it: otherwise the CLI used another base URL (the real host) with the dummy key.
  await expect
    .poll(() => hole.requests.length, { timeout: CHILD_TIMEOUT_MS, message: "the loopback listener received no request" })
    .toBeGreaterThanOrEqual(1);
  expectDummyKeyRequest(hole.requests[0]!);
  const retry = await liveRecordedClaude(dataDir, server, new Set());
  const childEnvKeys = expectChildEnv(retry.pid);
  expect(pathHeadOf(retry.pid), "the claude child's PATH does not start with the security shim").toBe(join(root, SHIM_DIR));
  await page.getByTestId("composer-stop").click();
  await gone(retry.pid);
  // Observed by the poll itself: how long after the child was gone the record dropped it.
  const leftRecordFrom = Date.now();
  await expect.poll(() => recordedPids(dataDir).includes(retry.pid), { timeout: GONE_TIMEOUT_MS }).toBe(false);
  const retryLeftRecordMs = Date.now() - leftRecordFrom;
  await screenshot(page, "agent-spawn-real-claude-resume", "stopped");

  // A graceful quit with a live child: the server's graceful shutdown runs, the child and server go.
  const requestsBefore = hole.requests.length;
  assertSafeToSpawn(env, root, dataDir, account, threadId, server);
  await send(page, "graceful probe");
  await expect.poll(() => hole.requests.length, { timeout: CHILD_TIMEOUT_MS }).toBeGreaterThan(requestsBefore);
  for (const request of hole.requests) expectDummyKeyRequest(request);
  const lingering = await liveRecordedClaude(dataDir, server, new Set([retry.pid]));
  await screenshot(page, "agent-spawn-real-claude-resume", "live-before-quit");
  await second.app.close();
  await gone(lingering.pid);
  await gone(server);
  watch.stop();
  const output = second.output();
  expect(output.split(GRACEFUL_LOG).length - 1).toBe(1);
  // Every pid the record ever held was one of this server's `claude` children, and none is alive.
  for (const pid of watch.seen) expect(psRow(pid)).toBeUndefined();

  // A-M2, free: a HARD kill of the main with a live real `claude` child. The child either exits on
  // its own (stdin EOF when the server dies) within HARD_KILL_CLAUDE_GONE_MS, or the next boot of
  // this data dir sweeps it ("agent sweep killed 1"); either way no orphaned claude remains.
  const third = await launch(env, dataDir);
  const thirdServer = await serverPid(third.page);
  await openThread(third.page);
  assertSafeToSpawn(env, root, dataDir, account, threadId, thirdServer);
  const requestsBeforeKill = hole.requests.length;
  await send(third.page, "hard kill probe");
  await expect.poll(() => hole.requests.length, { timeout: CHILD_TIMEOUT_MS }).toBeGreaterThan(requestsBeforeKill);
  for (const request of hole.requests) expectDummyKeyRequest(request);
  const killed = await liveRecordedClaude(dataDir, thirdServer, new Set([retry.pid, lingering.pid]));
  process.kill(third.app.process().pid!, "SIGKILL");
  let hardKill: { claudeGoneOnItsOwn: boolean; sweptAtNextBoot: boolean };
  try {
    await expect.poll(() => psRow(killed.pid) === undefined, { timeout: HARD_KILL_CLAUDE_GONE_MS }).toBe(true);
    hardKill = { claudeGoneOnItsOwn: true, sweptAtNextBoot: false };
  } catch {
    // Still alive (orphaned to launchd): the next boot must sweep exactly it.
    const fourth = await launch(env, dataDir);
    await expect.poll(() => fourth.bootLog().includes(SWEEP_ONE_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
    await gone(killed.pid);
    await fourth.app.close();
    hardKill = { claudeGoneOnItsOwn: false, sweptAtNextBoot: true };
  }
  await gone(thirdServer);
  expect(psRow(killed.pid), "no orphaned claude after a hard kill").toBeUndefined();

  const keychainLookups = expectHashedLookupsOnly(root);
  expectNoDefaultThreads(dataDir);

  evidence("agent-spawn-real-claude-resume", {
    target: target(),
    isolation: {
      envAllowlist: ALLOWED_ENV,
      home: "<temp>/home",
      account: { name: SPAWN_ACCOUNT_NAME, default: false, configDir: "<data dir>/…(managed)", credential: "settings.json apiKeyHelper, dummy (invalid)", listener: "settings.json env.ANTHROPIC_BASE_URL (loopback)" },
      securityShimFirstOnPath: true,
      keychainLookups,
      childEnvKeys,
      threadsOnDefaultAccount: 0,
      anthropicBaseUrl: `http://${LOOPBACK}:<test listener, never answers> (from the account settings.json)`,
      managedSettingsChecked: managedChecked,
    },
    listener: {
      connections: hole.connections(),
      requests: hole.requests.map((r) => ({
        method: r.method,
        path: r.path,
        xApiKeyIsDummy: r.headers["x-api-key"] === DUMMY_API_KEY,
        hasAuthorization: r.headers["authorization"] !== undefined,
        authorizationIsDummyBearer: r.headers["authorization"] === `Bearer ${DUMMY_API_KEY}`,
        hasCookie: r.headers["cookie"] !== undefined,
        headerNames: Object.keys(r.headers).sort(),
      })),
    },
    adapter: SDK_LOG,
    unknownSession,
    resumeNotFoundRetryLogged: output.split(FRESH_SESSION_LOG).length - 1,
    resumeNotFoundVia: resumeVia,
    notice: FRESH_SESSION_NOTICE,
    serverPid: server,
    expectedBinary: expectedClaude(),
    retryChild: { pid: retry.pid, ppid: retry.ppid, binary: retry.command.split(" ")[0] },
    retryChildLeftRecordMsAfterGone: retryLeftRecordMs,
    gracefulQuitChild: { pid: lingering.pid, ppid: lingering.ppid, binary: lingering.command.split(" ")[0] },
    gracefulShutdownLogged: output.split(GRACEFUL_LOG).length - 1,
    pidsSeenInRecord: [...watch.seen],
    pidsAliveAtEnd: [...watch.seen].filter((pid) => psRow(pid) !== undefined),
    hardKillChild: { pid: killed.pid, binary: killed.command.split(" ")[0], ...hardKill },
  });
});

/** A `/bin/sleep` reparented to launchd (its shell exits at once), with its exact start time. */
function plantOrphan(): { pid: number; startedAt: number } {
  const pid = Number(
    execFileSync("/bin/sh", ["-c", `${SLEEP} ${ORPHAN_SECONDS} >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).trim(),
  );
  const row = psRow(pid);
  if (row === undefined) throw new Error("planted orphan is gone");
  const orphan = { pid, startedAt: row.startedAt };
  planted.push(orphan);
  return orphan;
}

test("agent-sweep-by-ownership", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  assertNoManagedSettings();
  const { root, home, dataDir } = locations();
  const hole = await blackhole();
  const env = isolatedEnv(root, home);
  // A real, marked data dir first.
  const first = await launch(env, dataDir);
  await first.cleanup();

  const exact = plantOrphan();
  const shifted = plantOrphan();
  await expect.poll(() => psRow(exact.pid)?.ppid === LAUNCHD_PID && psRow(shifted.pid)?.ppid === LAUNCHD_PID).toBe(true);
  writeFileSync(
    join(dataDir, AGENT_PIDS_FILE),
    JSON.stringify({
      v: RECORD_VERSION,
      pids: [
        { pid: exact.pid, spawnedAt: exact.startedAt },
        { pid: shifted.pid, spawnedAt: shifted.startedAt - START_OFFSET_MS },
      ],
    }),
    { mode: RECORD_MODE },
  );

  const second = await launch(env, dataDir);
  await expect.poll(() => second.bootLog().includes(SWEEP_ONE_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await gone(exact.pid);
  const survivor = psRow(shifted.pid);
  expect(survivor?.ppid).toBe(LAUNCHD_PID);
  expect(survivor?.startedAt).toBe(shifted.startedAt);
  expect(recordedPids(dataDir)).toEqual([]);
  expect(hole.connections()).toBe(0);
  await screenshot(second.page, "agent-sweep-by-ownership", "swept");
  evidence("agent-sweep-by-ownership", {
    target: target(),
    exactStartOrphan: { pid: exact.pid, recordedOffsetMs: 0, killed: psRow(exact.pid) === undefined },
    shiftedStartOrphan: { pid: shifted.pid, recordedOffsetMs: -START_OFFSET_MS, alive: survivor !== undefined },
    sweepLogged: second.bootLog().includes(SWEEP_ONE_LOG),
    recordAfterBoot: recordedPids(dataDir),
  });
});
