import {
  AgentError,
  CLAUDE_MODELS,
  DEFAULT_MODEL_ID,
  DEVICE_INSTALL_TOOL,
  QUESTION_TOOL,
  PLAN_TOOL,
  READ_ONLY_TOOLS,
  foreignMcpCall,
  type AccountContext,
  type AgentAdapter,
  type AgentEvent,
  type ApproveOutcome,
  type TurnAttachment,
  type TurnContext,
  type TurnInput,
} from "@aftermath/contracts";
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
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, sep } from "node:path";
import { Effect, Exit, Stream, type Schema } from "effect";
import {
  childEnvFor,
  claudeAccountRecipe,
  isLoopbackTestApi,
  unexpectedOwnEnvKey,
  unexpectedSpawnEnvKey,
  withoutPrivateEnv,
  type TestApi,
} from "./account-env.js";
import { LOGIN_REQUIRED_MESSAGE, makeMapState, mapSdkMessage } from "./map-messages.js";
import { SANDBOX_UNAVAILABLE_MESSAGE, policyIsSound, sandboxOption } from "./sandbox-option.js";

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
  FAKE_API_KEY,
  childEnvFor,
  claudeAccountRecipe,
  isLoopbackTestApi,
  type TestApi,
} from "./account-env.js";
import { withTurnMcp } from "./mcp-option.js";
import { turnToolNamesOf, withTurnTools } from "./board-tools-option.js";
export { turnToolNamesOf, withTurnTools } from "./board-tools-option.js";
export { buildMcpOption, type SharedMcpServers, withTurnMcp } from "./mcp-option.js";
export {
  SANDBOX_NETWORK,
  SANDBOX_UNAVAILABLE_MESSAGE,
  policyIsSound,
  sandboxOption,
  sandboxPathShapeIssue,
} from "./sandbox-option.js";

/** How long `interrupt` waits for the stream to end before it aborts the subprocess. */
const INTERRUPT_ABORT_AFTER_MS = 5_000;

/** Write tools whose target path the outside-cwd guard inspects. */
const WRITE_TOOLS_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";

/** The device install tool (Task 5b): its full name, anchored (a PreToolUse matcher is a pattern). */
const DEVICE_INSTALL_MATCHER = `^${DEVICE_INSTALL_TOOL}$`;

const DENY_MESSAGE = "The user denied this action.";

/** The turn's failure when the SDK package (or its native binary's loader) cannot be imported. */
export const SDK_UNAVAILABLE_MESSAGE = "Claude Agent SDK not available";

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

/** The test-API tier refuses these turns before anything is spawned (fixed copy, no paths). */
const TEST_API_DEFAULT_ACCOUNT_MESSAGE = "The test API mode never runs the default account";
const TEST_API_NOT_LOOPBACK_MESSAGE = "The test API URL is not a loopback address";

/** The SDK's platform package holding the native CLI: arm64 macOS is the one packaged target. */
const CLAUDE_PLATFORM = { platform: "darwin", arch: "arm64" } as const;
const CLAUDE_PLATFORM_PACKAGE = "@anthropic-ai/claude-agent-sdk-darwin-arm64";
const CLAUDE_BINARY_NAME = "claude";
const ASAR_SEGMENT = `${sep}app.asar${sep}`;
const UNPACKED_SEGMENT = `${sep}app.asar.unpacked${sep}`;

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
export const claudeExecutablePath = (): string | undefined => {
  if (claudePath !== undefined) return claudePath;
  if (process.platform !== CLAUDE_PLATFORM.platform || process.arch !== CLAUDE_PLATFORM.arch) {
    return undefined;
  }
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

interface RunningTurn {
  readonly query: Query;
  readonly abort: AbortController;
  /** Resolves once the turn's stream has ended, whatever the cause. */
  readonly ended: Promise<void>;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);


/** A client-supplied name made safe for a one-line, quoted prompt entry. */
// eslint-disable-next-line no-control-regex
const safeName = (name: string): string => name.replace(/["\u0000-\u001f\u007f]/g, "");

/** An image attachment with its bytes read (base64), ready to become an image block. */
interface LoadedImage {
  readonly mime: Extract<TurnAttachment["mime"], `image/${string}`>;
  readonly data: string;
}

/**
 * Reads every image attachment's stored bytes at turn start. A failure names the
 * attachment, never its path.
 */
const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const isImageMime = (mime: string): mime is LoadedImage["mime"] =>
  (IMAGE_MIMES as ReadonlyArray<string>).includes(mime);

const loadImages = (input: TurnInput): Effect.Effect<ReadonlyArray<LoadedImage>, AgentError> =>
  Effect.forEach(
    input.attachments.filter((a) => a.kind === "image"),
    (a) =>
      Effect.tryPromise({
        try: async (): Promise<LoadedImage> => {
          if (!isImageMime(a.mime)) throw new Error("not an image type");
          return { mime: a.mime, data: (await readFile(a.path)).toString("base64") };
        },
        catch: () => new AgentError({ message: `Could not read attachment ${a.name}` }),
      }),
  );

/**
 * Images first (the Messages API recommendation), then one text block with the
 * message text and a path line per video (Claude has no video block). Never an empty
 * text block: the API rejects it.
 */
async function* promptFor(
  input: TurnInput,
  images: ReadonlyArray<LoadedImage>,
): AsyncGenerator<SDKUserMessage> {
  const content: Array<
    | { type: "text"; text: string }
    | {
        type: "image";
        source: { type: "base64"; media_type: LoadedImage["mime"]; data: string };
      }
  > = images.map((i) => ({
    type: "image",
    source: { type: "base64", media_type: i.mime, data: i.data },
  }));
  const lines = [
    ...(input.text === "" ? [] : [input.text]),
    ...input.attachments
      .filter((a) => a.kind === "video")
      .map((a) => `[Attached video "${safeName(a.name)}": ${a.path}]`),
  ];
  if (lines.length > 0) content.push({ type: "text", text: lines.join("\n") });
  yield {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

const makeCanUseTool =
  (ctx: TurnContext): CanUseTool =>
  async (name, input, { toolUseID, signal, blockedPath }) => {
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

/** A plan the owner did not approve, with no word on what to change. */
const PLAN_NOT_APPROVED_MESSAGE =
  "The user did not approve the plan. Stay in plan mode and ask what they would like changed.";

/** A question the owner skipped (or one nobody could answer: the turn ended first). */
const QUESTION_SKIPPED_MESSAGE =
  "The user skipped these questions. Continue with your best judgement, or ask again in plain text if you cannot.";

/** Forces `canUseTool` for writes outside the cwd, even past the owner's allow rules. */
const makeOutsideCwdHook =
  (ctx: TurnContext): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    let outside: boolean;
    try {
      outside = ctx.isOutsideCwd(input.tool_name, input.tool_input);
    } catch {
      outside = true; // fail closed: a throwing check still forces the prompt
    }
    if (!outside) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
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
  (ctx: TurnContext): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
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
   * The fake-API tier (server test mode, never packaged): the real CLI against a loopback
   * stand-in with the fake key. Default-account turns are refused (the owner's Keychain item).
   */
  readonly testApi?: TestApi;
  /** Where the turn's credential came from (the init frame), per turn. Never a stored event. */
  readonly onCredentialSource?: (signal: CredentialSource) => void;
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
   * SIGTERMs the live child now, without the SDK's stdin-EOF grace: an account or sandbox failure
   * ends the attempt at once (R9-2), and the CLI must not send its own retries in the meantime.
   */
  readonly killNow: () => void;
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

  const killNow = (): void => {
    const child = live;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  };

  return { spawn: spawnChild, withStderr, envRefused: () => refused, killNow };
};

export const makeClaudeAdapter = (opts: ClaudeAdapterOptions = {}): AgentAdapter => {
  const running = new Map<string, RunningTurn>();

  const startTurn = (ctx: TurnContext): Stream.Stream<AgentEvent, AgentError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The SDK module: `query`, and the in-process servers of the turn's own tools. A replay
        // (`opts.query`) loads it only when the turn has such tools.
        const hasTurnTools = (ctx.turnToolServers?.length ?? 0) > 0;
        const sdk = opts.query === undefined || hasTurnTools ? yield* loadSdk() : undefined;
        const query = opts.query ?? (sdk as SdkModule).query;
        if (ctx.input.text === "" && ctx.input.attachments.length === 0) {
          return yield* Effect.fail(new AgentError({ message: "Nothing to send" }));
        }
        const images = yield* loadImages(ctx.input);
        // Asked on every attempt (the stale-resume retry is a new `startTurn`): an edit to
        // `~/.claude.json` reaches the next attempt.
        // Plus this turn's own servers (a Test card's `e2e mcp`), for this turn only.
        // Plus the turn's in-process tool servers (phase 13: `aftermath-board`), this turn only.
        // Task 5b fix round 5: a non-owner's turn (`forceAsk`) gets none of the owner's shared servers.
        const shared = ctx.forceAsk === true ? undefined : yield* sharedMcpFor(opts, ctx.account);
        const withMcp = withTurnMcp(shared, ctx.turnMcpServers);
        const mcpServers = sdk === undefined ? withMcp : withTurnTools(withMcp, ctx.turnToolServers, sdk);
        return runTurn(query, ctx, images, mcpServers);
      }),
    );

  const runTurn = (
    query: QueryFn,
    ctx: TurnContext,
    images: ReadonlyArray<LoadedImage>,
    mcpServers: McpOption,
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
      const resuming = ctx.resumeSessionId !== null;
      /** A failure that says the resumed session is gone, while resuming: flagged for the engine. */
      const classify = (message: string, via?: string): AgentError => {
        const resumeNotFound = resuming && RESUME_NOT_FOUND.test(message);
        if (resumeNotFound && via !== undefined) logResumeNotFound(via);
        return new AgentError({ message, ...(resumeNotFound ? { resumeNotFound: true } : {}) });
      };
      const abort = new AbortController();
      const child = makeTurnProcess(opts, ctx.threadId);
      const executable = claudeExecutablePath();
      const options: Options = {
        cwd: ctx.cwd,
        resume: ctx.resumeSessionId ?? undefined,
        ...(ctx.model === DEFAULT_MODEL_ID ? {} : { model: ctx.model }),
        settingSources: ["user", "project", "local"],
        // Kanban agent pipeline: a card column's preset is appended to Claude Code's own prompt.
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          ...(ctx.systemPromptAppend === undefined ? {} : { append: ctx.systemPromptAppend }),
        },
        tools: { type: "preset", preset: "claude_code" },
        // A review run's write tools are removed from the model's context.
        ...(ctx.disallowedTools?.length ? { disallowedTools: [...ctx.disallowedTools] } : {}),
        // Plan mode: the CLI keeps the agent to reading and planning until `ExitPlanMode` is approved.
        permissionMode: ctx.planMode === true ? "plan" : "default",
        canUseTool: makeCanUseTool(ctx),
        hooks: {
          PreToolUse: [
            { matcher: WRITE_TOOLS_MATCHER, hooks: [makeOutsideCwdHook(ctx)] },
            // Task 5b fix round 3 (R2-1): a sandboxed chat's device install always reaches the gate,
            // past any allow rule in the owner's or the project's settings.
            { matcher: DEVICE_INSTALL_MATCHER, hooks: [makeOutsideCwdHook(ctx)] },
            // Round 4 (R3-3): no matcher, so every tool; only on a remote non-owner's turn.
            ...(ctx.forceAsk === true ? [{ hooks: [makeForceAskHook(ctx)] }] : []),
          ],
        },
        includePartialMessages: true,
        abortController: abort,
        // The server env minus every AFTERMATH_* variable (the token is never in it) and every
        // credential key, plus the account's own CLAUDE_CONFIG_DIR (none for the default account).
        // Rebuilt from `ctx` on every attempt, the stale-resume retry included.
        // Plus the turn's agent env (final review I2: e2e's telemetry off for all it runs).
        env: { ...childEnvFor(ctx.account, opts.testApi), ...ctx.agentEnv },
        // Always explicit: `{ enabled: false }` when unsandboxed, so settings.json cannot decide.
        sandbox: sandboxOption(ctx.sandbox),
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

      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => {
        markEnded = resolve;
      });

      // ADAPTER_SET_ENV_KEYS enforced on our own env before anything starts (the spawn checks
      // again with the SDK's keys added).
      const ownUnexpected = unexpectedOwnEnvKey(options.env ?? {});
      if (ownUnexpected !== null) {
        logEnvRefused(ownUnexpected);
        return reasonEnd("sandbox-unavailable", SANDBOX_UNAVAILABLE_MESSAGE);
      }

      let q: Query;
      try {
        q = query({ prompt: promptFor(ctx.input, images), options });
      } catch (error) {
        return Stream.fail(classify(errorMessage(error)));
      }
      const turn: RunningTurn = { query: q, abort, ended };
      running.set(ctx.threadId, turn);

      // The SDK's usage totals are cumulative per session: the turn is differenced against this baseline.
      const state = makeMapState({ usageBaseline: ctx.usageBaseline, resumed: resuming });
      const reportCredential = (notOwnLogin: boolean): void => {
        try {
          opts.onCredentialSource?.({
            threadId: ctx.threadId,
            turnId: ctx.turnId,
            accountId: ctx.account.id,
            notOwnLogin: notOwnLogin && ctx.account.configDir !== null,
          });
        } catch {
          // A failing report never fails the turn.
        }
      };
      return Stream.fromAsyncIterable(q, (error) => error).pipe(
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
        Stream.flatMap((msg) => Stream.fromIterable(mapSdkMessage(msg, state))),
        // The credential signal is reported, never emitted: it is not a thread event.
        Stream.filter((out): out is AgentEvent => {
          if (out.type !== "credential-source") return true;
          reportCredential(out.notOwnLogin);
          return false;
        }),
        // An account or sandbox failure ends the turn at once: no more frames are pulled (one
        // attempt, nothing retried). The child goes because ending the pull returns the SDK's
        // message generator, whose `finally` runs its cleanup (the engine's own `takeUntil` stops
        // at this `turn-failed`, so the error below is reached only by a consumer that keeps
        // pulling); `onExit` also aborts once a reason failure was seen.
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
          Effect.sync(() => {
            // Stopped from outside (fiber interrupted), failed, or ended on an account/sandbox
            // reason: make sure the subprocess goes.
            const mustAbort = !Exit.isSuccess(exit) || state.failedWith !== null;
            // An account or sandbox reason: one attempt only, so the CLI's own retry loop (a 401
            // is retried with backoff) is ended now, not after the SDK's grace (R9-2).
            if (state.failedWith !== null) child.killNow();
            if (mustAbort && !abort.signal.aborted) abort.abort();
            if (running.get(ctx.threadId) === turn) running.delete(ctx.threadId);
            markEnded();
          }),
        ),
      );
    });

  const interrupt = (threadId: string): Effect.Effect<void> =>
    Effect.promise(async () => {
      const turn = running.get(threadId);
      if (turn === undefined) return;
      // The deadline counts from the request, so a hung interrupt() cannot stall it.
      const deadline = sleep(INTERRUPT_ABORT_AFTER_MS);
      turn.query.interrupt().catch(() => {
        // The abort deadline below covers a failed interrupt.
      });
      const endedInTime = await Promise.race([turn.ended.then(() => true), deadline.done]);
      deadline.cancel();
      if (!endedInTime) turn.abort.abort();
    });

  return {
    info: { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: false },
    startTurn,
    interrupt,
    accountRecipe: claudeAccountRecipe,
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
