import {
  AgentError,
  CLAUDE_MODELS,
  ADD_REPO_TOOL,
  COMPUTER_ACCESS_TOOL,
  DEFAULT_MODEL_ID,
  DEVICE_INSTALL_TOOL,
  QUESTION_TOOL,
  PLAN_TOOL,
  READ_ONLY_TOOLS,
  foreignMcpCall,
  type AccountContext,
  type AgentAdapter,
  type AgentInfo,
  type AgentBackgroundListener,
  type AgentEvent,
  type ApproveOutcome,
  type DraftTextRequest,
  type PlanUsageReport,
  type SubagentSignal,
  type TurnContext,
  type TurnInput,
  turnDenyRules,
} from "@aftermath/contracts";
import { claudeModelsFromSdk, sdkEffort } from "./models.js";
import { newerOwnClaude } from "./own-claude.js";
import type {
  CanUseTool,
  HookCallback,
  McpServerConfig,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Effect, Exit, Stream, type Schema } from "effect";
import { type LoadedAttachment, loadAttachments, promptContent } from "./attachment-content.js";
import {
  childEnvFor,
  childEnvOptionsFor,
  claudeAccountRecipe,
  isLoopbackTestApi,
  projectEnvFor,
  agentCredentialEnvFor,
  unexpectedOwnEnvKey,
  unexpectedSpawnEnvKey,
  withoutPrivateEnv,
  type TestApi,
} from "./account-env.js";
import { commandsFromSdk, followLoopTools, keepsSessionOpen, makeLoopTracker, projectCommandIn, syncLoopTracker, type LoopTracker } from "./commands.js";
import { LOGIN_REQUIRED_MESSAGE, makeMapState, mapSdkMessage, type MapOutput, type MapState } from "./map-messages.js";
import { type AppQuery, type AppTracker, makeAppTracker } from "./mcp-apps.js";
import { planUsageFromSdk } from "./plan-usage.js";
import {
  anyBackgroundRunning,
  anyRunning,
  anyShellRunning,
  endAllRunning,
  forgetForeground,
  shellSignalOf,
  subagentSignalOf,
} from "./subagents.js";
import { SANDBOX_UNAVAILABLE_MESSAGE, policyIsSound, sandboxOption } from "./sandbox-option.js";
import { READ_DENIED_MESSAGE, READ_DENY_MATCHER, fileToolReadDenied } from "./read-deny.js";
import { makeTimeSignal } from "./time-signal.js";
export { READ_DENIED_MESSAGE, READ_DENY_TOOLS, fileToolReadDenied } from "./read-deny.js";

export {
  mapSdkMessage,
  makeMapState,
  LOGIN_ERRORS,
  LOGIN_REQUIRED_MESSAGE,
  LOGIN_TEXT,
  NOT_OWN_LOGIN_SOURCES,
  type CredentialSourceSignal,
  type MapOutput,
  type MapState,
  type MapStateOptions,
} from "./map-messages.js";
export {
  CONFIG_DIR_ENV,
  CREDENTIAL_ENV_KEYS,
  ROUTING_ENV_KEYS,
  ROUTING_ENV_PREFIXES,
  ADAPTER_SET_ENV_KEYS,
  PASS_THROUGH_ENV_KEYS,
  SDK_SET_ENV_KEYS,
  isAccountStrippedEnvKey,
  projectEnvFor,
  agentCredentialEnvFor,
  AGENT_CREDENTIAL_ENV_KEYS,
  SUBPROCESS_ENV_SCRUB,
  unexpectedSpawnEnvKey,
  unexpectedOwnEnvKey,
  FAKE_API_KEY,
  childEnvFor,
  childEnvOptionsFor,
  SANDBOXED_AGENT_ENV_KEYS,
  type ChildEnvOptions,
  claudeAccountRecipe,
  isLoopbackTestApi,
  type TestApi,
} from "./account-env.js";
import { withProjectMcp, withTurnMcp } from "./mcp-option.js";
import { turnToolNamesOf, turnToolsShape, withTurnTools } from "./board-tools-option.js";
export { turnToolNamesOf, withTurnTools } from "./board-tools-option.js";
export { buildMcpOption, type SharedMcpServers, withProjectMcp, withTurnMcp } from "./mcp-option.js";
export {
  envFileDenyRead,
  SANDBOX_NETWORK,
  SANDBOX_UNAVAILABLE_MESSAGE,
  insideWriteRoot,
  policyIsSound,
  blockedHostsOf,
  sandboxOption,
  sandboxPathShapeIssue,
} from "./sandbox-option.js";

/** How long `interrupt` waits for the stream to end before it aborts the subprocess. */
const INTERRUPT_ABORT_AFTER_MS = 5_000;

/** Write tools whose target path the outside-cwd guard inspects. */
const WRITE_TOOLS_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";

/** The device install tool (Task 5b): its full name, anchored (a PreToolUse matcher is a pattern). */
const DEVICE_INSTALL_MATCHER = `^${DEVICE_INSTALL_TOOL}$`;
/** Computer use (card 2026-12-11): the access request, anchored the same way. */
const COMPUTER_ACCESS_MATCHER = `^${COMPUTER_ACCESS_TOOL}$`;
/** One more repository for the thread, the same way. */
const ADD_REPO_MATCHER = `^${ADD_REPO_TOOL}$`;

const DENY_MESSAGE = "The user denied this action.";

/** The turn's failure when the SDK package (or its native binary's loader) cannot be imported. */
export const SDK_UNAVAILABLE_MESSAGE = "Claude Agent SDK not available";
/** Git panel part 2 §S6: a one-shot draft is cut after this long. */
const DRAFT_TIMEOUT_MS = 90_000;
/** UI 3: a usage check (CLI start plus one control request) gives up after this. */
const PLAN_USAGE_TIMEOUT_MS = 30_000;

/**
 * What the Claude CLI prints (stderr, carried into the SDK's exit error, or an error
 * result) when `--resume` names a transcript it no longer has.
 */
const RESUME_NOT_FOUND = /No conversation found/;

/** Which signal flagged a lost resume, logged once per flagged turn (no message text, no paths). */
const RESUME_NOT_FOUND_VIA = {
  errorResult: "error result",
  exitStderr: "exit error with stderr tail",
} as const;
const logResumeNotFound = (via: string): void =>
  console.error(`[server] agent claude: resume not found (via ${via})`);

/**
 * AFT-603: the parts of a session key (`keyOf`) that differ between two keys, by name only (never
 * a value: the env part holds credentials).
 */
export const changedKeyParts = (from: string, to: string): ReadonlyArray<string> => {
  if (from === to) return [];
  try {
    const a = JSON.parse(from) as Record<string, unknown>;
    const b = JSON.parse(to) as Record<string, unknown>;
    const names = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return names.filter((name) => JSON.stringify(a[name]) !== JSON.stringify(b[name]));
  } catch {
    return ["unknown"];
  }
};

/**
 * AFT-603: key parts that change only what the agent is told, never what it may do (its sandbox,
 * account, tools, env or servers). A session that still runs background work keeps its child when
 * only these change: replacing it would cut that work. The next fresh session picks the text up.
 */
const SOFT_KEY_PARTS: ReadonlySet<string> = new Set(["systemPromptAppend"]);
const onlySoftChanges = (changed: ReadonlyArray<string>): boolean =>
  changed.length > 0 && changed.every((name) => SOFT_KEY_PARTS.has(name));

const logSessionReplaced = (threadId: string, why: string): void =>
  console.error(`[server] agent claude: thread ${threadId} session replaced (${why})`);
const logSessionKept = (threadId: string, why: string): void =>
  console.error(`[server] agent claude: thread ${threadId} session kept (${why})`);

/** The test-API tier refuses these turns before anything is spawned (fixed copy, no paths). */
const TEST_API_DEFAULT_ACCOUNT_MESSAGE = "The test API mode never runs the default account";
const TEST_API_NOT_LOOPBACK_MESSAGE = "The test API URL is not a loopback address";

/** The SDK's platform package holding the native CLI, on the systems Aftermath is packaged for. */
const PACKAGED_FOR = new Set(["darwin-arm64", "linux-x64", "linux-arm64"]);
const CLAUDE_PLATFORM = `${process.platform}-${process.arch}`;
const CLAUDE_PLATFORM_PACKAGE = `@anthropic-ai/claude-agent-sdk-${CLAUDE_PLATFORM}`;
const CLAUDE_BINARY_NAME = "claude";
const ASAR_SEGMENT = `${sep}app.asar${sep}`;
const UNPACKED_SEGMENT = `${sep}app.asar.unpacked${sep}`;

/**
 * The `claude` the agent runs: the owner's own install when it is newer than the one shipped with
 * the app (`newerOwnClaude`), so a new model works before the next Aftermath release; else the
 * shipped one. Looked up again each time: the owner's install updates itself.
 */
export const claudeExecutablePath = (): string | undefined => {
  const bundled = bundledClaudePath();
  if (bundled === undefined) return undefined;
  return newerOwnClaude(homedir(), bundledClaudeVersion()) ?? bundled;
};

/** The Claude Code version the SDK package ships and is tested with; undefined: not readable. */
let bundledVersion: string | null | undefined;
const bundledClaudeVersion = (): string | null => {
  if (bundledVersion !== undefined) return bundledVersion;
  try {
    const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const json = JSON.parse(readFileSync(join(dirname(sdkEntry), "package.json"), "utf8")) as { claudeCodeVersion?: unknown };
    bundledVersion = typeof json.claudeCodeVersion === "string" ? json.claudeCodeVersion : null;
  } catch {
    bundledVersion = null;
  }
  return bundledVersion;
};

/**
 * The `claude` binary the SDK would spawn, as a path that can be executed: inside a packaged app
 * the asar's copy is rewritten to the `app.asar.unpacked` one (an asar entry cannot be exec'd).
 * `undefined` when the package is missing, which leaves the SDK's own lookup.
 *
 * Looked up from the SDK's own folder, as the SDK's lookup does (`createRequire(sdk.mjs)`): under
 * pnpm the platform package sits beside the SDK, not beside this code, so a lookup from here finds
 * nothing in dev. Node's own search dirs for that folder are walked for the file, which is not a
 * module load: the binary ships through the deploy's platform-package check, never through the
 * bundle's externals, and the realpath is what the SDK's `require.resolve` would return.
 *
 * On any other host (another platform or arch) it is `undefined`: the SDK picks its own package.
 * The first path found is kept; a miss is retried on the next turn, like `loadSdk`.
 */
let claudePath: string | undefined;
export const bundledClaudePath = (): string | undefined => {
  if (claudePath !== undefined) return claudePath;
  if (!PACKAGED_FOR.has(CLAUDE_PLATFORM)) return undefined;
  claudePath = findClaudeExecutable();
  return claudePath;
};

const findClaudeExecutable = (): string | undefined => {
  let searchDirs: ReadonlyArray<string>;
  try {
    const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    searchDirs = createRequire(sdkEntry).resolve.paths(CLAUDE_PLATFORM_PACKAGE) ?? [];
  } catch {
    return undefined;
  }
  for (const dir of searchDirs) {
    try {
      const found = realpathSync(join(dir, CLAUDE_PLATFORM_PACKAGE, CLAUDE_BINARY_NAME));
      return found.replace(ASAR_SEGMENT, UNPACKED_SEGMENT);
    } catch {
      // Not in this dir.
    }
  }
  return undefined;
};

/**
 * The SDK reads the child's stderr only for its own spawn, and folds its tail into the exit error;
 * a custom spawn keeps that tail itself. This much is kept.
 */
const STDERR_TAIL_MAX_CHARS = 4_096;
/** How long a failed turn waits for the child's stderr to close before it reports. */
const STDERR_SETTLE_MS = 500;

type QueryFn = typeof import("@anthropic-ai/claude-agent-sdk").query;
type SdkModule = typeof import("@anthropic-ai/claude-agent-sdk");
let sdkModule: Promise<SdkModule> | undefined;

/**
 * The SDK is loaded on the first turn, not at module load: a packaging that drops it
 * fails Claude turns only, and the server (projects, history) keeps running.
 * A failed load is not cached, so a later turn tries again.
 */
const loadSdk = (): Effect.Effect<SdkModule, AgentError> =>
  Effect.tryPromise({
    try: () => {
      sdkModule ??= import("@anthropic-ai/claude-agent-sdk");
      return sdkModule;
    },
    catch: (cause) => {
      sdkModule = undefined;
      // Name and code only: an import error's message carries filesystem paths.
      const name = cause instanceof Error ? cause.name : typeof cause;
      const code = (cause as { code?: unknown } | null)?.code;
      console.error(
        `[server] agent claude: SDK import failed (${name}${typeof code === "string" ? ` ${code}` : ""})`,
      );
      return new AgentError({ message: SDK_UNAVAILABLE_MESSAGE });
    },
  });

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);


/**
 * The turn's prompt: its content blocks (`promptContent`: images, documents, the text with path
 * lines, inlined files). `uuid`: the turn's own, which the result that answers it names.
 */
const promptFor = (input: TurnInput, loaded: ReadonlyArray<LoadedAttachment>, uuid: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: promptContent(input.text, loaded) },
  parent_tool_use_id: null,
  uuid: uuid as SDKUserMessage["uuid"] & string,
});

/**
 * Asks the running turn's gate. `live` is that turn's context, or undefined between turns: a
 * background subagent's ask then has nobody to answer it and is denied (what the settings allow
 * outright never reaches here).
 */
const makeCanUseTool =
  (live: () => TurnContext | undefined): CanUseTool =>
  async (name, input, { toolUseID, signal, blockedPath }) => {
    const ctx = live();
    if (ctx === undefined) return { behavior: "deny", message: BETWEEN_TURNS_DENY_MESSAGE };
    let decision: ApproveOutcome;
    try {
      decision = await Effect.runPromise(
        ctx.approve({
          toolCallId: toolUseID,
          toolName: name,
          input: input as Schema.Json,
          ...(blockedPath === undefined ? {} : { blockedPath }),
        }),
        { signal },
      );
    } catch {
      decision = "deny";
    }
    // A question the owner answered: the answers join the tool's input, which is how the SDK's
    // AskUserQuestion reads them. One allowed without answers runs as asked.
    // The owner's words back to the agent (a plan sent back to be changed).
    if (typeof decision === "object" && "denyMessage" in decision) return { behavior: "deny", message: decision.denyMessage };
    if (typeof decision === "object") return { behavior: "allow", updatedInput: { ...input, answers: decision.answers } };
    if (decision === "allow") return { behavior: "allow", updatedInput: input };
    return {
      behavior: "deny",
      message: name === QUESTION_TOOL ? QUESTION_SKIPPED_MESSAGE : name === PLAN_TOOL ? PLAN_NOT_APPROVED_MESSAGE : DENY_MESSAGE,
    };
  };

/** A background subagent's ask while no turn runs (nobody is there to answer it). */
const BETWEEN_TURNS_DENY_MESSAGE =
  "Nobody can approve this right now: the chat's turn has ended. Finish without it, and say in your report what you needed.";

/** A plan the owner did not approve, with no word on what to change. */
const PLAN_NOT_APPROVED_MESSAGE =
  "The user did not approve the plan. Stay in plan mode and ask what they would like changed.";

/** A question the owner skipped (or one nobody could answer: the turn ended first). */
const QUESTION_SKIPPED_MESSAGE =
  "The user skipped these questions. Continue with your best judgement, or ask again in plain text if you cannot.";

/** Forces `canUseTool` for writes outside the cwd, even past the owner's allow rules. */
const makeOutsideCwdHook =
  (latest: () => TurnContext): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const ctx = latest();
    let outside: boolean;
    try {
      outside = ctx.isOutsideCwd(input.tool_name, input.tool_input);
    } catch {
      outside = true; // fail closed: a throwing check still forces the prompt
    }
    if (!outside) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
  };

/**
 * C0 §2 "Reads": on a sandboxed thread, Read/Grep/Glob into a `denyRead` path (and not inside an
 * `allowRead` one) are denied, past any allow rule (a hook deny holds whatever else answers). The
 * gate allows read-only tools outright and the SDK's `denyRead` binds only sandboxed commands. A
 * check that throws denies.
 */
const makeReadDenyHook =
  (latest: () => TurnContext): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const ctx = latest();
    if (ctx.sandbox === null) return {};
    let denied: boolean;
    try {
      denied = fileToolReadDenied(input.tool_name, input.tool_input, ctx.cwd, ctx.sandbox);
    } catch {
      denied = true;
    }
    if (!denied) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: READ_DENIED_MESSAGE } };
  };

/** Remote final wave I4: Aftermath's own MCP servers on this turn (its per-turn and in-process servers). */
const ownMcpServers = (ctx: TurnContext): ReadonlyArray<string> => [...Object.keys(ctx.turnMcpServers ?? {}), ...(ctx.turnToolServers ?? []).map((s) => s.name)];

/**
 * Task 5b fix round 4 (R3-3): on a non-owner's turn (`ctx.forceAsk`), every tool that is not read-only
 * goes to `canUseTool` (the gate, which asks), even when the account's settings allow it outright.
 * Device final wave I4: a call the gate's deny rules refuse is answered `deny` here already (a hook
 * deny holds whatever another hook, the owner's or a plugin's, answers); a check that throws denies.
 */
const makeForceAskHook =
  (latest: () => TurnContext): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const ctx = latest();
    let denied: boolean;
    try {
      // Remote final wave I4: an MCP tool of any server but the turn's own (Aftermath's) is refused
      // here too, unasked, whatever the server's deny rules answer.
      denied = foreignMcpCall(input.tool_name, input.tool_input, ownMcpServers(ctx)) || (ctx.forceAskDenied?.(input.tool_name, input.tool_input) ?? false);
    } catch {
      denied = true;
    }
    if (denied) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_MESSAGE } };
    if (READ_ONLY_TOOLS.includes(input.tool_name)) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
  };

/** A bot's turn (`ctx.gateAll`): every tool that is not read-only goes to the gate, whatever the settings allow. */
export const gateAllHook: HookCallback = async (input) =>
  input.hook_event_name !== "PreToolUse" || READ_ONLY_TOOLS.includes(input.tool_name) ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };

/**
 * Card agents: a board run's turn (`ctx.timeLimit`) is told how long it has run of its limit, as
 * context added after a tool call (`time-signal.ts` says when). A turn with no limit: nothing.
 */
const makeTimeSignalHook = (live: () => TurnContext | undefined): HookCallback => {
  const next = makeTimeSignal();
  return async (input) => {
    if (input.hook_event_name !== "PostToolUse") return {};
    const ctx = live();
    if (ctx?.timeLimit === undefined) return {};
    let text: string | null;
    try {
      text = next(ctx.turnId, ctx.timeLimit.elapsedMs(), ctx.timeLimit.limitMs);
    } catch {
      return {};
    }
    return text === null ? {} : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } };
  };
};

/**
 * AFT-587: on Stop, the session's scheduled wake-ups (`session_crons`: CronCreate, ScheduleWakeup,
 * /loop) replace what its tool calls suggested, so a self-paced /loop's next wake-up keeps the
 * session and a fired one-shot no longer does. Absent field (an older CLI): nothing changes.
 */
const makeLoopSyncHook = (tracker: () => LoopTracker | undefined): HookCallback => async (input) => {
  if (input.hook_event_name !== "Stop") return {};
  const crons: unknown = (input as { session_crons?: unknown }).session_crons;
  const t = tracker();
  if (t !== undefined && Array.isArray(crons)) syncLoopTracker(t, crons);
  return {};
};

const sleep = (ms: number): { done: Promise<false>; cancel: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return { done, cancel: () => clearTimeout(timer) };
};

export interface ClaudeAdapterOptions {
  /**
   * Test-only: the SDK's `query()` replaced. Everything else (prompt, options, the mapping, the
   * resume classification) is the adapter's own. Only `replaySdkFrames` sets it.
   */
  readonly query?: QueryFn;
  /** Called once per spawned `claude` child, right after the spawn, with the turn's thread. */
  readonly onChildSpawned?: (pid: number, threadId: string) => void;
  /** Called when that child has exited. */
  readonly onChildExited?: (pid: number) => void;
  /**
   * C1 §8: ends a thread's agent process tree (its `claude` child and everything below it).
   * Called when a card turn (`TurnContext.cardTurn`) fails or is cut from outside, before the
   * session closes; resolves once every process in the tree was signalled (a SIGKILL for what
   * is left may follow later). Never called when the turn ended on its own result.
   */
  readonly endProcessTree?: (threadId: string) => Promise<void>;
  /**
   * The fake-API tier (server test mode, never packaged): the real CLI against a loopback
   * stand-in with the fake key. Default-account turns are refused (the owner's Keychain item).
   */
  readonly testApi?: TestApi;
  /** Where the turn's credential came from (the init frame), per turn. Never a stored event. */
  readonly onCredentialSource?: (signal: CredentialSource) => void;
  /** Test-only: `SESSION_IDLE_CLOSE_MS` replaced. */
  readonly idleCloseMs?: number;
  /** Test-only: how long an idle session waits for a suggested next message (`SUGGESTION_WAIT_MS`). */
  readonly suggestionWaitMs?: number;
  /** Test-only: `HOLD_SETTLE_MS` replaced. */
  readonly holdSettleMs?: number;
  /**
   * The default account's shared MCP servers for another account's turn (spec §11.9), asked once
   * per attempt before `query()`. Never called when `account.configDir === null` (the default
   * account's turns get no `mcpServers` option). A rejection is logged by tag and the turn runs
   * without them.
   */
  readonly sharedMcpServers?: (account: AccountContext) => Promise<Options["mcpServers"] | undefined>;
}

/**
 * A turn's credential source. `notOwnLogin` is true when the CLI used a credential that is not
 * the account's own login (an env key, an `apiKeyHelper`, …); always false for the default
 * account, whose warning the spec does not show (§10.6 ruling 13).
 */
export interface CredentialSource {
  readonly threadId: string;
  readonly turnId: string;
  readonly accountId: string;
  readonly notOwnLogin: boolean;
}

/**
 * Ends a turn for an account or sandbox reason: the `turn-failed` the engine stores, then the
 * stream's `AgentError` with the same reason (for a consumer that keeps pulling).
 */
const reasonEnd = (
  reason: NonNullable<AgentError["reason"]>,
  message: string,
): Stream.Stream<AgentEvent, AgentError> =>
  Stream.concat(
    Stream.make({ type: "turn-failed", message, reason } as AgentEvent),
    Stream.fail(new AgentError({ message, reason })),
  );

/** One turn's `claude` child: spawned by the SDK through `spawn`, stderr kept for the turn's error. */
interface TurnProcess {
  readonly spawn: (options: SpawnOptions) => SpawnedProcess;
  /** The SDK's error message with the child's stderr tail, once that stderr has closed (bounded). */
  readonly withStderr: (message: string) => Promise<string>;
  /** Set when the spawn was refused because the child env held an unexpected stripped key. */
  readonly envRefused: () => boolean;
  /**
   * SIGKILLs the live child now, without the SDK's stdin-EOF grace: an account or sandbox failure
   * ends the attempt at once (R9-2), and the CLI must not send its own retries in the meantime.
   * Not SIGTERM: the CLI shuts down gracefully on it (~0.6 s, exit 143) and its 401 retry timer
   * still fires during that shutdown, so one more request went out after the failure.
   */
  readonly killNow: () => void;
  /**
   * SIGSTOPs the live child: it sends nothing more, yet keeps its children (still findable by a
   * process-tree walk). `killNow` ends it afterwards; SIGKILL works on a stopped process.
   */
  readonly freezeNow: () => void;
}

/** Logs a refused child-env key by NAME only (never its value). */
const logEnvRefused = (key: string): void =>
  console.error(`[server] agent claude: child env refused (key ${key})`);

type McpOption = Options["mcpServers"] | undefined;

/**
 * A non-default account's shared MCP servers (`undefined` for the default account, or without a
 * provider). Never fails: a provider that throws or rejects is logged by the error's name only
 * (never its message, which could carry a value) and the turn runs without them.
 */
const sharedMcpFor = (opts: ClaudeAdapterOptions, account: AccountContext): Effect.Effect<McpOption> => {
  const provider = opts.sharedMcpServers;
  if (account.configDir === null || provider === undefined) return Effect.succeed(undefined);
  return Effect.promise(() =>
    Promise.resolve()
      .then(() => provider(account))
      .catch((cause: unknown): McpOption => {
        const name = cause instanceof Error ? cause.name : typeof cause;
        console.error(`[server] agent claude: shared mcp skipped (${name})`);
        return undefined;
      }),
  );
};

const makeTurnProcess = (opts: ClaudeAdapterOptions, threadId: string): TurnProcess => {
  let stderrTail = "";
  let stderrClosed: Promise<void> = Promise.resolve();
  let refused = false;
  let live: ReturnType<typeof spawn> | undefined;

  const spawnChild = (options: SpawnOptions): SpawnedProcess => {
    // The SDK's `env` is ours (`childEnvFor`) plus its own CLAUDE_* keys; filtered again, never
    // widened with the parent's env. Not detached: the child stays in the server's process group.
    const env = withoutPrivateEnv(options.env);
    // ADAPTER_SET_ENV_KEYS enforced at the spawn itself: no stripped-name key but Aftermath's own,
    // the pass-through switches and the pinned SDK's own; otherwise nothing is spawned.
    const unexpected = unexpectedSpawnEnvKey(env);
    if (unexpected !== null) {
      refused = true;
      logEnvRefused(unexpected);
      throw new Error("child env refused");
    }
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // The SDK's forwarded signal: it aborts only after stdin EOF and the SDK's ~2 s grace.
      signal: options.signal,
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_MAX_CHARS);
    });
    stderrClosed = new Promise((resolve) => child.stderr.once("close", () => resolve()));
    live = child;
    child.once("exit", () => {
      if (live === child) live = undefined;
    });
    const pid = child.pid;
    if (pid !== undefined) {
      try {
        opts.onChildSpawned?.(pid, threadId);
      } catch {
        // A failing record never fails the turn.
      }
      child.once("exit", () => {
        try {
          opts.onChildExited?.(pid);
        } catch {
          // As above.
        }
      });
    }
    return child;
  };

  const withStderr = async (message: string): Promise<string> => {
    const settle = sleep(STDERR_SETTLE_MS);
    await Promise.race([stderrClosed, settle.done]);
    settle.cancel();
    const tail = stderrTail.trim();
    return tail === "" || message.includes(tail) ? message : `${message}. stderr: ${tail}`;
  };

  const signalLive = (signal: NodeJS.Signals): void => {
    const child = live;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  };

  return {
    spawn: spawnChild,
    withStderr,
    envRefused: () => refused,
    freezeNow: () => signalLive("SIGSTOP"),
    killNow: () => signalLive("SIGKILL"),
  };
};

/**
 * An async queue: values pushed come out in order; `end` finishes it, `fail` throws from it.
 * The prompt of a session (its user messages) and the frames of an attached turn.
 */
class Channel<T> implements AsyncIterableIterator<T> {
  private readonly items: T[] = [];
  private waiting: ((result: IteratorResult<T>) => void) | undefined;
  private failWaiting: ((error: unknown) => void) | undefined;
  private done = false;
  private error: { readonly cause: unknown } | undefined;

  push(item: T): void {
    if (this.done) return;
    const waiting = this.waiting;
    if (waiting !== undefined) {
      this.waiting = undefined;
      this.failWaiting = undefined;
      waiting({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    const waiting = this.waiting;
    this.waiting = undefined;
    this.failWaiting = undefined;
    waiting?.({ value: undefined, done: true });
  }

  fail(cause: unknown): void {
    if (this.done) return;
    this.done = true;
    this.error = { cause };
    const fail = this.failWaiting;
    this.waiting = undefined;
    this.failWaiting = undefined;
    fail?.(cause);
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ value: item, done: false });
    if (this.error !== undefined) return Promise.reject(this.error.cause);
    if (this.done) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => {
      this.waiting = resolve;
      this.failWaiting = reject;
    });
  }

  return(): Promise<IteratorResult<T>> {
    this.items.length = 0;
    this.end();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }
}

/** A turn attached to its thread's session: the frames of the session go to it until it ends. */
interface AttachedTurn {
  readonly feed: Channel<SDKMessage>;
  /** The uuid of the message that started it; null for an unprompted turn. */
  readonly uuid: string | null;
  /** Resolves once the turn has let go of the session, whatever the cause. */
  readonly ended: Promise<void>;
  readonly markEnded: () => void;
  /** `TurnContext.holdForBackground`: the turn lasts until its background subagents end. */
  readonly hold: boolean;
  /** Set once its own result came while background subagents still ran: it waits for them. */
  waiting: boolean;
  /** Set by a Stop: the next result ends it, background subagents or not. */
  stopping: boolean;
  /** The result whose terminal ends the turn's stream (none when it let go without one). */
  endedOn: SDKMessage | undefined;
  /** The terminal of its own result, held back while it waited; emitted if no later one ends it. */
  heldTerminal: AgentEvent | undefined;
  /** While waiting with nothing left running: how long the agent gets to start its answer. */
  settle: ReturnType<typeof setTimeout> | undefined;
  /** While waiting: the agent is giving an answer (its frames came, its result not yet). */
  answering: boolean;
  /** The main agent's tool calls without a result yet (a long Bash in an answer, say). */
  readonly openCalls: Set<string>;
}

/**
 * A held turn (a board run's) whose background subagents have all ended, and whose agent is not
 * answering anything, waits this long for the agent to start answering them (the CLI delivers
 * their results as a turn of its own); without a frame by then it ends on its own result. Long on
 * purpose: it is only the fallback for an answer that never comes, and ending a run's turn early
 * loses its work. (The CLI's own turn-over signal, `session_state_changed: idle`, is emitted only
 * with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` in the child's env, outside the env the adapter
 * sets; the frames themselves say when an answer runs.)
 */
export const HOLD_SETTLE_MS = 10 * 60_000;

/** AFT-587: how long a turn waits for the session's command list before going on without it. */
const COMMANDS_WAIT_MS = 3_000;

/**
 * One thread's long-lived `claude` child (streaming input mode): turns are user messages pushed
 * into the open session, so a background subagent outlives the turn that started it and its
 * result reaches the thread. Callbacks (approvals, hooks, turn tools) follow the attached turn.
 */
interface Session {
  readonly threadId: string;
  /** What the session's options were built from; a turn whose differs needs a new child. */
  readonly key: string;
  readonly query: Query;
  readonly input: Channel<SDKUserMessage>;
  readonly abort: AbortController;
  readonly child: TurnProcess;
  /** Session-wide: the usage totals continue across turns, and the subagent tasks with them. */
  readonly state: MapState;
  /** MCP Apps: which tools have views, and the calls whose view was read. */
  readonly apps: AppTracker;
  /** The last attached turn's context: the hooks and turn tools read it. */
  ctx: TurnContext;
  turn: AttachedTurn | undefined;
  /** Frames of work the agent started on its own while no turn was attached. */
  buffer: SDKMessage[];
  /**
   * AFT-603: an unprompted answer was refused (the thread's options changed) while other
   * background work still runs: the rest of that answer, up to its result, is dropped rather than
   * buffered again (a refilled buffer would ask for another turn, and the engine would close the
   * session and cut that work).
   */
  discarding: boolean;
  /** Results of that work: they never end a turn a message started. */
  readonly unpromptedResults: WeakSet<SDKMessage>;
  /** Set once a result named the client uuids it answers: this CLI stamps them. */
  stampsUuids: boolean;
  /** The latest session id the CLI reported. */
  sessionId: string | null;
  /** Where this session's credential came from (its init frame), re-reported for later turns. */
  notOwnLogin: boolean | undefined;
  closed: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  /**
   * AFT-530: the turn whose suggested next message the CLI is still to send (it comes after the
   * turn's result); null when none is awaited. The idle close waits for it, a bounded while.
   */
  awaitingSuggestion: string | null;
  /** AFT-587: Claude Code's own `/loop` schedules in this session (it stays open while one is live). */
  readonly loops: LoopTracker;
}

/**
 * How long a session with nothing running (no turn, no background subagent, no work of its own)
 * keeps its child before it is closed. Short: an idle child is a few hundred MB, kanban runs
 * several threads at once, and the next turn resumes the transcript in a new child anyway (as
 * every turn did before sessions were kept); the grace only lets a quick follow-up reuse it.
 */
export const SESSION_IDLE_CLOSE_MS = 5_000;

/**
 * AFT-530: how long an idle session waits for its turn's suggested next message before it closes
 * anyway (the CLI makes it after the result, on the turn's prompt cache: seconds at most).
 */
export const SUGGESTION_WAIT_MS = 20_000;

/** The client uuids a result says it answers; undefined when it names none. */
const answeredUuids = (msg: SDKMessage): ReadonlyArray<string> | undefined =>
  msg.type !== "result"
    ? undefined
    : (msg.user_message_uuids ?? (msg.user_message_uuid === undefined ? undefined : [msg.user_message_uuid]));

/**
 * Whether `msg` is the result that ends `turn`. An unprompted turn ends at the first result. A
 * prompted turn ends at the result that names its uuid; never at one of the agent's own work
 * (kept in the buffer before the turn attached, or naming no uuid on a CLI that stamps them: a
 * turn nobody sent has no uuid); a CLI that never stamps (older ones, a replay) ends it at the
 * first result.
 */
const answers = (s: Session, turn: AttachedTurn, msg: SDKMessage): boolean => {
  if (msg.type !== "result") return false;
  if (turn.uuid === null) return true;
  if (s.unpromptedResults.has(msg)) return false;
  const listed = answeredUuids(msg);
  if (listed === undefined) return !s.stampsUuids;
  return listed.includes(turn.uuid);
};

/** A top-level content frame: the agent working on its own (an answer to a task notification). */
const opensUnpromptedTurn = (msg: SDKMessage): boolean =>
  (msg.type === "assistant" || msg.type === "stream_event") && msg.parent_tool_use_id === null;

export const makeClaudeAdapter = (opts: ClaudeAdapterOptions = {}): AgentAdapter => {
  const sessions = new Map<string, Session>();
  /** AFT-642: the picker's info; its models take the SDK catalog's efforts once read. */
  const info: { -readonly [K in keyof AgentInfo]: AgentInfo[K] } = { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: false };
  let catalogRead = false;
  let background: AgentBackgroundListener | undefined;

  const notifySubagent = (threadId: string, signal: SubagentSignal): void => {
    try {
      background?.subagent(threadId, signal);
    } catch {
      // A failing listener never stops the session.
    }
  };

  const cancelIdle = (s: Session): void => {
    if (s.idle !== undefined) clearTimeout(s.idle);
    s.idle = undefined;
  };

  /** Starts the idle countdown when nothing is left running in the session. */
  const scheduleIdle = (s: Session): void => {
    cancelIdle(s);
    // AFT-571: a background shell keeps the child too (closing it would cut the shell).
    if (s.closed || s.turn !== undefined || s.buffer.length > 0 || anyRunning(s.state.tasks) || anyShellRunning(s.state.shells)) {
      return;
    }
    // AFT-587: a live `/loop` schedule of Claude Code's own: the session stays (it fires there),
    // checked again when the keep-open limit passes.
    if (keepsSessionOpen(s.loops)) {
      const timer = setTimeout(() => scheduleIdle(s), Math.max(1_000, s.loops.until - Date.now()));
      timer.unref?.();
      s.idle = timer;
      return;
    }
    const idleMs = opts.idleCloseMs ?? SESSION_IDLE_CLOSE_MS;
    const timer = setTimeout(
      () => closeSession(s),
      s.awaitingSuggestion === null ? idleMs : Math.max(idleMs, opts.suggestionWaitMs ?? SUGGESTION_WAIT_MS),
    );
    timer.unref?.();
    s.idle = timer;
  };

  /** The turn lets go of the session; its feed ends (after whatever it already holds). */
  const detach = (s: Session, turn: AttachedTurn): void => {
    if (turn.settle !== undefined) clearTimeout(turn.settle);
    turn.settle = undefined;
    if (s.turn !== turn) return;
    s.turn = undefined;
    turn.feed.end();
    turn.markEnded();
    forgetForeground(s.state.tasks);
    scheduleIdle(s);
  };

  /**
   * Ends the session's child. Its running subagents die with it (their lines end as failed); an
   * attached turn's feed ends, so the turn ends without a result. Never throws.
   */
  /**
   * AFT-603: the unprompted answer waiting in `s` is dropped (as a close would), the part still to
   * come included, but the session and its other background work stay. A refilled buffer would
   * ask for another turn, and the engine would close the session (`pendingTurn`), cutting that
   * work. The agent's next answer asks for a turn again.
   */
  const dropAnswer = (s: Session): void => {
    if (s.closed || s.turn !== undefined) return;
    s.discarding = s.buffer.length > 0 && !s.buffer.some((m) => m.type === "result");
    s.buffer = [];
    scheduleIdle(s);
  };

  const closeSession = (s: Session): void => {
    if (s.closed) return;
    s.closed = true;
    cancelIdle(s);
    if (sessions.get(s.threadId) === s) sessions.delete(s.threadId);
    s.buffer = [];
    const turn = s.turn;
    s.turn = undefined;
    if (turn?.settle !== undefined) clearTimeout(turn.settle);
    turn?.feed.end();
    turn?.markEnded();
    // AFT-571: told first, so what still ran is marked cut, not failed, by the end signals below.
    try {
      background?.sessionEnded?.(s.threadId);
    } catch {
      // A failing listener never stops the close.
    }
    for (const shell of s.state.shells.values()) shell.running = false;
    for (const signal of endAllRunning(s.state.tasks)) notifySubagent(s.threadId, signal);
    s.input.end();
    if (!s.abort.signal.aborted) s.abort.abort();
    try {
      s.query.close?.();
    } catch {
      // Already gone.
    }
  };

  /** The turn ends on `msg` (a result): its terminal is the one its stream emits. */
  const endAt = (s: Session, turn: AttachedTurn, msg: SDKMessage): void => {
    turn.endedOn = msg;
    // AFT-530: a turn that ended on a good result gets its suggested next message after it.
    s.awaitingSuggestion = s.ctx.suggestNext === true && msg.type === "result" && !msg.is_error ? s.ctx.turnId : null;
    detach(s, turn);
  };

  /**
   * A frame of the attached turn. A turn that holds for its background subagents (a board run's)
   * does not end on its own result while one still runs: it waits, and the agent's answers to
   * their results (turns the CLI starts itself) stream in it, under the same turn and run. It
   * ends on the first result after which none runs, or a moment after the last one ended if the
   * agent starts no answer, or at once on a Stop.
   */
  const routeToTurn = (s: Session, turn: AttachedTurn, msg: SDKMessage, signal: SubagentSignal | null): void => {
    turn.feed.push(msg);
    trackMainLoop(turn, msg);
    if (msg.type === "result" && (turn.waiting || answers(s, turn, msg))) {
      // A result closes the answer it ends, and every call of it.
      turn.answering = false;
      turn.openCalls.clear();
      if (turn.hold && !turn.stopping && anyBackgroundRunning(s.state.tasks)) {
        turn.waiting = true;
        return;
      }
      endAt(s, turn, msg);
      return;
    }
    if (!turn.waiting) return;
    // The agent is answering: the turn ends on that answer's result, never on the timer.
    if (opensUnpromptedTurn(msg)) {
      turn.answering = true;
      cancelSettle(turn);
    }
    if (signal !== null && signal.state !== "running") settleIfQuiet(s, turn);
  };

  /** The main agent's tool calls in flight: opened by its `tool_use`, closed by their results. */
  const trackMainLoop = (turn: AttachedTurn, msg: SDKMessage): void => {
    if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
      for (const block of msg.message.content) if (block.type === "tool_use") turn.openCalls.add(block.id);
    } else if (msg.type === "user" && msg.parent_tool_use_id === null && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (typeof block === "object" && block.type === "tool_result") turn.openCalls.delete(block.tool_use_id);
      }
    }
  };

  const cancelSettle = (turn: AttachedTurn): void => {
    if (turn.settle !== undefined) clearTimeout(turn.settle);
    turn.settle = undefined;
  };

  /**
   * A waiting turn with nothing left to wait for: no background subagent runs, the agent gives
   * no answer and has no tool call open. It settles: if no answer starts in time, it ends.
   */
  const settleIfQuiet = (s: Session, turn: AttachedTurn): void => {
    if (turn.settle !== undefined || turn.answering || turn.openCalls.size > 0) return;
    if (anyBackgroundRunning(s.state.tasks)) return;
    turn.settle = setTimeout(() => {
      turn.settle = undefined;
      if (s.turn === turn) detach(s, turn);
    }, opts.holdSettleMs ?? HOLD_SETTLE_MS);
    turn.settle.unref?.();
  };

  /** One frame from the session's child: to the attached turn, or kept for an unprompted one. */
  const route = (s: Session, msg: SDKMessage): void => {
    if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id !== "") s.sessionId = msg.session_id;
    if (answeredUuids(msg) !== undefined) s.stampsUuids = true;
    // AFT-530 / AFT-541: the suggested next message of the turn that just ended; never a frame of a
    // turn. `SDKPromptSuggestionMessage` exposes no token/cost usage, so Claude's separate
    // suggestion call cannot be added to the chat's usage.
    if (msg.type === "prompt_suggestion") {
      const turnId = s.awaitingSuggestion;
      s.awaitingSuggestion = null;
      if (turnId !== null && s.turn === undefined) {
        try {
          background?.suggestion?.(s.threadId, turnId, msg.suggestion);
        } catch {
          // A failing listener never stops the session.
        }
      }
      if (s.turn === undefined && s.buffer.length === 0) scheduleIdle(s);
      return;
    }
    // The task tracker follows the frames as they arrive, not as a turn's consumer maps them:
    // a quick subagent's end can come before the engine has pulled the frame that started it.
    // With a listener, every signal goes to it now, in arrival order, turn or not: through the
    // turn's stream a start could reach the sidebar after the end the listener already gave, and
    // bring the line back. The mapping then reads the frame as already taken (`MapState.routed`).
    // Without one (a replay), the turn's stream carries them.
    const signal = subagentSignalOf(msg, s.state.tasks);
    if (msg.type === "system") s.state.routed.set(msg, background === undefined ? signal : null);
    if (signal !== null && background !== undefined) notifySubagent(s.threadId, signal);
    // AFT-571: a background shell's start or end goes to the listener (never a turn's event).
    const shell = shellSignalOf(msg, s.state.shells);
    if (shell !== null) {
      try {
        background?.job?.(s.threadId, shell);
      } catch {
        // A failing listener never stops the session.
      }
      if (s.turn === undefined && shell.state !== "running") scheduleIdle(s);
    }
    const turn = s.turn;
    if (turn !== undefined) {
      routeToTurn(s, turn, msg, signal);
      return;
    }
    // Between turns: a subagent's lifecycle changed what keeps the child alive.
    if (signal !== null) {
      scheduleIdle(s);
      return;
    }
    // AFT-603: the rest of a refused answer goes, up to and with its result.
    if (s.discarding) {
      if (msg.type === "result") {
        s.discarding = false;
        scheduleIdle(s);
      }
      return;
    }
    // Anything else between turns (status frames, a background subagent's own steps, a late
    // result) is dropped until the agent itself starts answering.
    if (s.buffer.length === 0 && !opensUnpromptedTurn(msg)) return;
    s.buffer.push(msg);
    if (msg.type === "result") s.unpromptedResults.add(msg);
    if (s.buffer.length > 1) return;
    cancelIdle(s);
    try {
      background?.turn(s.threadId);
    } catch {
      // As above.
    }
  };

  /** Reads the session's child until it exits; then the session is over. */
  const pump = async (s: Session): Promise<void> => {
    let failure: { readonly cause: unknown } | undefined;
    try {
      for await (const msg of s.query) {
        if (s.closed) break;
        route(s, msg);
      }
    } catch (cause) {
      failure = { cause };
    }
    if (s.closed) return;
    // The child exited on its own (a crash, an exit error, the stream's end).
    const turn = s.turn;
    s.turn = undefined;
    if (turn !== undefined) {
      if (failure === undefined) turn.feed.end();
      else turn.feed.fail(failure.cause);
      turn.markEnded();
    }
    closeSession(s);
  };

  /** The session's key: every option that cannot change under a running child, by name. */
  const keyOf = (ctx: TurnContext, env: Options["env"], plainMcp: McpOption): string =>
    JSON.stringify({
      cwd: ctx.cwd,
      accountId: ctx.account.id,
      configDir: ctx.account.configDir,
      model: ctx.model,
      systemPromptAppend: ctx.systemPromptAppend ?? null,
      disallowedTools: ctx.disallowedTools ?? [],
      sandbox: ctx.sandbox,
      env: env ?? null,
      forceAsk: ctx.forceAsk === true,
      ...(ctx.gateAll === true ? { gateAll: true } : {}),
      mcp: plainMcp ?? null,
      turnTools: turnToolsShape(ctx.turnToolServers),
      maxTurns: ctx.maxTurns ?? null,
      suggestNext: ctx.suggestNext === true,
      boardRunPlugins: ctx.boardRunPlugins ?? null,
      boardRunSettings: ctx.boardRunSettings ?? null,
    });

  const startTurn = (ctx: TurnContext): Stream.Stream<AgentEvent, AgentError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The SDK module: `query`, and the in-process servers of the turn's own tools. A replay
        // (`opts.query`) loads it only when the turn has such tools.
        const hasTurnTools = (ctx.turnToolServers?.length ?? 0) > 0;
        const sdk = opts.query === undefined || hasTurnTools ? yield* loadSdk() : undefined;
        const query = opts.query ?? (sdk as SdkModule).query;
        if (ctx.unprompted !== true && ctx.input.text === "" && ctx.input.attachments.length === 0) {
          return yield* Effect.fail(new AgentError({ message: "Nothing to send" }));
        }
        const images = yield* loadAttachments(ctx.input);
        // Asked on every attempt (the stale-resume retry is a new `startTurn`): an edit to
        // `~/.claude.json` reaches the next attempt.
        // Plus this turn's own servers (a Test card's `e2e mcp`), for this turn only.
        // Plus the turn's in-process tool servers (phase 13: `aftermath-board`), this turn only.
        // Task 5b fix round 5: a non-owner's turn (`forceAsk`) gets none of the owner's shared servers.
        const shared = ctx.forceAsk === true ? undefined : yield* sharedMcpFor(opts, ctx.account);
        // MCP servers (Settings): the project's managed servers on an owner chat's turn, over the shared ones.
        const withMcp = withTurnMcp(withProjectMcp(shared, ctx.projectMcpServers), ctx.turnMcpServers);
        return runTurn(query, ctx, images, withMcp, sdk);
      }),
    );

  const runTurn = (
    query: QueryFn,
    ctx: TurnContext,
    images: ReadonlyArray<LoadedAttachment>,
    plainMcp: McpOption,
    sdk: SdkModule | undefined,
  ): Stream.Stream<AgentEvent, AgentError> =>
    Stream.suspend(() => {
      // The fake-API tier never runs the default account: without CLAUDE_CONFIG_DIR the CLI's
      // Keychain item is the owner's real login, and its token would go to the test's listener.
      if (opts.testApi !== undefined) {
        if (!isLoopbackTestApi(opts.testApi)) {
          return Stream.fail(new AgentError({ message: TEST_API_NOT_LOOPBACK_MESSAGE }));
        }
        if (ctx.account.configDir === null) {
          return Stream.fail(new AgentError({ message: TEST_API_DEFAULT_ACCOUNT_MESSAGE }));
        }
      }
      // Ruling R9-3: a policy entry that is not a sound absolute path ends the turn; it is never
      // dropped, and the turn never runs unsandboxed instead.
      if (ctx.sandbox !== null && !policyIsSound(ctx.sandbox)) {
        return reasonEnd("sandbox-unavailable", SANDBOX_UNAVAILABLE_MESSAGE);
      }
      // The server env minus every AFTERMATH_* variable (the token is never in it) and every
      // credential key, plus the account's own CLAUDE_CONFIG_DIR (none for the default account).
      // Rebuilt from `ctx` on every attempt, the stale-resume retry included.
      // A sandboxed card or review turn (C0 trust §2) inherits only the allowlist plus the
      // project's `agentEnvAllow`; an owner chat keeps the denylist.
      // Plus the project environment's vars (cloud spec UX 2; never its secrets, AFT-610): set by the owner, so
      // past the allowlist; stripped names dropped again (`projectEnvFor`).
      // Plus the turn's agent env (final review I2: e2e's telemetry off for all it runs).
      // Plus the host's agent credential (Settings › Agent account: an API key, or Bedrock / Vertex
      // credentials), before the project's own env; a project with its own `ANTHROPIC_API_KEY` gets
      // no host credential at all (`agentCredentialEnvFor`).
      const env: Options["env"] = {
        ...childEnvFor(ctx.account, opts.testApi, childEnvOptionsFor(ctx.agentEnvAllow)),
        ...agentCredentialEnvFor(ctx.agentCredentialEnv, opts.testApi, ctx.projectEnv),
        ...projectEnvFor(ctx.projectEnv, opts.testApi),
        ...ctx.agentEnv,
      };
      const key = keyOf(ctx, env, plainMcp);

      // The thread's open session is reused when nothing it was started with changed and the turn
      // resumes the very session it runs. An unprompted turn is the open session's own work, so it
      // takes that session or nothing (it streams no events, and the engine says so).
      const open = sessions.get(ctx.threadId);
      // AFT-603: what differs from the open session's key, by name (logged on every replacement).
      const changed = open === undefined ? [] : changedKeyParts(open.key, key);
      const openBusy = open !== undefined && !open.closed && (anyRunning(open.state.tasks) || anyShellRunning(open.state.shells));
      // AFT-603: only the prompt text changed. An unprompted turn (the open session's own answer to
      // its finished work) and a session that still runs background work keep the child: a new one
      // would cut that work and lose the answer. Nothing the agent may do differs.
      const softOnly = onlySoftChanges(changed) && (ctx.unprompted === true || openBusy);
      const resumes = ctx.unprompted === true || (ctx.resumeSessionId !== null && open?.sessionId === ctx.resumeSessionId);
      const reusable =
        open !== undefined && !open.closed && open.turn === undefined && (open.key === key || softOnly) && resumes;
      if (reusable && softOnly) {
        logSessionKept(ctx.threadId, `changed: ${changed.join(", ")}; ${openBusy ? "background work running" : "unprompted turn"}`);
      }
      if (ctx.unprompted === true && !reusable) {
        // The thread changed under the session (its sandbox, account, folder, model or servers):
        // its child runs on the old options, which the engine's gate no longer describes, so it
        // must not run a turn. It goes, with its waiting work; the next message resumes the
        // transcript in a new child. AFT-603: never while it still runs other background work:
        // that work would be cut; the session stays until it ends (or the next message).
        if (open !== undefined && !open.closed && open.turn === undefined) {
          if (openBusy) {
            logSessionKept(ctx.threadId, `unprompted turn not run; changed: ${changed.join(", ")}; background work running`);
            dropAnswer(open);
          } else {
            logSessionReplaced(ctx.threadId, `unprompted turn; changed: ${changed.join(", ") || "none"}`);
            closeSession(open);
          }
        }
        return Stream.make({ type: "turn-completed" } as AgentEvent);
      }

      const resuming = ctx.resumeSessionId !== null;
      /** A failure that says the resumed session is gone, while resuming: flagged for the engine. */
      const classify = (message: string, via?: string): AgentError => {
        const resumeNotFound = resuming && RESUME_NOT_FOUND.test(message);
        if (resumeNotFound && via !== undefined) logResumeNotFound(via);
        return new AgentError({ message, ...(resumeNotFound ? { resumeNotFound: true } : {}) });
      };

      let s: Session;
      if (reusable) {
        s = open;
      } else {
        // Something the child was started with changed (account, sandbox, env, folder, model,
        // servers), or it is gone: a new child, which resumes the transcript. A subagent still
        // running in the old one ends with it.
        if (open !== undefined) {
          if (!open.closed) {
            const why =
              open.turn !== undefined
                ? "a turn is still attached"
                : !resumes
                  ? "the turn resumes another session"
                  : `changed: ${changed.join(", ")}`;
            logSessionReplaced(ctx.threadId, `${why}${openBusy ? "; background work cut" : ""}`);
          }
          closeSession(open);
        }
        const created = openSession(query, ctx, key, env, plainMcp, sdk);
        if (!created.ok) return created.stream;
        s = created.session;
      }

      // Attach: the callbacks now answer for this turn.
      cancelIdle(s);
      // AFT-642: an effort changed since the last turn reaches the open child, as `/effort` does.
      if (reusable && sdkEffort(s.ctx.effort) !== sdkEffort(ctx.effort)) {
        try {
          void s.query.applyFlagSettings?.({ effortLevel: sdkEffort(ctx.effort) ?? null })?.catch(() => {
            // A child that cannot switch keeps its effort for this turn.
          });
        } catch {
          // As above.
        }
      }
      s.ctx = ctx;
      s.discarding = false;
      // A new turn: the last one's suggestion, if it still comes, is stale.
      s.awaitingSuggestion = null;
      // The mode is the turn's own (plan or not), set on the open child: switching it between
      // turns must not end the background subagents a new child would.
      if (reusable) {
        try {
          void s.query.setPermissionMode?.(ctx.planMode === true ? "plan" : "default")?.catch(() => {
            // A child that cannot switch keeps its mode; the gate still asks per tool.
          });
        } catch {
          // As above.
        }
      }
      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => {
        markEnded = resolve;
      });
      const uuid = ctx.unprompted === true ? null : randomUUID();
      const turn: AttachedTurn = {
        feed: new Channel<SDKMessage>(),
        uuid,
        ended,
        markEnded,
        hold: ctx.holdForBackground === true,
        waiting: false,
        stopping: false,
        endedOn: undefined,
        heldTerminal: undefined,
        settle: undefined,
        answering: false,
        openCalls: new Set(),
      };
      s.turn = turn;
      // Work the agent started on its own before this turn attached: this turn streams it first.
      const pending = s.buffer;
      s.buffer = [];
      for (const msg of pending) {
        if (s.turn !== turn) break;
        turn.feed.push(msg);
        if (answers(s, turn, msg)) endAt(s, turn, msg);
      }
      // Never after the turn let go (an unprompted turn whose result was already buffered).
      if (uuid !== null && s.turn === turn) s.input.push(promptFor(ctx.input, images, uuid));

      const state = s.state;
      const child = s.child;
      const reportCredential = (notOwnLogin: boolean): void => {
        s.notOwnLogin = notOwnLogin;
        try {
          opts.onCredentialSource?.({
            threadId: ctx.threadId,
            turnId: ctx.turnId,
            accountId: ctx.account.id,
            // The host's own API key (Settings › Agent account) is the owner's chosen credential.
            notOwnLogin: notOwnLogin && ctx.account.configDir !== null && ctx.agentCredentialEnv === undefined,
          });
        } catch {
          // A failing report never fails the turn.
        }
      };
      // A later turn of the session gets no init frame of its own: it ran on the same credential.
      if (reusable && s.notOwnLogin !== undefined) reportCredential(s.notOwnLogin);

      return Stream.fromAsyncIterable(turn.feed, (error) => error).pipe(
        // The SDK's exit error, with the stderr tail its own spawn would have folded in
        // ("No conversation found" for a lost resume arrives there).
        Stream.catch((error) =>
          child.envRefused()
            ? Stream.fail(
                new AgentError({ message: SANDBOX_UNAVAILABLE_MESSAGE, reason: "sandbox-unavailable" }),
              )
            : Stream.fromEffect(
            Effect.promise(() => child.withStderr(errorMessage(error))).pipe(
              Effect.flatMap((message) =>
                Effect.fail(classify(message, RESUME_NOT_FOUND_VIA.exitStderr)),
              ),
            ),
          ),
        ),
        Stream.flatMap((msg) => {
          const mapped = mapSdkMessage(msg, state);
          const loopNotice = followLoopTools(s.loops, mapped as ReadonlyArray<{ readonly type: string }>);
          const out: ReadonlyArray<MapOutput> = loopNotice === null ? mapped : [...mapped, { type: "notice", text: loopNotice }];
          // AFT-587: the init frame names the session's commands; the SDK then gives each its
          // description and argument hint (the composer's "/" menu). A query without it (a
          // replay) keeps the names.
          if (msg.type === "system" && msg.subtype === "init" && typeof s.query.supportedCommands === "function") {
            const full = Stream.fromEffect(
              Effect.promise(() =>
                Promise.race([
                  s.query.supportedCommands(),
                  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), COMMANDS_WAIT_MS).unref()),
                ]).then(
                  (list) => [commandsFromSdk(list, state.skills, state.isProjectCommand)] as MapOutput[],
                  () => [] as MapOutput[],
                ),
              ),
            ).pipe(Stream.flatMap((x) => Stream.fromIterable(x)));
            return Stream.concat(Stream.fromIterable<MapOutput>(out), full);
          }
          // MCP Apps: a tool's view is read while it runs, and its result handed to the view.
          if (s.apps.concerns(out as ReadonlyArray<{ readonly type: string }>)) {
            const events = out.filter((e): e is AgentEvent => e.type !== "credential-source");
            const rest = out.filter((e) => e.type === "credential-source");
            // The frame's events (its tool rows) go out at once; a call's view follows when read.
            return Stream.concat(
              Stream.fromIterable<MapOutput>([...rest, ...s.apps.immediate(events, msg)]),
              Stream.fromEffect(Effect.promise(() => s.apps.views(events))).pipe(
                Stream.flatMap((views) => Stream.fromIterable<MapOutput>(views)),
              ),
            );
          }
          // A result that answers another message (work the agent did on its own, which this
          // turn took over) ends nothing: its usage is kept, its terminal is not.
          if (msg.type !== "result" || msg === turn.endedOn) return Stream.fromIterable<MapOutput>(out);
          // Its own result while it waited for background subagents: the terminal is held back,
          // and emitted at the end unless a later result (the agent's answer) ends the turn.
          const terminal = out.find((e) => e.type === "turn-completed" || e.type === "turn-failed");
          if (terminal !== undefined && answers(s, turn, msg)) turn.heldTerminal = terminal as AgentEvent;
          return Stream.fromIterable(out.filter((e) => e.type !== "turn-completed" && e.type !== "turn-failed"));
        }),
        // A held turn that let go without a later result (its subagents ended and the agent
        // started no answer, or a Stop): its own result's terminal ends it.
        Stream.concat(
          Stream.suspend(() =>
            turn.endedOn === undefined && turn.heldTerminal !== undefined ? Stream.make(turn.heldTerminal) : Stream.empty,
          ),
        ),
        // The credential signal is reported, never emitted: it is not a thread event.
        Stream.filter((out): out is AgentEvent => {
          if (out.type !== "credential-source") return true;
          reportCredential(out.notOwnLogin);
          return false;
        }),
        // An account or sandbox failure ends the turn at once: no more frames are pulled (one
        // attempt, nothing retried), and the session's child goes (`onExit`).
        Stream.takeUntil((event) => event.type === "turn-failed" && event.reason !== undefined),
        Stream.concat(
          Stream.suspend(() => {
            const reason = state.failedWith;
            if (reason === null) return Stream.empty;
            return Stream.fail(
              new AgentError({
                message:
                  reason === "sandbox-unavailable" ? SANDBOX_UNAVAILABLE_MESSAGE : LOGIN_REQUIRED_MESSAGE,
                reason,
              }),
            );
          }),
        ),
        // An error result that says the resumed session is gone becomes the flagged error.
        Stream.mapEffect((event) =>
          event.type === "turn-failed" && classify(event.message).resumeNotFound === true
            ? Effect.fail(classify(event.message, RESUME_NOT_FOUND_VIA.errorResult))
            : Effect.succeed(event),
        ),
        // A spawn refused for its env ends the turn like any sandbox failure: the stored
        // `turn-failed{sandbox-unavailable}`, then the error.
        Stream.catch((error) =>
          child.envRefused() && state.failedWith === null
            ? reasonEnd("sandbox-unavailable", SANDBOX_UNAVAILABLE_MESSAGE)
            : Stream.fail(error),
        ),
        Stream.onExit((exit) =>
          Effect.suspend(() => {
            // Stopped from outside (fiber interrupted), failed, or ended on an account/sandbox
            // reason: the child goes (the next turn starts a new one). A turn that ended on its
            // own result leaves the session open for the next turn and its background work.
            const onReason = state.failedWith !== null;
            const closing = !Exit.isSuccess(exit) || onReason;
            // C1 §8: a card turn's whole tree goes with it. The tree is walked while the child
            // still runs (once it exits, what it spawned is reparented to launchd and cannot be
            // found), so the session closes only after every process in it was signalled. An
            // account or sandbox reason walks it in any chat: the child is SIGKILLed below and
            // cannot end what it spawned itself.
            const endTree = closing && (ctx.cardTurn === true || onReason) ? opts.endProcessTree : undefined;
            // An account or sandbox reason: one attempt only, so the CLI's own retry loop (a 401
            // is retried with backoff) is ended now, not after the SDK's grace (R9-2). SIGKILL,
            // after the tree walk when there is one: before the session closes, so before the
            // turn's terminal is stored, the child can send nothing more. With a walk, the child
            // is frozen (SIGSTOP) first, so its retry timer cannot fire while `ps` runs.
            const killOnReason = (): void => {
              if (onReason) child.killNow();
            };
            if (endTree === undefined) killOnReason();
            else if (onReason) child.freezeNow();
            // The engine stopped pulling (its terminal arrived, or it cut the turn).
            detach(s, turn);
            if (!closing) return Effect.void;
            if (endTree === undefined) return Effect.sync(() => closeSession(s));
            return Effect.promise(() =>
              Promise.resolve()
                .then(() => endTree(ctx.threadId))
                .catch((cause: unknown) => {
                  const name = cause instanceof Error ? cause.name : typeof cause;
                  console.error(`[server] agent claude: process tree not ended (${name})`);
                }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  killOnReason();
                  closeSession(s);
                }),
              ),
            );
          }),
        ),
      );
    });

  /** A new session for `ctx`'s thread, its child spawned and its frames pumped. */
  const openSession = (
    query: QueryFn,
    ctx: TurnContext,
    key: string,
    env: Options["env"],
    plainMcp: McpOption,
    sdk: SdkModule | undefined,
  ): { readonly ok: true; readonly session: Session } | { readonly ok: false; readonly stream: Stream.Stream<AgentEvent, AgentError> } => {
    // ADAPTER_SET_ENV_KEYS enforced on our own env before anything starts (the spawn checks
    // again with the SDK's keys added).
    const ownUnexpected = unexpectedOwnEnvKey(env ?? {});
    if (ownUnexpected !== null) {
      logEnvRefused(ownUnexpected);
      return { ok: false, stream: reasonEnd("sandbox-unavailable", SANDBOX_UNAVAILABLE_MESSAGE) };
    }
    const abort = new AbortController();
    const child = makeTurnProcess(opts, ctx.threadId);
    const input = new Channel<SDKUserMessage>();
    const executable = claudeExecutablePath();
    // Filled below; the callbacks read it once a turn attaches.
    const holder: { session: Session | undefined } = { session: undefined };
    const latest = (): TurnContext => holder.session?.ctx ?? ctx;
    const live = (): TurnContext | undefined => {
      const s = holder.session;
      return s === undefined ? ctx : s.turn === undefined ? undefined : s.ctx;
    };
    const mcpServers =
      sdk === undefined ? plainMcp : withTurnTools(plainMcp, ctx.turnToolServers, sdk, () => latest().turnToolServers);
    const options: Options = {
      cwd: ctx.cwd,
      resume: ctx.resumeSessionId ?? undefined,
      ...(ctx.model === DEFAULT_MODEL_ID ? {} : { model: ctx.model }),
      // AFT-642: the thread's effort; a later turn's change goes to the open child (applyFlagSettings).
      ...(sdkEffort(ctx.effort) === undefined ? {} : { effort: sdkEffort(ctx.effort) }),
      // AFT-612: a board run loads the project's settings, CLAUDE.md and skills and only the
      // plugins the project allowed; never the plugins, hooks, skills or CLAUDE.md of the owner's
      // user config. An owner chat keeps the full setup.
      ...(ctx.boardRunPlugins === undefined
        ? { settingSources: ["user", "project", "local"] satisfies Options["settingSources"] }
        : {
            settingSources: ["project", "local"] satisfies Options["settingSources"],
            plugins: ctx.boardRunPlugins.map((path) => ({ type: "local" as const, path })),
            // The owner's model, its settings and permission rules still apply (the server picked
            // them out of the user settings); the SDK merges the sandbox option into them.
            ...(ctx.boardRunSettings === undefined || Object.keys(ctx.boardRunSettings).length === 0
              ? {}
              : { settings: { ...ctx.boardRunSettings } as Options["settings"] }),
          }),
      // Kanban agent pipeline: a card column's preset is appended to Claude Code's own prompt.
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(ctx.systemPromptAppend === undefined ? {} : { append: ctx.systemPromptAppend }),
      },
      tools: { type: "preset", preset: "claude_code" },
      // AFT-611: what cannot be undone is denied on every turn (deny rules hold past the account's
      // allow rules and auto mode), with the project's own rules; a review run's write tools too
      // (a bare tool name is removed from the model's context).
      disallowedTools: [...new Set([...turnDenyRules(), ...(ctx.disallowedTools ?? [])])],
      // Scheduled tasks: an unattended scheduled chat's turn cap.
      ...(ctx.maxTurns === undefined ? {} : { maxTurns: ctx.maxTurns }),
      // Plan mode: the CLI keeps the agent to reading and planning until `ExitPlanMode` is approved.
      // A later turn of the session sets its own mode (`setPermissionMode`), never a new child.
      permissionMode: ctx.planMode === true ? "plan" : "default",
      canUseTool: makeCanUseTool(live),
      hooks: {
        PreToolUse: [
          { matcher: WRITE_TOOLS_MATCHER, hooks: [makeOutsideCwdHook(latest)] },
          // Task 5b fix round 3 (R2-1): a sandboxed chat's device install always reaches the gate,
          // past any allow rule in the owner's or the project's settings.
          { matcher: DEVICE_INSTALL_MATCHER, hooks: [makeOutsideCwdHook(latest)] },
          // Computer use: access to the owner's apps always reaches the gate (the owner answers app by app).
          { matcher: COMPUTER_ACCESS_MATCHER, hooks: [makeOutsideCwdHook(latest)] },
          { matcher: ADD_REPO_MATCHER, hooks: [makeOutsideCwdHook(latest)] },
          // C0 §2 "Reads": a sandboxed thread's file tools cannot read credential locations.
          ...(ctx.sandbox === null ? [] : [{ matcher: READ_DENY_MATCHER, hooks: [makeReadDenyHook(latest)] }]),
          // Round 4 (R3-3): no matcher, so every tool; only on a remote non-owner's turn.
          ...(ctx.forceAsk === true ? [{ hooks: [makeForceAskHook(latest)] }] : ctx.gateAll === true ? [{ hooks: [gateAllHook] }] : []),
        ],
        // Card agents: a board run's time used of its limit (every tool; a turn with no limit: nothing).
        PostToolUse: [{ hooks: [makeTimeSignalHook(live)] }],
        // AFT-587: what will wake the session later (Claude Code's own /loop), as the CLI lists it
        // when the agent stops: the idle close keeps a session that still has one.
        Stop: [{ hooks: [makeLoopSyncHook(() => sessions.get(ctx.threadId)?.loops)] }],
      },
      includePartialMessages: true,
      // AFT-530: the CLI's own suggested next message after each turn (on the turn's prompt cache).
      ...(ctx.suggestNext === true ? { promptSuggestions: true } : {}),
      // Stop must end the turn, not the background subagents it left running: without this
      // declaration the CLI kills them on an interrupt (it fails closed, as a spared task would
      // otherwise be unstoppable). The sidebar's per-subagent stop (`stopSubagent`, the SDK's
      // `stop_task`) is the affordance it asks for.
      perTaskStopAffordance: true,
      abortController: abort,
      env,
      // Always explicit: `{ enabled: false }` when unsandboxed, so settings.json cannot decide.
      sandbox: sandboxOption(ctx.sandbox, ctx.cwd),
      // Packaged: the unpacked binary, never the asar's copy. Dev: the file the SDK would find.
      ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
      // Every child is recorded (pid, start time) so a server that dies hard leaves it sweepable.
      // A custom spawn changes two SDK launch defaults: no default `--debug-file` (the SDK adds
      // one only for its own spawn), and no `--await-initialize` on a resume (the SDK gates it on
      // its own spawn); the resume probe (phase-8-packaged-agent-spawn) covers a resume's behaviour.
      spawnClaudeCodeProcess: child.spawn,
      // Non-default accounts only: the default account's shared user-scope servers, the
      // account's own same-named ones already dropped (R23). Ruling P10-R27: never in argv.
      // `initialize` delivery sends them over the child's stdin in the SDK's initialize
      // request (the bundled CLI reads it at launch, `--await-initialize`), so their env and
      // header values are not on a command line `ps` shows, no file holds them, and no
      // config size can push the spawn past ARG_MAX (E2BIG).
      ...(mcpServers === undefined ? {} : { mcpServers, mcpServersDelivery: "initialize" as const }),
      // Task 5b fix round 5 (owner ruling): a non-owner's turn loads Aftermath's own servers only,
      // never the account's `.claude.json`, plugin or project `.mcp.json` servers (they run
      // outside the Bash sandbox, as the owner).
      // (`looseForceAskMcp`, the fake-API tier only: the guard below is proven without it.)
      ...(ctx.forceAsk === true && opts.testApi?.looseForceAskMcp !== true ? { strictMcpConfig: true } : {}),
    };

    let q: Query;
    try {
      // Streaming input: the prompt stays open, so the child outlives each turn.
      q = query({ prompt: input, options });
    } catch (error) {
      return { ok: false, stream: Stream.fail(new AgentError({ message: errorMessage(error) })) };
    }
    const session: Session = {
      threadId: ctx.threadId,
      key,
      query: q,
      input,
      abort,
      child,
      // The SDK's usage totals are cumulative per session: each result is differenced against
      // the one before it, the first against the snapshot the resumed session last stored.
      state: { ...makeMapState({ usageBaseline: ctx.usageBaseline, resumed: ctx.resumeSessionId !== null }), isProjectCommand: projectCommandIn(ctx.cwd) },
      apps: makeAppTracker(() => q as unknown as AppQuery),
      ctx,
      turn: undefined,
      buffer: [],
      discarding: false,
      unpromptedResults: new WeakSet(),
      stampsUuids: false,
      sessionId: ctx.resumeSessionId,
      notOwnLogin: undefined,
      closed: false,
      idle: undefined,
      awaitingSuggestion: null,
      loops: makeLoopTracker(),
    };
    holder.session = session;
    sessions.set(ctx.threadId, session);
    // AFT-642: the account's catalog says which efforts each model takes (read once per adapter).
    if (!catalogRead) {
      catalogRead = true;
      try {
        void q.supportedModels?.()?.then(
          (list) => {
            info.models = claudeModelsFromSdk(CLAUDE_MODELS, list);
          },
          () => {
            catalogRead = false;
          },
        );
      } catch {
        catalogRead = false;
      }
    }
    void pump(session);
    return { ok: true, session };
  };

  /**
   * Stops the running turn, never the session: the CLI's interrupt ends the main agent's turn
   * (with a result). A background subagent goes on in the open child only because the session
   * declares `perTaskStopAffordance` (without it the CLI kills every background task on an
   * interrupt); each one is stopped on its own (`stopSubagent`). If the turn has not let go within
   * the deadline, the child is closed after all (its subagents end with it).
   */
  const interrupt = (threadId: string): Effect.Effect<void> =>
    Effect.promise(async () => {
      const s = sessions.get(threadId);
      const turn = s?.turn;
      if (s === undefined || turn === undefined) return;
      // A turn waiting for its background subagents ends now (they go on, and an answer the agent
      // was giving them is interrupted); one still working ends on the result the interrupt
      // brings, whatever still runs.
      turn.stopping = true;
      if (turn.waiting) {
        detach(s, turn);
        s.query.interrupt().catch(() => {
          // Nothing of this turn is left to stop.
        });
        return;
      }
      // The deadline counts from the request, so a hung interrupt() cannot stall it.
      const deadline = sleep(INTERRUPT_ABORT_AFTER_MS);
      s.query.interrupt().catch(() => {
        // The close below covers a failed interrupt.
      });
      const endedInTime = await Promise.race([turn.ended.then(() => true), deadline.done]);
      deadline.cancel();
      if (!endedInTime) closeSession(s);
    });

  /**
   * Git panel part 2 §S6: one-shot text (the ✨ commit message). No tools, no setting sources, one
   * turn, no session persisted, a temp cwd; the account's own env as for a chat turn. 90 s cap.
   */
  const draftText = (req: DraftTextRequest): Effect.Effect<string, AgentError> =>
    Effect.gen(function* () {
      if (opts.testApi !== undefined && req.account.configDir === null) {
        return yield* Effect.fail(new AgentError({ message: TEST_API_DEFAULT_ACCOUNT_MESSAGE }));
      }
      const query = opts.query ?? (yield* loadSdk()).query;
      const executable = claudeExecutablePath();
      const env: Options["env"] = {
        ...childEnvFor(req.account, opts.testApi, childEnvOptionsFor(undefined)),
        ...agentCredentialEnvFor(req.agentCredentialEnv, opts.testApi, req.projectEnv),
        ...projectEnvFor(req.projectEnv ?? {}, opts.testApi),
      };
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const abort = new AbortController();
          const stop = () => abort.abort();
          signal.addEventListener("abort", stop, { once: true });
          const timer = setTimeout(stop, DRAFT_TIMEOUT_MS);
          try {
            const q = query({
              prompt: req.prompt,
              options: {
                cwd: tmpdir(),
                model: req.model,
                tools: [],
                maxTurns: 1,
                persistSession: false,
                settingSources: [],
                systemPrompt: req.system,
                abortController: abort,
                env,
                sandbox: sandboxOption(null),
                ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
              },
            });
            for await (const msg of q) {
              if (msg.type !== "result") continue;
              if (typeof msg.total_cost_usd === "number" && msg.total_cost_usd > 0) req.onCost?.(msg.total_cost_usd);
              if (msg.subtype === "success" && typeof msg.result === "string") return msg.result;
              throw new Error(`the draft ended without text (${msg.subtype})`);
            }
            throw new Error("the draft ended without a result");
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
          }
        },
        catch: (error) => new AgentError({ message: errorMessage(error) }),
      });
    });

  /**
   * UI 3: the account's plan limits without a turn. Starts the CLI in streaming-input mode, sends
   * no message (no model call, nothing billed), asks the SDK's experimental usage request (the
   * data behind `/usage`, transcript scan skipped), then closes. 30 s cap.
   */
  const planUsage = (account: AccountContext): Effect.Effect<PlanUsageReport, AgentError> =>
    Effect.gen(function* () {
      if (opts.testApi !== undefined && account.configDir === null) {
        return yield* Effect.fail(new AgentError({ message: TEST_API_DEFAULT_ACCOUNT_MESSAGE }));
      }
      const query = opts.query ?? (yield* loadSdk()).query;
      const executable = claudeExecutablePath();
      const env: Options["env"] = childEnvFor(account, opts.testApi, childEnvOptionsFor(undefined));
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const abort = new AbortController();
          const stop = () => abort.abort();
          signal.addEventListener("abort", stop, { once: true });
          const timer = setTimeout(stop, PLAN_USAGE_TIMEOUT_MS);
          // Never yields: the session stays open for the control request and sends no message.
          const input = new Channel<SDKUserMessage>();
          const q = query({
            prompt: input,
            options: {
              cwd: tmpdir(),
              tools: [],
              persistSession: false,
              settingSources: [],
              abortController: abort,
              env,
              sandbox: sandboxOption(null),
              ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
            },
          });
          try {
            const ask = (q as Query & { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (o: { skipBehaviors: boolean }) => Promise<unknown> })
              .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
            if (typeof ask !== "function") throw new Error("this Claude Code version cannot report usage without a turn");
            const aborted = new Promise<never>((_, reject) =>
              abort.signal.addEventListener("abort", () => reject(new Error("the usage check timed out")), { once: true }),
            );
            const askPromise = ask.call(q, { skipBehaviors: true });
            // Prevent unhandled rejection when timeout/abort wins the race and `finally` closes `q`.
            askPromise.catch(() => {});
            return planUsageFromSdk(await Promise.race([askPromise, aborted]));
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
            input.end();
            q.close();
          }
        },
        catch: (error) => new AgentError({ message: errorMessage(error) }),
      });
    });

  /** The model list without a turn: the CLI starts, gets no message (nothing billed), and closes. */
  const refreshModels = async (account: AccountContext): Promise<void> => {
    // The fake-API tier never runs the default account.
    if (opts.testApi !== undefined) return;
    const query = opts.query ?? (await Effect.runPromise(loadSdk())).query;
    const executable = claudeExecutablePath();
    const abort = new AbortController();
    const input = new Channel<SDKUserMessage>();
    const q = query({
      prompt: input,
      options: {
        cwd: tmpdir(),
        tools: [],
        persistSession: false,
        settingSources: [],
        abortController: abort,
        env: childEnvFor(account, undefined, childEnvOptionsFor(undefined)),
        sandbox: sandboxOption(null),
        ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude did not list its models")), PLAN_USAGE_TIMEOUT_MS);
      });
      const asked = q.supportedModels();
      // The deadline may win, and the close below then rejects it.
      asked.catch(() => {});
      info.models = claudeModelsFromSdk(CLAUDE_MODELS, await Promise.race([asked, late]));
      catalogRead = true;
    } finally {
      clearTimeout(timer);
      input.end();
      q.close();
      abort.abort();
    }
  };

  return {
    get info(): AgentInfo {
      return info;
    },
    refreshModels,
    startTurn,
    draftText,
    planUsage,
    interrupt,
    accountRecipe: claudeAccountRecipe,
    limitsHosts: true,
    onBackground: (listener) => {
      background = listener;
    },
    stopSubagent: (threadId, taskId) =>
      Effect.promise(async () => {
        const s = sessions.get(threadId);
        if (s === undefined || s.closed || s.state.tasks.get(taskId)?.running !== true) return;
        try {
          // Its `task_notification` (stopped) ends its line.
          await s.query.stopTask(taskId);
        } catch {
          // Already ended, or the child is gone (its end signals come from the close).
        }
      }),
    closeThread: (threadId) => {
      const s = sessions.get(threadId);
      if (s !== undefined) closeSession(s);
    },
    closeAccount: (accountId) => {
      for (const s of [...sessions.values()]) if (s.ctx.account.id === accountId) closeSession(s);
    },
    closeAll: () => {
      for (const s of [...sessions.values()]) closeSession(s);
    },
    pendingTurn: (threadId) => {
      const s = sessions.get(threadId);
      return s !== undefined && !s.closed && s.turn === undefined && s.buffer.length > 0;
    },
    backgroundRunning: (threadId) => {
      const s = sessions.get(threadId);
      return s !== undefined && !s.closed && (anyRunning(s.state.tasks) || anyShellRunning(s.state.shells));
    },
    dropPendingTurn: (threadId) => {
      const s = sessions.get(threadId);
      if (s !== undefined) dropAnswer(s);
    },
  };
};

/**
 * The options `replaySdkFrames` hands a frames builder: the fields an echo turn reports, taken
 * from the exact object the adapter passed to `query()`.
 */
export interface ReplayedOptions {
  readonly sandbox: Options["sandbox"] | undefined;
  readonly env: Options["env"] | undefined;
  readonly settingSources: Options["settingSources"] | undefined;
  readonly mcpServers: Options["mcpServers"] | undefined;
  /** The option's in-process (SDK) servers by name, with their tool names; null without any. */
  readonly sdkMcp: Readonly<Record<string, ReadonlyArray<string>>> | null;
  /** The `systemPrompt` option's `append` (a card column's preset); null without one. */
  readonly systemPromptAppend: string | null;
  /** The `disallowedTools` option; null without one. */
  readonly disallowedTools: string[] | null;
  /** AFT-642: the `effort` option; null without one. */
  readonly effort: string | null;
}

export interface ReplayOptions {
  /** Forwarded to the replay adapter (`ClaudeAdapterOptions.onCredentialSource`). */
  readonly onCredentialSource?: (signal: CredentialSource) => void;
  /** Forwarded to the replay adapter (`ClaudeAdapterOptions.sharedMcpServers`). */
  readonly sharedMcpServers?: ClaudeAdapterOptions["sharedMcpServers"];
}

/**
 * The echo view of the adapter's real options: the serializable `mcpServers` entries as they
 * are (an SDK entry holds a live server instance, so it is reported as its tool names instead).
 */
const replayedOptions = (options: Options | undefined): ReplayedOptions => {
  const all = options?.mcpServers;
  let plain: Record<string, McpServerConfig> | undefined;
  let sdkMcp: Record<string, ReadonlyArray<string>> | null = null;
  for (const name of Object.keys(all ?? {})) {
    const config = (all as Record<string, McpServerConfig>)[name] as McpServerConfig;
    const tools = turnToolNamesOf(config);
    if (config.type === "sdk") {
      sdkMcp ??= {};
      sdkMcp[name] = tools ?? [];
    } else {
      plain ??= {};
      plain[name] = config;
    }
  }
  return {
    sandbox: options?.sandbox,
    env: options?.env,
    settingSources: options?.settingSources,
    mcpServers: plain,
    sdkMcp,
    systemPromptAppend: systemPromptAppendOf(options?.systemPrompt),
    disallowedTools: options?.disallowedTools === undefined ? null : [...options.disallowedTools],
    effort: options?.effort ?? null,
  };
};

const systemPromptAppendOf = (prompt: Options["systemPrompt"]): string | null =>
  typeof prompt === "object" && prompt !== null && !Array.isArray(prompt) && prompt.type === "preset"
    ? (prompt.append ?? null)
    : null;

/** Yields between replayed frames, so a Stop can land mid-turn as it would on a live stream. */
const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * E2E only (the scripted agent's `sdkFrames` fixtures, never a packaged app): one turn of this
 * adapter whose SDK `query()` replays `frames`, raw SDK messages recorded in the SDK's own
 * shapes. The frames run through the adapter's real mapping (`mapSdkMessage`): the cumulative
 * differencing, the drop rules, `conversation_reset` and every rate-limit conversion. The
 * frames are not validated: they are the test's own recordings.
 *
 * `frames` may be a builder of the options the adapter really built (the `echoOptions` fixture,
 * spec R9 tier a): the replayed `query()` receives the adapter's own `options` object, so what
 * an echo turn prints is what the SDK would get.
 */
export const replaySdkFrames = (
  ctx: TurnContext,
  frames: ReadonlyArray<unknown> | ((options: ReplayedOptions) => ReadonlyArray<unknown>),
  replayOpts: ReplayOptions = {},
): Stream.Stream<AgentEvent, AgentError> => {
  const query: QueryFn = ({ options }) => {
    const signal = options?.abortController?.signal;
    const played =
      typeof frames === "function"
        ? frames(replayedOptions(options))
        : frames;
    async function* replay(): AsyncGenerator<SDKMessage, void> {
      for (const frame of played) {
        if (signal?.aborted === true) return;
        await nextTick();
        yield frame as SDKMessage;
      }
    }
    const q = replay();
    const interrupt = async (): Promise<void> => {
      await q.return(undefined);
    };
    return Object.assign(q, { interrupt }) as unknown as Query;
  };
  return makeClaudeAdapter({
    query,
    ...(replayOpts.onCredentialSource === undefined
      ? {}
      : { onCredentialSource: replayOpts.onCredentialSource }),
    ...(replayOpts.sharedMcpServers === undefined
      ? {}
      : { sharedMcpServers: replayOpts.sharedMcpServers }),
  }).startTurn(ctx);
};
