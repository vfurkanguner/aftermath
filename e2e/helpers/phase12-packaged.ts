// Phase 12, Task 5: the device panel in the PACKAGED app (the probe copy of the shipped `.app`),
// with the REAL bundled `claude` talking to the fake Anthropic API (phase 9's fake-API tier), never
// to the real one. The isolation is phase 8's packaged agent-spawn spec's, kept whole:
// - the app's env is an ALLOWLIST of the test env plus the isolation vars, never the test env
//   minus a denylist: no credential, provider switch or socket variable reaches the server or CLI;
// - a scratch HOME (the fixture AVD dir's `home/`), so the owner's ~/.claude is never read;
// - every turn runs on a managed NON-DEFAULT account whose settings.json holds a dummy
//   `apiKeyHelper` and the fake API's loopback URL; a `security` shim is first on PATH; before any
//   turn `assertSafeToSpawn` checks all three and refuses otherwise;
// - the run refuses to start when any macOS managed-settings source of the CLI exists.
// The device fixtures are Task 2's (a private AVD home); the packaged app ignores the dev-only
// device-set switch, so its fixture simulator lives in the default set, named `aftermath-e2e-…`,
// created and deleted by the spec (plan Global Constraints).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page } from "@playwright/test";
import { launchApp, type Launched } from "./launch";
import { rpcSession } from "./observe";
import { securityShimScript } from "./phase9";
import { BOOT_MS, FIXTURE_PREFIX, fixtureChoice } from "./phase12";

const LOOPBACK = "127.0.0.1";
const DB_FILE = "aftermath.db";
const RECORD_MODE = 0o600;
/** The account's own (dummy) credential, from its config dir's settings.json. */
export const DUMMY_API_KEY = "sk-ant-api03-INVALID-aftermath-e2e-dummy-key-never-valid";
const DEFAULT_ACCOUNT_ID = "claude-default";
const ACCOUNT_NAME = "device probe";
const ACCOUNT_SETTINGS_FILE = "settings.json";
const SHIM_DIR = "security-shim";
export const SHIM_LOG = "security-shim.log";
/** The only test-env variables the app (and so the server and the CLI) inherits. */
const ALLOWED_ENV = ["PATH", "TMPDIR", "LANG", "USER", "LOGNAME", "SHELL", "AFTERMATH_E2E_TARGET"];
const MANAGED_SETTINGS_DIR = "/Library/Application Support/ClaudeCode";
const MANAGED_PREFERENCES_DIR = "/Library/Managed Preferences";
const MDM_PROFILE = "com.anthropic.claudecode.plist";
const CONNECTED_MS = 30_000;

/** Refuses to run when any managed-settings source exists (phase 8's rule). */
export function assertNoManagedSettings(): void {
  if (existsSync(MANAGED_SETTINGS_DIR)) throw new Error(`refusing to run: ${MANAGED_SETTINGS_DIR} exists`);
  if (!existsSync(MANAGED_PREFERENCES_DIR)) return;
  let entries: string[];
  try {
    entries = readdirSync(MANAGED_PREFERENCES_DIR, { recursive: true }) as string[];
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`refusing to run: cannot read ${MANAGED_PREFERENCES_DIR} (${String(code ?? "unknown")}), so a managed ${MDM_PROFILE} cannot be ruled out`);
  }
  const found = entries.filter((f) => f.endsWith(MDM_PROFILE));
  if (found.length > 0) throw new Error(`refusing to run: managed profile ${found.join(", ")}`);
}

/** The isolation vars: the security shim first on PATH, the CLI's own traffic off. */
export function isolationEnv(root: string): Record<string, string> {
  const shimDir = join(root, SHIM_DIR);
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, "security"), securityShimScript(join(root, SHIM_LOG)), { mode: 0o755 });
  return {
    PATH: `${shimDir}:${process.env.PATH ?? ""}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

/**
 * The probe on `home` with the test env cut to the allowlist for exactly the launch call (launchApp
 * reads `process.env` synchronously before its first await), then restored.
 */
export async function launchPackaged(env: Record<string, string>, home: string, opts: { target: "packaged" }): Promise<Launched> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (!ALLOWED_ENV.includes(key)) delete process.env[key];
  let pending: Promise<Launched>;
  try {
    // The spec names the target itself, so global-setup sees it launches the probe.
    pending = launchApp(env, { target: opts.target, home });
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  const launched = await pending;
  await expect(launched.page.getByTestId("server-status")).toContainText("Connected", { timeout: CONNECTED_MS });
  return launched;
}

export type ProbeAccount = { id: string; configDir: string; port: number };

/** The scratch account's own settings: the dummy credential and the fake API (and tool search off), nothing else. */
export const accountSettings = (port: number) => ({
  apiKeyHelper: `printf ${DUMMY_API_KEY}`,
  // Tool search off: the scripted turns call the device tools directly, never through ToolSearch.
  env: { ANTHROPIC_BASE_URL: `http://${LOOPBACK}:${port}`, ENABLE_TOOL_SEARCH: "false" },
});

/** A managed non-default account (config dir below the data dir) with the dummy helper; fails the test otherwise. */
export async function createProbeAccount(page: Page, dataDir: string, port: number): Promise<ProbeAccount> {
  const session = await rpcSession(page);
  let exit;
  try {
    exit = await session.call("CreateAccount", { kind: "claude", name: ACCOUNT_NAME, shareSetup: false });
  } finally {
    session.close();
  }
  expect(exit.ok, `CreateAccount: ${exit.ok ? "" : exit.tag}`).toBe(true);
  const account = (exit as { ok: true; value: { id: string; configDir: string | null; isDefault: boolean } }).value;
  expect(account.id).not.toBe(DEFAULT_ACCOUNT_ID);
  expect(account.isDefault).toBe(false);
  const configDir = account.configDir!;
  expect(configDir.startsWith(`${dataDir}/`), "the account's config dir is scratch (below the data dir)").toBe(true);
  writeFileSync(join(configDir, ACCOUNT_SETTINGS_FILE), JSON.stringify(accountSettings(port), null, 2) + "\n", { mode: RECORD_MODE });
  return { id: account.id, configDir, port };
}

/** The first PATH entry of a live process (read locally, never recorded). */
function pathHeadOf(pid: number): string | undefined {
  const out = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return /(?:^| )PATH=([^: ]*)/.exec(out)?.[1];
}

/**
 * FAIL CLOSED before any turn: the thread runs on the scratch account, whose settings.json is
 * exactly the dummy helper and the fake API, and the security shim is first on the server's live PATH.
 */
export function assertSafeToSpawn(root: string, dataDir: string, account: ProbeAccount, threadId: string, server: number): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  let row: { accountId: string } | undefined;
  try {
    row = db.prepare("SELECT account_id AS accountId FROM threads WHERE id = ?").get(threadId) as { accountId: string } | undefined;
  } finally {
    db.close();
  }
  if (row === undefined || row.accountId !== account.id || row.accountId === DEFAULT_ACCOUNT_ID) throw new Error("refusing to spawn: the thread is not on the scratch account");
  if (!account.configDir.startsWith(`${dataDir}/`) || !existsSync(account.configDir)) throw new Error("refusing to spawn: the account's config dir is not a scratch dir");
  const settings = readFileSync(join(account.configDir, ACCOUNT_SETTINGS_FILE), "utf8");
  if (JSON.stringify(JSON.parse(settings)) !== JSON.stringify(accountSettings(account.port))) {
    throw new Error("refusing to spawn: the account's settings.json is not exactly the dummy apiKeyHelper + the fake API");
  }
  const shimDir = join(root, SHIM_DIR);
  accessSync(join(shimDir, "security"), fsConstants.X_OK);
  if (pathHeadOf(server) !== shimDir) throw new Error("refusing to spawn: the security shim is not first on the server's live PATH");
}

// ---------------------------------------------------------------- the default-set fixture simulator

const xcrun = (args: string[], timeout = 60_000): string =>
  execFileSync("/usr/bin/xcrun", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });

const defaultSetFixtures = new Set<string>();

/**
 * A fresh, shut-down fixture iPhone in the DEFAULT device set (the packaged app has no test set),
 * named `aftermath-e2e-pkg-<hex>`. Deleted by `deleteDefaultSetFixture` (and on exit).
 */
export function createDefaultSetFixture(): { udid: string; name: string } {
  const { runtime, deviceType } = fixtureChoice();
  const name = `${FIXTURE_PREFIX}pkg-${randomBytes(4).toString("hex")}`;
  const udid = xcrun(["simctl", "create", name, deviceType, runtime]).trim();
  if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`simctl create printed no UDID: ${udid}`);
  defaultSetFixtures.add(udid);
  return { udid, name };
}

/** The fixture's state in the default set, lowercased, or `missing`. */
export function defaultSetState(udid: string): string {
  const out = JSON.parse(xcrun(["simctl", "list", "-j", "devices"])) as { devices: Record<string, { udid: string; state: string }[]> };
  for (const list of Object.values(out.devices)) for (const d of list) if (d.udid === udid) return d.state.toLowerCase();
  return "missing";
}

/** Shuts the fixture down (only one this file created) and deletes it. */
export function deleteDefaultSetFixture(udid: string): void {
  if (!defaultSetFixtures.has(udid)) throw new Error(`refusing ${udid}: not a fixture this spec created`);
  try {
    if (defaultSetState(udid) !== "shutdown") xcrun(["simctl", "shutdown", udid], BOOT_MS);
  } catch {}
  try {
    xcrun(["simctl", "delete", udid], BOOT_MS);
  } catch {}
  defaultSetFixtures.delete(udid);
}

process.on("exit", () => {
  for (const udid of [...defaultSetFixtures]) {
    try {
      deleteDefaultSetFixture(udid);
    } catch {}
  }
});
