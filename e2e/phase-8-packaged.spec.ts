// Phase 8 (Task 6): the shipped `.app` and its probe copy. Every probe launch is hidden by
// `e2e/helpers/hide-window.cjs`, loaded by the probe-only bootstrap entry `ensureProbe` builds into
// the probe (test instrumentation, never an app switch; global-setup proves the hiding before any
// probe launch), with no Dock tile, and runs on a temp HOME. The packaged app ignores every AFTERMATH_* switch, so the scripted agent is inert
// here: no test in this file ever sends a chat message (a send would reach the real SDK).
//
// Evidence holds booleans, counts, modes, hashes and log-line outcomes: never a path under the
// owner's home, never the token.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractFile, getRawHeader, listPackage } from "@electron/asar";
import { FuseState, FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { ENTITLEMENTS, postChecks } from "../scripts/package.mjs";
import { signatureOf } from "../scripts/signing.mjs";
import { showSidebarTab } from "./helpers/sidebar-tab";
import { SETUP_HEAD_ENV } from "./helpers/global-setup";
import { expectHashedKeychainOnly, securityShimScript } from "./helpers/phase9";
import { E2E_HIDDEN_ENV, isolatedHomeEnv, launchApp, makeTempHome, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import {
  COLD_LAUNCHES,
  descendantsOf,
  envKeysOf,
  expectConnected,
  expectProbeHidden,
  HARD_KILL_REAP_MS,
  killSurvivors,
  launchProbe,
  launchTimes,
  onScreenWindowsOf,
  loadNow,
  machineLoad,
  type MachineLoad,
  medianOf,
  PACKAGED_COLD_CONNECTED_MAX_MS,
  PACKAGED_CONNECTED_MAX_MS,
  PACKAGED_FCP_MAX_MS,
  PACKAGED_VS_PAYLOAD_CONNECTED_RATIO,
  perfConditions,
  perfEnv,
  psAll,
  psRow,
  recordPackagedPerf,
  REAP_POLL_MS,
  stillAlive,
  waitGone,
  WARM_COUNTED,
  WARM_DISCARDED,
  type PsRow,
} from "./helpers/packaged";
import { rawRpc } from "./helpers/observe";
import { asarHeaderHash, BONJOUR_SERVICES_KEY, PROBE_BONJOUR_TYPE, PROBE_BOOTSTRAP_NAME, PROBE_BOOTSTRAP_SOURCE, PROBE_HIDER_NAME, UI_ELEMENT_KEY } from "./helpers/probe";
import { appServerPid, openCdp, startFrameProbe, stopFrameProbe, type FrameReport } from "./helpers/perf";
import { addProject, FIXTURES_DIR, makeGitRepo, realPath, repoName } from "./helpers/project";
import { artifactDirOf, createReporter, PERF_TAG } from "./helpers/report";
import {
  APP_PATH,
  HIDE_WINDOW_SOURCE,
  PACKAGED_DATA_SUBPATH,
  PACKAGED_ELECTRON_PROFILE_DIR,
  PROBE_BINARY,
  PROBE_APP,
  repoRoot,
  sha256File,
  SHIPPED_ASAR,
  stockElectron,
  webIndexUrl,
  type BuildStamp,
} from "./helpers/target";
import { openTerminalViaKey, run, terminals, waitForLine, waitForPrompt } from "./helpers/terminal";

const PHASE = "phase-8";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

// ---------------------------------------------------------------- constants

const TEST_TIMEOUT_MS = 90_000;
const STARTUP_TEST_TIMEOUT_MS = 300_000;
const UI_TIMEOUT_MS = 15_000;
const LOG_TIMEOUT_MS = 10_000;
const DEVTOOLS_SETTLE_MS = 500;
const CSP_SETTLE_MS = 300;
const IDLE_CALIBRATION_MS = 1_000;
const CALIBRATION_ROUNDS = 3;
const CHILD_TIMEOUT_MS = 10_000;
/** How long the hard-kill test keeps polling past the budget, so a miss is measured, not cut off. */
const REAP_OBSERVE_MS = 3 * HARD_KILL_REAP_MS;

const DB_FILE = "aftermath.db";
const PROFILE_MARKER = ".aftermath-profile";
const MARKER_MODE = 0o600;
const DATA_DIR_MODE = 0o700;
const PERMISSION_BITS = 0o777;
const EXEC_MODE = 0o755;
const ELECTRON_PROFILE_DIR = PACKAGED_ELECTRON_PROFILE_DIR;
const CRASHPAD_DIR = "Crashpad";
const DATA_DIR_NAME = "Aftermath";
const DEV_DATA_DIR_NAME = "Aftermath Dev";
const APPLICATION_SUPPORT = join("Library", "Application Support");
const MIGRATIONS_TABLE = "effect_sql_migrations";
const MIGRATIONS_SOURCE = join(repoRoot, "packages/server/src/db/migrations.ts");
const MIGRATION_KEY = /^\s*"(\d+)_[\w-]+":/gm;
const VITE_CONFIG = join(repoRoot, "apps/web/vite.config.ts");
const BUILDER_CONFIG = join(repoRoot, "apps/desktop/electron-builder.config.mjs");
const STAGE_MANIFEST = join(repoRoot, "apps/desktop/.stage/package.json");
const UNPACKED_REL = "Contents/Resources/app.asar.unpacked";
const SERVER_MODULES = "packages/server/node_modules";
const SPAWN_HELPER_REL = `${SERVER_MODULES}/node-pty/prebuilds/darwin-arm64/spawn-helper`;
const CLAUDE_REL = `${SERVER_MODULES}/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`;
const SDK_PLATFORM_PACKAGE = /^\/packages\/server\/node_modules\/@anthropic-ai\/claude-agent-sdk-[^/]+\/package\.json$/;
const PTY_FOREIGN_PREBUILD = /\/node-pty\/prebuilds\/(win32|linux)-/;
const REACT_VIRTUAL = "/packages/server/node_modules/@tanstack/react-virtual";
const BYTES_PER_KB = 1024;

const BOOT_FAILED_TITLE = "Aftermath’s engine didn’t start";
const SECOND_INSTANCE_LOG = "[desktop] second-instance: focusing window";
const SECOND_INSTANCE_TIMEOUT_MS = 20_000;
/** Phase 10 (F14): a packaged Search answers far inside the 5 000 ms test delay it must ignore. */
const SEARCH_INERT_MAX_MS = 1_000;
const SDK_LOG = "[server] agent claude: sdk";
const SCRIPTED_LOG = "scripted";
const TERMINAL_SWEEP_LOG = /\[server\] terminal sweep killed (\d+) recorded leftover\(s\)/;
const AGENT_SWEEP_LOG = /\[server\] agent sweep killed (\d+) recorded leftover\(s\)/;
const DEV_DIR_LOG = /\[desktop\] dev data dir: (moved|kept|none)/;
const MIGRATION_LINE = /migrat/i;
const MIGRATION_STAMP_GAP_MS = 1_100;
const VERSION_ENV = "AFTERMATH_VERSION";
/** packages/server/src/http.ts: with diagnostics off, `GetDiagnostics` fails `NotFound`. */
const DIAGNOSTICS_REFUSED_TAG = "NotFound";
const APP_ENV_PREFIX = "AFTERMATH_";
const UTILITY_FLAG = "--type=utility";
const VIEW_ROLES = ["togglefullscreen", "resetzoom", "zoomin", "zoomout"];
const FORBIDDEN_ROLES = ["toggledevtools", "reload", "forcereload"];
const DEVTOOLS_KEYS = ["Alt+Meta+KeyI", "Meta+Shift+KeyI"];
const BLOCKED_FETCH_URL = "https://example.invalid/";
const SLEEP_COMMAND = "sleep 300";
const SLEEP_ARGV = /(^|\/)sleep 300$/;
const SIX_TIMES_SEVEN = "echo $((6*7))";
const FORTY_TWO = "42";
const QUARANTINE_ATTR = "com.apple.quarantine";
const CODESIGN = "/usr/bin/codesign";
const SPCTL = "/usr/sbin/spctl";
const XATTR = "/usr/bin/xattr";
const DU = "/usr/bin/du";
const PHASE_4B_STARTUP = join(artifactDirOf("phase-4b"), "perf-startup.json");

/** The runtime externals and their peers, as the server imports them (Global Constraints). */
const EXTERNALS = [
  { name: "@anthropic-ai/claude-agent-sdk", subpath: "sdk.mjs", file: true },
  { name: "zod" },
  { name: "@anthropic-ai/sdk" },
  { name: "@modelcontextprotocol/sdk", subpath: "client/index.js" },
  { name: "file-type" },
  { name: "ws" },
  { name: "node-pty" },
] as const;

/** A predictable shell for the terminal tests (the owner's rc files never run). */
const ZSHRC = "PS1='%1~ %# '\n";
const RUNNER_SHELL_VARS = ["PS1", "TERM_PROGRAM", "TERM_SESSION_ID", "ZDOTDIR"] as const;

// ---------------------------------------------------------------- bookkeeping

let apps: Launched[] = [];
let roots: string[] = [];
let dirs: string[] = [];
let servers: Server[] = [];
let orphans: PsRow[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const lastPage = spawned.at(-1)?.page ?? apps.at(-1)?.page;
  if (lastPage && info.status !== "passed") await screenshot(lastPage, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const s of spawned) await s.close().catch(() => undefined);
    killSurvivors(orphans);
    for (const server of servers) await new Promise<void>((r) => server.close(() => r()));
    for (const root of roots) removeTempRoot(root);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    spawned = [];
    roots = [];
    dirs = [];
    servers = [];
    orphans = [];
  }
});
test.afterAll(() => writeReport());

const track = <T extends Launched>(launched: T): T => {
  apps.push(launched);
  return launched;
};

const tempHome = (): ReturnType<typeof makeTempHome> => {
  const t = makeTempHome();
  roots.push(t.root);
  return t;
};

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** The temp HOME a packaged data dir sits under. */
const homeOf = (dataDir: string): string => dataDir.slice(0, -`/${PACKAGED_DATA_SUBPATH}`.length);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sha256Of = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

const capture = (command: string, args: string[]) => spawnSync(command, args, { encoding: "utf8" });

/** Polls the launch's output until `re` matches; returns the match. */
async function waitForOutput(launched: Launched, re: RegExp | string, ms = LOG_TIMEOUT_MS): Promise<string> {
  await expect
    .poll(() => (typeof re === "string" ? launched.output().includes(re) : re.test(launched.output())), { timeout: ms })
    .toBe(true);
  if (typeof re === "string") return re;
  return re.exec(launched.output())![0];
}

/** The shipped asar's build stamp. */
const shippedStamp = (): BuildStamp =>
  (JSON.parse(extractFile(SHIPPED_ASAR, "package.json").toString("utf8")) as { aftermathBuild: BuildStamp }).aftermathBuild;


/** Every migration id this build knows, read from the server's migration record. */
function migrationIds(): number[] {
  const source = readFileSync(MIGRATIONS_SOURCE, "utf8");
  return [...source.matchAll(MIGRATION_KEY)].map((m) => Number(m[1])).sort((a, b) => a - b);
}

/** The full migrations rows (`id|created_at|name`): a re-run migration would change its row. */
function migrationRows(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT migration_id, created_at, name FROM ${MIGRATIONS_TABLE} ORDER BY migration_id`).all() as {
      migration_id: number;
      created_at: string;
      name: string;
    }[];
    return rows.map((r) => `${r.migration_id}|${r.created_at}|${r.name}`);
  } finally {
    db.close();
  }
}

function recordedMigrations(dataDir: string): number[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT migration_id FROM ${MIGRATIONS_TABLE} ORDER BY migration_id`).all() as {
      migration_id: number;
    }[];
    return rows.map((r) => Number(r.migration_id));
  } finally {
    db.close();
  }
}

/** Phase 6's `BUILD_CSP`, read from `apps/web/vite.config.ts`'s source (one definition, never copied). */
function buildCsp(): string {
  const source = readFileSync(VITE_CONFIG, "utf8");
  const arrays = new Map<string, string>();
  for (const m of source.matchAll(/const (\w+_CSP) = \[([\s\S]*?)\];/g)) arrays.set(m[1]!, m[2]!);
  const expand = (name: string): string[] => {
    const body = arrays.get(name);
    if (body === undefined) throw new Error(`vite.config.ts has no ${name}`);
    const out: string[] = [];
    for (const m of body.matchAll(/\.\.\.(\w+)|"([^"]*)"/g)) {
      if (m[1] !== undefined) out.push(...expand(m[1]));
      else out.push(m[2]!);
    }
    return out;
  };
  return expand("BUILD_CSP").join("; ");
}

const TERMINAL_PIDS_FILE = "terminal-pids";
const AGENT_PIDS_FILE = "agent-pids";

/** How many processes a server pid record (`{ pids: [{ pid }] }`) lists that are still alive. */
function recordedAlive(dataDir: string, file: string): number {
  try {
    const body = JSON.parse(readFileSync(join(dataDir, file), "utf8")) as { pids?: { pid: number }[] };
    return (body.pids ?? []).filter((p) => psRow(p.pid) !== undefined).length;
  } catch {
    return 0;
  }
}

/** `{ exists, mtimeMs, size, ino, mode }` of a path, read-only. */
function statOf(path: string): Record<string, unknown> {
  try {
    const s = statSync(path);
    return { exists: true, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size, ino: s.ino, mode: s.mode };
  } catch {
    return { exists: false };
  }
}

/** A WAL-mode sqlite file, as every Aftermath database is; `migrationsTop` writes ids 1..top. */
/** A migration id no build has (ids start at 1): below the newest, so only the set check refuses it. */
const UNKNOWN_MIGRATION_ID = 0;

function writeDb(file: string, migrationsTop?: number, extraMigrationIds: ReadonlyArray<number> = []): void {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE seed (id INTEGER PRIMARY KEY, note TEXT NOT NULL)");
    db.prepare("INSERT INTO seed (note) VALUES (?)").run("phase-8 refusal seed");
    if (migrationsTop !== undefined) {
      db.exec(
        `CREATE TABLE ${MIGRATIONS_TABLE} (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP, name VARCHAR(255) NOT NULL)`,
      );
      const insert = db.prepare(`INSERT INTO ${MIGRATIONS_TABLE} (migration_id, name) VALUES (?, ?)`);
      for (let id = 1; id <= migrationsTop; id++) insert.run(id, `m${id}`);
      for (const id of extraMigrationIds) insert.run(id, `m${id}`);
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

const writeMarker = (dir: string, profile: string): void =>
  writeFileSync(join(dir, PROFILE_MARKER), profile, { mode: MARKER_MODE });

/** Runs `fn` with the runner terminal's own shell variables unset (so the app's shell starts predictably). */
async function withoutRunnerShellVars<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of RUNNER_SHELL_VARS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

/** The probe with `/bin/zsh` and a temp `ZDOTDIR` holding only a fixed prompt. */
async function launchProbeShell(opts: { dataDir?: string } = {}): Promise<Launched> {
  const zdotdir = scratchDir("aftermath-zdot-");
  writeFileSync(join(zdotdir, ".zshrc"), ZSHRC);
  return withoutRunnerShellVars(() => launchProbe({ SHELL: "/bin/zsh", ZDOTDIR: zdotdir }, opts));
}

/** A probe launch, tracked, hidden-checked and connected. */
async function connectedProbe(launched: Launched): Promise<Launched> {
  track(launched);
  await expectConnected(launched.page);
  await expectProbeHidden(launched);
  return launched;
}

/** The error page's title and message. */
async function errorPage(page: Page): Promise<{ title: string; message: string }> {
  await expect(page.locator("h1")).toHaveText(BOOT_FAILED_TITLE, { timeout: UI_TIMEOUT_MS });
  return {
    title: (await page.locator("h1").textContent()) ?? "",
    message: (await page.locator("pre").textContent()) ?? "",
  };
}

type Spawned = { page: Page; pid: number; output: () => string; close: () => Promise<void> };
let spawned: Spawned[] = [];
const DEVTOOLS_LINE = /DevTools listening on (ws:\/\/\S+)/;
const SPAWN_READY_MS = 20_000;
const SPAWN_EXIT_MS = 10_000;

/**
 * The payload (stock Electron + the shipped asar, unpackaged), spawned directly with every byte of
 * its output kept, hidden by AFTERMATH_E2E_HIDDEN, and driven over CDP. `env` has no
 * AFTERMATH_DATA_DIR, so the dev profile resolves its own data dir below `HOME`.
 */
async function spawnPayload(env: Record<string, string>): Promise<Spawned> {
  if (env.HOME === undefined) throw new Error("spawnPayload needs the scratch HOME it runs on");
  const childEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...isolatedHomeEnv(env.HOME),
    ...env,
    ...E2E_HIDDEN_ENV,
  };
  delete childEnv.AFTERMATH_DATA_DIR;
  const child = spawn(stockElectron(), [SHIPPED_ASAR, "--remote-debugging-port=0"], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: Buffer) => (output += chunk.toString("utf8"));
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  const close = async (): Promise<void> => {
    await browser?.close().catch(() => undefined);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exited, sleep(SPAWN_EXIT_MS)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  let browser: Browser | undefined;
  try {
    await expect.poll(() => DEVTOOLS_LINE.test(output), { timeout: SPAWN_READY_MS }).toBe(true);
    browser = await chromium.connectOverCDP(DEVTOOLS_LINE.exec(output)![1]!);
    const index = webIndexUrl("payload");
    await expect
      .poll(() => browser!.contexts().flatMap((c) => c.pages()).some((p) => p.url() === index), { timeout: SPAWN_READY_MS })
      .toBe(true);
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url() === index)!;
    const handle = { page, pid: child.pid!, output: () => output, close };
    spawned.push(handle);
    return handle;
  } catch (error) {
    await close();
    throw error;
  }
}

// ---------------------------------------------------------------- tests

test("bundle-layout", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "bundle-layout";
  // Task 2's post-checks, re-run as they are (signature, fuses, asar contents, unpacked modes,
  // claude --version, stamp), against the stage's stamp exactly as package.mjs runs them.
  const stageStamp = (JSON.parse(readFileSync(STAGE_MANIFEST, "utf8")) as { aftermathBuild: BuildStamp }).aftermathBuild;
  const fuseTable = await builderFuseTable();
  let postChecksPassed = false;
  await postChecks(stageStamp, fuseTable);
  postChecksPassed = true;

  // HEAD as the stale guard saw it at global-setup: other agents may commit while the run goes on,
  // and the package under test is the one the guard accepted.
  const stamp = shippedStamp();
  const head = process.env[SETUP_HEAD_ENV];
  expect(head, "global-setup did not record the HEAD it accepted").toMatch(/^[0-9a-f]{40}$/);
  expect(stamp.commit, "the asar stamp's commit is the run's HEAD").toBe(head);

  const entries = listPackage(SHIPPED_ASAR, { isPack: false });
  const sdkPlatforms = entries.filter((p) => SDK_PLATFORM_PACKAGE.test(p));
  expect(sdkPlatforms, "exactly one SDK platform package").toHaveLength(1);
  const unpackedPrebuilds = join(APP_PATH, UNPACKED_REL, SERVER_MODULES, "node-pty/prebuilds");
  const prebuildDirs = existsSync(unpackedPrebuilds) ? readdirSync(unpackedPrebuilds) : [];
  const foreignPrebuilds = [
    ...entries.filter((p) => PTY_FOREIGN_PREBUILD.test(p)),
    ...prebuildDirs.filter((d) => /^(win32|linux)-/.test(d)),
  ];
  expect(foreignPrebuilds, "node-pty ships win32/linux prebuilds").toEqual([]);
  const reactVirtual = entries.filter((p) => p.startsWith(REACT_VIRTUAL));
  expect(reactVirtual, "@tanstack/react-virtual ships under the server's node_modules").toEqual([]);

  const du = capture(DU, ["-sk", APP_PATH]);
  expect(du.status).toBe(0);
  const appSizeBytes = Number.parseInt(du.stdout, 10) * BYTES_PER_KB;
  expect(appSizeBytes).toBeGreaterThan(0);
  recordPackagedPerf(t, [{ test: t, metric: "APP_SIZE_BYTES", value: appSizeBytes, budget: null, informational: true }]);
  evidence(t, {
    postChecksPassed,
    stampCommitIsHead: stamp.commit === head,
    headIsTheRunsAcceptedHead: true,
    stampDirty: stamp.dirty,
    stampEqualsStage: JSON.stringify(stamp) === JSON.stringify(stageStamp),
    asarEntries: entries.length,
    sdkPlatformPackages: sdkPlatforms.map((p) => p.split("/").at(-2)),
    nodePtyPrebuilds: prebuildDirs,
    nodePtyForeignPrebuilds: foreignPrebuilds.length,
    reactVirtualUnderServer: reactVirtual.length,
    APP_SIZE_BYTES: appSizeBytes,
  });
});

/** The fuse wire as `{ FuseName: "on" | "off" | other }`, with every fuse the binary carries. */
async function fuseWire(app: string): Promise<Record<string, string>> {
  const wire = (await getCurrentFuseWire(app)) as unknown as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, state] of Object.entries(wire)) {
    if (key === "version") continue;
    const name = FuseV1Options[Number(key)] ?? `fuse${key}`;
    out[name] = state === FuseState.ENABLE ? "on" : state === FuseState.DISABLE ? "off" : String(state);
  }
  return out;
}

/** Task 2's fuse table: what electron-builder sets plus the Electron defaults it cannot set. */
async function builderFuseTable(): Promise<Record<string, boolean>> {
  const config = (await import(BUILDER_CONFIG)) as {
    ELECTRON_FUSES: Record<string, boolean>;
    ELECTRON_DEFAULT_FUSES: Record<string, boolean>;
  };
  return { ...config.ELECTRON_FUSES, ...config.ELECTRON_DEFAULT_FUSES };
}

type AsarEntry = { size?: number; hash?: string; unpacked?: boolean; executable?: boolean };

/** `path → { size, integrity hash, unpacked, executable }` for every file in an asar header. */
function asarFiles(asar: string): Map<string, AsarEntry> {
  type Node = { files?: Record<string, Node>; size?: number; integrity?: { hash: string }; unpacked?: boolean; executable?: boolean };
  const header = JSON.parse(getRawHeader(asar).headerString) as Node;
  const out = new Map<string, AsarEntry>();
  const walk = (node: Node, prefix: string) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const path = prefix === "" ? name : `${prefix}/${name}`;
      if (child.files !== undefined) walk(child, path);
      else out.set(path, { size: child.size, hash: child.integrity?.hash, unpacked: child.unpacked === true, executable: child.executable === true });
    }
  };
  walk(header, "");
  return out;
}

/** How the probe's asar differs from the shipped one, file by file. */
function compareProbeAsar(shippedAsar: string, probeAsar: string) {
  const a = asarFiles(shippedAsar);
  const b = asarFiles(probeAsar);
  // Packed files: the header entries (size and integrity hash) must match. Unpacked files: the bytes
  // on disk must match (the shipped header records pre-signing sizes of the Mach-O files that
  // electron-builder signs after writing it, so their header entries are not comparable).
  const differs = (k: string): boolean => {
    const x = a.get(k)!;
    const y = b.get(k)!;
    if (x.unpacked && y.unpacked) {
      return sha256File(join(`${shippedAsar}.unpacked`, k)) !== sha256File(join(`${probeAsar}.unpacked`, k));
    }
    return JSON.stringify(x) !== JSON.stringify(y);
  };
  const changed = [...a.keys()].filter((k) => b.has(k) && differs(k)).sort();
  const added = [...b.keys()].filter((k) => !a.has(k)).sort();
  const removed = [...a.keys()].filter((k) => !b.has(k)).sort();
  const shippedManifest = JSON.parse(extractFile(shippedAsar, "package.json").toString("utf8")) as Record<string, unknown>;
  const probeManifest = JSON.parse(extractFile(probeAsar, "package.json").toString("utf8")) as Record<string, unknown>;
  const manifestDelta = Object.fromEntries(
    Object.keys({ ...shippedManifest, ...probeManifest })
      .filter((k) => JSON.stringify(shippedManifest[k]) !== JSON.stringify(probeManifest[k]))
      .map((k) => [k, probeManifest[k]]),
  );
  const addedMatchSources =
    extractFile(probeAsar, PROBE_BOOTSTRAP_NAME).equals(readFileSync(PROBE_BOOTSTRAP_SOURCE)) &&
    extractFile(probeAsar, PROBE_HIDER_NAME).equals(readFileSync(HIDE_WINDOW_SOURCE));
  return { same: a.size - changed.length - removed.length, changed, added, removed, manifestDelta, shippedMain: shippedManifest.main, addedMatchSources };
}

/** Top-level Info.plist keys whose values differ between two apps (`plutil -convert json`). */
function infoPlistDiff(a: string, b: string): string[] {
  const read = (app: string) =>
    JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" })) as Record<
      string,
      unknown
    >;
  const x = read(a);
  const y = read(b);
  return Object.keys({ ...x, ...y })
    .filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]))
    .sort();
}

/** Info.plist's `ElectronAsarIntegrity` hash of an app. */
const plistIntegrityHash = (app: string): string =>
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :ElectronAsarIntegrity:Resources/app.asar:hash", join(app, "Contents/Info.plist")], {
    encoding: "utf8",
  }).trim();

test("codesign-and-fuses", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "codesign-and-fuses";
  const verify = capture(CODESIGN, ["--verify", "--deep", "--strict", APP_PATH]);
  expect(verify.status, verify.stderr).toBe(0);
  const details = capture(CODESIGN, ["-dvv", APP_PATH]);
  const detailText = `${details.stdout}${details.stderr}`;
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(detailText)?.[1]?.split(",") ?? [];
  // Ad hoc, or a stable certificate (scripts/signing.mjs) so macOS keeps privacy grants across updates.
  const signature = signatureOf(detailText);
  expect(signature, "signed ad hoc or by a certificate").toBeDefined();
  expect(flags).toContain("runtime");
  const ents = capture(CODESIGN, ["-d", "--entitlements", "-", "--xml", APP_PATH]);
  const entKeys = [...ents.stdout.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]!).sort();
  expect(entKeys).toEqual([...ENTITLEMENTS].sort());

  // The wire is exactly Task 2's table (all nine fuses), fuse for fuse.
  const expected = Object.fromEntries(
    Object.entries(await builderFuseTable()).map(([k, on]) => [k.charAt(0).toUpperCase() + k.slice(1), on ? "on" : "off"]),
  );
  const shippedWire = await fuseWire(APP_PATH);
  expect(shippedWire).toEqual(expected);

  // The probe differs from the shipped app in exactly three places (owner rulings): the inspect
  // fuse, the probe-only bootstrap entry in its asar (every shipped file byte-identical), and
  // Info.plist's LSUIElement (plus the integrity hash the re-pack implies).
  const probeWire = await fuseWire(PROBE_APP);
  const differing = Object.keys({ ...shippedWire, ...probeWire }).filter((k) => shippedWire[k] !== probeWire[k]);
  expect(differing).toEqual(["EnableNodeCliInspectArguments"]);
  expect(probeWire.EnableNodeCliInspectArguments).toBe("on");
  const shippedAsarSha = sha256File(SHIPPED_ASAR);
  const probeAsar = join(PROBE_APP, "Contents/Resources/app.asar");
  const asarDiff = compareProbeAsar(SHIPPED_ASAR, probeAsar);
  expect(asarDiff.changed).toEqual(["package.json"]);
  expect(asarDiff.added).toEqual([PROBE_BOOTSTRAP_NAME, PROBE_HIDER_NAME].sort());
  expect(asarDiff.removed).toEqual([]);
  expect(asarDiff.manifestDelta).toEqual({ main: PROBE_BOOTSTRAP_NAME, aftermathProbe: { main: asarDiff.shippedMain } });
  expect(asarDiff.addedMatchSources).toBe(true);
  const probeIntegrity = plistIntegrityHash(PROBE_APP);
  expect(probeIntegrity).toBe(asarHeaderHash(probeAsar));
  expect(plistIntegrityHash(APP_PATH)).toBe(asarHeaderHash(SHIPPED_ASAR));
  // Info.plist: only the integrity hash, the probe's LSUIElement (no Dock tile from launch) and the
  // test-only Bonjour type appended to NSBonjourServices (remote access Task 13) may differ.
  const plistDiff = infoPlistDiff(APP_PATH, PROBE_APP);
  expect(plistDiff).toEqual(["ElectronAsarIntegrity", UI_ELEMENT_KEY, BONJOUR_SERVICES_KEY].sort());
  const bonjourOf = (app: string): unknown =>
    JSON.parse(execFileSync("/usr/bin/plutil", ["-extract", BONJOUR_SERVICES_KEY, "json", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }));
  expect(bonjourOf(PROBE_APP)).toEqual([...(bonjourOf(APP_PATH) as string[]), PROBE_BONJOUR_TYPE]);
  const probeUiElement = execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${UI_ELEMENT_KEY}`, join(PROBE_APP, "Contents/Info.plist")], {
    encoding: "utf8",
  }).trim();
  expect(probeUiElement).toBe("true");
  const probeVerify = capture(CODESIGN, ["--verify", "--deep", "--strict", PROBE_APP]);
  expect(probeVerify.status, probeVerify.stderr).toBe(0);

  // Gatekeeper: recorded, not judged (no Developer ID, so a rejection is expected).
  const spctl = capture(SPCTL, ["--assess", "--type", "execute", APP_PATH]);
  const spctlText = `${spctl.stdout}${spctl.stderr}`;
  const verdict = /:\s*(accepted|rejected)/.exec(spctlText)?.[1] ?? "unknown";
  const source = /source=(.*)/.exec(spctlText)?.[1]?.trim() ?? null;
  // A local build carries no quarantine attribute.
  const quarantine = capture(XATTR, ["-p", QUARANTINE_ATTR, APP_PATH]);
  expect(quarantine.status, "the shipped app carries com.apple.quarantine").not.toBe(0);

  evidence(t, {
    codesignVerifyDeepStrict: verify.status === 0,
    signature,
    flags,
    entitlements: entKeys,
    fuses: shippedWire,
    probeFuses: probeWire,
    probeDiffersOnlyIn: differing,
    asarSha256: shippedAsarSha,
    probeAsar: {
      sameFiles: asarDiff.same,
      changed: asarDiff.changed,
      added: asarDiff.added,
      removed: asarDiff.removed,
      manifestDelta: asarDiff.manifestDelta,
      addedFilesEqualE2eSources: asarDiff.addedMatchSources,
      integrityHashMatchesHeader: probeIntegrity === asarHeaderHash(probeAsar),
      infoPlistKeysDiffering: plistDiff,
      codesignVerifyDeepStrict: probeVerify.status === 0,
    },
    spctl: { exitCode: spctl.status, verdict, source, expected: "rejected (no Developer ID)" },
    quarantine: quarantine.status === 0 ? "present" : "absent",
  });
});

/** Run by the stock Electron as Node: resolves each external from its shipped package.json and imports it. */
const EXTERNALS_PROBE = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [modulesDir, list] = process.argv.slice(2);
const CONDITIONS = ["node", "import", "default"];
const pick = (t) => {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) { for (const x of t) { const r = pick(x); if (r) return r; } return null; }
  if (t && typeof t === "object") {
    for (const [k, v] of Object.entries(t)) if (CONDITIONS.includes(k)) { const r = pick(v); if (r) return r; }
  }
  return null;
};
const resolveIn = (dir, subpath, file) => {
  if (file) return dir + "/" + subpath;
  const pj = JSON.parse(readFileSync(dir + "/package.json", "utf8"));
  const key = subpath ? "./" + subpath : ".";
  let ex = pj.exports;
  if (ex === undefined) return dir + "/" + (subpath ?? pj.main ?? "index.js");
  if (typeof ex === "string" || Array.isArray(ex) || !Object.keys(ex).some((k) => k.startsWith("."))) ex = { ".": ex };
  if (ex[key] !== undefined) return dir + "/" + pick(ex[key]).replace(/^\\.\\//, "");
  for (const [k, v] of Object.entries(ex)) {
    if (!k.includes("*")) continue;
    const [a, b] = k.split("*");
    if (key.startsWith(a) && key.endsWith(b)) return dir + "/" + pick(v).replace("*", key.slice(a.length, key.length - b.length)).replace(/^\\.\\//, "");
  }
  throw new Error("no export " + key);
};
const out = [];
for (const { name, subpath, file } of JSON.parse(list)) {
  const dir = modulesDir + "/" + name;
  try {
    const entry = resolveIn(dir, subpath, file);
    const mod = await import(pathToFileURL(entry).href);
    out.push({ name, entry: entry.slice(modulesDir.length + 1), ok: true, exports: Object.keys(mod).length });
  } catch (error) {
    out.push({ name, ok: false, error: String(error && error.message || error).split("\\n")[0] });
  }
}
console.log("EXTERNALS " + JSON.stringify(out));
`;

test("externals-resolve", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "externals-resolve";
  const scratch = scratchDir("aftermath-externals-");
  const probeFile = join(scratch, "probe.mjs");
  writeFileSync(probeFile, EXTERNALS_PROBE);
  const modulesDir = join(SHIPPED_ASAR, SERVER_MODULES);
  const result = spawnSync(stockElectron(), [probeFile, modulesDir, JSON.stringify(EXTERNALS)], {
    encoding: "utf8",
    timeout: TEST_TIMEOUT_MS / 2,
    env: { PATH: process.env.PATH ?? "", HOME: scratch, ELECTRON_RUN_AS_NODE: "1" },
  });
  const line = result.stdout.split("\n").find((l) => l.startsWith("EXTERNALS "));
  expect(line, `the externals probe printed nothing: ${result.stderr.slice(0, 2000)}`).toBeDefined();
  const imports = JSON.parse(line!.slice("EXTERNALS ".length)) as { name: string; entry?: string; ok: boolean; error?: string }[];
  for (const i of imports) expect(i.ok, `${i.name}: ${i.error ?? ""}`).toBe(true);
  expect(imports.map((i) => i.name)).toEqual(EXTERNALS.map((e) => e.name));
  expect(imports.find((i) => i.name === "@anthropic-ai/claude-agent-sdk")?.entry).toMatch(/sdk\.mjs$/);

  const versions = EXTERNALS.map((e) => {
    const pj = JSON.parse(extractFile(SHIPPED_ASAR, `${SERVER_MODULES}/${e.name}/package.json`).toString("utf8")) as {
      name: string;
      version: string;
    };
    expect(pj.name).toBe(e.name);
    return `${pj.name}@${pj.version}`;
  });

  // The unpacked claude runs (no API call): scratch HOME and config dir.
  const claude = join(APP_PATH, UNPACKED_REL, CLAUDE_REL);
  const version = spawnSync(claude, ["--version"], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    env: { PATH: process.env.PATH ?? "", HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, ".claude") },
  });
  expect(version.status, version.stderr).toBe(0);
  evidence(t, {
    imports: imports.map(({ name, entry, ok }) => ({ name, entry, ok })),
    versions,
    claudeVersion: version.stdout.trim(),
    claudeExitCode: version.status,
  });
});

test("test-switches-inert", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "test-switches-inert";
  const scratch = scratchDir("aftermath-inert-");
  const override = join(scratch, "override");
  const canaryRan = join(scratch, "canary-ran");
  const canary = join(scratch, "canary.cjs");
  writeFileSync(canary, `require("node:fs").writeFileSync(${JSON.stringify(canaryRan)}, "ran");\n`);
  // Phase 9 (pre-flight A15): the account-CLI stand-in writes a canary when anything runs it.
  const accountCliRan = join(scratch, "account-cli-ran");
  const accountCli = join(scratch, "account-cli.sh");
  writeFileSync(accountCli, `#!/bin/sh\necho ran > ${JSON.stringify(accountCliRan)}\nexit 0\n`, { mode: 0o755 });
  const testApiLog = "sdk (test api)";
  // Review C1: the packaged app ignores the switch, so "Check" runs the REAL bundled CLI. A logging
  // `security` shim (exit 44, "not found") is first on this launch's PATH, so the real Keychain is
  // never reached; the check below only runs when the server's live PATH starts with it.
  const shimDir = join(scratch, "security-shim");
  const shimLog = join(scratch, "security-shim.log");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(
    join(shimDir, "security"),
    securityShimScript(shimLog),
    { mode: 0o755 },
  );
  let markerRequests = 0;
  const marker = createServer((_req, res) => {
    markerRequests += 1;
    res.end("<!doctype html><title>marker</title>marker");
  });
  servers.push(marker);
  await new Promise<void>((r) => marker.listen(0, "127.0.0.1", () => r()));
  const port = (marker.address() as { port: number }).port;

  const launched = track(
    await launchProbe({
      AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
      AFTERMATH_E2E_HIDDEN: "1",
      AFTERMATH_TEST_DIAGNOSTICS: "1",
      AFTERMATH_TEST_FAIL_BOOT: "1",
      AFTERMATH_DATA_DIR: override,
      AFTERMATH_RENDERER_URL: `http://127.0.0.1:${port}`,
      AFTERMATH_TOKEN: "x",
      AFTERMATH_TEST_CLAUDE_API: `http://127.0.0.1:${port}`,
      AFTERMATH_TEST_ACCOUNT_CLI: accountCli,
      AFTERMATH_TEST_REMOVE_TIMEOUT_MS: "1",
      AFTERMATH_TEST_REMOVE_HOLD_MS: "1",
      // Phase 10 (preflight F14): a 5 s Search delay, proven ignored by the timed Search below.
      AFTERMATH_TEST_SEARCH_DELAY_MS: "5000",
      PATH: `${shimDir}:${process.env.PATH ?? ""}`,
    }),
  );
  const { app, page, dataDir } = launched;
  await expectConnected(page);
  const hidden = await expectProbeHidden(launched);
  await screenshot(page, t, "connected");

  await waitForOutput(launched, SDK_LOG);
  const output = launched.output();
  expect(output).not.toContain(SCRIPTED_LOG);
  // AFTERMATH_TEST_CLAUDE_API: the agent line stays the plain SDK one (never the test-API mode).
  expect(output).not.toContain(testApiLog);

  const diagnosticsGlobal = await page.evaluate(() => typeof (window as unknown as { aftermathDiagnostics?: unknown }).aftermathDiagnostics);
  expect(diagnosticsGlobal).toBe("undefined");
  // AFTERMATH_TEST_SEARCH_DELAY_MS (phase 10, F14): a raw Search answers well inside the 5 s delay.
  const searchStarted = Date.now();
  const searched = await rawRpc(page, "Search", { query: "inert", kinds: ["thread"], projectId: null });
  const searchMs = Date.now() - searchStarted;
  expect(searched.ok, `Search: ${searched.ok ? "" : searched.tag}`).toBe(true);
  expect(searchMs, "the packaged app honoured AFTERMATH_TEST_SEARCH_DELAY_MS").toBeLessThan(SEARCH_INERT_MAX_MS);
  const diagnostics = await rawRpc(page, "GetDiagnostics", { gc: false });
  expect(diagnostics.ok, "GetDiagnostics was served").toBe(false);
  expect(diagnostics.ok ? null : diagnostics.tag).toBe(DIAGNOSTICS_REFUSED_TAG);

  const requested = (await app.evaluate(() => (globalThis as unknown as { __aftermathRequested: unknown[] }).__aftermathRequested)) as {
    show?: boolean;
    webPreferences?: { backgroundThrottling?: boolean };
  }[];
  expect(requested.length).toBeGreaterThan(0);
  expect(requested[0]!.show, "the app asked to be hidden").not.toBe(false);
  expect(requested[0]!.webPreferences?.backgroundThrottling, "the app asked for no background throttling").not.toBe(false);
  // What the window runs with: the HARNESS forces throttling off (hide-window.cjs), so this
  // reads false; the app's own request above is what proves AFTERMATH_E2E_HIDDEN inert.
  const throttlingNow = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getBackgroundThrottling());

  expect(page.url()).toBe(webIndexUrl("packaged"));
  expect(markerRequests).toBe(0);
  expect(existsSync(override), "AFTERMATH_DATA_DIR was used").toBe(false);
  expect(existsSync(join(dataDir, DB_FILE)), "the DB is not under <HOME>/Library/Application Support/Aftermath").toBe(true);
  expect(dataDir.endsWith(`/${PACKAGED_DATA_SUBPATH}`)).toBe(true);
  // NODE_OPTIONS: Playwright strips it from what it launches, so the canary rides on a second
  // instance spawned directly with it, on the same HOME. That instance quits at the single-instance
  // lock this launch holds (no window), and a --require it honoured would have run first.
  const second = spawnSync(PROBE_BINARY, [], {
    env: { ...(process.env as Record<string, string>), ...isolatedHomeEnv(homeOf(dataDir)), NODE_OPTIONS: `--require=${canary}` },
    timeout: SECOND_INSTANCE_TIMEOUT_MS,
    stdio: "ignore",
  });
  expect(second.error, "the second instance did not exit at the lock").toBeUndefined();
  await waitForOutput(launched, SECOND_INSTANCE_LOG);
  expect(existsSync(canaryRan), "NODE_OPTIONS --require ran").toBe(false);
  const afterSecond = onScreenWindowsOf(app.process().pid!);
  expect(afterSecond.onscreen).toBe(0);

  const serverPid = await appServerPid(page);
  const appKeys = envKeysOf(serverPid).filter((k) => k.startsWith(APP_ENV_PREFIX));
  expect(appKeys).toEqual([VERSION_ENV]);

  // AFTERMATH_TEST_ACCOUNT_CLI: "Check" on a scratch (managed) account never runs the stand-in. In a
  // packaged app it runs the bundled `claude auth status` for that account's own config dir (its
  // hashed Keychain item, never the owner's default), and only the exit code is kept.
  // The check always runs (phase 9 T5 wired the account RPCs), and FAILS CLOSED: it runs ONLY when
  // (a) the account is a scratch non-default managed account whose config dir sits under this
  // launch's scratch HOME and (b) the server's live PATH starts with the security shim; any miss
  // fails the test before CheckAccountLogin, never runs it unguarded and never skips. After it,
  // every Keychain name the shim saw must be a hashed (per-config-dir) item, never the owner's
  // default login, and at least one lookup must have reached the shim (else the shim proved nothing).
  const account = await rawRpc(page, "CreateAccount", { kind: "claude", name: "inert probe", shareSetup: false });
  expect(account.ok, `CreateAccount: ${account.ok ? "" : account.tag}`).toBe(true);
  const created = (account as { ok: true; value: { id: string; configDir: string | null; isDefault: boolean } }).value;
  const scratchHome = homeOf(dataDir);
  const serverPathHead = (/(?:^| )PATH=([^: ]*)/.exec(
    execFileSync("/bin/ps", ["-Eww", "-o", "command=", "-p", String(serverPid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }),
  ) ?? [])[1];
  expect(created.isDefault, "guard: the account is not the default one").toBe(false);
  expect(created.id, "guard: the account is not the default one").not.toBe("claude-default");
  expect(created.configDir?.startsWith(`${scratchHome}/`), "guard: the account's config dir is below the scratch HOME").toBe(true);
  expect(serverPathHead === shimDir, "guard: the security shim is first on the server's live PATH").toBe(true);
  const checked = await rawRpc(page, "CheckAccountLogin", { accountId: created.id });
  expect(checked.ok, "CheckAccountLogin").toBe(true);
  const accountCliCheck = "checked";
  // Every security call (any subcommand), by service or label: hashed items only (re-review M-c).
  const keychainLookups = expectHashedKeychainOnly(shimLog);
  expect(keychainLookups.length, "the bundled CLI's Keychain lookup reached the shim (else the shim proved nothing)").toBeGreaterThanOrEqual(1);
  expect(existsSync(accountCliRan), "AFTERMATH_TEST_ACCOUNT_CLI ran").toBe(false);
  expect(launched.output()).not.toContain(testApiLog);

  evidence(t, {
    connected: true,
    hidden,
    sdkAgentLogged: output.includes(SDK_LOG),
    scriptedLogged: output.includes(SCRIPTED_LOG),
    diagnosticsGlobal,
    getDiagnosticsRefused: !diagnostics.ok,
    getDiagnosticsTag: diagnostics.ok ? null : diagnostics.tag,
    requestedShow: requested[0]!.show ?? null,
    requestedBackgroundThrottling: requested[0]!.webPreferences?.backgroundThrottling ?? null,
    backgroundThrottlingNow: throttlingNow,
    backgroundThrottlingNowNote: "forced off by the harness (hide-window.cjs), not by the app",
    pageUrlIsShippedIndex: page.url() === webIndexUrl("packaged"),
    markerServerRequests: markerRequests,
    overrideDirCreated: existsSync(override),
    dbUnderHomeLibrary: existsSync(join(dataDir, DB_FILE)),
    secondInstanceWithNodeOptions: { exitCode: second.status, refusedAtLock: launched.output().includes(SECOND_INSTANCE_LOG) },
    canaryRan: existsSync(canaryRan),
    onscreenAfterSecondInstance: afterSecond.onscreen,
    serverAppEnvKeys: appKeys,
    testClaudeApiLogged: launched.output().includes(testApiLog),
    accountCliStandInRan: existsSync(accountCliRan),
    accountCliCheck,
    keychainLookups,
    searchDelayIgnored: { ok: searched.ok, underMs: SEARCH_INERT_MAX_MS, fast: searchMs < SEARCH_INERT_MAX_MS },
  });
});

test("menu-devtools-csp", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "menu-devtools-csp";
  const launched = await connectedProbe(await launchProbe());
  const { app, page } = launched;
  await screenshot(page, t, "connected");

  const menu = await app.evaluate(({ Menu }) => {
    type Item = { role?: string; label: string; submenu?: { items: Item[] } | null };
    const root = Menu.getApplicationMenu() as unknown as { items: Item[] } | null;
    const all: string[] = [];
    const walk = (items: Item[]) => {
      for (const item of items) {
        if (item.role) all.push(item.role.toLowerCase());
        if (item.submenu) walk(item.submenu.items);
      }
    };
    walk(root?.items ?? []);
    const view = root?.items.find((i) => i.label === "View");
    return { view: (view?.submenu?.items ?? []).map((i) => (i.role ?? "").toLowerCase()), all };
  });
  expect(menu.view).toEqual(VIEW_ROLES);
  for (const role of FORBIDDEN_ROLES) expect(menu.all).not.toContain(role);

  const openedByCall = await app.evaluate(async ({ BrowserWindow }, settleMs) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    // Docked and not activated: a regression could never pop a detached, on-screen DevTools window.
    wc.openDevTools({ mode: "right", activate: false });
    await new Promise((r) => setTimeout(r, settleMs));
    return wc.isDevToolsOpened();
  }, DEVTOOLS_SETTLE_MS);
  expect(openedByCall).toBe(false);
  const openedByKey: Record<string, boolean> = {};
  for (const combo of DEVTOOLS_KEYS) {
    await page.locator("body").press(combo);
    await sleep(DEVTOOLS_SETTLE_MS);
    openedByKey[combo] = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.isDevToolsOpened());
    expect(openedByKey[combo], `${combo} opened devtools`).toBe(false);
  }

  const expectedCsp = buildCsp();
  const metaCsp = await page.evaluate(
    () => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? null,
  );
  expect(metaCsp).toBe(expectedCsp);

  const inline = await page.evaluate(async (settleMs) => {
    const violations: string[] = [];
    const on = (e: SecurityPolicyViolationEvent) => violations.push(e.effectiveDirective);
    document.addEventListener("securitypolicyviolation", on);
    (window as unknown as { __inlineRan: boolean }).__inlineRan = false;
    const s = document.createElement("script");
    s.textContent = "window.__inlineRan = true;";
    document.head.appendChild(s);
    await new Promise((r) => setTimeout(r, settleMs));
    document.removeEventListener("securitypolicyviolation", on);
    s.remove();
    return { ran: (window as unknown as { __inlineRan: boolean }).__inlineRan, violations };
  }, CSP_SETTLE_MS);
  expect(inline.ran, "an injected inline script ran").toBe(false);
  expect(inline.violations).toContain("script-src-elem");

  const seen: string[] = [];
  const onRequest = (r: { url: () => string }) => {
    if (r.url().startsWith(BLOCKED_FETCH_URL)) seen.push(r.url());
  };
  page.on("request", onRequest);
  const fetched = await page.evaluate(
    async ({ url, settleMs }) => {
      const violations: { directive: string; blocked: string }[] = [];
      const on = (e: SecurityPolicyViolationEvent) => violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI });
      document.addEventListener("securitypolicyviolation", on);
      let refused = false;
      try {
        await fetch(url);
      } catch {
        refused = true;
      }
      await new Promise((r) => setTimeout(r, settleMs));
      document.removeEventListener("securitypolicyviolation", on);
      return { refused, violations };
    },
    { url: BLOCKED_FETCH_URL, settleMs: CSP_SETTLE_MS },
  );
  page.off("request", onRequest);
  expect(fetched.refused).toBe(true);
  expect(fetched.violations.some((v) => v.directive === "connect-src")).toBe(true);
  expect(seen).toEqual([]);

  // `new Function` from a timer: outside the CDP evaluate, so the page's own CSP decides.
  const evalBlocked = await page.evaluate(
    () =>
      new Promise<{ threw: boolean; violation: string | null }>((resolve) => {
        let violation: string | null = null;
        const on = (e: SecurityPolicyViolationEvent) => (violation = e.effectiveDirective);
        document.addEventListener("securitypolicyviolation", on);
        setTimeout(() => {
          let threw = false;
          try {
            new Function("1");
          } catch {
            threw = true;
          }
          setTimeout(() => {
            document.removeEventListener("securitypolicyviolation", on);
            resolve({ threw, violation });
          }, 100);
        }, 0);
      }),
  );
  expect(evalBlocked.threw, "new Function ran (unsafe-eval allowed)").toBe(true);
  await screenshot(page, t, "after-csp-probes");

  evidence(t, {
    viewRoles: menu.view,
    forbiddenRolesPresent: FORBIDDEN_ROLES.filter((r) => menu.all.includes(r)),
    devtoolsOpenedByCall: openedByCall,
    devtoolsOpenedByKey: openedByKey,
    metaCspIsBuildCsp: metaCsp === expectedCsp,
    inlineScriptRan: inline.ran,
    inlineViolations: inline.violations,
    fetchRefused: fetched.refused,
    fetchViolations: fetched.violations.map((v) => v.directive),
    fetchRequestsSeen: seen.length,
    newFunctionThrew: evalBlocked.threw,
    newFunctionViolation: evalBlocked.violation,
  });
});

test("data-dir-packaged", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "data-dir-packaged";
  // The owner's real folders, read-only: stat before and after, never opened.
  const ownerSupport = join(userInfo().homedir, APPLICATION_SUPPORT);
  const ownerPaths = { aftermath: join(ownerSupport, DATA_DIR_NAME), aftermathDev: join(ownerSupport, DEV_DATA_DIR_NAME) };
  const before = { aftermath: statOf(ownerPaths.aftermath), aftermathDev: statOf(ownerPaths.aftermathDev) };

  const home = tempHome();
  const support = join(home.home, APPLICATION_SUPPORT);
  const first = await connectedProbe(await launchProbe({}, { dataDir: home.dataDir }));
  await screenshot(first.page, t, "first-launch");
  const mode = statSync(home.dataDir).mode & PERMISSION_BITS;
  expect(mode).toBe(DATA_DIR_MODE);
  const marker = readFileSync(join(home.dataDir, PROFILE_MARKER), "utf8").trim();
  expect(marker).toBe("packaged");
  const electronDir = join(home.dataDir, ELECTRON_PROFILE_DIR);
  expect(existsSync(electronDir)).toBe(true);
  // Electron creates the Crashpad folder only once a crash reporter starts (the app starts none),
  // so the proof is where Electron would put dumps: inside the data dir, never elsewhere.
  const electronPaths = await first.app.evaluate(({ app }) => ({
    userData: app.getPath("userData"),
    sessionData: app.getPath("sessionData"),
    crashDumps: app.getPath("crashDumps"),
  }));
  expect(electronPaths).toEqual({ userData: electronDir, sessionData: electronDir, crashDumps: join(electronDir, CRASHPAD_DIR) });
  const supportEntries = readdirSync(support).filter((name) => name.startsWith(DATA_DIR_NAME));
  expect(supportEntries).toEqual([DATA_DIR_NAME]);
  const firstMigrationLines = first.output().split("\n").filter((l) => MIGRATION_LINE.test(l)).length;
  await first.app.close();

  const known = migrationIds();
  expect(known.length).toBeGreaterThan(0);
  const afterFirst = recordedMigrations(home.dataDir);
  expect(afterFirst).toEqual(known);
  const rowsAfterFirst = migrationRows(home.dataDir);
  expect(rowsAfterFirst.length, "no migration rows after the first launch").toBe(known.length);
  // `created_at` has one-second resolution: past it, any migration the second launch re-ran
  // (dropped and re-inserted) would carry a later stamp.
  await sleep(MIGRATION_STAMP_GAP_MS);

  const second = await connectedProbe(await launchProbe({}, { dataDir: home.dataDir }));
  await screenshot(second.page, t, "second-launch");
  const secondOutput = second.output();
  await second.app.close();
  const afterSecond = recordedMigrations(home.dataDir);
  const rowsAfterSecond = migrationRows(home.dataDir);
  expect(rowsAfterSecond, "a migration ran again on the second launch").toEqual(rowsAfterFirst);
  // The server logs no migration line at all (recorded, not judged: early output is unreliable
  // under _electron.launch, and the rows above are the proof).
  const secondMigrationLines = secondOutput.split("\n").filter((l) => MIGRATION_LINE.test(l));

  const after = { aftermath: statOf(ownerPaths.aftermath), aftermathDev: statOf(ownerPaths.aftermathDev) };
  expect(after).toEqual(before);
  evidence(t, {
    owner: {
      aftermathExists: before.aftermath.exists,
      aftermathDevExists: before.aftermathDev.exists,
      statsUnchanged: JSON.stringify(after) === JSON.stringify(before),
    },
    dataDirMode: `0o${mode.toString(8)}`,
    marker,
    electronDir: existsSync(electronDir),
    crashpadDirExists: existsSync(join(electronDir, CRASHPAD_DIR)),
    electronPathsInsideDataDir: true,
    applicationSupportAftermathEntries: supportEntries,
    knownMigrations: known,
    migrationsAfterFirst: afterFirst,
    migrationsAfterSecond: afterSecond,
    migrationRowsUnchanged: JSON.stringify(rowsAfterSecond) === JSON.stringify(rowsAfterFirst),
    migrationLogLinesFirst: firstMigrationLines,
    migrationLogLinesSecond: secondMigrationLines.length,
  });
});

test("data-dir-refusals", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "data-dir-refusals";
  const newest = Math.max(...migrationIds());
  const cases = [
    { name: "unmarked", marker: null, migrationsTop: undefined, extraIds: [], prefix: "data-dir-unmarked" },
    { name: "foreign", marker: "dev", migrationsTop: undefined, extraIds: [], prefix: "data-dir-foreign" },
    { name: "schema-newer", marker: "packaged", migrationsTop: newest + 1, extraIds: [], prefix: "schema-newer" },
    // Review P10-M8: any recorded id this build does not know refuses the boot, not only one past
    // its newest (every known id is there, plus one this build never had).
    { name: "schema-unknown-id", marker: "packaged", migrationsTop: newest, extraIds: [UNKNOWN_MIGRATION_ID], prefix: "schema-newer" },
  ] as const;
  const results: Record<string, unknown>[] = [];
  for (const c of cases) {
    const home = tempHome();
    mkdirSync(home.dataDir, { recursive: true, mode: DATA_DIR_MODE });
    const db = join(home.dataDir, DB_FILE);
    writeDb(db, c.migrationsTop, c.extraIds);
    if (c.marker !== null) writeMarker(home.dataDir, c.marker);
    const shaBefore = sha256Of(db);
    const launched = track(await launchProbe({}, { dataDir: home.dataDir }));
    const hidden = await expectProbeHidden(launched);
    const shown = await errorPage(launched.page);
    expect(shown.message.startsWith(c.prefix), `${c.name}: ${shown.message}`).toBe(true);
    await screenshot(launched.page, t, c.name);
    await launched.app.close();
    const shaAfter = sha256Of(db);
    expect(shaAfter, `${c.name}: the DB changed`).toBe(shaBefore);
    results.push({
      case: c.name,
      marker: c.marker,
      seededMigrationTop: c.migrationsTop ?? null,
      seededExtraMigrationIds: c.extraIds,
      title: shown.title,
      messagePrefix: c.prefix,
      messageStartsWithPrefix: shown.message.startsWith(c.prefix),
      hidden: !hidden.visible && hidden.onscreen === 0,
      dbSha256Before: shaBefore,
      dbSha256After: shaAfter,
      dbUnchanged: shaAfter === shaBefore,
    });
  }
  evidence(t, { newestKnownMigration: newest, cases: results });
});

test("dev-adopts-legacy-dir", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "dev-adopts-legacy-dir";
  // A full-schema DB from a payload launch on a scratch data dir, then one project row written
  // through node:sqlite; only the DB file moves into the legacy (unmarked) folder.
  const scratch = makeTempRoot();
  roots.push(scratch.root);
  const setup = track(await launchApp({}, { dataDir: scratch.dataDir, target: "payload" }));
  await expectConnected(setup.page);
  await setup.app.close();
  const repo = makeGitRepo();
  dirs.push(join(repo, ".."));
  const project = { id: randomUUID(), name: repoName(repo), path: realPath(repo) };
  {
    const db = new DatabaseSync(join(scratch.dataDir, DB_FILE));
    try {
      db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)").run(
        project.id,
        project.name,
        project.path,
        new Date().toISOString(),
      );
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  }
  const home = tempHome();
  const support = join(home.home, APPLICATION_SUPPORT);
  const legacy = join(support, DATA_DIR_NAME);
  const devDir = join(support, DEV_DATA_DIR_NAME);
  mkdirSync(legacy, { recursive: true });
  renameSync(join(scratch.dataDir, DB_FILE), join(legacy, DB_FILE));
  const shaBefore = sha256Of(join(legacy, DB_FILE));
  const inoBefore = statSync(join(legacy, DB_FILE)).ino;
  expect(existsSync(join(legacy, PROFILE_MARKER))).toBe(false);

  // Payload (unpackaged) with the temp HOME and no AFTERMATH_DATA_DIR. Spawned directly, not via
  // `_electron.launch`: the outcome line is the main's first output, which Playwright consumes
  // before `launchApp` can attach its listener. The page is reached over CDP; the window is
  // hidden by AFTERMATH_E2E_HIDDEN (honoured unpackaged).
  const devEnv = { HOME: home.home };
  const first = await spawnPayload(devEnv);
  const firstOutcome = DEV_DIR_LOG.exec(first.output())?.[1] ?? null;
  expect(firstOutcome).toBe("moved");
  await expectConnected(first.page);
  await showSidebarTab(first.page, "projects");
  await expect(first.page.locator(`[data-testid="sidebar-project"][data-project-name="${project.name}"]`)).toBeAttached({
    timeout: UI_TIMEOUT_MS,
  });
  await screenshot(first.page, t, "adopted-project");
  const firstOnscreen = onScreenWindowsOf(first.pid).onscreen;
  expect(firstOnscreen, "the payload window is on screen").toBe(0);
  await first.close();

  expect(existsSync(legacy), "Aftermath/ was left behind").toBe(false);
  const adoptedDb = join(devDir, DB_FILE);
  expect(existsSync(adoptedDb)).toBe(true);
  const inoAfter = statSync(adoptedDb).ino;
  const devMarker = readFileSync(join(devDir, PROFILE_MARKER), "utf8").trim();
  expect(devMarker).toBe("dev");
  const rows = (() => {
    const db = new DatabaseSync(adoptedDb, { readOnly: true });
    try {
      return db.prepare("SELECT id, name, path FROM projects").all() as { id: string; name: string; path: string }[];
    } finally {
      db.close();
    }
  })();
  expect(rows).toEqual([project]);

  const second = await spawnPayload(devEnv);
  const secondOutcome = DEV_DIR_LOG.exec(second.output())?.[1] ?? null;
  expect(secondOutcome).toBe("none");
  await expectConnected(second.page);
  await screenshot(second.page, t, "second-launch");
  const secondOnscreen = onScreenWindowsOf(second.pid).onscreen;
  expect(secondOnscreen, "the payload window is on screen").toBe(0);
  await second.close();

  evidence(t, {
    firstLaunch: firstOutcome,
    secondLaunch: secondOutcome,
    legacyLeftBehind: existsSync(legacy),
    dbSha256BeforeOpen: shaBefore,
    sameInodeAfterMove: inoAfter === inoBefore,
    sameProjectRowAfterCleanClose: rows.length === 1 && rows[0]!.id === project.id,
    devMarker,
    projectShownInSidebar: true,
    onscreenWindows: { first: firstOnscreen, second: secondOnscreen },
  });
});

test("packaged-terminal", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "packaged-terminal";
  const launched = await connectedProbe(await launchProbeShell());
  const repo = makeGitRepo();
  dirs.push(join(repo, ".."));
  await addProject(launched, repo);
  await screenshot(launched.page, t, "project");
  const panel = await openTerminalViaKey(launched.page);
  await waitForPrompt(panel);
  await run(panel, SIX_TIMES_SEVEN);
  await waitForLine(panel, FORTY_TWO);
  await screenshot(launched.page, t, "forty-two");
  const helperModes = [APP_PATH, PROBE_APP].map((app) => statSync(join(app, UNPACKED_REL, SPAWN_HELPER_REL)).mode & PERMISSION_BITS);
  for (const m of helperModes) expect(m).toBe(EXEC_MODE);
  evidence(t, {
    command: SIX_TIMES_SEVEN,
    sawLine: FORTY_TWO,
    spawnHelperMode: { shipped: `0o${helperModes[0]!.toString(8)}`, probe: `0o${helperModes[1]!.toString(8)}` },
  });
});

/** The power assertion `prevent-app-suspension` holds, as `pmset -g assertions` names it. */
const IDLE_SLEEP_ASSERTION = "NoIdleSleepAssertion";

/** The power assertion lines `pmset -g assertions` lists for `pid`. */
const powerAssertionsOf = (pid: number): string[] =>
  execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" })
    .split("\n")
    .filter((line) => new RegExp(`\\bpid ${pid}\\(`).test(line));

test("closed-window-stays-in-dock", async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "closed-window-stays-in-dock";
  const launched = await connectedProbe(await launchProbe());
  const pid = launched.app.process().pid!;
  // While the app runs, the Mac does not idle to sleep.
  const assertions = powerAssertionsOf(pid);
  expect(assertions.some((line) => line.includes(IDLE_SLEEP_ASSERTION)), assertions.join("\n")).toBe(true);
  await screenshot(launched.page, t, "open");

  // Closing the only window keeps the app (and its server) alive.
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await expect.poll(() => launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
  const serverAlive = await launched.app.evaluate(() => process.pid);
  expect(serverAlive).toBe(pid);

  // A Dock click (`activate`) opens a new window on the same, still-running server.
  const reopened = launched.app.waitForEvent("window", { timeout: UI_TIMEOUT_MS });
  await launched.app.evaluate(({ app }) => {
    app.emit("activate");
  });
  const page = await reopened;
  await expectConnected(page);
  await expectProbeHidden(launched);
  await screenshot(page, t, "reopened");
  evidence(t, {
    idleSleepAssertion: assertions.find((line) => line.includes(IDLE_SLEEP_ASSERTION))?.replace(/named:.*/, "").trim(),
    windowsAfterClose: 0,
    reopenedConnected: true,
  });
});

test("hard-kill-no-orphans", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_TIMEOUT_MS);
  const t = "hard-kill-no-orphans";
  const home = tempHome();
  const launched = await connectedProbe(await launchProbeShell({ dataDir: home.dataDir }));
  const { app, page } = launched;
  const repo = makeGitRepo();
  dirs.push(join(repo, ".."));
  await addProject(launched, repo);
  const panel = await openTerminalViaKey(page);
  await waitForPrompt(panel);
  await run(panel, SLEEP_COMMAND);
  const [term] = await terminals(page);
  expect(term).toBeDefined();
  const shellPid = term!.pid;
  await expect
    .poll(() => descendantsOf(shellPid).some((r) => SLEEP_ARGV.test(r.command)), { timeout: UI_TIMEOUT_MS })
    .toBe(true);
  await screenshot(page, t, "sleeping");

  const mainPid = app.process().pid!;
  const serverPid = await appServerPid(page);
  const snapshot = psAll();
  const serverRow = snapshot.find((r) => r.pid === serverPid);
  expect(serverRow).toBeDefined();
  expect(serverRow!.command).toContain(UTILITY_FLAG);
  expect(serverRow!.command).toContain(PROBE_APP);
  expect(serverRow!.ppid).toBe(mainPid);
  const shellRow = snapshot.find((r) => r.pid === shellPid);
  expect(shellRow).toBeDefined();
  const ptyRows = [shellRow!, ...descendantsOf(shellPid, snapshot)];
  const sleepRow = ptyRows.find((r) => SLEEP_ARGV.test(r.command));
  expect(sleepRow).toBeDefined();
  const helperRows = descendantsOf(mainPid, snapshot).filter((r) => r.pid !== serverPid && !ptyRows.some((p) => p.pid === r.pid));
  const watched = [serverRow!, ...ptyRows];
  orphans.push(...watched, ...helperRows);

  const killedAt = Date.now();
  process.kill(mainPid, "SIGKILL");
  const reap = await waitGone(watched, REAP_OBSERVE_MS, REAP_POLL_MS);
  const serverGoneMs = stillAlive(serverRow!) ? null : Date.now() - killedAt;
  const survivorsAfterReap = reap.survivors.map((r) => ({
    role: r.pid === serverPid ? "server" : r.pid === shellPid ? "shell" : SLEEP_ARGV.test(r.command) ? "sleep" : "pty-child",
    ppid: psRow(r.pid)?.ppid ?? null,
  }));
  const helpersAlive = helperRows.filter(stillAlive).length;
  // The observed time is always recorded; survivors make it a miss whatever the time.
  const reapOk = reap.survivors.length === 0 && reap.ms <= HARD_KILL_REAP_MS;
  recordPackagedPerf(t, [{ test: t, metric: "HARD_KILL_REAP_MS", value: reap.ms, budget: HARD_KILL_REAP_MS, H: true, ok: reapOk }], {
    survivorsAfterObserveMs: survivorsAfterReap.length,
  });

  // The next launch on the same HOME. Its boot sweeps log only when they kill something, so what
  // they must kill is computed first from the pid records (recorded processes still alive): a
  // missing line is then a failure when kills were due, never read as 0.
  const dueTerminal = recordedAlive(home.dataDir, TERMINAL_PIDS_FILE);
  const dueAgent = recordedAlive(home.dataDir, AGENT_PIDS_FILE);
  const relaunched = await connectedProbe(await launchProbeShell({ dataDir: home.dataDir }));
  await screenshot(relaunched.page, t, "relaunched");
  const relaunchOutput = relaunched.output();
  const terminalLine = TERMINAL_SWEEP_LOG.exec(relaunchOutput);
  const agentLine = AGENT_SWEEP_LOG.exec(relaunchOutput);
  const terminalSwept = terminalLine === null ? null : Number(terminalLine[1]);
  const agentSwept = agentLine === null ? null : Number(agentLine[1]);
  const aliveAfterRelaunch = watched.filter(stillAlive).length;

  evidence(t, {
    watched: { server: 1, ptyProcesses: ptyRows.length, sleep: sleepRow !== undefined },
    serverCommandHasUtilityFlag: serverRow!.command.includes(UTILITY_FLAG),
    serverParentIsMain: serverRow!.ppid === mainPid,
    reapMs: reap.ms,
    serverGoneMs,
    budgetMs: HARD_KILL_REAP_MS,
    H: true,
    survivorsAfterObserve: survivorsAfterReap,
    chromiumHelpersAliveAfterObserve: helpersAlive,
    relaunch: {
      dueTerminalKills: dueTerminal,
      dueAgentKills: dueAgent,
      sweepKillsDueBranch:
        "not exercised by this test: the PTY children die by SIGHUP when the server's pty master closes (about 110 ms), so nothing recorded is alive at the relaunch; the branch requiring the sweep line with the due count is checked whenever kills are due",
      terminalSweepLineSeen: terminalLine !== null,
      agentSweepLineSeen: agentLine !== null,
      terminalSweepKilled: terminalSwept,
      agentSweepKilled: agentSwept,
      recordedAliveAfter: aliveAfterRelaunch,
    },
  });
  expect(terminalSwept, "terminal sweep line vs recorded leftovers").toBe(dueTerminal > 0 ? dueTerminal : null);
  expect(agentSwept, "agent sweep line vs recorded leftovers").toBe(dueAgent > 0 ? dueAgent : null);
  expect(survivorsAfterReap, "processes outlived the hard kill").toEqual([]);
  expect(reap.ms).toBeLessThanOrEqual(HARD_KILL_REAP_MS);
  expect(aliveAfterRelaunch).toBe(0);
});

test("packaged-startup", { tag: PERF_TAG }, async () => {
  test.setTimeout(STARTUP_TEST_TIMEOUT_MS);
  const t = "packaged-startup";
  const loadStart = loadNow();
  // Every launch records the machine's state around it (load and concurrent E2E runs / package
  // builds / other Electron apps), so a miss under someone else's load is visible as such.
  type Times = { connectedMs: number; fcpMs: number | null; before: MachineLoad; after: MachineLoad };
  const measure = async (dataDir?: string): Promise<Times> => {
    const before = machineLoad();
    const launched = track(await launchProbe({}, dataDir === undefined ? {} : { dataDir }));
    const times = await launchTimes(launched);
    const after = machineLoad();
    await expectProbeHidden(launched);
    await launched.app.close();
    return { ...times, before, after };
  };

  // One HOME with seeded data (a project), and the idle calibration on it.
  const home = tempHome();
  const setup = await connectedProbe(await launchProbe({}, { dataDir: home.dataDir }));
  const repo = makeGitRepo();
  dirs.push(join(repo, ".."));
  await addProject(setup, repo);
  await screenshot(setup.page, t, "seeded");
  const conditions = await perfConditions(setup.page);
  const cdp = await openCdp(setup.page);
  const calibrations: FrameReport[] = [];
  for (let round = 0; round < CALIBRATION_ROUNDS; round++) {
    await startFrameProbe(setup.page, cdp);
    await sleep(IDLE_CALIBRATION_MS);
    calibrations.push(await stopFrameProbe(setup.page));
  }
  await setup.app.close();

  const warm: Times[] = [];
  for (let i = 0; i < WARM_DISCARDED + WARM_COUNTED; i++) warm.push(await measure(home.dataDir));
  const counted = warm.slice(WARM_DISCARDED);
  const cold: Times[] = [];
  for (let i = 0; i < COLD_LAUNCHES; i++) cold.push(await measure());

  const warmConnected = medianOf(counted, (x) => x.connectedMs);
  const warmFcp = medianOf(counted, (x) => x.fcpMs);
  const coldConnected = medianOf(cold, (x) => x.connectedMs);
  // The ratio only against THIS run's phase-4b number: global-setup wipes every phase's
  // artifacts at the start, so the file exists only when phase 4b ran in this invocation.
  const payloadConnected = existsSync(PHASE_4B_STARTUP)
    ? ((JSON.parse(readFileSync(PHASE_4B_STARTUP, "utf8")) as { metrics?: { launchToConnectedMs?: number | null } }).metrics
        ?.launchToConnectedMs ?? null)
    : null;
  const ratio = warmConnected !== null && payloadConnected !== null && payloadConnected > 0 ? warmConnected / payloadConnected : null;

  recordPackagedPerf(
    t,
    [
      { test: t, metric: "PACKAGED_CONNECTED_MAX_MS", value: warmConnected, budget: PACKAGED_CONNECTED_MAX_MS },
      { test: t, metric: "PACKAGED_FCP_MAX_MS", value: warmFcp, budget: PACKAGED_FCP_MAX_MS },
      { test: t, metric: "PACKAGED_COLD_CONNECTED_MAX_MS", value: coldConnected, budget: PACKAGED_COLD_CONNECTED_MAX_MS },
      {
        test: t,
        metric: "PACKAGED_VS_PAYLOAD_CONNECTED_RATIO",
        value: ratio,
        // Never informational (M4): without this run's phase-4b number the row is NULL, which a
        // full run's index refuses; only a partial run (never valid) may lack it.
        budget: PACKAGED_VS_PAYLOAD_CONNECTED_RATIO,
      },
    ],
    { payloadLaunchToConnectedMs: payloadConnected },
  );
  evidence(t, {
    env: { ...perfEnv(), ...conditions },
    conditions: {
      loadavgStart: loadStart,
      busiestLaunch: [...warm, ...cold].reduce((m, x) => Math.max(m, x.before.loadavg1, x.after.loadavg1), 0),
      launchesWithConcurrentRunsOrBuilds: [...warm, ...cold].filter(
        (x) => x.before.otherE2eRuns + x.before.packageBuilds + x.after.otherE2eRuns + x.after.packageBuilds > 0,
      ).length,
      loadavgEnd: loadNow(),
      idleFrameP50Ms: medianOf(calibrations, (c) => c.frameP50Ms),
      idleFrameP95Ms: medianOf(calibrations, (c) => c.frameP95Ms),
    },
    warm: { discarded: WARM_DISCARDED, launches: warm },
    cold,
    metrics: {
      warmConnectedMs: warmConnected,
      warmFcpMs: warmFcp,
      coldConnectedMs: coldConnected,
      payloadLaunchToConnectedMs: payloadConnected,
      ratio,
    },
  });
  expect(warmConnected).not.toBeNull();
  expect(warmFcp, "no first-contentful-paint in the probe").not.toBeNull();
  expect(coldConnected).not.toBeNull();
  expect.soft(warmConnected!).toBeLessThanOrEqual(PACKAGED_CONNECTED_MAX_MS);
  expect.soft(warmFcp!).toBeLessThanOrEqual(PACKAGED_FCP_MAX_MS);
  expect.soft(coldConnected!).toBeLessThanOrEqual(PACKAGED_COLD_CONNECTED_MAX_MS);
  if (ratio !== null) expect.soft(ratio).toBeLessThanOrEqual(PACKAGED_VS_PAYLOAD_CONNECTED_RATIO);
});
