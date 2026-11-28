// Task 3 (phase 8): the REAL `claude` binary through the adapter's `spawnClaudeCodeProcess`, and the
// boot sweep of `<dataDir>/agent-pids` by ownership.
//
// Strictly free and isolated. The app runs with a scratch HOME and a scratch CLAUDE_CONFIG_DIR, so the
// owner's ~/.claude, ~/.claude.json and that config dir's keychain entry are never read. ANTHROPIC_API_KEY
// is an obviously invalid dummy, and ANTHROPIC_BASE_URL is a closed 127.0.0.1 port, so no request can
// reach Anthropic. A resume of an unknown session is answered by the CLI from disk ("No conversation
// found") before any request; the fresh retry that follows can only hit the closed port.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { addProject, makeGitRepo, send, serverPid } from "./helpers/project";
import { createReporter } from "./helpers/report";
import { onlyProjectId } from "./helpers/seed";
import { SHIPPED_ASAR, target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = createReporter("phase-8");

const TEST_TIMEOUT_MS = 150_000;
const UI_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 20_000;
const GONE_TIMEOUT_MS = 15_000;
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
/** The close fast path's log line: it must never run during a graceful quit. */
const DESKTOP_GONE_LOG = "desktop gone: stopping";
const PLATFORM_BINARY = "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude";
const DUMMY_API_KEY = "sk-ant-api03-INVALID-aftermath-e2e-dummy-key-never-valid";
/** Credentials that would beat the dummy key: refused outright rather than overridden. */
const FORBIDDEN_ENV = [
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "AWS_BEARER_TOKEN_BEDROCK",
];
const MANAGED_SETTINGS = "/Library/Application Support/ClaudeCode/managed-settings.json";

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];
/** Orphans this file planted; the afterEach kills any still alive, after checking identity. */
let planted: { pid: number; startedAt: number }[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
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

/** A 127.0.0.1 port nothing listens on: bound, read, closed. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

/** The isolation every launch of this file uses; refuses to run when a stronger credential is in env. */
async function isolatedEnv(root: string): Promise<{ env: Record<string, string>; port: number }> {
  for (const name of FORBIDDEN_ENV) {
    if (process.env[name] !== undefined) throw new Error(`refusing to run: ${name} is set in the test env`);
  }
  if (existsSync(MANAGED_SETTINGS)) throw new Error(`refusing to run: ${MANAGED_SETTINGS} exists`);
  const home = join(root, "home");
  const config = join(root, "claude-config");
  mkdirSync(home, { recursive: true });
  mkdirSync(config, { recursive: true });
  const port = await closedPort();
  return {
    port,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_API_KEY: DUMMY_API_KEY,
      ANTHROPIC_BASE_URL: `http://${LOOPBACK}:${port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
    },
  };
}

async function launch(env: Record<string, string>, dataDir: string): Promise<Launched> {
  const launched = await launchApp(env, { dataDir });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toContainText("Connected", { timeout: UI_TIMEOUT_MS });
  return launched;
}

const sharedRoot = (): { root: string; dataDir: string } => {
  const made = makeTempRoot();
  tempRoots.push(made.root);
  return made;
};

/** The binary a packaged app must spawn: the unpacked copy, never one inside app.asar. */
const expectedClaude = (): string | undefined =>
  target() === "dev" ? undefined : join(`${SHIPPED_ASAR}.unpacked`, "packages/server", PLATFORM_BINARY);

/** Waits for a recorded pid that is alive, a child of the server and the unpacked `claude`. */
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
  expect(row.command.split(" ")[0]!.endsWith(`/${PLATFORM_BINARY}`)).toBe(true);
  const want = expectedClaude();
  if (want !== undefined) expect(row.command.startsWith(`${want} `)).toBe(true);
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

test("agent-spawn-real-claude-resume", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const { root, dataDir } = sharedRoot();
  const { env, port } = await isolatedEnv(root);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));

  // Launch 1: a project and a thread, no turn.
  const first = await launch(env, dataDir);
  expect(first.output()).toContain(SDK_LOG);
  await addProject(first, repo);
  const created = await rawRpc(first.page, "CreateThread", {
    projectId: onlyProjectId(dataDir),
    agent: "claude",
    model: "haiku",
    permissionMode: "auto",
    title: "resume probe",
  });
  expect(created.ok).toBe(true);
  const threadId = (created as { ok: true; value: { id: string } }).value.id;
  await first.cleanup();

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
  const watch = watchRecord(dataDir);
  await send(page, "resume probe");
  // The adapter flagged resumeNotFound: the engine logs its one retry and shows the notice.
  await expect.poll(() => second.output().includes(FRESH_SESSION_LOG), { timeout: RESUME_TIMEOUT_MS }).toBe(true);
  await expect(page.getByTestId("turn-notice").last()).toHaveText(FRESH_SESSION_NOTICE, { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "agent-spawn-real-claude-resume", "resume-not-found");

  // The fresh retry's child can only reach the closed port: it lives, recorded, until stopped.
  const retry = await liveRecordedClaude(dataDir, server, new Set());
  await page.getByTestId("composer-stop").click();
  await gone(retry.pid);
  await expect.poll(() => recordedPids(dataDir).includes(retry.pid), { timeout: GONE_TIMEOUT_MS }).toBe(false);
  await screenshot(page, "agent-spawn-real-claude-resume", "stopped");

  // A graceful quit with a live child: the close fast path stands down, the child still goes.
  await send(page, "graceful probe");
  const lingering = await liveRecordedClaude(dataDir, server, new Set([retry.pid]));
  await screenshot(page, "agent-spawn-real-claude-resume", "live-before-quit");
  await second.app.close();
  await gone(lingering.pid);
  await gone(server);
  watch.stop();
  const output = second.output();
  expect(output).not.toContain(DESKTOP_GONE_LOG);
  // Every pid the record ever held was one of this server's `claude` children, and none is alive.
  for (const pid of watch.seen) expect(psRow(pid)).toBeUndefined();

  evidence("agent-spawn-real-claude-resume", {
    target: target(),
    isolation: {
      home: "<temp>/home",
      claudeConfigDir: "<temp>/claude-config",
      anthropicApiKey: "dummy (invalid)",
      anthropicBaseUrl: `http://${LOOPBACK}:<closed port>`,
      closedPortListening: false,
      port,
    },
    adapter: SDK_LOG,
    unknownSession,
    resumeNotFoundRetryLogged: output.split(FRESH_SESSION_LOG).length - 1,
    notice: FRESH_SESSION_NOTICE,
    serverPid: server,
    retryChild: { pid: retry.pid, ppid: retry.ppid, binary: retry.command.split(" ")[0] },
    retryChildLeftRecordAfterStop: true,
    gracefulQuitChild: { pid: lingering.pid, binary: lingering.command.split(" ")[0] },
    desktopGoneLogged: output.includes(DESKTOP_GONE_LOG),
    pidsSeenInRecord: [...watch.seen],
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
  const { root, dataDir } = sharedRoot();
  const { env } = await isolatedEnv(root);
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
  await expect.poll(() => second.output().includes(SWEEP_ONE_LOG), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await gone(exact.pid);
  const survivor = psRow(shifted.pid);
  expect(survivor?.ppid).toBe(LAUNCHD_PID);
  expect(survivor?.startedAt).toBe(shifted.startedAt);
  expect(recordedPids(dataDir)).toEqual([]);
  await screenshot(second.page, "agent-sweep-by-ownership", "swept");
  evidence("agent-sweep-by-ownership", {
    exactStartOrphan: { pid: exact.pid, recordedOffsetMs: 0, killed: psRow(exact.pid) === undefined },
    shiftedStartOrphan: { pid: shifted.pid, recordedOffsetMs: -START_OFFSET_MS, alive: survivor !== undefined },
    sweepLog: SWEEP_ONE_LOG,
    recordAfterBoot: recordedPids(dataDir),
  });
});
