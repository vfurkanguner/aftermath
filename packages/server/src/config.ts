import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import {
  appFolders,
  AUTH_ATTEMPT_TTL_MS,
  canonicalDir,
  DATA_DIR_NAME,
  DEV_DATA_DIR_NAME,
  DIAGNOSTICS_ENV,
  ELECTRON_PROFILE_DIR,
  KEYCHAIN_DIR,
  PAIR_NAME_MAX,
  PAIRING_WINDOW_MS,
  PROFILE_MARKER,
  PROFILES,
  type Profile,
  parsePolicyFields,
  type TeamPolicy,
} from "@aftermath/contracts";
import { Data, Effect } from "effect";

/**
 * A boot failure; its `message` is what the desktop's "engine didn’t start" page shows.
 * Lives here (not in `http.ts`) so the data-dir and schema checks can raise it without an
 * import cycle; `http.ts` re-exports it.
 */
export class ServerStartError extends Data.TaggedError("ServerStartError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * Cloud 1: the headless server's secrets folder in its data dir (`headless/secrets-dir.ts`),
 * written before the first boot like the desktop's `KEYCHAIN_DIR`, so it is not data either.
 */

/** `AFTERMATH_TEST_TEAM_POLICY` as a policy, or undefined when absent or unreadable. */
const testTeamPolicyOf = (raw: string | undefined): TeamPolicy | undefined => {
  if (raw === undefined || raw === "") return undefined;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (typeof v.teamId !== "string") return undefined;
    const fields = parsePolicyFields(v);
    if (typeof fields === "string") return undefined;
    return { teamId: v.teamId, version: typeof v.version === "number" ? v.version : 1, ...fields };
  } catch {
    return undefined;
  }
};

export const HEADLESS_SECRETS_DIR = "secrets";

const APP_DATA = appFolders(process.platform, process.env, homedir(), join).data;
/** The packaged app's data dir; the desktop hands the same path over `parentPort`. */
export const DEFAULT_DATA_DIR = join(APP_DATA, DATA_DIR_NAME);
/** A dev server's default when neither the desktop nor `AFTERMATH_DATA_DIR` names one. */
export const DEV_DEFAULT_DATA_DIR = join(APP_DATA, DEV_DATA_DIR_NAME);
/** Names the profile a data dir belongs to (shared with the desktop through contracts). */
export { PROFILE_MARKER };
export const MARKER_MODE = 0o600;
export const DATA_DIR_MODE = 0o700;
/**
 * Entries that do not make a data dir "non-empty": the desktop's Electron profile (contracts'
 * `ELECTRON_PROFILE_DIR`, created by Electron before the server boots), Finder's metadata and the
 * desktop's Keychain ciphertexts (`KEYCHAIN_DIR`, made before the server's first boot).
 */
const NOT_DATA_ENTRIES: ReadonlySet<string> = new Set([ELECTRON_PROFILE_DIR, ".DS_Store", KEYCHAIN_DIR, HEADLESS_SECRETS_DIR]);
const ERRNO_NOT_FOUND = "ENOENT";
const ERRNO_EXISTS = "EEXIST";

export const DATA_DIR_UNMARKED = "data-dir-unmarked: this folder holds data from an older or development build";
const DATA_DIR_MARKER_UNREADABLE = "data-dir-unmarked: this folder's profile marker cannot be read";
const DATA_DIR_FOREIGN: Record<Profile, string> = {
  packaged: "data-dir-foreign: this folder belongs to the installed Aftermath app",
  dev: "data-dir-foreign: this folder belongs to a development build of Aftermath",
};
const DATA_DIR_CREATE_FAILED = "data-dir-create: cannot create the data folder";

export const LOOPBACK_HOST = "127.0.0.1";
export const FAIL_BOOT_FLAG = "1";
/** Read by the standalone entry only; a utilityProcess server gets its token over parentPort. */
export const TOKEN_ENV = "AFTERMATH_TOKEN";
/** Bind a random free port. */
export const RANDOM_PORT = 0;

/** Non-secret settings. The token never comes from here (see `Launch`). */
export interface AppLaunch {
  readonly appBundle: string;
  readonly appPid: number;
  /** Off a Mac the app does not replace itself: a newer release is announced and the owner installs it. */
  readonly selfUpdate: boolean;
}

/** The env names `appLaunchOf` reads; boot removes them once read. */
export const APP_LAUNCH_ENV = ["AFTERMATH_APP_BUNDLE", "AFTERMATH_APP_PID"] as const;

/** `ServerConfig.appLaunch` from the desktop's env; both or nothing. */
export const appLaunchOf = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): AppLaunch | undefined => {
  const appBundle = env.AFTERMATH_APP_BUNDLE ?? "";
  const appPid = Number(env.AFTERMATH_APP_PID);
  const selfUpdate = appBundle.endsWith(".app");
  if (!appBundle.startsWith("/") || (platform === "darwin" && !selfUpdate)) return undefined;
  if (!Number.isInteger(appPid) || appPid <= 1) return undefined;
  return { appBundle, appPid, selfUpdate };
};

/** Set by the server's build (`vite.config.ts`): the app version these sources are. */
declare const __AFTERMATH_BUILD_VERSION__: string | undefined;
/**
 * What the server says it is when no desktop tells it (`AFTERMATH_VERSION`): a cloud host, an own
 * server. A Mac links only to a host of its own version. From the sources (tests, dev): unknown.
 */
const BUILD_VERSION = typeof __AFTERMATH_BUILD_VERSION__ === "string" ? __AFTERMATH_BUILD_VERSION__ : "0.0.0";

export interface ServerConfig {
  readonly dataDir: string;
  readonly profile: Profile;
  readonly version: string;
  /**
   * Release updates: the `.app` bundle the packaged app runs from (`AFTERMATH_APP_BUNDLE`) and the
   * desktop's pid (`AFTERMATH_APP_PID`), both set by the packaged desktop. Either unset: no updates.
   */
  readonly appLaunch: AppLaunch | undefined;
  readonly failBoot: boolean;
  /** Absolute fixtures dir of the scripted fake agent (E2E only); unset means the real SDK. */
  readonly scriptedAgentDir: string | undefined;
  /** Serve `GetDiagnostics` (E2E only); the desktop strips the env in a packaged app. */
  readonly diagnostics: boolean;
  /**
   * E2E only (honoured only with the scripted agent): replaces the size-aware `worktree remove`
   * timeout, so a test can stop a removal part-way. The desktop strips it in a packaged app.
   */
  readonly removeTimeoutMs: number | undefined;
  /**
   * E2E only (honoured only with the scripted agent): holds a removal open this long before its
   * delete, so a test can act while it runs. The desktop strips it in a packaged app.
   */
  readonly removeHoldMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_CLAUDE_API`, the fake-API tier): an `http://127.0.0.1:<port>` base
   * URL of a loopback Messages-API stand-in; any other value is ignored. Honoured in the `dev`
   * profile with or without the scripted agent; always `undefined` when packaged.
   */
  readonly testClaudeApi: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_ACCOUNT_CLI`): an absolute path run instead of the agent CLI for
   * account terminals and login checks. Always `undefined` when packaged.
   */
  readonly testAccountCli: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_ANTHROPIC_URL`): a loopback stand-in the agent-account key Test asks
   * instead of `https://api.anthropic.com`; it also stands in for AWS STS (`/aws-sts/<region>/`)
   * and Google's token endpoint (`/google-token`), the Bedrock and Vertex Tests. Always `undefined`
   * when packaged.
   */
  readonly testAnthropicUrl: string | undefined;
  /** E2E only (`AFTERMATH_TEST_KEY_ORIGIN`): a loopback stand-in for every service a bot's key is for. */
  readonly testKeyOrigin: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SEARCH_DELAY_MS`, an integer 0..5000; anything else is ignored):
   * every `Search` reply waits this long, so a test can prove stale responses are dropped.
   * Always `undefined` when packaged.
   */
  readonly testSearchDelayMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SUITE_TIMEOUT_MS`, honoured only with the scripted agent): replaces
   * the test run timeout (a setting in minutes), so a test can time a suite out in seconds.
   * Always `undefined` when packaged.
   */
  readonly testSuiteTimeoutMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_RETRY_DELAY_MS`, honoured only with the scripted agent): every
   * transient retry's wait (C1 §2), so a test sees a retry in seconds. Always `undefined` when packaged.
   */
  readonly testRetryDelayMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_WATCHDOG_IDLE_MS`, honoured only with the scripted agent): the
   * watchdog's idle limit (C1 §4), checked on a tick a quarter of it, so a test sees a hung turn
   * stopped in seconds. Always `undefined` when packaged.
   */
  readonly testWatchdogIdleMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SUITE_IDLE_MS`, honoured only with the scripted agent): how long a
   * test run's suite runner may stay silent with no CPU use before it is hung (harness
   * 2026-12-13; `board.watchdog`'s `suiteIdleMin` otherwise). Always `undefined` when packaged.
   */
  readonly testSuiteIdleMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_GIT_FILE_REMOTE=on`, honoured only with the scripted agent): the git
   * sync (C2) may fetch a `file://` (local bare repo) remote. Always `undefined` when packaged.
   */
  readonly testGitFileRemote: true | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS`, honoured only with the scripted agent): the git
   * sync loop's interval (C2 §3; 5 min otherwise). Always `undefined` when packaged.
   */
  readonly testGitSyncIntervalMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_GIT_SYNC_GAP_MS`, honoured only with the scripted agent): the least
   * time between focus/dispatcher syncs of a project (1 min otherwise). Always `undefined` when packaged.
   */
  readonly testGitSyncGapMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_PIPELINE_DEFAULT=off`): "Run the pipeline automatically" defaults to
   * off while unset, so board specs written before the pipeline keep their behaviour. Anything
   * else leaves the shipped default. Always `undefined` when packaged.
   */
  readonly testPipelineDefault: boolean | undefined;
  /**
   * E2E only: false keeps the C3 merge queue's worker from starting, so board specs written before
   * it keep cards in Done (queued, never merged). Off with `AFTERMATH_TEST_MERGE_QUEUE=off`, and
   * with `AFTERMATH_TEST_PIPELINE_DEFAULT=off` (what every e2e launch sets for specs written
   * before the pipeline) unless `AFTERMATH_TEST_MERGE_QUEUE=on` (a merge-queue spec). Neither set
   * (a real launch): `undefined`, the worker runs. Always `undefined` when packaged.
   */
  readonly testMergeQueue: boolean | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_NEW_CHAT_SANDBOX=on`): new owner chats start sandboxed while the
   * owner has not chosen in Settings › Sandbox, so specs written before the setting keep their
   * behaviour. Anything else leaves the shipped default (off). Always `undefined` when packaged.
   */
  readonly testNewChatSandbox: "on" | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_ONBOARDING=off`, what every e2e launch sets): onboarding counts as
   * done while none is stored, so specs written before it never see it; an onboarding spec passes
   * `""`. Always `undefined` when packaged.
   */
  readonly testOnboarding: "off" | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_TEAM_POLICY`, JSON `{ teamId, version?, locked?, allowedModels?,
   * minAppVersion? }`): a team policy in force from boot, as if the control plane had sent it
   * signed. Always `undefined` when packaged.
   */
  readonly testTeamPolicy: TeamPolicy | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_MANAGED_HOST=1`): Settings › Agent account treats this machine as a
   * managed cloud host whose control plane has Claude sign-in off (no control token, no
   * heartbeat), so the sign-in refusal and the turn hold can be seen. Always `false` when packaged.
   */
  readonly testManagedHost: boolean;
  /**
   * E2E only (`AFTERMATH_TEST_DEVICE_SET`, an absolute path): the simctl device set the device
   * service lists, boots and streams instead of the default one, so fixtures never sit among the
   * owner's simulators (ruling D-R1). Always `undefined` when packaged.
   */
  readonly testDeviceSet: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_DEVICE_HELPER`, an absolute path): a stand-in for the iOS device
   * helper (one that ignores its stdin EOF proves the server's own kill). Always `undefined` when
   * packaged.
   */
  readonly testDeviceHelper: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_COMPUTER_HELPER`, an absolute path): a stand-in for the helper's
   * `--computer` mode (a fake app target). Always `undefined` when packaged.
   */
  readonly testComputerHelper: string | undefined;
  /** E2E only (`AFTERMATH_TEST_XCRUN`): a pass-through xcrun wrapper that can hold a simulator's reported state. */
  readonly testXcrun: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SIM_REAP_MS`, honoured only with the scripted agent): the idle
   * simulator reaper's idle time and its interval (`device/sim-reaper.ts`), instead of 10 min / 60 s.
   */
  readonly testSimReapMs: number | undefined;
  /** E2E only (`AFTERMATH_TEST_PS_FAIL_FILE`): while this file exists, the device liveness check's `ps` gives no answer. */
  readonly testPsFailFile: string | undefined;
  /** E2E only (`AFTERMATH_TEST_NO_ADB_FILE`): while this file exists, the device service has no adb. */
  readonly testNoAdbFile: string | undefined;
  /** E2E only (`AFTERMATH_TEST_ADB_SOURCE_PROPERTIES`, an absolute path): read for the adb version gate instead of the SDK's. */
  readonly testAdbSourceProperties: string | undefined;
  /** E2E only (`AFTERMATH_TEST_ADB_EMU_SCAN=1`): Aftermath's adb server scans for emulators, to prove its scope gate. */
  readonly testAdbEmuScan: boolean | undefined;
  /**
   * Account sign-in (spec 2026-12-11): the auth Worker's URL, from the desktop main (the build's
   * `AFTERMATH_AUTH_URL`, the runtime env winning) or, for the standalone server, this process's
   * `AFTERMATH_AUTH_URL`. An `https://` origin, or a loopback `http://` one (development, the E2E
   * fake Worker). Undefined: no account sign-in anywhere.
   */
  readonly authUrl: string | undefined;
  /** E2E only (`AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS`, 1..`AUTH_ATTEMPT_TTL_MS`): a shorter sign-in attempt life. */
  readonly testAuthAttemptTtlMs: number | undefined;
  /** E2E only (`AFTERMATH_TEST_FAIL_PASSKEY_INSERT_FILE`): while this file exists, storing a passkey fails. */
  readonly testFailPasskeyInsertFile: string | undefined;
  /** E2E only (`AFTERMATH_TEST_REMOTE_BIND`, exactly `127.0.0.1`): the LAN listener binds loopback. */
  readonly testRemoteBind: string | undefined;
  /** E2E only (`AFTERMATH_TEST_APNS=capture:<absolute dir>`): APNs requests are written there, never sent. */
  readonly testApnsCaptureDir?: string | undefined;
  /** `AFTERMATH_IOS_BUNDLE_ID` (forks): the APNs topic; the default bundle id when absent or malformed. */
  readonly iosBundleId?: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_BONJOUR_TYPE`, `_aftermath-e2e-<id>._tcp`): the advert's service type, one
   * per test, so a test host and a real one never see each other (the owner accepted it showing on
   * the LAN while a test runs).
   */
  readonly testBonjourType: string | undefined;
  /** E2E only (`AFTERMATH_TEST_LAN_TAP`, an absolute path): the raw LAN bytes are appended there. */
  readonly testLanTap: string | undefined;
  /** E2E only (`AFTERMATH_TEST_DNS_SD`, an absolute path): a stand-in for `/usr/bin/dns-sd`. */
  readonly testDnsSd: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_TAILNET_IFACE`, an IP literal, or an absolute path to a file holding
   * one, read at every scan: missing or empty is "no tailnet"): the tailnet interface scan returns
   * exactly that address (Tailscale spec).
   */
  readonly testTailnetIface: string | undefined;
  /** E2E only (`AFTERMATH_TEST_TAILSCALE_CLI`, an absolute path): the `tailscale` CLI to run (Tailscale spec). */
  readonly testTailscaleCli: string | undefined;
  /** E2E only (`AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS`, 1..`TEST_VERIFY_DELAY_MAX_MS`): each device lookup waits this long. */
  readonly testRemoteVerifyDelayMs: number | undefined;
  /** E2E only (`AFTERMATH_TEST_PAIRING_WINDOW_MS`, 1..`PAIRING_WINDOW_MS`): the pairing window lasts this long. */
  readonly testPairingWindowMs: number | undefined;
  /**
   * E2E only (AFT-628, `AFTERMATH_TEST_RUNNER_PORT` and `AFTERMATH_TEST_RUNNER_OS`): a stand-in
   * runner machine on 127.0.0.1 at that port, spoken to over plain HTTP (no paired link), listed
   * to the Test placement as "Stand-in runner" on that OS (`darwin` when absent).
   */
  readonly testRunner: { readonly port: number; readonly os: string } | undefined;
  /** E2E only (`AFTERMATH_TEST_DEVICE_NAME`, 1..`PAIR_NAME_MAX` chars): the name this Mac gives itself when it pairs. */
  readonly testDeviceName: string | undefined;
  /** E2E only (`AFTERMATH_TEST_DROP_ACCESS_TAG`, an RPC tag): removed from the access table before the boot check. */
  readonly testDropAccessTag: string | undefined;
  /** E2E only (`AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`, 1..10000): a remote call, registered and past its grant check, waits this long before its handler. */
  readonly testAccessCheckDelayMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_CLOCK_OFFSET_FILE`, an absolute path): while this file exists, its
   * integer milliseconds are added to the remote link's and the LAN verifier's wall clock.
   */
  readonly testClockOffsetFile: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SCHEDULER_CLOCK_FILE`, an absolute path): while this file exists, its
   * integer milliseconds are added to the scheduled tasks' clock (a fake clock for their e2e).
   */
  readonly testSchedulerClockFile: string | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SCHEDULER_TICK_MS`, honoured only with the scripted agent): how
   * often the scheduler looks for due tasks (default 30 s). Always `undefined` when packaged.
   */
  readonly testSchedulerTickMs: number | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP=1`, honoured only on the fake-API tier): a
   * non-owner's turn is started without the SDK's `strictMcpConfig`, as a CLI that stopped
   * honouring it would, so the product's own MCP guard (remote final wave I4) is what is proven.
   */
  readonly testLooseForceAskMcp: boolean | undefined;
  /**
   * E2E only (`AFTERMATH_TEST_SCOPED_GROW_HOLD_MS`, 1..10000): a filtered stream's setup for grants
   * that grew holds this long, so a later shrink is set up first (remote final wave I2).
   */
  readonly testScopedGrowHoldMs: number | undefined;
  /** E2E only (`AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE`, an absolute path): while it exists, the host's sign-out end of its pairings fails. */
  readonly testFailEndPairingsFile: string | undefined;
  /** E2E only (`AFTERMATH_TEST_FAIL_UNPAIR_ALL_FILE`, an absolute path): while it exists, the client's sign-out unpairing fails. */
  readonly testFailUnpairAllFile: string | undefined;
}

/** Per-launch values handed over by the entry point, never left in `process.env`. */
export interface Launch {
  readonly token: string | undefined;
  readonly port?: number;
  /** The desktop's resolved data dir; wins over `AFTERMATH_DATA_DIR`. */
  readonly dataDir?: string;
  /** Unset (a parent that said nothing) is treated as `packaged`: every test switch inert. */
  readonly profile?: Profile;
  /** The auth Worker's URL the desktop main resolved (build-time, runtime env winning). */
  readonly authUrl?: string;
}

/**
 * The parent's `dataDir` and `profile` win over env. A packaged server ignores every test field
 * and `AFTERMATH_DATA_DIR` whatever the env says: the desktop strips them, and this is the
 * second line should one leak through.
 */
export const readConfig = (
  env: NodeJS.ProcessEnv,
  launch: Pick<Launch, "dataDir" | "profile" | "authUrl"> = {},
): ServerConfig => {
  const profile: Profile = launch.profile ?? "packaged";
  const version = env.AFTERMATH_VERSION || BUILD_VERSION;
  if (profile === "packaged") {
    return {
      dataDir: launch.dataDir || DEFAULT_DATA_DIR,
      profile,
      version,
      iosBundleId: bundleIdOf(env.AFTERMATH_IOS_BUNDLE_ID),
      appLaunch: appLaunchOf(env),
      failBoot: false,
      scriptedAgentDir: undefined,
      diagnostics: false,
      removeTimeoutMs: undefined,
      removeHoldMs: undefined,
      testClaudeApi: undefined,
      testAccountCli: undefined,
      testAnthropicUrl: undefined,
      testKeyOrigin: undefined,
      testSearchDelayMs: undefined,
      testSuiteTimeoutMs: undefined,
      testRetryDelayMs: undefined,
      testWatchdogIdleMs: undefined,
      testSuiteIdleMs: undefined,
      testGitFileRemote: undefined,
      testGitSyncIntervalMs: undefined,
      testGitSyncGapMs: undefined,
      testPipelineDefault: undefined,
      testMergeQueue: undefined,
      testNewChatSandbox: undefined,
      testOnboarding: undefined,
      testTeamPolicy: undefined,
      testManagedHost: false,
      testDeviceSet: undefined,
      testDeviceHelper: undefined,
      testComputerHelper: undefined,
      testXcrun: undefined,
      testSimReapMs: undefined,
      testPsFailFile: undefined,
      testNoAdbFile: undefined,
      testAdbSourceProperties: undefined,
      testAdbEmuScan: undefined,
      authUrl: authUrlOf(launch.authUrl ?? env.AFTERMATH_AUTH_URL),
      testAuthAttemptTtlMs: undefined,
      testFailPasskeyInsertFile: undefined,
      testRemoteBind: undefined,
      testBonjourType: undefined,
      testLanTap: undefined,
      testDnsSd: undefined,
      testTailnetIface: undefined,
      testTailscaleCli: undefined,
      testRemoteVerifyDelayMs: undefined,
      testPairingWindowMs: undefined,
      testRunner: undefined,
      testDeviceName: undefined,
      testDropAccessTag: undefined,
      testAccessCheckDelayMs: undefined,
      testClockOffsetFile: undefined,
      testSchedulerClockFile: undefined,
      testSchedulerTickMs: undefined,
      testLooseForceAskMcp: undefined,
      testScopedGrowHoldMs: undefined,
      testFailEndPairingsFile: undefined,
      testFailUnpairAllFile: undefined,
    };
  }
  return {
    dataDir: launch.dataDir || env.AFTERMATH_DATA_DIR || DEV_DEFAULT_DATA_DIR,
    profile,
    // E2E (`AFTERMATH_TEST_APP_VERSION`): this server reports and compares another version (the remote link's check).
    version: testAppVersion(env.AFTERMATH_TEST_APP_VERSION) ?? version,
    appLaunch: appLaunchOf(env),
    failBoot: env.AFTERMATH_TEST_FAIL_BOOT === FAIL_BOOT_FLAG,
    scriptedAgentDir: env.AFTERMATH_TEST_SCRIPTED_AGENT || undefined,
    diagnostics: env[DIAGNOSTICS_ENV] === "1",
    removeTimeoutMs: testRemoveTimeout(env),
    removeHoldMs: testPositiveMs(env, env.AFTERMATH_TEST_REMOVE_HOLD_MS),
    testClaudeApi: testLoopbackUrl(env.AFTERMATH_TEST_CLAUDE_API),
    testAccountCli: testAbsolutePath(env.AFTERMATH_TEST_ACCOUNT_CLI),
    testAnthropicUrl: testLoopbackUrl(env.AFTERMATH_TEST_ANTHROPIC_URL),
    testKeyOrigin: testLoopbackUrl(env.AFTERMATH_TEST_KEY_ORIGIN),
    testSearchDelayMs: testSearchDelay(env.AFTERMATH_TEST_SEARCH_DELAY_MS),
    testSuiteTimeoutMs: testPositiveMs(env, env.AFTERMATH_TEST_SUITE_TIMEOUT_MS),
    testRetryDelayMs: testPositiveMs(env, env.AFTERMATH_TEST_RETRY_DELAY_MS),
    testWatchdogIdleMs: testPositiveMs(env, env.AFTERMATH_TEST_WATCHDOG_IDLE_MS),
    testSuiteIdleMs: testPositiveMs(env, env.AFTERMATH_TEST_SUITE_IDLE_MS),
    testGitFileRemote: env.AFTERMATH_TEST_SCRIPTED_AGENT && env.AFTERMATH_TEST_GIT_FILE_REMOTE === "on" ? true : undefined,
    testGitSyncIntervalMs: testPositiveMs(env, env.AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS),
    testGitSyncGapMs: testPositiveMs(env, env.AFTERMATH_TEST_GIT_SYNC_GAP_MS),
    testPipelineDefault: env.AFTERMATH_TEST_PIPELINE_DEFAULT === "off" ? false : undefined,
    testMergeQueue: testMergeQueueOf(env.AFTERMATH_TEST_MERGE_QUEUE, env.AFTERMATH_TEST_PIPELINE_DEFAULT),
    testNewChatSandbox: env.AFTERMATH_TEST_NEW_CHAT_SANDBOX === "on" ? "on" : undefined,
    testOnboarding: env.AFTERMATH_TEST_ONBOARDING === "off" ? "off" : undefined,
    testTeamPolicy: testTeamPolicyOf(env.AFTERMATH_TEST_TEAM_POLICY),
    testManagedHost: env.AFTERMATH_TEST_MANAGED_HOST === "1",
    testDeviceSet: testAbsolutePath(env.AFTERMATH_TEST_DEVICE_SET),
    testDeviceHelper: testAbsolutePath(env.AFTERMATH_TEST_DEVICE_HELPER),
    testComputerHelper: testAbsolutePath(env.AFTERMATH_TEST_COMPUTER_HELPER),
    testXcrun: testAbsolutePath(env.AFTERMATH_TEST_XCRUN),
    testSimReapMs: testPositiveMs(env, env.AFTERMATH_TEST_SIM_REAP_MS),
    testPsFailFile: testAbsolutePath(env.AFTERMATH_TEST_PS_FAIL_FILE),
    testNoAdbFile: testAbsolutePath(env.AFTERMATH_TEST_NO_ADB_FILE),
    testAdbSourceProperties: testAbsolutePath(env.AFTERMATH_TEST_ADB_SOURCE_PROPERTIES),
    testAdbEmuScan: env.AFTERMATH_TEST_ADB_EMU_SCAN === "1" ? true : undefined,
    authUrl: authUrlOf(launch.authUrl ?? env.AFTERMATH_AUTH_URL),
    testAuthAttemptTtlMs: testAttemptTtl(env.AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS),
    testFailPasskeyInsertFile: testAbsolutePath(env.AFTERMATH_TEST_FAIL_PASSKEY_INSERT_FILE),
    testRemoteBind: env.AFTERMATH_TEST_REMOTE_BIND === LOOPBACK_HOST ? LOOPBACK_HOST : undefined,
    testApnsCaptureDir: testAbsolutePath(env.AFTERMATH_TEST_APNS?.startsWith("capture:") === true ? env.AFTERMATH_TEST_APNS.slice("capture:".length) : undefined),
    iosBundleId: bundleIdOf(env.AFTERMATH_IOS_BUNDLE_ID),
    testBonjourType: TEST_BONJOUR_TYPE.test(env.AFTERMATH_TEST_BONJOUR_TYPE ?? "") ? env.AFTERMATH_TEST_BONJOUR_TYPE : undefined,
    testLanTap: testAbsolutePath(env.AFTERMATH_TEST_LAN_TAP),
    testDnsSd: testAbsolutePath(env.AFTERMATH_TEST_DNS_SD),
    testTailnetIface: isIP(env.AFTERMATH_TEST_TAILNET_IFACE ?? "") !== 0 ? env.AFTERMATH_TEST_TAILNET_IFACE : testAbsolutePath(env.AFTERMATH_TEST_TAILNET_IFACE),
    testTailscaleCli: testAbsolutePath(env.AFTERMATH_TEST_TAILSCALE_CLI),
    testRemoteVerifyDelayMs: testVerifyDelay(env.AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS),
    testPairingWindowMs: testPairingWindow(env.AFTERMATH_TEST_PAIRING_WINDOW_MS),
    testRunner: testRunnerOf(env.AFTERMATH_TEST_RUNNER_PORT, env.AFTERMATH_TEST_RUNNER_OS),
    testDeviceName: testDeviceName(env.AFTERMATH_TEST_DEVICE_NAME),
    testDropAccessTag: RPC_TAG.test(env.AFTERMATH_TEST_DROP_ACCESS_TAG ?? "") ? env.AFTERMATH_TEST_DROP_ACCESS_TAG : undefined,
    testAccessCheckDelayMs: testAccessCheckDelay(env.AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS),
    testClockOffsetFile: testAbsolutePath(env.AFTERMATH_TEST_CLOCK_OFFSET_FILE),
    testSchedulerClockFile: testAbsolutePath(env.AFTERMATH_TEST_SCHEDULER_CLOCK_FILE),
    testSchedulerTickMs: testPositiveMs(env, env.AFTERMATH_TEST_SCHEDULER_TICK_MS),
    testLooseForceAskMcp: env.AFTERMATH_TEST_FORCE_ASK_LOOSE_MCP === "1" ? true : undefined,
    testScopedGrowHoldMs: testAccessCheckDelay(env.AFTERMATH_TEST_SCOPED_GROW_HOLD_MS),
    testFailEndPairingsFile: testAbsolutePath(env.AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE),
    testFailUnpairAllFile: testAbsolutePath(env.AFTERMATH_TEST_FAIL_UNPAIR_ALL_FILE),
  };
};

/** An integer, optionally signed: what `AFTERMATH_TEST_CLOCK_OFFSET_FILE` holds. */
const CLOCK_OFFSET = /^-?[0-9]{1,13}$/;
/**
 * The wall clock the remote link and the LAN verifier read: `Date.now`, or (E2E) plus the offset in
 * `offsetFile` while that file exists (read on every call; an unreadable or malformed file is 0).
 */
export const remoteWallClock = (offsetFile: string | undefined): (() => number) => {
  if (offsetFile === undefined) return Date.now;
  return () => {
    let offset = 0;
    try {
      const text = readFileSync(offsetFile, "utf8").trim();
      if (CLOCK_OFFSET.test(text)) offset = Number(text);
    } catch {
      // absent: no offset
    }
    return Date.now() + offset;
  };
};

/** An RPC tag (`SendMessage`): what `AFTERMATH_TEST_DROP_ACCESS_TAG` may name. */
const RPC_TAG = /^[A-Za-z]{1,64}$/;

/** `AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS`'s accepted range, in milliseconds. */
export const TEST_VERIFY_DELAY_MAX_MS = 5_000;
/** `AFTERMATH_TEST_ACCESS_CHECK_DELAY_MS`: 1..`TEST_ACCESS_CHECK_DELAY_MAX_MS`. */
const TEST_ACCESS_CHECK_DELAY_MAX_MS = 10_000;
const testAccessCheckDelay = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const n = Number(raw);
  return n <= TEST_ACCESS_CHECK_DELAY_MAX_MS ? n : undefined;
};

const testVerifyDelay = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const n = Number(raw);
  return n <= TEST_VERIFY_DELAY_MAX_MS ? n : undefined;
};

/** `AFTERMATH_TEST_PAIRING_WINDOW_MS`: 1..`PAIRING_WINDOW_MS` (a test only ever shortens the window). */
/** AFT-628: a stand-in runner's loopback port (1..65535) and OS (`darwin` or `linux`). */
const testRunnerOf = (port: string | undefined, os: string | undefined): { port: number; os: string } | undefined => {
  if (port === undefined || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65_535) return undefined;
  return { port: Number(port), os: os === "linux" ? "linux" : "darwin" };
};

const testPairingWindow = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const n = Number(raw);
  return n <= PAIRING_WINDOW_MS ? n : undefined;
};

/** `AFTERMATH_TEST_APP_VERSION`: a version-like string (digits, dots, a `-tag`). */
const TEST_APP_VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){0,3}(-[a-z0-9]{1,16})?$/;
const testAppVersion = (raw: string | undefined): string | undefined => (raw !== undefined && TEST_APP_VERSION.test(raw) ? raw : undefined);

/** `AFTERMATH_TEST_DEVICE_NAME`: a non-blank name of at most `PAIR_NAME_MAX` characters. */
const testDeviceName = (raw: string | undefined): string | undefined =>
  raw !== undefined && raw.trim() !== "" && raw.length <= PAIR_NAME_MAX ? raw : undefined;

/** A test service type: never `_aftermath._tcp`, one id per test. */
const TEST_BONJOUR_TYPE = /^_aftermath-e2e-[a-z0-9-]{1,40}\._tcp$/;

/** A loopback http URL with a port and a path (the fake issuer's discovery document); else `undefined`. */
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;
const HTTPS_HOST = /^https:\/\/[A-Za-z0-9.-]+(?::[1-9][0-9]{0,4})?$/;

/**
 * The auth Worker's URL as an origin with no trailing slash: `https://host[:port]`, or a loopback
 * `http://127.0.0.1:<port>` / `http://localhost:<port>` (development and the E2E fake Worker).
 * Anything else (a path, credentials, plain http elsewhere) is ignored: no account sign-in.
 */
export const authUrlOf = (raw: string | undefined): string | undefined => {
  const value = (raw ?? "").trim().replace(/\/+$/, "");
  if (value === "") return undefined;
  const loopback = LOOPBACK_ORIGIN.exec(value);
  if (loopback !== null) return Number(loopback[1]) > PORT_MAX ? undefined : value;
  return HTTPS_HOST.test(value) ? value.toLowerCase() : undefined;
};

/** An integer 1..`AUTH_ATTEMPT_TTL_MS`; anything else is ignored. */
const testAttemptTtl = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !INTEGER.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= AUTH_ATTEMPT_TTL_MS ? n : undefined;
};

/** `AFTERMATH_TEST_SEARCH_DELAY_MS`'s accepted range, in milliseconds. */
export const TEST_SEARCH_DELAY_MAX_MS = 5_000;
const INTEGER = /^(0|[1-9][0-9]*)$/;

/** An integer 0..`TEST_SEARCH_DELAY_MAX_MS`; anything else (empty, signed, fractional, larger) is ignored. */
const testSearchDelay = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !INTEGER.test(raw)) return undefined;
  const n = Number(raw);
  return n <= TEST_SEARCH_DELAY_MAX_MS ? n : undefined;
};

/** `http://127.0.0.1:<port>` with a port and nothing else that could leave loopback; else `undefined`. */
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/;
const PORT_MAX = 65_535;
const testLoopbackUrl = (raw: string | undefined): string | undefined => {
  const match = LOOPBACK_URL.exec(raw ?? "");
  if (match === null || Number(match[1]) > PORT_MAX) return undefined;
  return `http://${LOOPBACK_HOST}:${match[1]}`;
};

/** A reverse-DNS bundle id (`ai.example.app`); anything else is ignored. */
const bundleIdOf = (raw: string | undefined): string | undefined =>
  raw !== undefined && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(raw) && raw.length <= 155 ? raw : undefined;

/** An absolute, normalised path; else `undefined`. */
const testAbsolutePath = (raw: string | undefined): string | undefined =>
  raw !== undefined && isAbsolute(raw) && normalize(raw) === raw ? raw : undefined;

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

type MarkerRead =
  | { readonly state: "missing" }
  | { readonly state: "unreadable" }
  | { readonly state: "unknown" }
  | { readonly state: "marked"; readonly profile: Profile };

const readMarker = (dir: string): MarkerRead => {
  let raw: string;
  try {
    raw = readFileSync(join(dir, PROFILE_MARKER), "utf8");
  } catch (cause) {
    return errnoOf(cause) === ERRNO_NOT_FOUND ? { state: "missing" } : { state: "unreadable" };
  }
  const content = raw.trim();
  const profile = PROFILES.find((p) => p === content);
  return profile === undefined ? { state: "unknown" } : { state: "marked", profile };
};

/** Writes the marker only if none exists yet (`wx`); false when another writer got there first. */
const writeMarker = (dir: string, profile: Profile): boolean => {
  try {
    writeFileSync(join(dir, PROFILE_MARKER), profile, { flag: "wx", mode: MARKER_MODE });
    return true;
  } catch (cause) {
    if (errnoOf(cause) === ERRNO_EXISTS) return false;
    throw cause;
  }
};

const holdsData = (dir: string): boolean =>
  readdirSync(dir).some((entry) => !NOT_DATA_ENTRIES.has(entry));

/** The marker after any write, as a pass/fail; never names the path. */
const judge = (dir: string, profile: Profile, attempt: number): string | undefined => {
  const marker = readMarker(dir);
  switch (marker.state) {
    case "marked":
      return marker.profile === profile ? undefined : DATA_DIR_FOREIGN[marker.profile];
    case "unreadable":
      return DATA_DIR_MARKER_UNREADABLE;
    case "unknown":
      return DATA_DIR_UNMARKED;
    case "missing": {
      // An unmarked dir with data is an older or dev build's: the packaged app never opens it;
      // a dev server adopts it (the pre-phase-8 dev data had no marker).
      if (profile === "packaged" && holdsData(dir)) return DATA_DIR_UNMARKED;
      if (writeMarker(dir, profile)) return undefined;
      // Someone wrote one between the read and the write: judge what is there now, once.
      return attempt === 0 ? judge(dir, profile, attempt + 1) : DATA_DIR_MARKER_UNREADABLE;
    }
  }
};

/**
 * Creates the data dir (`0700`) and checks its profile marker before anything opens the
 * database. Missing marker: an empty dir gets one; a non-empty dir is adopted by a dev server
 * and refused by a packaged one. The other profile's marker, or a marker that cannot be read
 * or holds anything but a profile name, fails closed. Messages never carry a path.
 */
export const checkDataDir = (dir: string, profile: Profile): Effect.Effect<void, ServerStartError> =>
  Effect.gen(function* () {
    // A dev server never touches the installed app's folder, even before the installed app has
    // marked it (it would write a `dev` marker and migrate, locking the app out). Nothing is
    // created or written before this check.
    if (profile === "dev" && isPackagedDataDir(dir)) {
      return yield* Effect.fail(new ServerStartError({ message: DATA_DIR_FOREIGN.packaged }));
    }
    yield* Effect.try({
      try: () => mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE }),
      catch: (cause) => new ServerStartError({ message: DATA_DIR_CREATE_FAILED, cause }),
    });
    const refusal = yield* Effect.try({
      try: () => judge(dir, profile, 0),
      catch: (cause) => new ServerStartError({ message: DATA_DIR_MARKER_UNREADABLE, cause }),
    });
    if (refusal !== undefined) return yield* Effect.fail(new ServerStartError({ message: refusal }));
    // `mode` applies only to a dir mkdir creates: an existing (or adopted legacy) dir is tightened
    // here. Best effort: a dir the owner cannot chmod still works.
    try {
      chmodSync(dir, DATA_DIR_MODE);
    } catch {
      // Not ours to fix.
    }
  });

const PATHS = {
  resolve,
  dirname,
  join,
  realpath: (p: string) => realpathSync.native(p),
  readlink: (p: string) => readlinkSync(p),
};

/** Whether `dir` is the installed app's data dir, however it is spelled (symlink, case, `..`). */
export const isPackagedDataDir = (dir: string): boolean =>
  canonicalDir(dir, PATHS) === canonicalDir(DEFAULT_DATA_DIR, PATHS);

/** `AFTERMATH_TEST_REMOVE_TIMEOUT_MS`: a positive integer, and only beside the scripted agent. */
/** A test switch's positive integer milliseconds, and only beside the scripted agent. */
/** `ServerConfig.testMergeQueue` from its env switches (see there). */
export const testMergeQueueOf = (queue: string | undefined, pipelineDefault: string | undefined): false | undefined =>
  queue === "off" || (pipelineDefault === "off" && queue !== "on") ? false : undefined;

const testPositiveMs = (env: NodeJS.ProcessEnv, raw: string | undefined): number | undefined => {
  if (!env.AFTERMATH_TEST_SCRIPTED_AGENT) return undefined;
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

const testRemoveTimeout = (env: NodeJS.ProcessEnv): number | undefined => {
  if (!env.AFTERMATH_TEST_SCRIPTED_AGENT) return undefined;
  const n = Number.parseInt(env.AFTERMATH_TEST_REMOVE_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/**
 * Under the data dir: committed attachment files. Created `0700`. A pending one sits flat,
 * `<id>.<ext>`; one sent in a thread sits in that thread's folder, `<threadFolder>/<id>.<ext>`
 * (`attachmentThreadFolder`), the only part a sandboxed turn of that thread may read.
 */
export const ATTACHMENTS_DIR = "attachments";
/** Under `ATTACHMENTS_DIR`: in-progress uploads, `<id>`. Emptied at boot. */
export const PARTIAL_DIR = ".partial";
/** A thread id usable as one path segment: no separator, no dot (so never `.partial`, `.` or `..`). */
const THREAD_FOLDER_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * A thread's folder under `ATTACHMENTS_DIR` (its id, which is a UUID), or null for an id that is
 * not one safe path segment: such a thread's attachments stay flat and its turns read none.
 */
export const attachmentThreadFolder = (threadId: string): string | null =>
  THREAD_FOLDER_SHAPE.test(threadId) ? threadId : null;
/** A committed attachment never sent within this long is collected at the next boot (24 h). */
export const PENDING_TTL_MS = 86_400_000;
/**
 * An upload with no chunk for this long is dropped (60 s): a 512 KiB chunk never takes that
 * long on loopback, and an abandoned upload must not hold a slot for long.
 */
export const UPLOAD_IDLE_MS = 60_000;
/** Live media capabilities kept in memory; the least recently used is evicted past this. */
export const MAX_GRANTS = 4096;
/** In-progress uploads one server holds at once; Begin past this is rejected `too-many`. */
export const MAX_PENDING_UPLOADS = 16;
/** Total declared bytes of in-progress uploads (1 GiB); Begin past this is rejected `too-many`. */
export const MAX_PENDING_UPLOAD_BYTES = 1_073_741_824;
/**
 * How long shutdown waits for open HTTP connections (a `/files` range a video is still
 * reading) before cutting them. Every client recovers from a drop and `/files` GETs are
 * idempotent, so a long drain would only keep the port unserved across a respawn.
 */
export const GRACEFUL_SHUTDOWN_MS = 1_000;
