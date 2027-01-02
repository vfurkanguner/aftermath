import { timingSafeEqual } from "node:crypto";
import { type Server, createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { AftermathRpcs, DEVICE_PATH, FILES_PATH, FRAME_PATH, PLAN_TOOL, QUESTION_TOOL, RPC_PATH, TEST_REPORT_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { BONJOUR_SERVICE_TYPE, LAN_BIND_HOST, type RemoteReach, serverPairLinkText } from "@aftermath/contracts";
import { type Account, AgentCredentialFailed, ATTACHMENT_DEFAULTS, type AttachmentPrefs, DEFAULT_CLAUDE_ACCOUNT_ID, REMOTE_TEST_REPORT_COPY_DIR, TerminalUnavailable } from "@aftermath/contracts";
import { capAccessLayer } from "./remote/cap-access.js";
import { NodeHttpServer } from "@effect/platform-node";
import { Context, Duration, Effect, Exit, Layer, Option, PubSub, Scope, Stream } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { AccountService, type AccountServiceConfig, accountServiceLayer } from "./accounts/account-service.js";
import { codexKeysLayer } from "./accounts/codex-keys.js";
import { forgeHandlersLayer } from "./git/forge/accounts.js";
import { accountHandlersLayer } from "./accounts/handlers.js";
import { startCliUpdates } from "./agents/cli-update-boot.js";
import { AgentRegistry, agentRegistryLayer } from "./agents/registry.js";
import { authRoute, isAuthPath } from "./auth/auth-route.js";
import { AuthService, authServiceLayer } from "./auth/auth-service.js";
import type { BootSecrets } from "./boot.js";
import { authHandlersLayer } from "./handlers/auth.js";
import { teamHandlersLayer } from "./handlers/teams.js";
import { boardSharingHandlersLayer } from "./handlers/board-sharing.js";
import { remoteHandlersLayer } from "./handlers/remote.js";
import { machineHandlersLayer, Machines } from "./handlers/machines.js";
import { makeCapabilitiesProbe, PROBE_PIDS_FILE, recordedRunner, systemProbeDeps } from "./machines/capabilities.js";
import { openPidRecord } from "./terminal/pid-record.js";
import { callRunnerOverLink, gitBundle, makeRunnerCheckHost, runnerCheckPolicy, runnerRootFor, runRemoteCheck } from "./machines/runner-checks.js";
import { SshHosts, sshHostHandlersLayer } from "./handlers/ssh-hosts.js";
import { followLocalActivity, makeMachinesService } from "./machines/machines-service.js";
import { makeSshHostsService } from "./ssh/ssh-hosts-service.js";
import type { DirectConfig } from "./machines/direct-config.js";
import { claimCodeText, makeServerClaim } from "./machines/server-claim.js";
import { RemoteService, remoteServiceLayer } from "./remote/remote-service.js";
import { makeTailscale } from "./remote/tailscale.js";
import { PairingClient, pairingClientLayer } from "./remote/pairing-client.js";
import { discoverRoutes, LinkManager, linkManagerLayer } from "./remote/link-manager.js";
import { makeCloudGate } from "./machines/cloud-gate.js";
import { type ControlAnswer, type ControlClient, makeControlClient, spendHooks, startHeartbeat } from "./cloud-host/control-client.js";
import { makeTeamPolicyStore, verifyTeamPolicy, workerPolicyCheck } from "./cloud-host/team-policy.js";
import { makeTeamRoster, rosterOf, syncRoster } from "./cloud-host/team-roster.js";
import { cloudHostId, controlToken } from "./cloud-host/control-token.js";
import { hostActive, makeAsks } from "./cloud-host/activity.js";
import { cloneFolder, cloneRepo } from "./remote/clone-repo.js";
import { remotePresence } from "./remote/remote-stats.js";
import { peerOverLink } from "./thread-move/client.js";
import { threadMoveRoutes } from "./thread-move/routes.js";
import type { RunnerHost } from "./runner-runs/host.js";
import { runnerRunRoutes } from "./runner-runs/routes.js";
import { cardNote, lostRunStore, makeRunnerHostLive, runContextOf } from "./runner-runs/wire.js";
import { makeRunnerRouter } from "./runner-runs/adapter.js";
import { makeRunPlacement } from "./runner-runs/placement.js";
import { runnerRoutes } from "./runner/routes.js";
import type { RunnerDeps } from "./runner/suite-host.js";
import { runSuite as runRunnerSuite } from "./kanban/test-run.js";
import { columnPlacementOf, DEFAULT_COLUMN_PLACEMENT, RUNNER_SLOT_WAIT_MS } from "@aftermath/contracts";
import { makeTestRunnerRouter, STAND_IN_RUNNER_ID, standInRunnerLink, standInRunnerMachine } from "./runner/test-router.js";
import { type MoveRoutes, ThreadMoveService, threadMoveLayer } from "./thread-move/service.js";
import { threadMoveHandlersLayer } from "./handlers/thread-move.js";
import { proxyRoute } from "./remote/proxy-route.js";
import { isRemotePath, makeRemoteGate, makeWindowTokens, WindowTokens } from "./remote/window-scope.js";
import { remoteWindowHandlersLayer } from "./handlers/remote-window.js";
import { RemoteWindowRpcs } from "@aftermath/contracts";
import { modelAllowed, type TeamPolicy } from "@aftermath/contracts";
import { makeRemoteDialer } from "./remote/dialer.js";
import { nodeDirectNet } from "./remote/direct/net.js";
import { hostShareRequest } from "./auth/account-client.js";
import type { Elsewhere } from "./remote/access-guard.js";
import { accessLayers, accessRegistryLayer, checkAccessTable, tagsOf, withAccessFilters } from "./remote/access-wiring.js";
import { RemoteAccessRegistry } from "./remote/registry.js";
import { isHiddenFrom } from "./db/remote-grants.js";
import { appendFileSync, readFileSync } from "node:fs";
import * as Cards from "./db/cards.js";
import { workdirFor } from "./workdir.js";
import * as Events from "./db/events.js";
import * as Projects from "./db/projects.js";
import * as Threads from "./db/threads.js";
import * as Worktrees from "./db/worktrees.js";
import { readHost } from "./db/remote.js";
import { pushHandlersLayer } from "./handlers/push.js";
import { captureTransport, http2Transport } from "./push/apns.js";
import { STEP_TOOLS, stepOf } from "./push/glance.js";
import { Glances, glancesLayer } from "./push/glances.js";
import { type LivePhones, runLivePhones } from "./push/live-phones.js";
import { runPushNotifier } from "./push/push-notifier.js";
import { PushService, pushServiceLayer } from "./push/push-service.js";
import { handleRpcOnce } from "./push/rpc-once.js";
import { ThreadWatchers, threadWatchersLayer } from "./push/watchers.js";
import { localCallerMiddleware } from "./remote/caller.js";
import { approvalGateLayer } from "./chat/approval-gate.js";
import { localTimeZone } from "./kanban/follow-ups.js";
import { ChatService, type ThreadActivity, chatServiceLayer } from "./chat/chat-service.js";
import { ThreadHub, threadHubLayer } from "./chat/hub.js";
import { recoverInterruptedTurns } from "./chat/recover.js";
import { GRACEFUL_SHUTDOWN_MS, LOOPBACK_HOST, RANDOM_PORT, remoteWallClock, ServerStartError } from "./config.js";
import { dbLayer } from "./db/client.js";
import { HEALTH_PATH, healthRoute, makeHealthState } from "./health.js";
import { cliRoute } from "./cli/route.js";
import { CLI_PATH_PREFIX } from "./cli/protocol.js";
import { DeviceService, deviceHandlersLayer, deviceServiceLayer, simulatorHandlersLayer } from "./device/device-service.js";
import { deviceToolsProvider } from "./device/mcp-tools.js";
import { browserToolsProvider } from "./browser/mcp-tools.js";
import { followShellBrowser, makeShellBrowser } from "./browser/shell-browser.js";
import { computerToolsProvider } from "./computer/mcp-tools.js";
import { computerUsePath, makeComputerHelper } from "./computer/helper.js";
import { setComputerUseBundle } from "./sandbox/policy.js";
import { setComputerAuditFile, setComputerEnabled } from "./computer/grants.js";
import { computerHandlersLayer } from "./handlers/computer.js";
import { deviceAuditPath } from "./device/audit.js";
import { simslimOverride } from "./device/simslim.js";
import { deviceStreamRoute } from "./device/stream-endpoint.js";
import { makeAppHandlers } from "./handlers/app.js";
import { boardHandlersLayer } from "./handlers/board.js";
import { chatHandlersLayer } from "./handlers/chat.js";
import { makeDiagnosticsHandlers } from "./handlers/diagnostics.js";
import { dockHandlersLayer } from "./handlers/dock.js";
import { startGitSync } from "./git/sync-boot.js";
import { syncBeforeMerge } from "./git/sync.js";
import { mediaHandlersLayer } from "./handlers/media.js";
import { frameHandlersLayer } from "./handlers/frames.js";
import { frameRoute } from "./frames/frame-route.js";
import { HtmlRenders, htmlRendersLayer } from "./frames/html-renders.js";
import { mcpAppHandlersLayer } from "./handlers/mcp-apps.js";
import { mcpServerHandlersLayer } from "./handlers/mcp-servers.js";
import { makeSkillsHandlers } from "./handlers/skills.js";
import { makeCommandsHandlers } from "./handlers/commands.js";
import { claudeCliFile, homeIsScratch } from "./accounts/account-cli.js";
import { mcpAppsLayer } from "./mcp-apps/service.js";
import { makeMcpSecretStore } from "./mcp-servers/secrets.js";
import { mcpServersLayer, McpServersService } from "./mcp-servers/service.js";
import { agentToolsLayer } from "./kanban/agent-tools.js";
import { goalPlannerLayer } from "./kanban/goal-planner.js";
import { boardSetupAgentLayer } from "./kanban/board-setup-agent-service.js";
import { BoardService, boardServiceLayer } from "./kanban/board-service.js";
import { resolveAccountFor } from "./accounts/resolve.js";
import { scheduledHandlersLayer } from "./handlers/scheduled.js";
import { makeMainE2e } from "./scheduled/main-e2e.js";
import { makeScheduler, Scheduler, SCHEDULER_TICK_MS, type SchedulerShape } from "./scheduled/scheduler.js";
import { OUTSIDE_PORT } from "./outside-agents/endpoint.js";
import { makeOutsideAgents, OutsideAgents } from "./outside-agents/service.js";
import { Automations, makeAutomations } from "./automations/service.js";
import { makeThreadPulls } from "./thread-pulls/service.js";
import { repoHandlersLayer } from "./handlers/repos.js";
import { automationHandlersLayer } from "./handlers/automations.js";
import { botHandlersLayer } from "./handlers/bots.js";
import { Bots, makeBots } from "./bots/service.js";
import type { CoverHost } from "./bots/cover-host.js";
import { coverHost, coverMac, startCoverMac } from "./bots/cover-wire.js";
import type { CoverMac } from "./bots/cover-mac.js";
import type { X25519KeyPair } from "./remote/noise.js";
import { outsideAgentHandlersLayer } from "./handlers/outside-agents.js";
import { startMergeQueue } from "./kanban/merge-queue-boot.js";
import { onTestRunEnded } from "./kanban/run-ended.js";
import { ALL_PROJECTS, KanbanEngine, kanbanEngineLayer, TEST_REPORTS_DIR } from "./kanban/engine.js";
import { machineMemoryBytes, machineTestRunsDefault, startMachineSampler } from "./kanban/machine-load.js";
import { transientMergeWait } from "./kanban/merge-queue.js";
import { TestReportCaps, testReportCapsLayer, testReportRoute } from "./kanban/test-report-route.js";
import { recoverCardRuns, recoverWorktrees } from "./kanban/recover.js";
import { relocateLegacyWorktrees } from "./kanban/relocate-worktrees.js";
import { reviewHandlersLayer } from "./handlers/review.js";
import { makeScmHandlers } from "./handlers/scm.js";
import { makeEditorHandlers } from "./handlers/editor.js";
import { makePortsHandlers } from "./handlers/ports.js";
import { resourceHandlersLayer } from "./handlers/resources.js";
import { reserveLocalPort } from "./ports/local-connect.js";
import { makeTerminalHandlers } from "./handlers/terminal.js";
import { usageHandlersLayer } from "./handlers/usage.js";
import { outsideSessionsHandlersLayer } from "./handlers/outside-sessions.js";
import { outsideSessionsLayer } from "./outside-sessions/service.js";
import { AttachmentStore, attachmentStoreLayer } from "./media/attachment-store.js";
import { filesRoute } from "./media/files-route.js";
import { mediaGrantsLayer } from "./media/grants.js";
import { notifyHandlersLayer } from "./notify/handlers.js";
import { BoardNoticeTracker } from "./notify/board-notices.js";
import { CreatorNoticeTracker } from "./notify/creator-notices.js";
import { buildBackgroundState, NeedsYouTracker, watchBackgroundState } from "./background/background-state.js";
import { updateCheckText } from "./release-update/check-result.js";
import { BOARD_NOTICES_THROTTLE_MS, watchBoardNotices } from "./notify/board-notices-watch.js";
import { BOARD_RULES_THROTTLE_MS, BOARD_RULES_TICK_MS, watchBoardRules } from "./kanban/rules-watch.js";
import { readAllBoardRules } from "./kanban/rules.js";
import { endedRunsSince } from "./db/card-runs.js";
import * as CardActivity from "./db/card-activity.js";
import { Notifier, type NotifyInput, notifierLayer } from "./notify/notifier.js";
import { makeReportNotices, REPORT_COALESCE_MS } from "./notify/report-notices.js";
import { makeReport } from "./db/board-reports.js";
import { stuckOf } from "./kanban/board-report.js";
import { followUngrants, Presence, presenceLayer } from "./notify/presence.js";
import { browserPortOf, type ShellPortShape, shellPortLayer } from "./notify/shell-port.js";
import { perfMonitorLayer } from "./perf.js";
import { bookmarksHandlersLayer } from "./bookmarks/handlers.js";
import { notesHandlersLayer } from "./notes/handlers.js";
import { guestHandlersLayer } from "./remote/guest-handlers.js";
import { guestRoutes, isGuestPath } from "./remote/guest-route.js";
import { Environments, environmentHandlersLayer } from "./environments/handlers.js";
import { makeEnvironmentsService } from "./environments/service.js";
import { AgentCredentials, agentCredentialHandlersLayer, type AgentCredentialsByAccount } from "./agent-credentials/handlers.js";
import { type AgentCredentialsConfig, makeAgentCredentialsService, makeKeyTester } from "./agent-credentials/service.js";
import { searchHandlersLayer } from "./search/handlers.js";
import { sessionSearchHandlersLayer } from "./session-search/handlers.js";
import { SessionSearchService, sessionSearchLayer } from "./session-search/service.js";
import { SearchService, searchServiceLayer } from "./search/search-service.js";
import { validateExtraWritePath } from "./sandbox/policy.js";
import { SettingsService, settingsServiceLayer } from "./settings/settings-service.js";
import { startReleaseUpdate } from "./release-update/release-update-boot.js";
import type { AppLaunch } from "./config.js";
import { keepAwakeLoop } from "./power/keep-awake.js";
import { TerminalService, terminalServiceLayer } from "./terminal/terminal-service.js";
import { terminalToolsProvider } from "./terminal/mcp-tools.js";
import { artifactHandlersLayer } from "./artifacts/handlers.js";
import { makeDesignComments } from "./artifacts/comments.js";
import { artifactToolsProvider } from "./artifacts/mcp-tools.js";
import { makePagePrinter } from "./artifacts/printer.js";
import { makeDesignLive } from "./artifacts/live.js";
import { makeArtifacts } from "./artifacts/service.js";
import { makeArtifactShares } from "./artifacts/shares.js";
import { makeDesignStickies } from "./artifacts/stickies.js";
import { notesToolsProvider } from "./notes/mcp-tools.js";
import { commentToolServer } from "./chat/comment-tools.js";
import { repoToolsProvider } from "./chat/repo-tools.js";
import { panelToolsProvider } from "./panel/mcp-tools.js";
import { setCorepackHome } from "./kanban/package-manager-pin.js";
import { setWorktreesHome, worktreesHomeFor } from "./git/worktree-location.js";
import { generalDirFor, setGeneralDir } from "./general-dir.js";
import { loginPathReady } from "./login-path.js";
import { UsageService, usageServiceLayer } from "./usage/usage-service.js";
import { WorktreeChatService, worktreeChatServiceLayer } from "./worktree-chats/service.js";

const HTTP_UNAUTHORIZED = 401;
/** E2E with the fake tailnet interface: the tailnet poll runs this often, so a test sees a change quickly. */
const TEST_TAILNET_POLL_MS = 500;
/** E2E (scripted agent): the `open` calls the Editor handlers would have made, one JSON array per line. */
export const TEST_OPENS_FILE = "test-opens.log";

export { ServerStartError };

export interface StartServerOptions {
  readonly token: string;
  readonly dataDir: string;
  readonly version: string;
  /** The packaged app's launch facts (`ServerConfig.appLaunch`); undefined: no release updates. */
  readonly appLaunch?: AppLaunch | undefined;
  /** Fixtures dir of the scripted fake agent; the Agent SDK when undefined. */
  readonly scriptedAgentDir: string | undefined;
  /** Serve `GetDiagnostics`; when false it fails `NotFound`. */
  readonly diagnostics: boolean;
  /** E2E only: a fixed `worktree remove` timeout (see `ServerConfig.removeTimeoutMs`). */
  readonly removeTimeoutMs?: number | undefined;
  /** E2E only: holds a removal open before its delete (see `ServerConfig.removeHoldMs`). */
  readonly removeHoldMs?: number | undefined;
  /** E2E only: delays every `Search` reply (see `ServerConfig.testSearchDelayMs`). */
  readonly testSearchDelayMs?: number | undefined;
  /** E2E only: replaces the test run timeout (see `ServerConfig.testSuiteTimeoutMs`). */
  readonly testSuiteTimeoutMs?: number | undefined;
  /** E2E only: every transient retry's wait (see `ServerConfig.testRetryDelayMs`). */
  readonly testRetryDelayMs?: number | undefined;
  /** E2E only: the watchdog's idle limit (see `ServerConfig.testWatchdogIdleMs`). */
  readonly testWatchdogIdleMs?: number | undefined;
  /** E2E only: a suite runner's silence limit (see `ServerConfig.testSuiteIdleMs`). */
  readonly testSuiteIdleMs?: number | undefined;
  /** E2E only: the git sync may fetch a `file://` remote (see `ServerConfig.testGitFileRemote`). */
  readonly testGitFileRemote?: true | undefined;
  /** E2E only: the git sync loop's interval (see `ServerConfig.testGitSyncIntervalMs`). */
  readonly testGitSyncIntervalMs?: number | undefined;
  /** E2E only: the least gap between focus/dispatcher syncs (see `ServerConfig.testGitSyncGapMs`). */
  readonly testGitSyncGapMs?: number | undefined;
  /** E2E only: "Run the pipeline automatically"'s default (see `ServerConfig.testPipelineDefault`). */
  readonly testPipelineDefault?: boolean | undefined;
  /** E2E only: false keeps the merge queue's worker off (see `ServerConfig.testMergeQueue`). */
  readonly testMergeQueue?: boolean | undefined;
  /** E2E only: the new-chat sandbox before the owner chooses (see `ServerConfig.testNewChatSandbox`). */
  readonly testNewChatSandbox?: "on" | undefined;
  /** E2E only: onboarding counts as done until stored (see `ServerConfig.testOnboarding`). */
  readonly testOnboarding?: "off" | undefined;
  /** E2E only: a team policy in force from boot (see `ServerConfig.testTeamPolicy`). */
  readonly testTeamPolicy?: TeamPolicy | undefined;
  /** E2E only: a managed host with Claude sign-in off, for Settings › Agent account (`ServerConfig.testManagedHost`). */
  readonly testManagedHost?: boolean | undefined;
  /** E2E only: the simctl device set the device service lists instead of the default one. */
  readonly testDeviceSet?: string | undefined;
  /** E2E only: a stand-in iOS device helper. */
  readonly testDeviceHelper?: string | undefined;
  /** E2E only: a stand-in for the helper's computer-use mode (a fake app target). */
  readonly testComputerHelper?: string | undefined;
  /** E2E only: a pass-through xcrun wrapper (see `discovery.ts`). */
  readonly testXcrun?: string | undefined;
  /** E2E only: the idle simulator reaper's idle time and interval (see `ServerConfig.testSimReapMs`). */
  readonly testSimReapMs?: number | undefined;
  /** E2E only: the device liveness check's forced `ps` failure file. */
  readonly testPsFailFile?: string | undefined;
  /** E2E only: while this file exists, the device service has no adb. */
  readonly testNoAdbFile?: string | undefined;
  /** E2E only: a stand-in `platform-tools/source.properties` for the adb version gate. */
  readonly testAdbSourceProperties?: string | undefined;
  /** E2E only: Aftermath's adb server scans for emulators (the scope gate's proof). */
  readonly testAdbEmuScan?: boolean | undefined;
  /** Account sign-in: the auth Worker's URL (undefined: none). */
  readonly authUrl?: string | undefined;
  /** E2E only: a shorter sign-in attempt life. */
  readonly testAuthAttemptTtlMs?: number | undefined;
  /** E2E only: while this file exists, storing a passkey fails. */
  readonly testFailPasskeyInsertFile?: string | undefined;
  /** E2E only: the LAN listener binds this (loopback) instead of `LAN_BIND_HOST`. */
  readonly testRemoteBind?: string | undefined;
  /** E2E only (`AFTERMATH_TEST_APNS=capture:<dir>`): APNs requests are written there, never sent. */
  readonly testApnsCaptureDir?: string | undefined;
  /** `AFTERMATH_IOS_BUNDLE_ID`: the APNs topic (forks). */
  readonly iosBundleId?: string | undefined;
  /** E2E only: the advert's service type instead of `BONJOUR_SERVICE_TYPE`. */
  readonly testBonjourType?: string | undefined;
  /** E2E only: the raw LAN bytes are appended to this file. */
  readonly testLanTap?: string | undefined;
  /** E2E only: this tag is removed from the access table before the boot check. */
  readonly testDropAccessTag?: string | undefined;
  /** E2E only: a remote call, registered and past its grant check, waits this long before its handler. */
  readonly testAccessCheckDelayMs?: number | undefined;
  /** E2E only: while this file exists, the host's end of its pairings fails (remote final wave I1). */
  readonly testFailEndPairingsFile?: string | undefined;
  /** E2E only: while this file exists, the client's sign-out unpairing fails (remote final wave I1). */
  readonly testFailUnpairAllFile?: string | undefined;
  /** E2E only: a scoped stream's setup for grown grants holds this long (remote final wave I2's ordering proof). */
  readonly testScopedGrowHoldMs?: number | undefined;
  /** E2E (`AFTERMATH_TEST_CLOCK_OFFSET_FILE`): an offset added to the remote wall clock while the file exists. */
  readonly testClockOffsetFile?: string | undefined;
  /** E2E (`AFTERMATH_TEST_SCHEDULER_CLOCK_FILE`): an offset added to the scheduled tasks' clock while the file exists. */
  readonly testSchedulerClockFile?: string | undefined;
  /** E2E (`AFTERMATH_TEST_SCHEDULER_TICK_MS`): the scheduler's tick. */
  readonly testSchedulerTickMs?: number | undefined;
  /** E2E only (fake-API tier): a non-owner's turn runs without `strictMcpConfig` (remote final wave I4's proof). */
  readonly testLooseForceAskMcp?: boolean | undefined;
  /** E2E only: a stand-in for `/usr/bin/dns-sd`. */
  readonly testDnsSd?: string | undefined;
  /** E2E only (Tailscale spec): the tailnet scan's one address (a literal, or a file holding one). */
  readonly testTailnetIface?: string | undefined;
  /** E2E only (Tailscale spec): the `tailscale` CLI to run. */
  readonly testTailscaleCli?: string | undefined;
  /** The headless VPS (C5): remote access is always `tailscale-only`. */
  readonly remoteFixedReach?: RemoteReach | undefined;
  /** Cloud 2: the headless server's public endpoint (`machines/direct-config.ts`); none on a Mac. */
  readonly direct?: DirectConfig | undefined;
  /** E2E only: each LAN device lookup waits this long. */
  readonly testRemoteVerifyDelayMs?: number | undefined;
  /** E2E only: the pairing window lasts this long. */
  readonly testPairingWindowMs?: number | undefined;
  /** E2E only (AFT-628): a stand-in runner machine on loopback (`Config.testRunner`). */
  readonly testRunner?: { readonly port: number; readonly os: string } | undefined;
  /** E2E (`AFTERMATH_TEST_DEVICE_NAME`): the name this Mac gives itself when it pairs. */
  readonly testDeviceName?: string | undefined;
  /** The data key's sealer and the in-memory Google client (absent: nothing sealed, no Google). */
  readonly secrets?: BootSecrets | undefined;
  /** Fixed port to bind; a random free one when absent. */
  readonly port?: number;
  /** The server config the account service reads (profile and the test switches). */
  readonly profile: AccountServiceConfig["profile"];
  /** E2E only: the fake-API tier's loopback stand-in (undefined when packaged). */
  readonly testClaudeApi: string | undefined;
  /** E2E only: the stand-in account CLI (undefined when packaged). */
  readonly testAccountCli: string | undefined;
  /** E2E only: the agent-account key Test's stand-in for the Anthropic API (`config.ts`). */
  readonly testAnthropicUrl?: string | undefined;
  /** E2E only: a loopback stand-in for every service a bot's key is for. */
  readonly testKeyOrigin?: string | undefined;
  /** The desktop main's channel; `noopShellPort` for the standalone server (nothing notifies). */
  readonly shellPort: ShellPortShape;
}

/** The account migration (`0009_accounts`) in effect/sql's migrations table. */
const ACCOUNT_MIGRATION_ID = 9;
const MS_PER_SECOND = 1000;

/**
 * The account migration's boot time, when it ran in this process: the database open (migrations
 * included) took `elapsedMs`, and `0009`'s row was written no earlier than `startedAt` (its
 * `created_at` has second precision, UTC). Null otherwise, or when the row cannot be read.
 */
const accountMigrationMs = (startedAt: number, elapsedMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly createdAt: string }>`
      SELECT created_at AS createdAt FROM effect_sql_migrations WHERE migration_id = ${ACCOUNT_MIGRATION_ID}`;
    const createdAt = rows[0]?.createdAt;
    if (createdAt === undefined) return null;
    const ranAt = Date.parse(`${createdAt.replace(" ", "T")}Z`);
    if (Number.isNaN(ranAt)) return null;
    return ranAt >= Math.floor(startedAt / MS_PER_SECOND) * MS_PER_SECOND ? elapsedMs : null;
  }).pipe(Effect.catchCause(() => Effect.succeed(null)));

/** The notifier's input: the chat service's approval and turn-end signals (pre-flight A19). */
const notifyInputOf = (activity: ThreadActivity): Option.Option<NotifyInput> => {
  switch (activity.type) {
    case "approval-requested":
      return Option.some({
        type: "approval-requested",
        threadId: activity.threadId,
        toolCallId: activity.toolCallId,
        ...(activity.toolName === QUESTION_TOOL ? { asks: "question" as const } : activity.toolName === PLAN_TOOL ? { asks: "plan" as const } : {}),
        at: activity.at,
      });
    case "approval-resolved":
      return Option.some({ type: "approval-resolved", threadId: activity.threadId, toolCallId: activity.toolCallId });
    case "turn-ended":
      return Option.some({
        type: "turn-ended",
        threadId: activity.threadId,
        turnId: activity.turnId,
        outcome: activity.outcome,
        ...(activity.reason === undefined ? {} : { reason: activity.reason }),
        origin: activity.origin,
        at: activity.at,
        ...(activity.nestedRepo === undefined ? {} : { nestedRepo: activity.nestedRepo }),
      });
    default:
      return Option.none();
  }
};

export interface RunningServer {
  readonly port: number;
  /** Stops the listener and releases every server resource. */
  readonly close: Effect.Effect<void>;
}

const tokensMatch = (given: string | null, expected: string): boolean => {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const bearerOf = (header: string | undefined): string | null => (header !== undefined && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null);

/** The raw request target's path, before any normalisation: `/files/`, `/FILES` or `/x/../files` never equal `FILES_PATH`. */
const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

// Runs for every request including the WebSocket upgrade; a refusal is written
// straight to the socket, so the upgrade never completes. Exactly `FILES_PATH` and
// `TEST_REPORT_PATH` and `DEVICE_PATH`, and paths under `FRAME_PATH/`, pass without the token:
// those routes check their own capability.
export const tokenGuard = (token: string, remoteGate: (request: { url: string; headers: Readonly<Record<string, string | undefined>> }) => boolean) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = rawPathname(request.url);
        if (path === FILES_PATH || path === TEST_REPORT_PATH || path === DEVICE_PATH) return yield* effect;
        // Cloud 1: the health route says only ready/starting, for a container's health check.
        if (path === HEALTH_PATH) return yield* effect;
        // Cloud 4c: a guest link's page, claim and RPC prove themselves (the link's token, then its browser's cookie).
        if (isGuestPath(path)) return yield* effect;
        // An HTML render's files: the cap in the path is the capability (`frames/frame-route.ts`).
        if (path.startsWith(`${FRAME_PATH}/`)) return yield* effect;
        // The client proxy (`/remote/<hostId>/…`): loopback Host, the app's Origin, the full token or that host's window token.
        if (isRemotePath(path)) return remoteGate(request) ? yield* effect : HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED });
        // Sign-in (`/api/auth/*`, `/auth/*`): the attempt and Better Auth's origin/CSRF checks guard them.
        if (isAuthPath(path)) return yield* effect;
        // The `aftermath` CLI (`cli/protocol.ts`) sends the token as a Bearer header, never in its URL.
        const bearer = path.startsWith(CLI_PATH_PREFIX) ? bearerOf(request.headers.authorization) : null;
        const given = bearer ?? new URL(request.url, "http://localhost").searchParams.get(TOKEN_QUERY_PARAM);
        if (!tokensMatch(given, token)) {
          return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED });
        }
        return yield* effect;
      }),
    { global: true },
  );

/** The IPv6 loopback the sign-in mirror listens on. */
const IPV6_LOOPBACK = "::1";

const HTTP_NOT_FOUND = 404;
/** `::1` exists but another process holds the port there. */
const ADDRESS_IN_USE = "EADDRINUSE";

interface Ipv6Mirror {
  readonly server: Server | undefined;
  /** Another process holds `::1:<port>`: a browser trying `::1` first would hand it the sign-in callback. */
  readonly taken: boolean;
}

/**
 * A listener on `::1:<port>` for the sign-in routes only (`isAuthPath`): their requests go to the
 * primary (`127.0.0.1`) server; every other path answers 404 and every upgrade is dropped, so the
 * app's own listener is unchanged. No IPv6 (`EADDRNOTAVAIL` and the like): no mirror, `localhost`
 * reaches `127.0.0.1`. The port held there by another process (`EADDRINUSE`): `taken`, logged, and
 * sign-in refuses to start (`AuthUnavailable{localhost-taken}`) rather than hand it the callback.
 */
const mirrorOnIpv6Loopback = (primary: Server, port: number): Promise<Ipv6Mirror> =>
  new Promise((resolve) => {
    const mirror = createServer();
    mirror.on("request", (req, res) => {
      if (isAuthPath(rawPathname(req.url ?? ""))) {
        primary.emit("request", req, res);
        return;
      }
      res.writeHead(HTTP_NOT_FOUND);
      res.end();
    });
    mirror.on("upgrade", (_req, socket) => socket.destroy());
    mirror.once("error", (error: NodeJS.ErrnoException) => {
      const taken = error.code === ADDRESS_IN_USE;
      console.error(
        taken
          ? "[server] another process holds this port on ::1 (localhost): sign-in is refused until Aftermath restarts on a free port"
          : `[server] ::1 listener unavailable (${error.code ?? "error"}); localhost uses 127.0.0.1`,
      );
      resolve({ server: undefined, taken });
    });
    mirror.listen(port, IPV6_LOOPBACK, () => resolve({ server: mirror, taken: false }));
  });

export const startServer = (
  opts: StartServerOptions,
): Effect.Effect<RunningServer, ServerStartError> =>
  Effect.gen(function* () {
    // The access table must class exactly the served tags (remote access, Task 9).
    yield* checkAccessTable(tagsOf(AftermathRpcs), opts.testDropAccessTag);
    // Cloud 1: `/healthz` answers `starting` until this boot reaches its end.
    const health = makeHealthState();
    // The server lives until `close` runs (process shutdown). Resources close in
    // reverse: listener, chat engine (running turns), then the database.
    const scope = Scope.makeUnsafe();
    let nodeServer: Server | null = null;
    // WebSockets get a 1001 at once; plain requests get `GRACEFUL_SHUTDOWN_MS` to finish. A
    // connection still open after that (a stalled media range) is cut, so the process exits.
    const close = Effect.suspend(() => {
      const cut = setTimeout(() => nodeServer?.closeAllConnections(), GRACEFUL_SHUTDOWN_MS);
      cut.unref();
      return Scope.close(scope, Exit.void).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(cut))));
    });

    // AFT-576: corepack's cache (the projects' pinned package managers) under the data dir.
    setCorepackHome(opts.dataDir);
    // AFT-584: card and chat worktrees live beside the data dir, never inside a project.
    setWorktreesHome(worktreesHomeFor(opts.dataDir));
    setGeneralDir(generalDirFor(opts.dataDir));
    const dbStartedAt = Date.now();
    const db = yield* Layer.buildWithScope(dbLayer(opts.dataDir), scope).pipe(
      Effect.mapError(
        // A refusal raised by the database layer itself (`schema-newer:`) keeps its message.
        (cause) =>
          cause instanceof ServerStartError
            ? cause
            : new ServerStartError({ message: `database: ${cause.message}`, cause }),
      ),
      Effect.tapError(() => close),
    );
    const migrationMs = yield* accountMigrationMs(dbStartedAt, Date.now() - dbStartedAt).pipe(
      Effect.provideContext(db),
    );
    // Sign-in (remote access): after the migrations (its own connection reads the auth tables).
    const auth = yield* Layer.buildWithScope(
      authServiceLayer({
        dataDir: opts.dataDir,
        secrets: opts.secrets,
        authUrl: opts.authUrl,
        attemptTtlMs: opts.testAuthAttemptTtlMs,
        failPasskeyInsertFile: opts.testFailPasskeyInsertFile,
      }),
      scope,
    ).pipe(Effect.onError(() => close));
    // Accounts (in memory, loaded at boot) and settings; an owner extra write path is refused
    // when it touches `~/.claude`, any account's config dir (removed ones too) or the data dir.
    const accounts = accountServiceLayer({
      dataDir: opts.dataDir,
      profile: opts.profile,
      scriptedAgentDir: opts.scriptedAgentDir,
      diagnostics: opts.diagnostics,
      testClaudeApi: opts.testClaudeApi,
      testAccountCli: opts.testAccountCli,
    });
    const settings = Layer.unwrap(
      Effect.gen(function* () {
        const service = yield* AccountService;
        return settingsServiceLayer(
          (path) => validateExtraWritePath(path, homedir(), [...service.configDirs(), opts.dataDir]),
          {
            newChatSandboxDefault: opts.testNewChatSandbox,
            onboardingDefault: opts.testOnboarding === "off" ? { status: "done", step: "welcome", finished: [] } : undefined,
            policy: opts.testTeamPolicy,
          },
        );
      }),
    );
    const chat = chatServiceLayer({ dataDir: opts.dataDir }).pipe(
      Layer.provideMerge(usageServiceLayer),
      Layer.provideMerge(approvalGateLayer),
      Layer.provideMerge(threadHubLayer),
      Layer.provideMerge(settings),
      Layer.provideMerge(accounts),
      // The fake-API tier only with a loopback stand-in; chat refuses default-account turns then.
      Layer.provideMerge(
        agentRegistryLayer(
          opts.scriptedAgentDir,
          opts.testClaudeApi === undefined
            ? {}
            : { testApi: { url: opts.testClaudeApi, ...(opts.testLooseForceAskMcp === true ? { looseForceAskMcp: true } : {}) } },
        ),
      ),
      Layer.provide(Layer.succeedContext(db)),
    );
    let attachmentPrefs = (): AttachmentPrefs => ATTACHMENT_DEFAULTS;
    const media = yield* Layer.buildWithScope(
      mediaGrantsLayer({ testReportsDir: join(opts.dataDir, TEST_REPORTS_DIR) }).pipe(
        // The owner's caps live in Settings, built with the chat layer below: read through a holder
        // set once that exists (before the listener opens, so before any upload).
        Layer.provideMerge(attachmentStoreLayer(opts.dataDir, () => attachmentPrefs())),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(
      Effect.mapError(
        (cause) => new ServerStartError({ message: `attachments: ${cause.message}`, cause }),
      ),
      Effect.tapError(() => close),
    );
    // HTML render (spec 2026-12-07): the frame caps, served by `/frame` on this loopback app only.
    const renders = yield* Layer.buildWithScope(htmlRendersLayer.pipe(Layer.provide(Layer.succeedContext(db))), scope).pipe(
      Effect.tapError(() => close),
    );
    const engine = yield* Layer.buildWithScope(
      chat.pipe(Layer.provide(Layer.succeedContext(media))),
      scope,
    ).pipe(Effect.onError(() => close));
    const settingsService = Context.get(engine, SettingsService);
    attachmentPrefs = () => settingsService.get().attachments;
    // Before the listener opens: no client can see a half-recovered thread or a stale upload.
    yield* recoverInterruptedTurns.pipe(
      Effect.provideContext(engine),
      Effect.provideContext(db),
      Effect.onError(() => close),
    );
    // After the turns: no card run survives a restart. Before the engine exists, so it begins with
    // no live run; once the listener is up, the engine requeues these (C1 §5, `resumeAfterRestart`).
    const restartedRuns = yield* recoverCardRuns.pipe(Effect.provideContext(db), Effect.onError(() => close));
    // Worktree rows a quit left mid-create or mid-removal, against `git worktree list`.
    yield* recoverWorktrees.pipe(Effect.provideContext(db), Effect.onError(() => close));
    // AFT-584: worktrees made inside a project folder move out of it (nothing runs yet).
    yield* relocateLegacyWorktrees([null, ...Context.get(engine, AccountService).configDirs()]).pipe(
      Effect.provideContext(db),
      Effect.onError(() => close),
    );
    yield* Context.get(media, AttachmentStore).collectGarbage.pipe(Effect.onError(() => close));
    // After the database and before the listener: on close every PTY is killed (its finalizer
    // waits for the grace kills) before the database closes.
    const terminals = yield* Layer.buildWithScope(
      terminalServiceLayer(opts.dataDir).pipe(
        Layer.provideMerge(perfMonitorLayer),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // AFT-632: the test slots follow this machine: its default from its memory, and its memory
    // pressure, swap and load before each suite. A scripted-agent (e2e) server keeps the fixed
    // default and no machine check: the host running the suite is not the board under test.
    const machine =
      opts.scriptedAgentDir === undefined
        ? { testRunsDefault: machineTestRunsDefault(machineMemoryBytes()), load: startMachineSampler({ demandDriven: true }) }
        : undefined;
    if (machine !== undefined) yield* Scope.addFinalizer(scope, Effect.sync(machine.load.stop));
    // The kanban engine, forked into the server scope after the chat engine (it reacts to its
    // turns), and the board service on top of it (it reads open terminals before a removal).
    const kanban = yield* Layer.buildWithScope(
      // The agent card tools (`aftermath-board`) register with the chat service over both.
      agentToolsLayer.pipe(
        // Goals 3: the planning run (its tools register with the turns above).
        Layer.provideMerge(goalPlannerLayer),
        // Board setup by an agent: its setup chats get their own tool, never the board's.
        Layer.provideMerge(boardSetupAgentLayer),
        Layer.provideMerge(boardServiceLayer({ removeTimeoutMs: opts.removeTimeoutMs, removeHoldMs: opts.removeHoldMs })),
        Layer.provideMerge(kanbanEngineLayer({
          suiteTimeoutMs: opts.testSuiteTimeoutMs,
          retryDelayMs: opts.testRetryDelayMs,
          watchdogIdleMs: opts.testWatchdogIdleMs,
          suiteIdleMs: opts.testSuiteIdleMs,
          dataDir: opts.dataDir,
          pipelineDefault: opts.testPipelineDefault,
          machine,
        })),
        Layer.provideMerge(testReportCapsLayer(join(opts.dataDir, TEST_REPORTS_DIR), join(opts.dataDir, REMOTE_TEST_REPORT_COPY_DIR))),
        Layer.provide(Layer.succeedContext(terminals)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // Worktree chats (phase 10 T12): phase 6's worktree engine under the board engine's project
    // and git locks, then the chat service's thread insert. Only `CreateThread{ worktree: true }`
    // reaches it.
    const worktreeChats = yield* Layer.buildWithScope(
      worktreeChatServiceLayer.pipe(
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // The notifier hears the chat service's approval and turn-end signals, the main's window
    // state and clicks (the shell port) and panel presence; it reads names from memory only.
    const chatService = Context.get(engine, ChatService);
    // Cloud 4d: the policy in force at boot (the last checked one, kept in the database; or the e2e
    // one) gates the models from the first turn, before any heartbeat answers.
    const bootPolicy = settingsService.currentPolicy();
    if (bootPolicy !== null && bootPolicy.allowedModels !== null) chatService.setModelPolicy((model) => modelAllowed(bootPolicy, model));
    const accountService = Context.get(engine, AccountService);
    const notify = yield* Layer.buildWithScope(
      notifierLayer({
        events: chatService.activity.pipe(
          Stream.map(notifyInputOf),
          Stream.filter(Option.isSome),
          Stream.map((input) => input.value),
        ),
        accountName: (accountId) => {
          const account = Effect.runSyncExit(accountService.get(accountId));
          return Exit.isSuccess(account) ? account.value.name : undefined;
        },
      }).pipe(
        Layer.provideMerge(presenceLayer),
        Layer.provideMerge(shellPortLayer(opts.shellPort)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));
    const presence = Context.get(notify, Presence);

    // AFT-571: a background job cut by its session's end tells the owner once (like needs-you),
    // and jobs the last quit cut are recorded now ("the app quit").
    {
      const notifier = Context.get(notify, Notifier);
      chatService.setJobCutNotice((threadId, text) =>
        Effect.gen(function* () {
          const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
          if (Option.isNone(thread)) return;
          const card = yield* Cards.cardOfChat(threadId).pipe(Effect.provideContext(db));
          yield* notifier.boardNotice({
            kind: "job-cut",
            projectId: thread.value.projectId,
            cardId: Option.isSome(card) ? card.value.cardId : null,
            threadId,
            title: thread.value.title,
            reason: text,
          });
        }),
      );
      yield* chatService.backgroundJobs.recoverAtBoot.pipe(
        Effect.andThen(chatService.boardJobs.open),
        Effect.forkIn(scope),
      );
    }

    // Keeping the Mac awake (Settings › Power): decided here from the setting and whether a turn
    // or a card run is going, held by the desktop main. Runs for the server's life; ending it lets
    // the Mac sleep again.
    {
      const hub = Context.get(engine, ThreadHub);
      const settings = Context.get(engine, SettingsService);
      const board = Context.get(kanban, KanbanEngine);
      yield* keepAwakeLoop({
        mode: () => settings.get().power.keepAwake,
        working: () => hub.stats().statuses > 0 || board.stats().running > 0,
        changes: Stream.merge(hub.watchWorkspace(Effect.void), settings.changes),
        post: opts.shellPort.post,
        publish: settings.setKeepingAwake,
      }).pipe(Effect.forkIn(scope));
    }

    // Spotlight search: woken by the chat service's turn starts and ends, never by a timer; its
    // first drain (the migration's back-fill) starts once the listener is up.
    const search = yield* Layer.buildWithScope(
      searchServiceLayer({ testSearchDelayMs: opts.testSearchDelayMs }).pipe(
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // Agent import ("From terminal") and agent session search share one reader service.
    const outsideSessions = yield* Layer.buildWithScope(
      outsideSessionsLayer().pipe(Layer.provide(Layer.succeedContext(engine)), Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    // Agent session search: outside sessions are indexed only once the owner opts in.
    const sessionSearch = yield* Layer.buildWithScope(
      sessionSearchLayer().pipe(
        Layer.provide(Layer.succeedContext(outsideSessions)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // Devices (plan 2026-11-30-device-panel): after the database (chat titles), before the
    // listener; on close every helper, emulator and simulator it started is ended.
    const devices = yield* Layer.buildWithScope(
      deviceServiceLayer({
        dataDir: opts.dataDir,
        testDeviceSet: opts.testDeviceSet,
        testDeviceHelper: opts.testDeviceHelper,
        testXcrun: opts.testXcrun,
        testSimReapMs: opts.testSimReapMs,
        // Lightweight mode: E2E's simslim (a fake, or `none`; never in the packaged profile).
        testSimslim: simslimOverride(opts.profile, process.env),
        testPsFailFile: opts.testPsFailFile,
        testNoAdbFile: opts.testNoAdbFile,
        testAdbSourceProperties: opts.testAdbSourceProperties,
        testAdbEmuScan: opts.testAdbEmuScan,
        // E2E only: the device-call audit, never in the packaged profile (see device/audit.ts).
        testDeviceAudit: deviceAuditPath(opts.profile, process.env),
      }).pipe(
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));
    // Claude's device tools (Task 4): `aftermath-device` on each turn while "Let Claude use the
    // device" is on; each call acts on the calling chat's own device only.
    const appSettings = Context.get(engine, SettingsService);
    // Hotfix 2026-12-09 (review round 2): a chat with a live turn owns its device; the idle
    // simulator reaper never ends that session, however long the turn goes without a device tool.
    Context.get(devices, DeviceService).setChatLive((chatKey) => chatService.turnActivity(chatKey) !== null);
    // Review round 3: a card's test run that ended shuts down the simulators booted for its chat.
    const offRunEnded = onTestRunEnded((threadId) => void Context.get(devices, DeviceService).releaseChat(threadId));
    yield* Scope.addFinalizer(scope, Effect.sync(offRunEnded));
    chatService.addTurnTools(
      deviceToolsProvider({
        devices: Context.get(devices, DeviceService),
        enabled: () => appSettings.get().device.claudeUsesDevice,
        // Task 5b fix round 2: builds are copied here before an install (a sandboxed turn cannot write it).
        stagingDir: join(opts.dataDir, "device-installs"),
      }),
    );
    // The browser pane (spec 2026-12-07): `aftermath-browser` on an owner chat's turn while "Let
    // Claude use the browser" is on; each call reaches the calling chat's own browser in the main.
    const browserPort = browserPortOf(opts.shellPort);
    const shellBrowser = makeShellBrowser(browserPort);
    if (browserPort.connected) yield* followShellBrowser(shellBrowser, browserPort.messages).pipe(Effect.forkIn(scope));
    chatService.addTurnTools(browserToolsProvider({
        browser: shellBrowser,
        prefs: () => appSettings.get().browser,
        folderOf: (projectId, threadId) => Effect.runPromise(workdirFor(projectId, threadId).pipe(Effect.map((w) => w.path), Effect.provide(db), Effect.catchCause(() => Effect.succeed(undefined)))),
      }));
    // Computer use (card 2026-12-11): `aftermath-computer` on an owner chat's turn while "Let Claude
    // use other apps" is on; each action reaches only an app the owner granted to that chat, and is
    // audited under the data dir.
    setComputerAuditFile(join(opts.dataDir, "computer-use", "audit.log"));
    // Review: the switch turned off ends every chat's grants (turning it on again never revives them).
    yield* Stream.runForEach(appSettings.changes, (s) => Effect.sync(() => setComputerEnabled(s.computer.claudeUsesApps))).pipe(
      Effect.forkIn(scope),
    );
    // Review round 4: no sandboxed command may read or run the real computer-use app (it holds the
    // permissions; only this server starts it). E2E's fake helper is not that app.
    const computerUseExe = opts.testComputerHelper === undefined ? computerUsePath() : null;
    setComputerUseBundle(computerUseExe === null ? null : dirname(dirname(dirname(computerUseExe))));
    const computerHelper = makeComputerHelper(() => computerUsePath(opts.testComputerHelper));
    chatService.addTurnTools(computerToolsProvider({ helper: computerHelper, enabled: () => appSettings.get().computer.claudeUsesApps }));

    // MCP servers (Settings, per project): the managed servers, their Keychain-held secrets, and
    // the enabled ones on every owner chat's turn in their project.
    const mcpServers = yield* Layer.buildWithScope(
      mcpServersLayer({ secrets: opts.secrets?.mcpSecrets ?? makeMcpSecretStore(undefined, null) }).pipe(
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));
    const managedMcp = Context.get(mcpServers, McpServersService);
    chatService.setProjectMcp({ servers: managedMcp.turnServers, noteStatus: managedMcp.noteStatus });

    // Project environments (cloud spec UX 2): setup script, runtimes, vars and data-key-sealed
    // secrets per project. AFT-610: the vars reach every turn in the project, the secrets only the
    // harness's own runs (the Test stage's suite, main's runs, the merge checks), never an agent's
    // env; vars stored before that which look like secrets are moved to the secrets first.
    const environments = makeEnvironmentsService({ sql: Context.get(db, SqlClient.SqlClient), sealer: opts.secrets?.sealer });
    yield* environments.migrateSecretVars;
    chatService.setProjectEnv(environments.turnEnv);
    Context.get(kanban, KanbanEngine).setProjectRunEnv(environments.runEnv);

    // Settings › Agent account: the host's API key (data-key-sealed, never leaves the host) or the
    // owner's own Claude subscription signed in to the official CLI here (its own login, in a
    // terminal). On a managed host the subscription waits for the control plane's switch.
    const terminalService = Context.get(terminals, TerminalService);
    // Card AFT-548: `aftermath-terminal` on an owner chat's turn: a shell in the chat's Terminal tab
    // for what the owner must type (a command only typed at its prompt, never run by the agent).
    chatService.addTurnTools(terminalToolsProvider({ open: terminalService.open, write: (id, data) => terminalService.write(id, data) }));
    // Artifacts: what any agent makes for the owner to look at, kept in the data folder by version.
    const printer = makePagePrinter(browserPort.post);
    if (browserPort.connected) yield* Stream.runForEach(browserPort.messages, (m) => Effect.sync(() => printer.onMessage(m))).pipe(Effect.forkIn(scope));
    const designLive = makeDesignLive();
    const artifacts = makeArtifacts({
      changed: designLive.changed,
      dataDir: opts.dataDir,
      sql: Context.get(db, SqlClient.SqlClient),
      renders: Context.get(renders, HtmlRenders),
      printer: browserPort.connected ? printer.run : undefined,
      drawer: browserPort.connected ? printer.draw : undefined,
    });
    yield* artifacts.sweep;
    const designStickies = makeDesignStickies({ sql: Context.get(db, SqlClient.SqlClient), artifacts });
    const shareToken = controlToken();
    const shareAsHost = shareToken === undefined || opts.authUrl === undefined ? undefined : hostShareRequest(opts.authUrl, shareToken);
    // Shared by link through the signed-in account (a cloud host's: its owner's); links whose artifact went with its project are ended.
    const artifactShares = makeArtifactShares({ sql: Context.get(db, SqlClient.SqlClient), artifacts, stickies: designStickies, request: (...args) => Context.get(auth, AuthService).shareRequest(...args).pipe(Effect.flatMap((r) => (r === undefined && shareAsHost !== undefined ? Effect.promise(() => shareAsHost(...args)) : Effect.succeed(r)))) });
    yield* artifactShares.sweep.pipe(Effect.forkIn(scope));
    // A design's comments: sent to the agent that follows it, whose turn's last words are the reply.
    const designComments = yield* makeDesignComments({ sql: Context.get(db, SqlClient.SqlClient), artifacts, chat: chatService });
    yield* designComments.follow.pipe(Effect.forkIn(scope));
    chatService.addTurnTools(artifactToolsProvider(artifacts, designComments, artifactShares, designLive));
    // The side panel itself (open, close, what a tab shows) and its notes, for any agent.
    const sqlClient = Context.get(db, SqlClient.SqlClient);
    chatService.addTurnTools(notesToolsProvider(sqlClient));
    chatService.addTurnTools(panelToolsProvider({ sql: sqlClient, artifacts }));
    // The owner's comments on changed lines, answered under those lines (a card's agent too).
    chatService.addTurnTools(() => [commentToolServer()]);
    chatService.addTurnTools(
      repoToolsProvider({
        add: (threadId, repoId) =>
          Context.get(worktreeChats, WorktreeChatService)
            .addRepo(threadId, repoId)
            .pipe(
              Effect.andThen(Worktrees.reposOfThread(threadId).pipe(Effect.provideContext(db))),
              Effect.flatMap((rows) => Effect.fromNullishOr(rows.find((w) => w.projectId === repoId))),
            ),
      }),
    );
    // The control plane's last answer (a managed host's heartbeat, set below); none elsewhere.
    let controlAnswer: () => ControlAnswer | undefined = () => undefined;
    // Host `agentCredentialEnv` applies only to the seeded default Claude account (`configDir === null`),
    // so Settings → Agent account must bind to `DEFAULT_CLAUDE_ACCOUNT_ID`, not the global default picker.
    const defaultClaude = accountService.get(DEFAULT_CLAUDE_ACCOUNT_ID).pipe(
      Effect.catchTag("AccountNotFound", () => accountService.defaultFor("claude")),
    );
    const credentialsConfig: AgentCredentialsConfig = {
      sql: Context.get(db, SqlClient.SqlClient),
      sealer: opts.secrets?.sealer,
      // E2E (`testManagedHost`): managed, with no control answer, so the switch reads off.
      managed: controlToken() !== undefined || opts.testManagedHost === true,
      subscriptionSwitch: () => controlAnswer()?.subscriptionSignIn === true,
      subscriptionStatus: () => Effect.map(defaultClaude, (a) => a.status),
      checkSubscription: () =>
        defaultClaude.pipe(
          Effect.flatMap((a) => accountService.checkLogin(a.id)),
          Effect.map((a) => a.status),
          Effect.orElseSucceed(() => "unknown" as const),
        ),
      openSignInTerminal: (action, size) =>
        Effect.gen(function* () {
          yield* Effect.promise(loginPathReady);
          const def = yield* defaultClaude;
          const { account, command } = yield* accountService
            .terminalCommand(def.id, action)
            .pipe(Effect.mapError(() => new TerminalUnavailable({ reason: "spawn-failed" })));
          yield* Context.get(engine, UsageService).clearAccountLimits(def.id).pipe(Effect.ignore);
          // A test run without the stand-in CLI: nothing is spawned.
          if (command === null) return yield* new TerminalUnavailable({ reason: "spawn-failed" });
          return yield* terminalService.openAccountTerminal(account, command, size);
        }),
      // E2E: the one loopback stand-in answers the Bedrock (STS) and Vertex (token) checks too.
      tester: makeKeyTester(
        opts.testAnthropicUrl === undefined
          ? { anthropicUrl: "https://api.anthropic.com" }
          : {
              anthropicUrl: opts.testAnthropicUrl,
              stsUrl: (region) => `${opts.testAnthropicUrl}/aws-sts/${region}/`,
              googleTokenUrl: `${opts.testAnthropicUrl}/google-token`,
            },
      ),
      dataDir: opts.dataDir,
      onKeyInUse: (inUse) => accountService.markApiKey(DEFAULT_CLAUDE_ACCOUNT_ID, inUse),
    };
    const agentCredentials = makeAgentCredentialsService(credentialsConfig);
    /** An added Claude account's own key, apart from the host's. */
    const accountCredentials = (id: string) => {
      const statusOf = (account: Effect.Effect<Account, unknown>) =>
        account.pipe(
          Effect.map((a) => a.status),
          Effect.orElseSucceed(() => "unknown" as const),
        );
      return makeAgentCredentialsService({
        ...credentialsConfig,
        accountId: id,
        subscriptionStatus: () => statusOf(accountService.get(id)),
        checkSubscription: () => statusOf(accountService.checkLogin(id)),
        onKeyInUse: (inUse) => accountService.markApiKey(id, inUse),
      });
    };
    const credentialsByAccount: AgentCredentialsByAccount = {
      host: agentCredentials,
      of: (id) =>
        id === undefined || id === DEFAULT_CLAUDE_ACCOUNT_ID
          ? Effect.succeed(agentCredentials)
          : accountService.contextFor(id).pipe(
              Effect.mapError(() => new AgentCredentialFailed({ reason: "no-account" })),
              Effect.flatMap((a) => (a.kind === "claude" ? Effect.succeed(accountCredentials(id)) : Effect.fail(new AgentCredentialFailed({ reason: "no-account" })))),
            ),
    };
    chatService.setAgentCredentialEnv((id) => (id === undefined ? agentCredentials : accountCredentials(id)).turnEnv, agentCredentials.turnHold);
    // Which accounts run on a stored key, before anything reads their status.
    for (const account of yield* accountService.list()) {
      if (account.kind !== "claude") continue;
      const service = account.id === DEFAULT_CLAUDE_ACCOUNT_ID ? agentCredentials : accountCredentials(account.id);
      if (yield* service.keyInUse) yield* accountService.markApiKey(account.id, true);
    }

    // MCP Apps (spec 2026-12-07): a view's host side (its server's own client, through the gate).
    const mcpApps = yield* Layer.buildWithScope(
      mcpAppsLayer({ managed: (projectId, server) => Effect.runPromise(managedMcp.connection(projectId, server)) }).pipe(
        Layer.provide(Layer.succeedContext(renders)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // The access table (remote access, Task 9): one registry for both apps. The RPC protocol is
    // made here so the LAN app serves the same RPC server, behind its own signature guard.
    const access = yield* Layer.buildWithScope(accessRegistryLayer.pipe(Layer.provide(Layer.succeedContext(db))), scope).pipe(
      Effect.onError(() => close),
    );
    let elsewhere: Elsewhere | undefined;
    const accessParts = accessLayers(access, { checkDelayMs: opts.testAccessCheckDelayMs, elsewhere: () => elsewhere });
    // Task 12: the capability routes and the device panel ask the caller's grants here.
    const capAccess = yield* Layer.buildWithScope(
      capAccessLayer({ checkDelayMs: opts.testAccessCheckDelayMs }).pipe(Layer.provide(Layer.succeedContext(access)), Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    const rpcProtocol = yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(Effect.provide(RpcSerialization.layerJson));
    // Cloud 4c: the guest links' RPC server (HTTP, JSON), its routes self-authenticating (`guest-route.ts`).
    const guestProtocol = yield* RpcServer.makeProtocolWithHttpEffect().pipe(Effect.provide(RpcSerialization.layerJson));
    const guestRoute = guestRoutes(guestProtocol.httpEffect).pipe(Layer.provide(Layer.succeedContext(db)));

    // iPhone push (spec §6): the APNs client (or the E2E capture), the phones' registrations, and
    // which device watches which thread (a watched thread's finished turn is not pushed to it).
    // A managed cloud host has no account of its own: it pushes with its control token (set below).
    let hostPush: ControlClient["push"] | undefined;
    const push = yield* Layer.buildWithScope(
      Layer.mergeAll(
        pushServiceLayer({
          sealer: opts.secrets?.sealer,
          // Signed in: pushes go through the account's auth Worker (AFT-552); the owner's key stays for headless servers.
          relay: {
            ready: Effect.suspend(() => (hostPush === undefined ? Context.get(auth, AuthService).pushRelayReady : Effect.succeed(true))),
            send: (push) => {
              const byHost = hostPush;
              return byHost === undefined ? Context.get(auth, AuthService).pushSend(push) : Effect.promise(() => byHost(push));
            },
          },
          transport:
            opts.testApnsCaptureDir === undefined
              ? http2Transport()
              : captureTransport(opts.testApnsCaptureDir, () => {
                  try {
                    return readFileSync(join(opts.testApnsCaptureDir!, "gone"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
                  } catch {
                    return [];
                  }
                }),
          bundleId: opts.iosBundleId,
        }),
        threadWatchersLayer,
        glancesLayer,
      ).pipe(Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    const registry = Context.get(access, RemoteAccessRegistry);
    const withDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideContext(effect, db);
    // Cloud 4b: an ungrant narrows the person's held presence at once (not at their next report).
    yield* withDb(followUngrants(presence, registry.allChanges, (accountId) => registry.grants(accountId, false))).pipe(Effect.forkIn(scope));
    const projectOfThread = (threadId: string) =>
      withDb(Threads.get(threadId)).pipe(Effect.map((t) => (Option.isSome(t) ? t.value.projectId : undefined)));

    // Thread move: its LAN routes are mounted now, its service is made once the links exist.
    let moveRoutes: MoveRoutes | undefined;
    let threadsStay = (_hostId: string): Effect.Effect<void> => Effect.void;
    let receivingThread: Effect.Effect<boolean> = Effect.succeed(false);
    /** AFT-630: this machine as a runner for card runs of the Macs that own the cards. */
    let runnerHost: RunnerHost | undefined;
    // AFT-628: this machine as another board's Test runner (its own slots, its own tree).
    let runnerDeps: RunnerDeps | undefined;
    // Cloud 2: an own server nobody signed in to is claimed by its pair link's one-time code.
    const directClaim = opts.direct?.machineKind === "server" ? makeServerClaim(Context.get(db, SqlClient.SqlClient)) : undefined;
    // AFT-551: the direct path's sockets and public STUN (an E2E run stays on its fake routes).
    const directNet = opts.testRemoteBind === undefined ? nodeDirectNet() : undefined;
    // A managed cloud host: reports to the control plane now (set once its heartbeat runs).
    let beatNow: (() => void) | undefined;
    // The host identity once the direct endpoint is up: the `aftermath pair` CLI builds its link from it.
    let directHost: { readonly hostId: string; readonly noisePub: string; readonly noise: X25519KeyPair } | undefined;
    /** On a cloud host: the bots of Macs that are off, and the projects they work in brought up to date. */
    let hostCover: CoverHost | undefined;
    let hostControl: ControlClient | undefined;
    let syncProject: (projectId: string) => Effect.Effect<unknown> = () => Effect.void;
    // Cloud 4: on a team's cloud host, the team's members as the control plane last said.
    const teamRoster = makeTeamRoster();
    // Cloud 4d: the team policy in force here (checked against the Worker's keys before it is taken).
    const policyStore = makeTeamPolicyStore();
    policyStore.set(settingsService.currentPolicy());
    // Remote access (host side): off by default; on needs the owner signed in, and a sign-out ends it.
    /** Set once the phone notifier runs; a phone's button needs it to know what is asked. */
    let livePhones: LivePhones | undefined;
    const remote = yield* Layer.buildWithScope(
      remoteServiceLayer({
        sealer: opts.secrets?.sealer,
        bindHost: opts.testRemoteBind ?? LAN_BIND_HOST,
        bonjourType: opts.testBonjourType ?? BONJOUR_SERVICE_TYPE,
        now: remoteWallClock(opts.testClockOffsetFile),
        dataDir: opts.dataDir,
        lanTap: opts.testLanTap,
        rpc: rpcProtocol.httpEffect,
        // The capability routes on the LAN, for signed devices (Task 7).
        capRoutes: Layer.mergeAll(
          filesRoute.pipe(Layer.provide(Layer.succeedContext(media)), Layer.provide(Layer.succeedContext(capAccess))),
          testReportRoute.pipe(Layer.provide(Layer.succeedContext(kanban)), Layer.provide(Layer.succeedContext(capAccess))),
          deviceStreamRoute.pipe(Layer.provide(Layer.succeedContext(devices)), Layer.provide(Layer.succeedContext(capAccess))),
          // Thread move (spec 2026-12-07): the other machine's half of a move, owner devices only.
          threadMoveRoutes(() => moveRoutes),
          // AFT-630: card runs sent here by the Mac that owns the card, owner devices only.
          runnerRunRoutes(() => runnerHost),
          // AFT-628: a card's suite sent here by another of the owner's machines.
          runnerRoutes(() => runnerDeps),
          // Cloud 4c: a guest's browser on the network (no device key: the link and cookie are its proof).
          guestRoute,
        ),
        testDnsSd: opts.testDnsSd,
        testVerifyDelayMs: opts.testRemoteVerifyDelayMs,
        testPairingWindowMs: opts.testPairingWindowMs,
        announceGranted: (accountId, projectIds) => Context.get(access, RemoteAccessRegistry).announceGranted(accountId, projectIds),
        // Task 10: a revoke ends registered streams too; the owner hears of each new connection.
        registry: Context.get(access, RemoteAccessRegistry),
        notifyConnected: (deviceName, accountName) => Context.get(notify, Notifier).remoteConnected(deviceName, accountName),
        notifyAdmitted: (deviceName, accountName) => Context.get(notify, Notifier).remoteConnected(deviceName, accountName, true),
        testFailEndPairingsFile: opts.testFailEndPairingsFile,
        // Tailscale spec: the installed client's view; an E2E run (test bind) never uses the real one.
        tailscale: makeTailscale({ e2e: opts.testRemoteBind !== undefined, testIface: opts.testTailnetIface, testCli: opts.testTailscaleCli }),
        fixedReach: opts.remoteFixedReach,
        // Cloud 2: the public endpoint, an own server's claim, and its pair link printed at start.
        direct: opts.direct,
        // AFT-546: this Mac's relay room, while signed in (an own server keeps its direct endpoint).
        relayTickets: opts.direct === undefined ? (hostId, role) => Context.get(auth, AuthService).relayTicket?.(hostId, role) ?? Promise.resolve(undefined) : undefined,
        // AFT-551: a relayed device's direct path through the NATs (not in E2E runs: no public STUN there).
        directNet,
        serverClaim: directClaim,
        teamMember: (accountId) => teamRoster.member(accountId),
        rosterActive: () => teamRoster.current() !== undefined,
        hostId: controlToken() === undefined ? undefined : cloudHostId(process.env),
        minAppVersion: () => policyStore.current()?.minAppVersion ?? null,
        announceDirect: (host) => {
          directHost = host;
          // The control plane tells the owner's devices this key: at once, not with the next heartbeat.
          beatNow?.();
          if (opts.direct === undefined || directClaim === undefined) return;
          const direct = opts.direct;
          Effect.runFork(
            directClaim.currentCode.pipe(
              Effect.map((code) => {
                if (code === undefined) return console.error("[server] direct endpoint up; this server is claimed");
                const link = serverPairLinkText({ hostId: host.hostId, noisePub: host.noisePub, address: direct.publicAddress, port: direct.publicPort, code });
                console.error(`[server] direct endpoint up. On a signed-in Mac: Machines → Add a machine → Own server, paste:\n${link}\n[server] claim code ${claimCodeText(code)} (good for 30 minutes; restart for a new one)`);
              }),
            ),
          );
        },
        tailnetPollMs: opts.testTailnetIface === undefined ? undefined : TEST_TAILNET_POLL_MS,
        // iPhone M4: a phone counts as watching a thread only while its socket keeps talking.
        heard: Context.get(push, ThreadWatchers).heard,
        // iPhone M4: a notification's and a Live Activity's buttons (`rpc-once.ts`: the allow-list).
        rpcOnce: (caller, body) =>
          handleRpcOnce(
            {
              projectOfThread,
              hiddenFrom: (accountId, threadId) => withDb(isHiddenFrom(accountId, threadId)),
              granted: registry.isGranted,
              pendingTool: chatService.pendingApprovalTool,
              pendingInput: (threadId, requestId) => livePhones?.row(threadId)?.asks.find((a) => a.requestId === requestId)?.input,
              respond: chatService.respondToApproval,
              interrupt: Context.get(kanban, KanbanEngine).interruptWithStopIntent,
              failedAt: (threadId, turnId) => {
                const row = livePhones?.row(threadId);
                return row?.turnId === turnId && row.ended?.failed === true;
              },
              send: (threadId, text, actor, isOwner) => chatService.sendMessage(threadId, text, [], actor, isOwner),
              setLive: Context.get(push, PushService).setLive,
            },
            caller,
            body,
          ),
      }).pipe(Layer.provide(Layer.succeedContext(auth)), Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    // The phone notifier: approvals, finished turns, stuck cards, to every phone that may see them.
    let phoneReport: ((n: { readonly title: string; readonly body: string; readonly projectIds: ReadonlyArray<string> }) => Effect.Effect<void>) | null = null;
    {
      const pushService = Context.get(push, PushService);
      const watchers = Context.get(push, ThreadWatchers);
      const remoteService = Context.get(remote, RemoteService);
      const board = Context.get(kanban, KanbanEngine);
      const host = withDb(readHost).pipe(
        Effect.flatMap((row) => (row === undefined ? Effect.succeed(undefined) : Effect.map(remoteService.hostName, (hostName) => ({ hostId: row.hostId, hostName })))),
      );
      const threadInfo = (threadId: string) =>
        withDb(
          Effect.gen(function* () {
            const thread = yield* Threads.get(threadId);
            if (Option.isNone(thread)) return undefined;
            const card = Option.getOrUndefined(yield* Cards.byThread(threadId));
            const project = Option.getOrUndefined(yield* Projects.get(thread.value.projectId));
            return { projectId: thread.value.projectId, projectName: project?.name, title: card?.title ?? thread.value.title, cardId: card?.id, isPrivate: thread.value.private === true, startedBy: thread.value.startedBy?.accountId };
          }),
        );
      const ownerPhones = () => settingsService.get().notify.iphone !== false;
      const live = yield* runLivePhones({
        host,
        targets: pushService.liveTargets,
        send: pushService.deliverLive,
        threadInfo,
        granted: registry.isGranted,
        isWatching: watchers.isWatching,
        step: (threadId, turnId) => Effect.map(withDb(Events.callsOfTurn(threadId, turnId, STEP_TOOLS)), stepOf),
        filesChanged: (threadId, turnId) => withDb(Events.filesChangedInTurn(threadId, turnId)),
        ownerPhones,
      }).pipe(Scope.provide(scope));
      livePhones = live;
      Context.get(push, Glances).read = (reader) => live.glanceFor(reader, true);
      const phone = yield* runPushNotifier(
        {
          host,
          targets: pushService.targets,
          deliver: (target, message) => Effect.flatMap(live.glanceFor(target), (glance) => pushService.deliver(target, glance === null ? message : { ...message, glance })),
          granted: registry.isGranted,
          isWatching: watchers.isWatching,
          ownerPhones,
          threadInfo,
          flaggedCards: () =>
            withDb(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql<{ cardId: string; projectId: string; projectName: string | null; title: string; threadId: string | null; attention: string }>`
                  SELECT c.id AS cardId, c.project_id AS projectId, p.name AS projectName, c.title, c.thread_id AS threadId, c.attention
                  FROM cards c LEFT JOIN projects p ON p.id = c.project_id WHERE c.attention IS NOT NULL`;
              }).pipe(
                Effect.map((rows) => rows.map((r) => ({ ...r, projectName: r.projectName ?? undefined }))),
                Effect.orDie,
              ),
            ),
          lastReply: (threadId, turnId) => withDb(Events.lastReplyOfTurn(threadId, turnId)),
        },
        {
          // What runs now is brought up to date first: each push carries it.
          activity: Stream.tap(chatService.activity, live.hear),
          boardChanges: Stream.unwrap(Effect.map(board.subscribe, Stream.fromSubscription)),
        },
      ).pipe(Scope.provide(scope), Effect.onError(() => close));
      phoneReport = phone.boardReport;
    }
    // Pairing, the client's side (this Mac pairs with a host): discovery and the `/pair` dialer.
    const pairingClient = yield* Layer.buildWithScope(
      pairingClientLayer({
        sealer: opts.secrets?.sealer,
        bonjourType: opts.testBonjourType ?? BONJOUR_SERVICE_TYPE,
        testBind: opts.testRemoteBind,
        appVersion: opts.version,
        testDeviceName: opts.testDeviceName,
      }).pipe(Layer.provide(Layer.succeedContext(auth)), Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    // Cloud 3: the control plane's view of the account's cloud hosts. Every dial asks it first, so
    // nothing in the background reaches (or wakes) a sleeping cloud host.
    const cloudGate = makeCloudGate({ read: () => Effect.runPromise(Context.get(auth, AuthService).cloudHosts) });
    // The client link (Task 7): one link per paired host, and the proxy the remote windows use.
    const links = yield* Layer.buildWithScope(
      linkManagerLayer({
        mayDial: cloudGate.mayDial,
        waking: cloudGate.waking,
        sealer: opts.secrets?.sealer,
        // AFT-546: away from the LAN and the tailnet, the host's relay room (with this account's tickets).
        // AFT-551: a direct path through the NATs first, when the room offers signalling.
        dialer: makeRemoteDialer({ relayTickets: (hostId, role) => Context.get(auth, AuthService).relayTicket?.(hostId, role) ?? Promise.resolve(undefined), directNet }),
        relayFallback: () => Context.get(auth, AuthService).accountConnected?.() === true,
        appVersion: opts.version,
        discover: discoverRoutes(Context.get(pairingClient, PairingClient).discovered),
        now: remoteWallClock(opts.testClockOffsetFile),
        // Task 10: this Mac's sign-out ends its pairings (a signed `/unpair` to each host, then its pins go).
        signOuts: Context.get(auth, AuthService).onSignOut,
        // Remote final wave I1: a sign-out's unpairing that failed is retried at each sign-in (and at boot).
        signIns: Context.get(auth, AuthService).state.pipe(
          Stream.filter((s) => s.signedIn),
          Stream.map(() => undefined),
        ),
        testFailUnpairAllFile: opts.testFailUnpairAllFile,
        // Fix round 1 (I1): an open host's threads notify on this Mac too.
        onHostActivity: (activity) => Effect.runFork(Context.get(notify, Notifier).remoteThread(activity)),
      }).pipe(Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));

    // Thread move (spec 2026-12-07-thread-move-design): this machine as the other side sees it.
    let moveMe = { name: hostname().replace(/\.local$/, ""), hostId: null as string | null };
    yield* Stream.runForEach(Context.get(remote, RemoteService).watch, (s) =>
      Effect.sync(() => {
        moveMe = { name: s.hostName, hostId: s.hostId ?? moveMe.hostId };
      }),
    ).pipe(Effect.forkIn(scope));
    // AFT-627: what this machine can run (its test slots are the board's, across every project).
    // AFT-656: its commands are recorded, and what a SIGKILLed server left running is ended here.
    const probePids = yield* Effect.promise(() =>
      openPidRecord(opts.dataDir, (line) => console.error(`[server] ${line}`), PROBE_PIDS_FILE),
    );
    if (probePids.swept > 0) console.error(`[server] probe sweep killed ${probePids.swept} recorded leftover(s)`);
    const capabilities = makeCapabilitiesProbe(
      systemProbeDeps(() => {
        const slots = Context.get(kanban, KanbanEngine).slotState();
        return { total: slots.limit, free: Math.max(0, slots.limit - slots.holders.length) };
      }, recordedRunner(probePids.store)),
    );
    // AFT-629: this machine as a runner of another Mac's merge checks (its own sandbox, its own tools).
    const runnerChecks = makeRunnerCheckHost({
      // Beside the data dir, never in it: every check sandbox denies reading the data dir.
      root: runnerRootFor(opts.dataDir),
      policy: async (tree, cwd) =>
        runnerCheckPolicy({
          tree,
          cwd,
          prefs: Context.get(engine, SettingsService).get().sandbox,
          home: homedir(),
          accountConfigDirs: Context.get(engine, AccountService).configDirs(),
          dataDir: opts.dataDir,
        }),
    });
    // Machines (Cloud 2): every machine this Mac can use, its honest state and the staged check.
    const machines = makeMachinesService({
      capabilities,
      sql: Context.get(db, SqlClient.SqlClient),
      links: Context.get(links, LinkManager),
      sealer: opts.secrets?.sealer,
      dataDir: opts.dataDir,
      appVersion: opts.version,
      self: Effect.sync(() => ({ hostId: moveMe.hostId, name: moveMe.name })),
      workspace: () => chatService.watchWorkspace(),
      localNetwork: Context.get(pairingClient, PairingClient).localNetwork,
      // As `ForgetHost`: the live link, the pairing, and the copies of its reports.
      forget: (hostId) =>
        Context.get(links, LinkManager)
          .forget(hostId)
          .pipe(Effect.andThen(Context.get(pairingClient, PairingClient).forget(hostId)), Effect.andThen(Effect.sync(() => Context.get(kanban, TestReportCaps).dropHostCopies(hostId)))),
      auth: Context.get(auth, AuthService),
      cloud: {
        gate: cloudGate,
        wake: (hostId) => Context.get(auth, AuthService).wakeCloudHost(hostId),
        create: (name, size) => Context.get(auth, AuthService).createCloudHost(name, size),
        sleep: (hostId) =>
          Context.get(auth, AuthService)
            .sleepCloudHost(hostId)
            .pipe(Effect.tap((r) => (r?.ok === true ? threadsStay(hostId) : Effect.void))),
        remove: (hostId) => Context.get(auth, AuthService).removeCloudHost(hostId),
        usage: Context.get(auth, AuthService).cloudUsage,
        billing: (teamId) => Context.get(auth, AuthService).cloudBilling(teamId),
        billingRequest: (...args) => Context.get(auth, AuthService).cloudBillingRequest(...args),
        // Cloud 4d: the team's policy as the Worker signed it, checked against its keys here.
        teamPolicy: (teamId) =>
          Context.get(auth, AuthService)
            .teamPolicyToken(teamId)
            .pipe(
              Effect.flatMap((token) =>
                typeof token !== "string" || opts.authUrl === undefined
                  ? Effect.succeed(null)
                  : Effect.promise(() => workerPolicyCheck(opts.authUrl!, teamId).then((check) => verifyTeamPolicy(token, check)).catch(() => null)),
              ),
            ),
        setLimit: (period, usd) => Context.get(auth, AuthService).setCloudLimit(period, usd),
      },
    });
    const asks = makeAsks();
    yield* followLocalActivity(machines, (view) => asks.see(view, Date.now())).pipe(Effect.ignore, Effect.forkIn(scope));
    // SSH hosts (AFT-525): this Mac's SSH setup as machines; saved hosts' tunnels come back now.
    const sshHosts = makeSshHostsService({ dataDir: opts.dataDir, version: opts.version, addServer: machines.addServer, isPaired: machines.isPaired });
    sshHosts.resume();
    yield* Scope.addFinalizer(scope, Effect.sync(sshHosts.stop));
    // Cloud 3: on a managed cloud host, report health to the control plane about once a minute:
    // whether anything runs here (so it sleeps when idle) and the next schedule (so it wakes for it).
    const hostControlToken = controlToken();
    if (hostControlToken !== undefined && opts.authUrl !== undefined) {
      const sqlClient = Context.get(db, SqlClient.SqlClient);
      const nextScheduled = sqlClient<{ next: number | null }>`SELECT MIN(next_run_at) AS next FROM scheduled_tasks WHERE enabled = 1`.pipe(
        Effect.map((rows) => rows[0]?.next ?? null),
        Effect.orElseSucceed(() => null),
      );
      const applyPolicy = (policy: TeamPolicy | null) => {
        if (!policyStore.set(policy)) return;
        const current = policyStore.current();
        chatService.setModelPolicy(current === null || current.allowedModels === null ? null : (model) => modelAllowed(current, model));
        Effect.runFork(settingsService.setPolicy(current));
      };
      const applyTeamPolicy = (answer: ControlAnswer) => {
        if (answer.policy === undefined || answer.teamId === undefined) return;
        if (answer.policy === null) return applyPolicy(null);
        const token = answer.policy;
        const teamId = answer.teamId;
        void workerPolicyCheck(opts.authUrl!, teamId)
          .then((check) => verifyTeamPolicy(token, check))
          .then((policy) => {
            if (policy === null) console.error("[cloud] the team policy's signature did not check out: refused");
            else applyPolicy(policy);
          })
          .catch(() => console.error("[cloud] the team policy could not be checked"));
      };
      const control = makeControlClient({
        authUrl: opts.authUrl,
        token: hostControlToken,
        activity: async () => {
          const next = await Effect.runPromise(nextScheduled);
          const receiving = await Effect.runPromise(receivingThread);
          return { active: receiving || hostCover?.busy() === true || asks.waitedFor(Date.now()) || hostActive(machines.localActivity(), remotePresence(), Date.now()), nextWakeAt: next === null ? null : Math.ceil(next / 1000) };
        },
        noisePub: () => directHost?.noisePub,
        log: (line) => console.error(line),
        // Cloud 4: the team's roster: who is admitted here, to which projects, with what permissions.
        // Only a roster with permissions (a control plane that has them) is acted on.
        onAnswer: (answer) => {
          // Cloud 4d: the team's policy, acted on only once its signature checks out (a refused one
          // leaves the last checked policy in force).
          applyTeamPolicy(answer);
          if (hostCover !== undefined) Effect.runFork(hostCover.see(answer.covers));
          // An old control plane sends no roster: leave the access table alone. A member holding no
          // permission at all is no member here (it is revoked like one who left).
          const members = rosterOf(answer);
          if (members === undefined) return;
          const remoteService = Context.get(remote, RemoteService);
          // The roster admission reads first, then the access table: from this moment an admission
          // registers exactly what the new roster says (it re-reads the roster inside its own
          // transaction and sets the account's kind from it), so a sync running meanwhile and an
          // admission never disagree, and a demoted member's new device is never an owner.
          teamRoster.set(members);
          Effect.runFork(
            withDb(
              syncRoster(members, {
                registry,
                revoke: (accountId) => remoteService.revokeAccount(accountId),
                endSessions: (accountId) => remoteService.endAccountSessions(accountId),
              }),
            ).pipe(Effect.ignore),
          );
        },
      });
      // Spend limits: every turn's cost goes to the control plane (for the member who started it,
      // else the host's owner), and a reached limit holds back new turns it covers, with its notice.
      chatService.setCloudSpend(spendHooks(control));
      controlAnswer = control.last;
      hostPush = control.push;
      hostControl = control;
      const stopHeartbeat = startHeartbeat(control);
      // A report already under way may have left without the key: this one follows it.
      beatNow = () => void control.beat().then(() => control.beat());
      yield* Scope.addFinalizer(scope, Effect.sync(stopHeartbeat));
    }
    const threadMove = yield* Layer.buildWithScope(
      threadMoveLayer({
        dataDir: opts.dataDir,
        attachmentsDir: Context.get(media, AttachmentStore).dir,
        chat: chatService,
        accounts: accountService,
        managed: controlToken() !== undefined,
        projectsFolder: () => cloneFolder(homedir()),
        clone: (repo, timeoutMs) => cloneRepo(repo, { timeoutMs }).then((made) => made.path),
        ownCloud: (hostId) =>
          machines.snapshot.pipe(
            Effect.map((all) => all.some((m) => m.id === hostId && m.kind === "cloud" && m.cloud != null && m.cloud.teamId == null)),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        wake: (hostId) => machines.wake(hostId).pipe(Effect.as(true), Effect.orElseSucceed(() => false)),
        resting: (hostId) => machines.resting(hostId).pipe(Effect.catchCause(() => Effect.succeed(false))),
        wakeFailed: (hostId) => machines.wakeFailed(hostId).pipe(Effect.catchCause(() => Effect.succeed(false))),
        hostName: (hostId) => machines.nameNow(hostId).pipe(Effect.orElseSucceed(() => null)),
        me: () => moveMe,
        peer: (hostId) => Context.get(links, LinkManager).link(hostId).pipe(Effect.flatMap(peerOverLink)),
        cardBusy: (cardId) => Context.get(kanban, KanbanEngine).liveRunOf(cardId) !== undefined,
        boardChanged: (projectId) => Context.get(kanban, KanbanEngine).changed(projectId),
        artifacts,
        turnEnded: designComments.ended,
      }).pipe(Layer.provide(Layer.succeedContext(db))),
      scope,
    ).pipe(Effect.onError(() => close));
    moveRoutes = Context.get(threadMove, ThreadMoveService).routes;
    elsewhere = Context.get(threadMove, ThreadMoveService).elsewhere;
    receivingThread = Context.get(threadMove, ThreadMoveService).receiving;
    threadsStay = Context.get(threadMove, ThreadMoveService).stayOn;
    runnerHost = makeRunnerHostLive({ dataDir: opts.dataDir, chat: chatService, accounts: accountService, sql: Context.get(db, SqlClient.SqlClient) });
    // AFT-630: this Mac's card runs placed on a runner machine (the project's column placement).
    const runnerRouter = makeRunnerRouter({
      dataDir: opts.dataDir,
      lost: lostRunStore(Context.get(db, SqlClient.SqlClient)),
      note: cardNote(Context.get(db, SqlClient.SqlClient)),
      peer: (hostId) =>
        Context.get(links, LinkManager)
          .link(hostId)
          .pipe(
            Effect.flatMap(peerOverLink),
            Effect.orElseSucceed(() => null),
          ),
    });
    chatService.routeTurns(runnerRouter.route);
    Context.get(kanban, KanbanEngine).setRunPlacement(
      makeRunPlacement({
        placement: machines.placement,
        machines: machines.snapshot,
        router: runnerRouter,
        context: runContextOf(Context.get(db, SqlClient.SqlClient)),
      }),
    );
    {
      const board = Context.get(kanban, KanbanEngine);
      // AFT-628: the project's Test placement sends its suites to runner machines.
      const linkManager = Context.get(links, LinkManager);
      board.setTestRunner(
        makeTestRunnerRouter({
          placement: (projectId, columnDefId) =>
            machines.placement(projectId).pipe(
              Effect.map((p) => columnPlacementOf(p, "test", columnDefId)),
              Effect.orElseSucceed(() => DEFAULT_COLUMN_PLACEMENT),
            ),
          machines:
            opts.testRunner === undefined
              ? machines.snapshot
              : Effect.map(machines.snapshot, (list) => [...list, standInRunnerMachine(opts.testRunner!)]),
          link: (machineId) =>
            opts.testRunner !== undefined && machineId === STAND_IN_RUNNER_ID
              ? Effect.succeed(standInRunnerLink(opts.testRunner.port))
              : linkManager.link(machineId).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
        }),
      );
      runnerDeps = {
        // Outside the data dir (the sandbox denies it whole), as card worktrees are.
        root: `${opts.dataDir}-runner`,
        sandbox: { home: homedir(), dataDir: opts.dataDir, accountConfigDirs: () => accountService.configDirs() },
        get name() {
          return moveMe.name;
        },
        runSuite: runRunnerSuite,
        takeSlot: (runId, signal) => board.holdRunnerSlot({ runId, maxMs: RUNNER_SLOT_WAIT_MS, signal }),
      };
    }

    // Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md): the schedule lives in the DB; this
    // claims due slots on a tick, on boot and on wake, and runs them on the board's slots. Started
    // with the board below (after its restart resume), never before the listener is up.
    // Metrics 2: the daily reports of one tick are one notification (the Mac and the owner's iPhone).
    const reportNotices = yield* makeReportNotices({
      projectName: (projectId) =>
        Projects.get(projectId).pipe(
          Effect.provideContext(db),
          Effect.map((p) => Option.getOrUndefined(p)?.name),
          Effect.orElseSucceed(() => undefined),
        ),
      send: (notice) =>
        Effect.andThen(
          Context.get(notify, Notifier).boardReport(notice),
          phoneReport === null ? Effect.void : phoneReport(notice),
        ),
      windowMs: REPORT_COALESCE_MS,
      log: (line) => Effect.sync(() => console.error(`[server] ${line}`)),
    });
    // Automations that wait for something: Slack and webhooks through the account's server, GitHub with the owner's `gh`.
    const automations = yield* makeAutomations({
      db,
      now: remoteWallClock(opts.testSchedulerClockFile),
      everyMs: opts.testSchedulerTickMs,
      onHost: controlToken() !== undefined,
      // A cloud host has no account of its own: it asks for the calls of the bots it has just now.
      request: (method, path, body) =>
        Context.get(auth, AuthService)
          .hookRequest(method, path, body)
          .pipe(Effect.flatMap((r) => (r === undefined && hostControl !== undefined && method === "POST" ? Effect.promise(() => hostControl!.request("POST", `/hooks${path}`, body)) : Effect.succeed(r)))),
      run: Effect.suspend(() => scheduler.tick),
      changed: (projectId) => Effect.suspend(() => scheduler.changed(projectId)),
      log: (line) => Effect.logInfo(line),
    });
    const threadPulls = makeThreadPulls({
      db,
      now: remoteWallClock(opts.testSchedulerClockFile),
      everyMs: opts.testSchedulerTickMs,
      chat: chatService,
      withGit: Context.get(kanban, KanbanEngine).withGit,
      testAllowFileProtocol: opts.testGitFileRemote === true,
      log: (line) => Effect.logInfo(line),
    });
    const scheduler: SchedulerShape = yield* (() => {
      const board = Context.get(kanban, KanbanEngine);
      const boardService = Context.get(kanban, BoardService);
      return makeScheduler({
        db,
        now: remoteWallClock(opts.testSchedulerClockFile),
        tickMs: opts.testSchedulerTickMs ?? SCHEDULER_TICK_MS,
        chat: {
          modelsOf: (agent) => chatService.getAgents().find((a) => a.id === agent)?.models.map((m) => m.id),
          // Sandboxed like a card chat (`ownerChat` false), unattended until the owner writes in it.
          createThread: (p) => chatService.createThreadInternal({ ...p, ownerChat: false }),
          // Never the owner's message: the chat stays unattended.
          send: (threadId, text) => chatService.sendScheduled(threadId, text),
          turnEnds: chatService.activity.pipe(Stream.filter((a) => a.type === "turn-ended")),
        },
        board: {
          createCard: (p) => boardService.create(p),
          batchFollowUps: (p) => board.batchFollowUps(p),
          reportMainRed: (p) => board.reportMainRed(p),
          reportMainQuarantine: (p) => board.reportMainQuarantine(p),
        },
        // 2026-12-10: the nightly on main (`main-e2e`): main's head in a clean worktree, on the board's slots.
        mainE2e: makeMainE2e({ db, runMainSuite: (p) => board.runMainSuite(p) }),
        // Metrics 2: the daily report: the board's numbers and what is stuck now (no agent turn).
        report: {
          make: ({ projectId, runId, nowMs }) =>
            boardService.noticeSnapshot(projectId).pipe(
              Effect.map(stuckOf),
              Effect.flatMap((stuck) => makeReport({ projectId, runId, nowMs, stuck }).pipe(Effect.provideContext(db))),
            ),
          deliver: reportNotices.add,
        },
        engine: {
          acquireSlot: board.acquireExternalSlot,
          releaseSlot: board.releaseExternalSlot,
          dispatchHeld: board.dispatchHeld,
          testRunsQueued: board.testRunsQueued,
          accountBlockOf: board.accountBlockOf,
          classifyFailure: board.classifyRunFailure,
          changes: Stream.unwrap(Effect.map(board.subscribe, Stream.fromSubscription)),
        },
        resolveAccount: (agent, accountId) => resolveAccountFor(accountService, agent, accountId),
        log: (line) => Effect.logInfo(line),
        events: automations,
        // AFT-586: a chat's `/loop`: the owner's prompt sent again in that same chat.
        loop: {
          send: (threadId, text) => chatService.sendMessage(threadId, text, []),
          busy: (threadId) => chatService.turnActivity(threadId) !== null,
          chatLine: chatService.postNotice,
          notify: (threadId, text) =>
            Effect.gen(function* () {
              const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
              if (Option.isNone(thread)) return;
              yield* Context.get(notify, Notifier).boardNotice({
                kind: "loop",
                projectId: thread.value.projectId,
                cardId: null,
                threadId,
                title: thread.value.title,
                reason: text,
              });
            }).pipe(Effect.catchCause(() => Effect.void)),
        },
      });
    })();
    // Outside agents (Claude Code in a terminal, Cursor, the `aftermath` command): their own listener, off until the owner turns it on.
    const outsideAgents = yield* makeOutsideAgents({
      db,
      dataDir: opts.dataDir,
      version: opts.version,
      // An e2e app takes any port: several run at once.
      port: process.env.AFTERMATH_TEST_SCRIPTED_AGENT ? RANDOM_PORT : OUTSIDE_PORT,
      settings: settingsService.changes,
      chat: chatService,
      board: Context.get(kanban, BoardService),
      accounts: accountService,
    }).pipe(Scope.provide(scope));
    // AFT-586: a loop's run gets the loop tools (`board_loop_next`, `board_loop_stop`) and is told about them.
    chatService.addTurnTools(({ threadId }) => scheduler.loopTools(threadId));
    chatService.addTurnPrompt(({ threadId }) =>
      Effect.sync(() => {
        const text = scheduler.loopPrompt(threadId);
        return text === null ? {} : { systemPromptAppend: text };
      }),
    );
    // Bots: their turns run in their own threads, started by the scheduler.
    const engineOf = Context.get(kanban, KanbanEngine);
    const bots = yield* makeBots({
      db,
      now: remoteWallClock(opts.testSchedulerClockFile),
      chat: chatService,
      openWork: (p) => Context.get(worktreeChats, WorktreeChatService).create(p),
      scheduler,
      sources: automations.sources,
      answerSlack: automations.answerSlack,
      resolveAccount: (agent, accountId) => resolveAccountFor(accountService, agent, accountId),
      blocked: (accountId) => engineOf.accountBlockOf(accountId) !== null,
      limited: (accountId, a) => engineOf.classifyRunFailure(accountId, a.message ?? null, a.reason ?? null).pipe(Effect.map((c) => c === "rate-limit")),
      log: (line) => Effect.logInfo(line),
      sealer: opts.secrets?.sealer,
      keyOrigin: opts.testKeyOrigin,
    });
    chatService.setBotRules(bots.rules);
    chatService.addTurnPrompt(bots.turnPrompt);
    chatService.addTurnTools(bots.turnTools);
    // Bots that go on in the cloud while their Mac is off: this machine is one side of it or the other.
    const coverParts = { db, now: remoteWallClock(opts.testSchedulerClockFile), sealer: opts.secrets?.sealer, chat: chatService, accounts: accountService, bots, scheduler, log: (line: string) => Effect.logInfo(line) };
    const ownHostId = controlToken() === undefined ? undefined : cloudHostId(process.env);
    let macCover: CoverMac | undefined;
    if (ownHostId !== undefined) {
      const host = yield* coverHost({ ...coverParts, hostId: ownHostId, noise: () => directHost?.noise, control: () => hostControl, sources: automations.sources, refresh: (projectId) => syncProject(projectId) });
      bots.setCover({ held: () => Effect.succeed(false), done: host.done, late: host.late });
      yield* host.rest.pipe(Scope.provide(scope));
      hostCover = host;
      beatNow?.();
    } else {
      const mac = yield* coverMac({ ...coverParts, auth: Context.get(auth, AuthService), wake: machines.wake, move: Context.get(threadMove, ThreadMoveService), everyMs: opts.testSchedulerTickMs });
      bots.setCover({ held: mac.held, done: () => Effect.void, late: () => Effect.void });
      macCover = mac;
    }
    yield* bots.listen.pipe(Scope.provide(scope));
    // AFT-586: `/loop` fill-in for agents without their own `/loop` (Codex, Antigravity, Muse).
    // Claude chats keep Claude Code's own `/loop` (`AGENT_BUILTINS.claude` includes `loop`).
    chatService.registerFillIn("loop", (req) =>
      scheduler.createLoop(req.threadId, req.text, localTimeZone()).pipe(
        Effect.asVoid,
        Effect.catchTag("ScheduleInvalid", (err) => chatService.postNotice(req.threadId, err.message)),
      ),
    );
    const handlers = Layer.mergeAll(
      makeAppHandlers({
        version: opts.version,
        dataDir: opts.dataDir,
        startedAt: new Date().toISOString(),
      }).pipe(Layer.provide(Layer.succeedContext(terminals))),
      pushHandlersLayer.pipe(Layer.provide(Layer.succeedContext(push))),
      chatHandlersLayer.pipe(
        Layer.provide(Layer.succeedContext(push)),
        Layer.provide(Layer.succeedContext(worktreeChats)),
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(access)),
      ),
      mediaHandlersLayer.pipe(Layer.provide(Layer.succeedContext(media))),
      frameHandlersLayer.pipe(Layer.provide(Layer.succeedContext(renders))),
      computerHandlersLayer(computerHelper),
      mcpAppHandlersLayer.pipe(Layer.provide(Layer.succeedContext(mcpApps))),
      mcpServerHandlersLayer.pipe(Layer.provide(Layer.succeedContext(mcpServers))),
      // AFT-587: a chat's "/" menu.
      makeCommandsHandlers().pipe(Layer.provide(Layer.succeedContext(engine))),
      // Skills and Plugins (UI v2): what the CLI loads from ~/.claude and the projects' .claude/skills.
      makeSkillsHandlers({
        claudeCli: () =>
          claudeCliFile({
            profile: opts.profile,
            scriptedAgentDir: opts.scriptedAgentDir,
            diagnostics: opts.diagnostics,
            testClaudeApi: opts.testClaudeApi,
            testAccountCli: opts.testAccountCli,
          }),
      }).pipe(Layer.provide(Layer.succeedContext(db))),
      dockHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db)), Layer.provide(Layer.succeedContext(kanban))),
      makeTerminalHandlers({
        projectOf: (threadId) => chatService.threadNow(threadId).pipe(Effect.map((t) => t.projectId)),
        there: Context.get(threadMove, ThreadMoveService).terminalThere,
      }).pipe(Layer.provide(Layer.succeedContext(terminals))),
      // The status bar's Resources: process sampling and attribution (2026-12-15).
      resourceHandlersLayer.pipe(
        Layer.provide(Layer.succeedContext(terminals)),
        Layer.provide(Layer.succeedContext(db)),
        Layer.provide(Layer.succeedContext(kanban)),
      ),
      reviewHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db))),
      // Git panel: the owner's Source Control (spec 2026-12-06-git-panel-design).
      makeScmHandlers({ testAllowFileProtocol: opts.testGitFileRemote === true }).pipe(
        Layer.provide(Layer.succeedContext(db)),
        Layer.provide(Layer.succeedContext(kanban)),
        // Part 2 §S6: the ✨ draft runs on the default account through the agent registry.
        Layer.provide(Layer.succeedContext(engine)),
      ),
      // The side panel's Editor (2026-12-10). A scripted-agent (e2e) server never starts Finder:
      // each `open` it would run is logged to `test-opens.log` in the data dir, for the test.
      makeEditorHandlers({
        watchThere: Context.get(threadMove, ThreadMoveService).watchThere,
        ...(process.env.AFTERMATH_TEST_SCRIPTED_AGENT ? { onOpen: (args) => appendFileSync(join(opts.dataDir, TEST_OPENS_FILE), `${JSON.stringify(args)}\n`) } : {}),
      }).pipe(
        Layer.provide(Layer.succeedContext(db)),
        Layer.provide(Layer.succeedContext(kanban)),
      ),
      // The status bar's Ports (2026-12-15): this Mac's listening ports. An e2e server logs Reveal's `open` like the editor's.
      makePortsHandlers(
        process.env.AFTERMATH_TEST_SCRIPTED_AGENT
          ? { onOpen: (args) => appendFileSync(join(opts.dataDir, TEST_OPENS_FILE), `${JSON.stringify(args)}\n`) }
          : {},
      ).pipe(Layer.provide(Layer.succeedContext(db))),
      usageHandlersLayer.pipe(Layer.provide(Layer.succeedContext(engine))),
      // Agent import: the SDK's session readers, one worker per call (spec 2026-12-06-agent-import).
      outsideSessionsHandlersLayer.pipe(Layer.provide(Layer.succeedContext(outsideSessions))),
      sessionSearchHandlersLayer.pipe(Layer.provide(Layer.succeedContext(sessionSearch))),
      // The chat service too (P8a): a board's archive, icon or key change re-sends the workspace,
      // and the dry run's checks take the harness sandbox from it.
      boardHandlersLayer.pipe(Layer.provide(Layer.succeedContext(kanban)), Layer.provide(Layer.succeedContext(engine))),
      repoHandlersLayer(threadPulls).pipe(
        Layer.provide(Layer.succeedContext(worktreeChats)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      botHandlersLayer.pipe(Layer.provide(Layer.succeed(Bots, bots)), Layer.provide(Layer.succeedContext(access)), Layer.provide(Layer.succeedContext(auth))),
      automationHandlersLayer.pipe(Layer.provide(Layer.succeed(Automations, automations))),
      outsideAgentHandlersLayer.pipe(Layer.provide(Layer.succeed(OutsideAgents, outsideAgents))),
      scheduledHandlersLayer.pipe(Layer.provide(Layer.succeed(Scheduler, scheduler))),
      threadMoveHandlersLayer.pipe(Layer.provide(Layer.succeedContext(threadMove))),
      searchHandlersLayer.pipe(Layer.provide(Layer.succeedContext(search))),
      bookmarksHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db))),
      notesHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db))),
      artifactHandlersLayer(artifacts, designComments, artifactShares, designLive, designStickies, Context.get(db, SqlClient.SqlClient)),
      guestHandlersLayer.pipe(
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(remote)),
        Layer.provide(Layer.succeedContext(auth)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      environmentHandlersLayer.pipe(Layer.provide(Layer.succeed(Environments, environments))),
      agentCredentialHandlersLayer.pipe(Layer.provide(Layer.succeed(AgentCredentials, credentialsByAccount))),
      deviceHandlersLayer.pipe(Layer.provide(Layer.succeedContext(devices)), Layer.provide(Layer.succeedContext(capAccess)), Layer.provide(Layer.succeedContext(db))),
      simulatorHandlersLayer.pipe(Layer.provide(Layer.succeedContext(devices))),
      authHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth))),
      teamHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth)), Layer.provide(Layer.succeedContext(links))),
      boardSharingHandlersLayer.pipe(Layer.provide(Layer.succeedContext(auth)), Layer.provide(Layer.succeedContext(db))),
      machineHandlersLayer(opts.dataDir, () => Effect.runPromise(agentCredentials.summary), capabilities, runnerChecks).pipe(Layer.provide(Layer.succeed(Machines, machines))),
      sshHostHandlersLayer.pipe(
        Layer.provide(Layer.succeed(SshHosts, sshHosts)),
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(pairingClient)),
        Layer.provide(Layer.succeedContext(links)),
      ),
      remoteHandlersLayer.pipe(
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(remote)),
        Layer.provide(Layer.succeedContext(pairingClient)),
        Layer.provide(Layer.succeedContext(links)),
      ),
      accessParts.handlers,
      forgeHandlersLayer(opts.secrets?.sealer).pipe(Layer.provide(Layer.succeedContext(db))),
      accountHandlersLayer.pipe(
        Layer.provide(codexKeysLayer(opts.secrets?.sealer)),
        Layer.provide(Layer.succeedContext(terminals)),
        Layer.provide(Layer.succeedContext(engine)),
      ),
      notifyHandlersLayer.pipe(
        Layer.provide(Layer.succeedContext(notify)),
        Layer.provide(Layer.succeedContext(engine)),
      ),
      makeDiagnosticsHandlers(opts.diagnostics, migrationMs).pipe(
        Layer.provide(Layer.succeedContext(worktreeChats)),
        Layer.provide(Layer.succeedContext(search)),
        Layer.provide(Layer.succeedContext(notify)),
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(media)),
        Layer.provide(Layer.succeedContext(db)),
      ),
    );
    const servedHandlers = withAccessFilters(AftermathRpcs, handlers, access, { testGrowHoldMs: opts.testScopedGrowHoldMs }).pipe(
      Layer.provide(Layer.succeedContext(db)),
    );
    const guardLayer = accessParts.guard.pipe(
      Layer.provide(Layer.succeedContext(devices)),
      Layer.provide(Layer.succeedContext(terminals)),
      Layer.provide(Layer.succeedContext(media)),
      Layer.provide(Layer.succeedContext(db)),
    );
    const rpc = RpcServer.layer(AftermathRpcs, {
      // A renderer that reloads or crashes mid-upload frees its upload slots at once, and its
      // presence report goes (a dead renderer never keeps a thread "visible").
      onDisconnect: (clientId) =>
        Context.get(media, AttachmentStore)
          .dropClient(clientId)
          .pipe(Effect.andThen(presence.drop(clientId))),
    }).pipe(
      // Non-owners see filtered answers; the guard classes every call by its caller.
      Layer.provide(servedHandlers),
      Layer.provide(guardLayer),
      Layer.provide(Layer.succeed(RpcServer.Protocol, rpcProtocol.protocol)),
    );
    // Cloud 4c: the same group, handlers and guard over HTTP for guest links; the guard admits a
    // guest to the read + propose pair only.
    const guestRpc = RpcServer.layer(AftermathRpcs).pipe(
      Layer.provide(servedHandlers),
      Layer.provide(guardLayer),
      Layer.provide(Layer.succeed(RpcServer.Protocol, guestProtocol.protocol)),
    );
    const rpcRoute = HttpRouter.use((router) => router.add("GET", RPC_PATH, rpcProtocol.httpEffect));
    const files = filesRoute.pipe(Layer.provide(Layer.succeedContext(media)), Layer.provide(Layer.succeedContext(capAccess)));
    const reports = testReportRoute.pipe(Layer.provide(Layer.succeedContext(kanban)), Layer.provide(Layer.succeedContext(capAccess)));
    const deviceStream = deviceStreamRoute.pipe(Layer.provide(Layer.succeedContext(devices)), Layer.provide(Layer.succeedContext(capAccess)));
    const frames = frameRoute.pipe(Layer.provide(Layer.succeedContext(renders)));
    const signIn = authRoute.pipe(Layer.provide(Layer.succeedContext(auth)));
    // A host's window holds a token scoped to that host (fix round 1, I4); its own RPCs are a small server of their own.
    const windowTokens = makeWindowTokens();
    const windowProtocol = yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(Effect.provide(RpcSerialization.layerJson));
    const windowRpc = RpcServer.layer(RemoteWindowRpcs).pipe(
      Layer.provide(
        remoteWindowHandlersLayer.pipe(
          Layer.provide(Layer.succeedContext(threadMove)),
          Layer.provide(Layer.succeedContext(links)),
          Layer.provide(Layer.succeedContext(pairingClient)),
          Layer.provide(Layer.succeedContext(kanban)),
          Layer.provide(Layer.succeedContext(renders)),
          Layer.provide(Layer.succeedContext(db)),
        ),
      ),
      Layer.provide(Layer.succeed(RpcServer.Protocol, windowProtocol.protocol)),
    );
    const proxy = proxyRoute(windowProtocol.httpEffect).pipe(
      Layer.provide(Layer.succeedContext(links)),
      Layer.provide(Layer.succeed(WindowTokens, windowTokens)),
    );
    const remoteGate = makeRemoteGate({ fullToken: opts.token, tokens: windowTokens, rendererUrl: process.env.AFTERMATH_RENDERER_URL || undefined });
    // Own servers: the `aftermath` CLI's status and pair offer (token guarded, loopback only).
    const cli = cliRoute({
      version: opts.version,
      port: () => {
        const address = nodeServer?.address();
        return typeof address === "object" && address !== null ? address.port : (opts.port ?? 0);
      },
      ready: health.ready,
      direct: opts.direct,
      claim: directClaim,
      directHost: () => directHost,
    });
    // Every loopback route runs as this Mac's own window (`Local`).
    const app = Layer.mergeAll(rpc, guestRpc, guestRoute, windowRpc, rpcRoute, files, frames, reports, deviceStream, signIn, proxy, healthRoute(health), cli).pipe(
      Layer.provide(tokenGuard(opts.token, remoteGate)),
      Layer.provide(localCallerMiddleware),
    );
    // No per-request access log: the token-free `/files` route would let any local page or
    // process flood stderr. The server's own state lines are logged where they happen.
    const serverLayer = HttpRouter.serve(app, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(
          () => {
            nodeServer = createServer();
            return nodeServer;
          },
          {
            port: opts.port ?? RANDOM_PORT,
            host: LOOPBACK_HOST,
            gracefulShutdownTimeout: Duration.millis(GRACEFUL_SHUTDOWN_MS),
          },
        ),
      ),
    );
    const context = yield* Layer.buildWithScope(serverLayer, scope).pipe(
      Effect.tapError(() => close),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    yield* Context.get(search, SearchService).start;
    yield* Context.get(sessionSearch, SessionSearchService).start;
    {
      // C1 §5: runs a restart interrupted go again (background: never holds the boot), and the
      // desktop's sleep and wake reach the board (`power` over the shell port).
      const board = Context.get(kanban, KanbanEngine);
      // C2 §3: fetch and fast-forward clean checkouts (every 5 min, on app focus, before a start).
      // C3: the merge queue (boot reconcile, then a pass per project); waiting cards retried on
      // each git sync cycle.
      const mergeQueue =
        opts.testMergeQueue === false
          ? null
          : yield* startMergeQueue(db, board, Context.get(kanban, BoardService), Context.get(engine, ChatService), scope, {
              // AFT-629: each merge check where its placement says; the merge itself stays here.
              choose: machines.mergeRunnerFor,
              run: (machineId, spec) =>
                Effect.promise((signal) =>
                  runRemoteCheck(
                    callRunnerOverLink((id) => Effect.runPromise(Effect.option(Context.get(links, LinkManager).link(id))).then(Option.getOrUndefined)),
                    gitBundle,
                    machineId,
                    spec,
                    signal,
                  ),
                ),
            }, opts.dataDir);
      const releaseUpdater =
        opts.appLaunch === undefined
          ? undefined
          : yield* startReleaseUpdate({
              launch: opts.appLaunch,
              dataDir: opts.dataDir,
              version: opts.version,
              board,
              settings: Context.get(engine, SettingsService),
              mergeInFlight: () => mergeQueue?.busy() ?? false,
              // Chat turns too (a thread the owner runs outside any card): what keep-awake counts as working.
              chatTurns: () => Context.get(engine, ThreadHub).stats().statuses,
              swapping: (on) => opts.shellPort.post({ type: "update-swap", on }),
              scope,
            });
      // The packaged app on the owner's own home only: a dev or test server never touches their
      // tools (a packaged test run has a scratch home, but the owner's PATH).
      if (opts.appLaunch !== undefined && !homeIsScratch()) {
        yield* startCliUpdates({
          dataDir: opts.dataDir,
          registry: Context.get(engine, AgentRegistry),
          accounts: Context.get(engine, AccountService),
          settings: Context.get(engine, SettingsService),
          scope,
        });
      }
      // First: it sets the dispatcher's pre-start hook, so the resume below (which may dispatch)
      // never starts a card from an unsynced checkout.
      const gitSync = yield* startGitSync(
        db,
        board,
        scope,
        {
          testAllowFileProtocol: opts.testGitFileRemote === true,
          intervalMs: opts.testGitSyncIntervalMs,
          minGapMs: opts.testGitSyncGapMs,
        },
        mergeQueue === null ? undefined : (projectId) => mergeQueue.kick(projectId, true),
      );
      // AFT-561: every merge attempt fetches and fast-forwards the base first (never a stale base),
      // waiting for a sync of the project already in flight (`syncBeforeMerge`).
      syncProject = (projectId) => syncBeforeMerge(gitSync.syncProject, projectId);
      mergeQueue?.setSyncBase((projectId) => syncBeforeMerge(gitSync.syncProject, projectId));
      yield* board.resumeAfterRestart(restartedRuns).pipe(Effect.forkIn(scope));
      // "Needs you" (2026-12-07): stuck cards, merges and a paused or stuck merge queue notify,
      // coalesced per card and state. Background: its first pass reads every board.
      {
        const boardService = Context.get(kanban, BoardService);
        const notifier = Context.get(notify, Notifier);
        yield* watchBoardNotices({
          signals: Effect.map(board.subscribe, Stream.fromSubscription),
          all: ALL_PROJECTS,
          projectsWithCards: Cards.projectIdsWithCards().pipe(Effect.provideContext(db)),
          snapshot: boardService.noticeSnapshot,
          notify: notifier.boardNotice,
          tracker: new BoardNoticeTracker(transientMergeWait),
          throttleMs: BOARD_NOTICES_THROTTLE_MS,
          log: (line) => Effect.sync(() => console.error(`[server] ${line}`)),
        }).pipe(Scope.provide(scope), Effect.forkIn(scope));
        // AFT-602: the chat that created a card hears when it needs the owner, is held, merges, or
        // its goal is done (once per card per state).
        yield* watchBoardNotices({
          signals: Effect.map(board.subscribe, Stream.fromSubscription),
          all: ALL_PROJECTS,
          projectsWithCards: Cards.projectIdsWithCards().pipe(Effect.provideContext(db)),
          snapshot: boardService.noticeSnapshot,
          notify: (n) => chatService.creatorNotice(n.cardId, n.text),
          tracker: new CreatorNoticeTracker(transientMergeWait),
          throttleMs: BOARD_NOTICES_THROTTLE_MS,
          log: (line) => Effect.sync(() => console.error(`[server] creator ${line}`)),
        }).pipe(Scope.provide(scope), Effect.forkIn(scope));
      }
      // AFT-657: the menu bar item (the desktop main draws it): what runs, what needs the owner.
      if (opts.shellPort.connected) {
        const hub = Context.get(engine, ThreadHub);
        const settings = Context.get(engine, SettingsService);
        const cardsChanged = yield* PubSub.sliding<void>(1);
        // Before the tracker runs: what its first pass finds is never lost.
        const cardChanges = yield* PubSub.subscribe(cardsChanged).pipe(Scope.provide(scope));
        const tracker = new NeedsYouTracker(() => void PubSub.publishUnsafe(cardsChanged, undefined));
        const activeThread = ({ threadId, status }: ReturnType<typeof hub.activeThreads>[number]) =>
          Effect.gen(function* () {
            const thread = yield* Threads.get(threadId);
            if (Option.isNone(thread)) return [];
            const card = yield* Cards.cardOfChat(threadId);
            return [
              {
                threadId,
                status,
                projectId: thread.value.projectId,
                title: thread.value.title,
                cardId: Option.isSome(card) ? card.value.cardId : null,
                scheduled: thread.value.scheduledTask !== undefined,
              },
            ];
          }).pipe(Effect.provideContext(db));
        const merging = () => mergeQueue?.busy() ?? false;
        yield* watchBoardNotices<never>({
          signals: Effect.map(board.subscribe, Stream.fromSubscription),
          all: ALL_PROJECTS,
          projectsWithCards: Cards.projectIdsWithCards().pipe(Effect.provideContext(db)),
          snapshot: Context.get(kanban, BoardService).noticeSnapshot,
          notify: () => Effect.void,
          tracker,
          throttleMs: BOARD_NOTICES_THROTTLE_MS,
          log: (line) => Effect.sync(() => console.error(`[server] menu bar ${line}`)),
        }).pipe(Scope.provide(scope), Effect.forkIn(scope));
        yield* watchBackgroundState({
          changes: Stream.mergeAll<unknown, never, never>(
            [
              hub.watchWorkspace(Effect.void),
              settings.changes,
              Stream.fromSubscription(cardChanges),
              Stream.unwrap(Effect.map(board.subscribe, Stream.fromSubscription)),
            ],
            { concurrency: "unbounded" },
          ),
          polled: () => `${terminalService.count()} ${merging()}`,
          read: Effect.map(Effect.suspend(() => Effect.forEach(hub.activeThreads(), activeThread)), (threads) => {
            const cardRuns = board.stats().running;
            return buildBackgroundState({
              threads: threads.flat(),
              needsYouCards: tracker.items(),
              cardRuns,
              taskSlots: board.liveRunCount() - cardRuns,
              terminals: terminalService.count(),
              merging: merging(),
              jobs: chatService.backgroundJobs.count(),
              prefs: settings.get().background,
            });
          }),
          post: (state) => opts.shellPort.post({ type: "background-state", state }),
          log: (line) => Effect.sync(() => console.error(`[server] ${line}`)),
        }).pipe(Scope.provide(scope), Effect.forkIn(scope));
      }
      // P7f: the boards' automation rules, on the same board signals (background: its first pass
      // reads every board with rules, silently).
      {
        const boardService = Context.get(kanban, BoardService);
        const notifier = Context.get(notify, Notifier);
        yield* watchBoardRules({
          signals: Effect.map(board.subscribe, Stream.fromSubscription),
          all: ALL_PROJECTS,
          mainRed: Effect.map(board.mainRedOpened, Stream.fromSubscription),
          rules: readAllBoardRules.pipe(Effect.provideContext(db)),
          columns: (projectId) => board.boardColumns(projectId).columns,
          snapshot: boardService.noticeSnapshot,
          projectName: (projectId) =>
            Projects.get(projectId).pipe(
              Effect.provideContext(db),
              Effect.map((p) => Option.getOrUndefined(p)?.name),
              Effect.orElseSucceed(() => undefined),
            ),
          endedRuns: (projectId, since, limit) => endedRunsSince(projectId, since, limit).pipe(Effect.provideContext(db)),
          act: {
            move: (cardId, stage, columnId) =>
              board.move({ cardId, toColumn: stage, toIndex: Number.MAX_SAFE_INTEGER, confirmInterrupt: false, columnId }),
            setLabel: (cardId, label, by) => boardService.setFields({ cardId, type: label, by }),
            runColumnAction: (cardId) => board.resume(cardId, "local"),
            notify: (to, text, projectId) =>
              to === "me"
                ? notifier.boardReport(text)
                : phoneReport === null
                  ? Effect.void
                  : phoneReport({ ...text, projectIds: [projectId] }),
            addCard: (p) =>
              boardService
                .create({
                  projectId: p.projectId,
                  column: p.column,
                  title: p.title,
                  ...(p.description === undefined ? {} : { description: p.description }),
                  ...(p.label === undefined ? {} : { cardType: p.label }),
                  createdByTask: { label: p.madeBy, runId: null },
                })
                .pipe(Effect.map((card) => card.id)),
            activity: (cardId, line) => CardActivity.add(cardId, line).pipe(Effect.provideContext(db)),
          },
          throttleMs: BOARD_RULES_THROTTLE_MS,
          tickMs: BOARD_RULES_TICK_MS,
          log: (line) => Effect.sync(() => console.error(`[server] ${line}`)),
        }).pipe(
          // A save's baseline (`SetBoardRules`) once the watch is up; its first pass looks at every board.
          Effect.tap((watch) => Effect.sync(() => board.setRulesBaseline(watch.baseline))),
          Scope.provide(scope),
          Effect.forkIn(scope),
        );
      }
      // Scheduled tasks: recovery, then the tick loop (its first tick claims what came due while off).
      yield* scheduler.start.pipe(Scope.provide(scope));
      yield* automations.start.pipe(Scope.provide(scope));
      if (macCover !== undefined) yield* startCoverMac(macCover).pipe(Scope.provide(scope));
      yield* threadPulls.start.pipe(Scope.provide(scope));
      let lastWakeUpdateCheck = Date.now();
      const triggerReleaseCheck = (minGapMs: number): Effect.Effect<void> =>
        releaseUpdater === undefined
          ? Effect.void
          : Effect.sync(() => {
              const nowMs = Date.now();
              if (nowMs - lastWakeUpdateCheck < minGapMs) return;
              lastWakeUpdateCheck = nowMs;
              void releaseUpdater.check();
            });
      // AFT-657: the menu bar's "Check for Updates…" always says what it found.
      const checkNow = Effect.promise(async () => {
        const before = releaseUpdater?.view();
        await releaseUpdater?.check();
        opts.shellPort.post({
          type: "notify",
          notificationId: crypto.randomUUID(),
          ...updateCheckText(before, releaseUpdater?.view(), opts.version),
          silent: true,
        });
      });
      const browserAway = Context.get(threadMove, ThreadMoveService).browser;
      yield* opts.shellPort.messages.pipe(
        Stream.runForEach((message) =>
          message.type === "check-release"
            ? Effect.asVoid(Effect.forkIn(checkNow, scope))
            : message.type === "browser-route-ask"
            ? Effect.promise(() =>
                browserAway.route(message.threadId, message.projectId).then(
                  (route) => opts.shellPort.post({ type: "browser-route", id: message.id, ok: true, route }),
                  () => opts.shellPort.post({ type: "browser-route", id: message.id, ok: false, route: null }),
                ),
              ).pipe(Effect.forkIn(scope), Effect.asVoid)
            : message.type === "browser-used"
            ? Effect.sync(() => browserAway.used(message.threadId))
            : message.type === "window-open"
            ? Effect.sync(() => terminalService.setWindowOpen(message.open))
            : message.type === "power"
            ? Effect.andThen(board.onPower(message.event), scheduler.onPower(message.event)).pipe(
                Effect.andThen(macCover === undefined ? Effect.void : message.event === "resume" ? macCover.back : Effect.forkDetach(macCover.leave)),
                Effect.andThen(message.event === "resume" ? triggerReleaseCheck(30_000) : Effect.void),
              )
            : message.type === "window-state" && message.focused
              ? Effect.andThen(gitSync.onFocus, triggerReleaseCheck(2 * 60_000))
              : Effect.void,
        ),
        Effect.forkIn(scope),
      );
    }
    if (server.address._tag === "UnixPathAddress") {
      yield* close;
      return yield* Effect.fail(
        new ServerStartError({ message: "server is not listening on a TCP port" }),
      );
    }
    const port = server.address.port;
    // Sign-in runs on `http://localhost:<port>`: a browser may try `::1` before `127.0.0.1`, so
    // the same port on `::1` hands its requests to the same server.
    let localhostTaken = false;
    if (nodeServer !== null) {
      // A tunnel to this machine's localhost never reaches the app itself.
      reserveLocalPort(port);
      const mirror = yield* Effect.promise(() => mirrorOnIpv6Loopback(nodeServer as Server, port));
      localhostTaken = mirror.taken;
      const listening = mirror.server;
      if (listening !== undefined) {
        yield* Scope.addFinalizer(scope, Effect.sync(() => {
          listening.closeAllConnections();
          listening.close();
        }));
      }
    }
    Context.get(auth, AuthService).setPort(port, localhostTaken);
    health.markReady();
    return { port, close };
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ServerStartError
        ? cause
        : new ServerStartError({ message: String(cause), cause }),
    ),
  );
