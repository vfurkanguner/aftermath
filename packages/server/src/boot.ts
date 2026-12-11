import { type AppleClient, DATA_KEY_BYTES, type EmailSender, type GoogleClient, type McpSecrets, SERVER_READY } from "@aftermath/contracts";
import { Cause, Effect, Exit, Logger, Schema, Scope } from "effect";
import { beginGracefulShutdown, openAgentPids } from "./agents/agent-pids.js";
import { startOrphanSuiteSweep } from "./agents/orphan-suites.js";
import {
  type AppleClientHolder,
  type EmailSenderHolder,
  followSignInSecrets,
  type GoogleClientHolder,
  makeAppleClientHolder,
  makeEmailSenderHolder,
  makeGoogleClientHolder,
} from "./auth/google-client.js";
import { makeSealer, type Sealer } from "./auth/sealed.js";
import { checkDataDir, type Launch, readConfig, SELF_UPDATE_ENV, ServerStartError } from "./config.js";
import { resolveGitBinary } from "./git/binary.js";
import { startServer } from "./http.js";
import { followMcpSecretsKept, makeMcpSecretStore, type McpSecretStore } from "./mcp-servers/secrets.js";
import type { ShellPortShape } from "./notify/shell-port.js";
import { logUnhandledRejections } from "./rejections.js";

const encodeReady = Schema.encodeSync(SERVER_READY);

const EXIT_FAILED = 1;
const EXIT_OK = 0;
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;
/**
 * A signal that lands mid-boot waits this long for the boot to settle (a long migration, say);
 * a boot that has not settled by then is hung, and the process exits 1 without closing it.
 */
export const SHUTDOWN_BOOT_WAIT_MS = 10_000;

interface Booted {
  readonly result: SERVER_READY;
  readonly close: Effect.Effect<void>;
  /** Present once booted. */
  readonly secrets?: BootSecrets;
}

/**
 * Remote access: what the desktop main read from the Keychain, beside the `Launch`. Absent for the
 * standalone server (no Keychain): nothing is sealed and no Google client is known.
 */
export interface LaunchSecrets {
  /** `DATA_KEY_BYTES` bytes, base64. */
  readonly dataKey?: string;
  readonly googleClient?: GoogleClient;
  /** Sign in with Apple's client and the magic links' Cloudflare sender (amendment 2026-12-10). */
  readonly appleClient?: AppleClient;
  readonly emailSender?: EmailSender;
  /** MCP servers: the managed servers' secret values, from the Keychain. */
  readonly mcpSecrets?: McpSecrets;
}

/** The boot's secrets, for the sign-in and pairing services: the sealer and the in-memory Google client. */
export interface BootSecrets {
  readonly sealer: Sealer | undefined;
  readonly googleClient: GoogleClientHolder;
  /** Sign in with Apple's client and the magic links' sender (absent: none, as for the standalone server). */
  readonly appleClient?: AppleClientHolder;
  readonly emailSender?: EmailSenderHolder;
  /** MCP servers: the managed servers' secrets (in memory; each change goes back to the Keychain). */
  readonly mcpSecrets?: McpSecretStore;
}

const DATA_KEY_INVALID = "data-key-invalid: the Keychain data key is not a valid key";

/** The data key's sealer, or a typed refusal that never carries the key. */
const sealerOf = (dataKey: string | undefined): Effect.Effect<Sealer | undefined, ServerStartError> => {
  if (dataKey === undefined) return Effect.succeed(undefined);
  const bytes = Buffer.from(dataKey, "base64");
  if (bytes.length !== DATA_KEY_BYTES) return Effect.fail(new ServerStartError({ message: DATA_KEY_INVALID }));
  return Effect.try({
    try: () => makeSealer(bytes),
    catch: () => new ServerStartError({ message: DATA_KEY_INVALID }),
  });
};

const failed = (message: string): Booted => ({
  result: { type: "failed", message },
  close: Effect.void,
});

export const boot = (
  env: NodeJS.ProcessEnv,
  launch: Launch & LaunchSecrets,
  shellPort: ShellPortShape,
): Effect.Effect<Booted> =>
  // The Google-client follower lives in its own scope, made before anything else: closed by
  // `close`, or by the whole boot's error path, so no fiber outlives a boot that did not finish.
  Effect.flatMap(Scope.make(), (followers) =>
  Effect.gen(function* () {
    const config = readConfig(env, launch);
    // Self-update's launch facts are this server's alone: never passed down to an agent, a
    // terminal or a test suite (a dev app a suite starts must not see the owner's bundle and pid).
    for (const key of SELF_UPDATE_ENV) {
      delete env[key];
      delete process.env[key];
    }
    if (config.failBoot) {
      return yield* Effect.fail(new ServerStartError({ message: "forced boot failure" }));
    }
    if (launch.token === undefined || launch.token === "") {
      return yield* Effect.fail(new ServerStartError({ message: "no auth token was provided" }));
    }
    const token = launch.token;
    const secrets: BootSecrets = {
      sealer: yield* sealerOf(launch.dataKey),
      googleClient: makeGoogleClientHolder(launch.googleClient ?? null),
      appleClient: makeAppleClientHolder(launch.appleClient ?? null),
      emailSender: makeEmailSenderHolder(launch.emailSender ?? null),
      // Without the desktop main there is no Keychain: the values last until this server stops.
      mcpSecrets: makeMcpSecretStore(launch.mcpSecrets, shellPort.connected ? shellPort.post : null),
    };
    // Before the SQL layer: a packaged server never opens another build's data.
    yield* checkDataDir(config.dataDir, config.profile);
    // One absolute git for every git child, found off the critical path (a login shell may be
    // slow); git callers wait on it.
    resolveGitBinary();
    // Before the first turn: a previous server's orphaned `claude` children (recorded, checked by
    // start time, never found by name) go, and this server's children are recorded from here on.
    yield* Effect.promise(() => openAgentPids(config.dataDir));
    // The floor under leaked harness fake suites (orphaned `whole-suite-*/suite.cjs`, temp dir gone).
    startOrphanSuiteSweep();
    const { port, close } = yield* startServer({
      token,
      dataDir: config.dataDir,
      version: config.version,
      selfUpdate: config.selfUpdate,
      scriptedAgentDir: config.scriptedAgentDir,
      diagnostics: config.diagnostics,
      removeTimeoutMs: config.removeTimeoutMs,
      removeHoldMs: config.removeHoldMs,
      testSearchDelayMs: config.testSearchDelayMs,
      testSuiteTimeoutMs: config.testSuiteTimeoutMs,
      testRetryDelayMs: config.testRetryDelayMs,
      testWatchdogIdleMs: config.testWatchdogIdleMs,
      testGitFileRemote: config.testGitFileRemote,
      testGitSyncIntervalMs: config.testGitSyncIntervalMs,
      testGitSyncGapMs: config.testGitSyncGapMs,
      testPipelineDefault: config.testPipelineDefault,
      testMergeQueue: config.testMergeQueue,
      testNewChatSandbox: config.testNewChatSandbox,
      profile: config.profile,
      testClaudeApi: config.testClaudeApi,
      testAccountCli: config.testAccountCli,
      testDeviceSet: config.testDeviceSet,
      testDeviceHelper: config.testDeviceHelper,
      testComputerHelper: config.testComputerHelper,
      testXcrun: config.testXcrun,
      testSimReapMs: config.testSimReapMs,
      testPsFailFile: config.testPsFailFile,
      testNoAdbFile: config.testNoAdbFile,
      testAdbSourceProperties: config.testAdbSourceProperties,
      testAdbEmuScan: config.testAdbEmuScan,
      testOidcDiscovery: config.testOidcDiscovery,
      testEmailApi: config.testEmailApi,
      testAuthAttemptTtlMs: config.testAuthAttemptTtlMs,
      testFailPasskeyInsertFile: config.testFailPasskeyInsertFile,
      testRemoteBind: config.testRemoteBind,
      testApnsCaptureDir: config.testApnsCaptureDir,
      iosBundleId: config.iosBundleId,
      testBonjourType: config.testBonjourType,
      testLanTap: config.testLanTap,
      testDropAccessTag: config.testDropAccessTag,
      testAccessCheckDelayMs: config.testAccessCheckDelayMs,
      testScopedGrowHoldMs: config.testScopedGrowHoldMs,
      testFailEndPairingsFile: config.testFailEndPairingsFile,
      testFailUnpairAllFile: config.testFailUnpairAllFile,
      testClockOffsetFile: config.testClockOffsetFile,
      testSchedulerClockFile: config.testSchedulerClockFile,
      testSchedulerTickMs: config.testSchedulerTickMs,
      testLooseForceAskMcp: config.testLooseForceAskMcp,
      testDnsSd: config.testDnsSd,
      testTailnetIface: config.testTailnetIface,
      testTailscaleCli: config.testTailscaleCli,
      testRemoteVerifyDelayMs: config.testRemoteVerifyDelayMs,
      testPairingWindowMs: config.testPairingWindowMs,
      testDeviceName: config.testDeviceName,
      secrets,
      shellPort,
      ...(launch.port === undefined ? {} : { port: launch.port }),
    }).pipe(
      // After the notifier subscribed (inside startServer): the shell port hands its early messages
      // to its first listener only, and the main sends a Google client only after ready.
      Effect.tap(() =>
        followSignInSecrets(
          { google: secrets.googleClient, ...(secrets.appleClient === undefined ? {} : { apple: secrets.appleClient }), ...(secrets.emailSender === undefined ? {} : { email: secrets.emailSender }) },
          shellPort.messages,
        ).pipe(Effect.forkIn(followers)),
      ),
      // The Keychain's answer to each MCP secrets save (follow-ups batch 4: a failed save shows).
      Effect.tap(() =>
        secrets.mcpSecrets === undefined ? Effect.void : followMcpSecretsKept(secrets.mcpSecrets, shellPort.messages).pipe(Effect.forkIn(followers)),
      ),
    );
    return {
      result: { type: "ready" as const, port },
      close: Effect.andThen(Scope.close(followers, Exit.void), close),
      secrets,
    };
  }).pipe(Effect.onError(() => Scope.close(followers, Exit.void))),
  ).pipe(
    // A typed start failure reports its own message (the `data-dir-*:` and `schema-newer:`
    // refusals begin with their code); any other failure or defect becomes a `failed` message.
    Effect.catchTag("ServerStartError", (error) => Effect.succeed(failed(error.message))),
    Effect.catchCause((cause) =>
      Effect.succeed(failed(Cause.pretty(cause).split("\n")[0] ?? "boot failed")),
    ),
    // Stdout is reserved for the ready line, so all logs go to stderr.
    Effect.provideService(Logger.LogToStderr, true),
  );

/** Resolves once the message has been handed off and may safely precede an exit. */
export type Report = (message: SERVER_READY) => Promise<void> | void;

/**
 * Boots the server, reports once through `report`, then serves until SIGTERM or
 * SIGINT, which close the listener and exit 0. Any failure reports `failed` and
 * exits 1. `shellPort` is the desktop main's channel (the notifier's), or `noopShellPort`.
 *
 * The shutdown handlers are installed BEFORE the boot starts (phase 8 A-M8): a signal that lands
 * mid-boot waits for the boot to finish, then closes what it built (no half-built server is left
 * running, and nothing is closed twice), for at most `SHUTDOWN_BOOT_WAIT_MS`: a hung boot then
 * exits 1. A server told to stop during its boot never reports `ready`.
 */
export const runEntry = (launch: Launch & LaunchSecrets, report: Report, shellPort: ShellPortShape): void => {
  const exitAfterReport = (message: SERVER_READY): void => {
    Promise.resolve()
      .then(() => report(message))
      .catch(() => undefined)
      .finally(() => process.exit(EXIT_FAILED));
  };
  const fail = (message: string): void => exitAfterReport({ type: "failed", message });
  // Before anything runs: a stray rejection is logged, never the end of the server (C1 §8).
  logUnhandledRejections();
  let stopping = false;
  const booting = Effect.runPromise(boot(process.env, launch, shellPort));
  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      console.error(`[server] graceful shutdown (${signal})`);
      // The agent-pids close path stands down: this shutdown ends with its own exit.
      beginGracefulShutdown();
      const backstop = setTimeout(() => {
        console.error("[server] boot did not settle; exiting");
        process.exit(EXIT_FAILED);
      }, SHUTDOWN_BOOT_WAIT_MS);
      booting
        .finally(() => clearTimeout(backstop))
        .then(({ close }) => Effect.runPromise(close))
        .catch(() => undefined)
        .finally(() => process.exit(EXIT_OK));
    });
  }
  booting
    .then(({ result }) => {
      if (result.type === "failed") return exitAfterReport(encodeReady(result));
      if (stopping) return;
      void report(encodeReady(result));
    })
    .catch((cause: unknown) => fail(cause instanceof Error ? cause.message : String(cause)));
};
