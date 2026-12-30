/*
 * The Codex adapter: drives OpenAI's `codex app-server` (JSON-RPC over stdio) behind Aftermath's
 * `AgentAdapter` contract. One app-server child per Aftermath thread, kept between turns (its
 * Codex thread id is the thread's session id, so a restart resumes it with `thread/resume`).
 *
 * Credentials: the account's `CODEX_HOME` holds Codex's own login (`codex login`, run by the
 * account service in a terminal); Aftermath never reads it. An API-key account's key (sealed by
 * the server, opened per spawn) reaches the app-server only in its env (`API_KEY_ENV`), read
 * through a per-thread model provider (`apiKeyConfig`): Codex never writes it to `CODEX_HOME`, and
 * the commands Codex runs do not inherit it. Never logged or put in an event or request.
 *
 * Tools: every Codex command and file change Codex wants approved comes to the server's gate
 * (`ctx.approve`), which decides by the thread's mode and rules as it does for Claude
 * (`codexPolicy`). Codex's own sandbox confines what it runs to the turn's sandbox policy, as a
 * per-thread permission profile (write roots, read denies).
 */
import { type DefaultModel, defaultModelNotice, readDefaultModel } from "./default-model.js";
import { assertHostFilterOn, assertHostsNotWidened } from "./host-limit.js";
import { codexBuiltinRequest, codexCommandsSignal, codexPromptsDir, expandCodexPrompt } from "./prompts.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccountContext,
  type AccountRecipe,
  AgentError,
  type AgentAdapter,
  type AgentBackgroundListener,
  type AgentEvent,
  type AgentInfo,
  type AgentModel,
  DEFAULT_MODEL_ID,
  effortFor,
  type ApproveOutcome,
  isAccountStrippedEnvKey,
  isAgentChildDeniedEnvKey,
  type PlanUsageReport,
  PRIVATE_ENV_PREFIX,
  SANDBOX_ENV_KEYS,
  type TurnContext,
} from "@aftermath/contracts";
import { Effect, type Schema, Stream } from "effect";
import {
  CODEX_PROFILE,
  codexPolicy,
  commandAsk,
  commandEscalation,
  fileChangeAsk,
  fileChangeEscalation,
  rateLimitSignals,
  TurnMapper,
} from "./map.js";
import {
  type ApprovalDecision,
  CLIENT_NAME,
  CLIENT_TITLE,
  COMMAND_APPROVAL,
  type CodexAccount,
  type CommandApprovalParams,
  FILE_CHANGE_APPROVAL,
  type FileChangeApprovalParams,
  type ModelInfo,
  type ModelListResult,
  type RateLimitSnapshot,
  type ThreadStartParams,
  type ThreadStartResult,
  type TurnStartParams,
  type UserInput,
} from "./protocol.js";
import { RpcClient, RpcError, stdioTransport, type Transport } from "./rpc.js";
import { aftermathUpstreams, type BridgeUpstream, type FetchLike, type StdioSpawner, type UpstreamChildHooks } from "./mcp-proxy.js";
import { startToolBridge, type ToolBridge } from "./tool-bridge.js";
import { pickSmallModel, runSuggestion, type SideCall, suggestionThreadParams, suggestPrompt } from "./suggest.js";

export * from "./map.js";
export * from "./protocol.js";
export { RpcClient, RpcError, type Transport } from "./rpc.js";
export * from "./history.js";
export * from "./prompts.js";
// The loopback MCP bridge and Aftermath's proxied servers, shared with the ACP client.
export { type BridgeGate, startToolBridge, type ToolBridge } from "./tool-bridge.js";
export { aftermathUpstreams, type BridgeUpstream, type FetchLike, type StdioSpawner, type UpstreamChildHooks } from "./mcp-proxy.js";

export const CODEX_HOME_ENV = "CODEX_HOME";
/**
 * Env keys that would point Codex at another credential than the account's own: stripped from
 * every Codex child, account terminal and login check (the account adds its own `CODEX_HOME`).
 */
export const CODEX_CREDENTIAL_ENV_KEYS = ["CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"] as const;
/** The Codex CLI's executable (on PATH; Settings offers to install it when missing). */
export const CODEX_COMMAND = "codex";

export const codexAccountRecipe: AccountRecipe = {
  env: (account: AccountContext): Record<string, string> =>
    account.configDir === null ? {} : { [CODEX_HOME_ENV]: account.configDir },
  authArgv: (action) => (action === "status" ? ["login", "status"] : action === "login-code" ? null : [action]),
  // Instructions and prompts only: never `auth.json`, never `config.toml` (it can hold secrets).
  sharedEntries: ["AGENTS.md", "prompts"],
};

export const CODEX_INFO: AgentInfo = {
  id: "codex",
  label: "Codex",
  models: [{ id: "default", label: "Default" }],
  scripted: false,
};

/** A spawned app-server: its line transport and pid (absent for an in-process fake). */
export interface CodexChild {
  readonly transport: Transport;
  readonly pid?: number;
}

export interface SpawnRequest {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface CodexAdapterOptions {
  /** How long a turn waits for the read behind "Default" (tests shorten it). */
  readonly catalogWaitMs?: number;
  /** Starts an app-server; the default runs `codex app-server`. Tests pass a fake. */
  readonly spawnServer?: (req: SpawnRequest) => CodexChild;
  /** The account's sealed OpenAI API key, or null for a CLI-login account. Never logged. */
  readonly apiKey?: (account: AccountContext) => Promise<string | null>;
  readonly version?: string;
  readonly onChildSpawned?: (pid: number, threadId: string) => void;
  readonly onChildExited?: (pid: number) => void;
  /** A card turn's failure ends the thread's whole process tree. */
  readonly endProcessTree?: (threadId: string) => Promise<void>;
  /** Starts a proxied stdio MCP server (tests pass a fake). */
  readonly mcpSpawner?: StdioSpawner;
  /** Dials a proxied HTTP MCP server (tests pass a fake). */
  readonly mcpFetch?: FetchLike;
  /** Awaited before each turn and check (the CLI may be being replaced by its updater). */
  readonly beforeSpawn?: () => Promise<void>;
  /** The process env the child env is built from (tests). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/**
 * The child's env: the denylist path (the owner's env) on an owner chat; on a sandboxed card or
 * review turn (`agentEnvAllow` present) an allowlist, as for Claude (C0 trust §2). On both, the
 * names no agent child inherits are dropped, as from Claude's (`isAgentChildDeniedEnvKey`: every
 * `AFTERMATH_*` setting, every stripped credential and routing key, every inherited `GIT_*` but
 * `GIT_EXEC_PATH`), and Codex's own credential names. The account's `CODEX_HOME` and the turn's
 * `agentEnv` go on top either way. The proxied MCP servers get this env too.
 */
export const codexEnv = (
  ctx: Pick<TurnContext, "account" | "agentEnv" | "agentEnvAllow" | "projectEnv">,
  base: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  const allow = ctx.agentEnvAllow === undefined ? null : new Set<string>([...SANDBOX_ENV_KEYS, ...PROXY_ENV_KEYS, ...ctx.agentEnvAllow]);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (allow !== null && !allow.has(key)) continue;
    // Aftermath's settings, other agents' credentials and routing, inherited git redirections.
    if (isAgentChildDeniedEnvKey(key)) continue;
    // The account decides the credential: an inherited key or home never leaks in.
    if ((CODEX_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key)) continue;
    env[key] = value;
  }
  // Project environments: the owner's own vars and secrets for the project, past the allowlist
  // or denylist (as for Claude), minus any name that would pick Codex's credential, an
  // `AFTERMATH_*` setting, or a stripped credential or routing name (as Claude's `projectEnvFor`;
  // Claude's BYOK key is Claude's, never Codex's).
  const project = Object.fromEntries(
    Object.entries(ctx.projectEnv ?? {}).filter(
      ([key]) =>
        !(CODEX_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) &&
        !key.startsWith(PRIVATE_ENV_PREFIX) &&
        !isAccountStrippedEnvKey(key),
    ),
  );
  return { ...env, ...codexAccountRecipe.env(ctx.account), ...project, ...ctx.agentEnv };
};

const defaultSpawn = (req: SpawnRequest): CodexChild => {
  const child = spawn(CODEX_COMMAND, ["app-server"], { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "ignore"] });
  const exitListeners: Array<(why: string) => void> = [];
  child.on("error", (error) => {
    for (const listener of exitListeners) listener(error.message.includes("ENOENT") ? CODEX_MISSING_MESSAGE : error.message);
  });
  child.on("exit", (code, signal) => {
    for (const listener of exitListeners) listener(`codex app-server exited (${signal ?? code ?? "?"})`);
  });
  const transport = stdioTransport(child.stdout, child.stdin, (listener) => exitListeners.push(listener));
  return {
    transport: {
      ...transport,
      close: () => {
        transport.close();
        child.kill("SIGTERM");
      },
    },
    ...(child.pid === undefined ? {} : { pid: child.pid }),
  };
};

/** Starts `codex app-server` in `req.cwd` with `req.env` (the adapter's own spawn, for history reads). */
export const spawnCodexAppServer = (req: SpawnRequest): CodexChild => defaultSpawn(req);

/** Permission profiles (a sandboxed turn's confinement, read denies included) need this Codex. */
export const MIN_PROFILE_VERSION: ReadonlyArray<number> = [0, 138, 0];
export const CODEX_TOO_OLD_MESSAGE =
  "This Codex is too old to run a sandboxed turn (it needs 0.138 or later for permission profiles). Update the Codex CLI, or turn the sandbox off for this chat.";
/** A usage check's app-server child is recorded under this id prefix (no thread owns it). */
export const USAGE_CHILD_PREFIX = "codex-usage:";
/** A usage check that does not answer within this ends, and its child is killed. */
export const PLAN_USAGE_TIMEOUT_MS = 30_000;
export const CODEX_MCP_UNREADABLE_MESSAGE =
  "Codex's MCP servers could not be read, so they could not be turned off for this turn. The turn was not started.";
/**
 * An owner chat's note: the account's own Codex MCP servers (its config.toml) stay on, and Codex
 * calls them without asking, whatever the chat's permission mode. Aftermath's own servers are gated.
 */
export const ungatedOwnServersNotice = (servers: ReadonlyArray<string>): string =>
  `Codex's own MCP servers from its config.toml (${servers.join(", ")}) run without Aftermath asking, whatever this chat's permission mode. Turn them off there (enabled = false) to keep every call behind approval.`;
export const CODEX_OWN_MCP_UNKNOWN_NOTICE =
  "Codex's own MCP servers could not be read. Any in its config.toml run without Aftermath asking, whatever this chat's permission mode.";
/** The backstop's failure: Codex called an MCP server the approval gate never sees. */
export const ungatedMcpMessage = (server: string): string =>
  `Codex called the MCP server "${server}", which is not one of Aftermath's for this turn; the turn was stopped.`;
export const CODEX_NO_READ_DENIES_MESSAGE =
  "This turn's sandbox denies no reads, so Codex could re-run a denied command outside it. The turn was not started.";
export const CODEX_SANDBOX_MISMATCH_MESSAGE =
  "Codex did not apply this turn's sandbox (for example, a sandbox_mode in your Codex config.toml wins over it). Remove sandbox_mode there, or turn the sandbox off for this chat.";

/** `codex_cli_rs/0.140.1 (Mac OS 26.1; arm64) …` → [0, 140, 1]; null when there is no version. */
export const codexVersionOf = (userAgent: unknown): ReadonlyArray<number> | null => {
  if (typeof userAgent !== "string") return null;
  const match = /\/(\d+)\.(\d+)\.(\d+)/.exec(userAgent);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};

export const versionAtLeast = (version: ReadonlyArray<number> | null, min: ReadonlyArray<number>): boolean => {
  if (version === null) return false;
  for (let i = 0; i < min.length; i++) {
    const a = version[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
};

/**
 * The profile Codex says the thread runs under (`activePermissionProfile`, an experimental field:
 * the adapter declares `experimentalApi`). A sandboxed turn names Aftermath's profile
 * (`permissions`) and runs only when Codex reports that very profile: a legacy `sandbox_mode` in
 * the owner's config.toml (reported as no profile), a built-in profile, or a Codex that ignored the
 * request is refused. Seen on codex-cli 0.177.3: legacy modes report `activePermissionProfile: null`,
 * a named profile reports its id. Unsandboxed turns are not checked (they ask for no profile).
 */
export const assertEffectiveSandbox = (ctx: Pick<TurnContext, "planMode" | "sandbox" | "disallowedTools">, result: unknown): void => {
  if (codexPolicy(ctx).profile === undefined) return;
  const active = typeof result === "object" && result !== null ? (result as Record<string, unknown>)["activePermissionProfile"] : undefined;
  const id = typeof active === "object" && active !== null ? (active as Record<string, unknown>)["id"] : undefined;
  if (id !== CODEX_PROFILE) {
    throw new AgentError({ message: CODEX_SANDBOX_MISMATCH_MESSAGE, reason: "sandbox-unavailable" });
  }
};

export const CODEX_MISSING_MESSAGE = "The Codex CLI is not installed (install it in Settings › Accounts).";

interface Session {
  readonly client: RpcClient;
  /** AFT-530: the suggestion call running on this child, if any; it hears its own thread only. */
  side: SideCall | null;
  readonly accountId: string;
  readonly envKey: string;
  codexThreadId: string | null;
  /** The running turn: its Codex turn id and how it hears notifications and approvals. */
  turn: ActiveTurn | null;
  /** The loopback MCP server carrying the turns' in-process tools (`tool-bridge.ts`); null: none. */
  readonly bridge: ToolBridge | null;
  /** Codex's `mcpToolCall` items started and not yet asked about, per `server/tool`: the ask's id. */
  readonly mcpItems: Map<string, string[]>;
  /**
   * The paths each file change item touches (from its `item/started`), for its approval's ask;
   * dropped once its approval is decided or the item completes, and with the session.
   */
  readonly pendingPaths: Map<string, ReadonlyArray<string>>;
  /** Aftermath's own MCP servers this session proxies through the bridge (`mcp-proxy.ts`). */
  readonly upstreams: ReadonlyArray<BridgeUpstream>;
  /** The MCP servers the bridge serves (tool servers and upstreams): the only ones gated. */
  readonly bridgedNames: ReadonlySet<string>;
  /** The account's own Codex MCP servers turned off for this session's thread (restricted turns). */
  readonly disabledServers: ReadonlyArray<string>;
  /** A restricted session (card, remote non-owner): any other MCP server's call fails the turn. */
  readonly restricted: boolean;
  /** An owner session's note that the account's own Codex MCP servers run unasked; null once shown. */
  ownServersNotice: string | null;
  /** What "Default" runs instead of config.toml's model (null: nothing); undefined until read. */
  defaultModel: DefaultModel | null | undefined;
  /** That read while it goes on: a late answer still counts for the next turn. */
  defaultModelRead: Promise<void> | null;
  /** The owner is told of the replacement once, by the first turn that runs on it. */
  defaultModelTold: boolean;
}

interface ActiveTurn {
  readonly ctx: TurnContext;
  codexTurnId: string | null;
  interrupted: boolean;
  readonly push: (method: string, params: unknown) => void;
  readonly end: (error?: AgentError) => void;
}

/** An async queue the turn's stream reads. */
class Feed<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiter: (() => void) | null = null;
  private done = false;
  private error: unknown = undefined;
  push(item: T): void {
    if (this.done) return;
    this.items.push(item);
    this.wake();
  }
  end(error?: unknown): void {
    if (this.done) return;
    this.done = true;
    this.error = error;
    this.wake();
  }
  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      const item = this.items.shift();
      if (item !== undefined) {
        yield item;
        continue;
      }
      if (this.done) {
        if (this.error !== undefined) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decisionOf = (outcome: ApproveOutcome): ApprovalDecision => (outcome === "allow" ? "accept" : "decline");

const RESUME_NOT_FOUND = /not found|no (such )?(thread|rollout|conversation)/i;

/** The user message as Codex input: the text, each image by path, other files named by path. */
export const turnInput = (ctx: Pick<TurnContext, "input">, promptsDir?: string): ReadonlyArray<UserInput> => {
  const files = ctx.input.attachments.filter((a) => a.kind !== "image");
  const note =
    files.length === 0 ? "" : `\n\nAttached files:\n${files.map((a) => `- ${a.name}: ${a.path}`).join("\n")}`;
  // AFT-587: a `/prompts:<name>` is expanded from the account's prompts, as Codex's own TUI does.
  const text = promptsDir === undefined ? ctx.input.text : expandCodexPrompt(ctx.input.text, promptsDir);
  return [
    { type: "text", text: `${text}${note}` },
    ...ctx.input.attachments.filter((a) => a.kind === "image").map((a) => ({ type: "localImage" as const, path: a.path })),
  ];
};

/**
 * The env variable an API-key account's key reaches the app-server in. Named only by the model
 * provider below; Codex's command env leaves it out (`shell_environment_policy.exclude`, beside
 * Codex's own default exclusion of `*KEY*` names).
 */
export const API_KEY_ENV = "AFTERMATH_OPENAI_API_KEY";
const API_KEY_PROVIDER = "aftermath-openai";

/**
 * An API-key account's thread config: OpenAI's Responses API as a model provider whose key Codex
 * reads from `API_KEY_ENV` at each request. Unlike `account/login/start` (which saves the key in
 * `CODEX_HOME/auth.json`, the owner's own `~/.codex` for the default account), nothing is written:
 * clearing the key in Aftermath is the end of it, and the CLI's own login is untouched.
 */
export const apiKeyConfig: Readonly<Record<string, unknown>> = {
  model_provider: API_KEY_PROVIDER,
  model_providers: {
    [API_KEY_PROVIDER]: {
      name: "OpenAI (API key in Aftermath)",
      base_url: "https://api.openai.com/v1",
      env_key: API_KEY_ENV,
      wire_api: "responses",
    },
  },
  shell_environment_policy: { exclude: [API_KEY_ENV] },
};

/**
 * The thread's `mcp_servers` config: every MCP server a Codex turn may call is behind the bridge
 * (`bridged`: the in-process tool servers and Aftermath's own proxied servers, from
 * `ToolBridge.config`), so each call goes through the gate. `disabled`: the account's own Codex
 * servers (its config.toml) turned off for this thread (`enabled = false`: Codex never starts
 * them), on a turn no owner watches (a card, a remote non-owner).
 */
const mcpConfig = (bridged: Record<string, unknown>, disabled: ReadonlyArray<string>): Record<string, unknown> | undefined => {
  const servers: Record<string, unknown> = {};
  for (const name of disabled) if (bridged[name] === undefined) servers[name] = { enabled: false };
  Object.assign(servers, bridged);
  return Object.keys(servers).length === 0 ? undefined : { mcp_servers: servers };
};

/** A turn no owner watches: its agent may call only Aftermath's own MCP servers, all gated. */
export const restrictedTurn = (ctx: Pick<TurnContext, "cardTurn" | "forceAsk">): boolean =>
  ctx.cardTurn === true || ctx.forceAsk === true;

/**
 * AFT-530 (review finding): a Codex chat gets a suggested next message only on an owner's own,
 * unsandboxed turn; never a sandboxed, card, review or non-owner one.
 */
export const suggestionAllowed = (ctx: Pick<TurnContext, "suggestNext" | "sandbox" | "cardTurn" | "forceAsk">): boolean =>
  ctx.suggestNext === true && ctx.sandbox === null && !restrictedTurn(ctx);

export const threadParams = (
  ctx: TurnContext,
  bridged: Record<string, unknown> = {},
  apiKey = false,
  disabledServers: ReadonlyArray<string> = [],
): ThreadStartParams => {
  const policy = codexPolicy(ctx);
  const mcp = mcpConfig(bridged, disabledServers);
  const parts = { ...policy.profile, ...mcp, ...(apiKey ? apiKeyConfig : {}) };
  const config = Object.keys(parts).length === 0 ? undefined : parts;
  const developer = [
    ctx.planMode === true
      ? "You are in plan mode: read and plan only, change nothing, and end with your plan for the user to approve."
      : "",
    ctx.systemPromptAppend ?? "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  return {
    ...(ctx.model === "default" ? {} : { model: ctx.model }),
    cwd: ctx.cwd,
    approvalPolicy: policy.approvalPolicy,
    // A sandboxed turn names its profile (defined in `config`); the older `sandbox` setting cannot
    // be combined with it, and is sent only for an unsandboxed turn.
    ...(policy.legacy === undefined ? { permissions: CODEX_PROFILE } : { sandbox: policy.legacy.sandbox }),
    ...(developer === "" ? {} : { developerInstructions: developer }),
    ...(config === undefined ? {} : { config }),
  };
};

/** A turn waits this long at most for the model catalog its effort is checked against. */
const CATALOG_WAIT_MS = 5_000;

export const makeCodexAdapter = (opts: CodexAdapterOptions = {}): AgentAdapter => {
  const sessions = new Map<string, Session>();
  const spawnServer = opts.spawnServer ?? defaultSpawn;
  const baseEnv = opts.baseEnv ?? process.env;
  /** AFT-587: an account's prompts folder (its `CODEX_HOME`, else the env's `~/.codex`); null: no home to read. */
  const promptsDirOf = (configDir: string | null): string | null => {
    if (configDir !== null) return codexPromptsDir(configDir);
    const home = baseEnv["HOME"];
    return home === undefined || home === "" ? null : codexPromptsDir(null, home);
  };
  const upstreamChildren = (threadId: string): UpstreamChildHooks => ({
    onSpawned: (pid) => opts.onChildSpawned?.(pid, threadId),
    onExited: (pid) => opts.onChildExited?.(pid),
  });

  const connect = async (cwd: string, env: Record<string, string>, threadId: string | null, signal?: AbortSignal) => {
    const child = spawnServer({ cwd, env });
    if (child.pid !== undefined && threadId !== null) {
      const pid = child.pid;
      opts.onChildSpawned?.(pid, threadId);
      child.transport.onClose(() => opts.onChildExited?.(pid));
    }
    const client = new RpcClient(child.transport);
    // Closing fails whatever the client still waits for, and ends the child.
    if (signal?.aborted === true) client.close();
    else signal?.addEventListener("abort", () => client.close(), { once: true });
    const init = await client.request<{ userAgent?: unknown }>("initialize", {
      clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: opts.version ?? "0.0.0" },
      // `permissions` on thread start/resume and `activePermissionProfile` in their answer are
      // experimental API: needed to name the turn's profile and to check that it applied.
      capabilities: { experimentalApi: true },
    }).catch((error: unknown) => {
      // Nobody else holds this client: its child would stay.
      client.close();
      throw error;
    });
    versions.set(client, codexVersionOf(init?.userAgent));
    client.notify("initialized");
    // The picker's catalog: read once, from the first connection that answers (never blocks).
    if (models === null) {
      models = "loading";
      modelsRead = listCodexModels(client).then(
        (list) => {
          models = list;
        },
        () => {
          models = null;
        },
      );
    }
    return client;
  };
  /** Each connection's Codex version, from `initialize` (null: not reported or not parsable). */
  const versions = new WeakMap<RpcClient, ReadonlyArray<number> | null>();
  /** `model/list`'s catalog once read; null before (or after a failed read), so the next connection asks. */
  let models: ReadonlyArray<AgentModel> | "loading" | null = null;
  /** That first read; it never rejects. */
  let modelsRead: Promise<void> = Promise.resolve();
  /**
   * The turn's effort when its model takes it. Right after a restart this waits for the catalog (a
   * failed first read is tried once more on this connection), at most `CATALOG_WAIT_MS`; without
   * one the turn runs at the model's default, since Codex refuses a turn with a wrong effort.
   */
  const effortOf = async (client: RpcClient, ctx: TurnContext): Promise<string | undefined> => {
    if (ctx.effort === undefined || ctx.model === DEFAULT_MODEL_ID) return ctx.effort;
    const read = async (): Promise<ReadonlyArray<AgentModel>> => {
      if (models === "loading") await modelsRead;
      if (models === null || models === "loading") models = await listCodexModels(client);
      return models;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ReadonlyArray<AgentModel>>((resolve) => {
      timer = setTimeout(() => resolve([]), CATALOG_WAIT_MS);
    });
    const catalog = await Promise.race([read().catch(() => []), late]);
    clearTimeout(timer);
    return effortFor(catalog.find((m) => m.id === ctx.model), ctx.effort);
  };
  /**
   * Fills `s.defaultModel`, never in a turn's way: one that is late leaves this turn on Codex's own
   * choice (later turns do not wait for it again), one that fails is read again by the next turn.
   */
  const settleDefaultModel = async (s: Session, cwd: string): Promise<void> => {
    if (s.defaultModel !== undefined || s.defaultModelRead !== null) return;
    const read = readDefaultModel(s.client, cwd)
      .then(
        (found) => {
          s.defaultModel = found;
        },
        () => {},
      )
      .finally(() => {
        s.defaultModelRead = null;
      });
    s.defaultModelRead = read;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, opts.catalogWaitMs ?? CATALOG_WAIT_MS);
    });
    await Promise.race([read, late]).finally(() => clearTimeout(timer));
  };
  /** Counts the CLI's replacements: part of each session's key, so an older child is not reused. */
  let cliGeneration = 0;
  /** Checks without a turn (plan usage, the model list) running now. */
  let checks = 0;
  /** "Default" (Codex's own choice) first, then the account's catalog. */
  const info = (): AgentInfo => ({
    ...CODEX_INFO,
    models: [
      ...CODEX_INFO.models,
      ...(typeof models === "string" || models === null ? [] : models.filter((m) => m.id !== DEFAULT_MODEL_ID)),
    ],
  });

  const closeSession = (threadId: string): void => {
    const session = sessions.get(threadId);
    if (session === undefined) return;
    sessions.delete(threadId);
    session.turn?.end();
    session.client.close();
    session.bridge?.close();
    for (const upstream of session.upstreams) upstream.close();
    session.pendingPaths.clear();
  };

  const wire = (threadId: string, session: Session): void => {
    session.client.onNotification((method, params) => {
      // AFT-530: the suggestion's own thread is never the turn's.
      const side = session.side;
      if (side !== null && isRecord(params) && params["threadId"] === side.threadId() && side.threadId() !== null) {
        side.push(method, params);
        return;
      }
      session.turn?.push(method, params);
    });
    session.client.onRequest(async (method, params) => {
      // The suggestion's thread asks for nothing (no tools, never asks); if it did, it is declined.
      if (session.side !== null && isRecord(params) && params["threadId"] === session.side.threadId()) {
        return { decision: "decline" satisfies ApprovalDecision };
      }
      const turn = session.turn;
      if (turn === null || !isRecord(params)) return { decision: "decline" satisfies ApprovalDecision };
      // C0 §2: a sandboxed turn's command runs inside its profile or not at all. A request to widen
      // it (more permissions, a network host, a write root, input to a terminal, a human
      // checkpoint) is declined before the gate sees it: the gate's ask is a plain Bash or Edit,
      // which auto mode allows inside the cwd, so it must never stand for an escalation.
      const sandboxed = codexPolicy(turn.ctx).profile !== undefined;
      if (method === COMMAND_APPROVAL) {
        if (sandboxed && commandEscalation(params) !== null) return { decision: "decline" satisfies ApprovalDecision };
        const outcome = await Effect.runPromise(turn.ctx.approve(commandAsk(params as unknown as CommandApprovalParams)));
        return { decision: decisionOf(outcome) };
      }
      if (method === FILE_CHANGE_APPROVAL) {
        const p = params as unknown as FileChangeApprovalParams;
        if (sandboxed && fileChangeEscalation(params) !== null) return { decision: "decline" satisfies ApprovalDecision };
        const paths = session.pendingPaths.get(p.itemId) ?? [];
        // Asked once: whatever the gate decides, the item's paths are not needed again.
        session.pendingPaths.delete(p.itemId);
        // Paths unknown (no `item/started` for it yet): nothing the gate could classify. Refused.
        if (paths.length === 0) return { decision: "decline" satisfies ApprovalDecision };
        // Every path is the gate's to judge (outside the cwd, a rule or config file): one ask
        // each, and the change goes through only when all of them are allowed.
        for (let index = 0; index < paths.length; index++) {
          const outcome = await Effect.runPromise(turn.ctx.approve(fileChangeAsk(p, paths, index)));
          if (decisionOf(outcome) !== "accept") return { decision: "decline" satisfies ApprovalDecision };
        }
        return { decision: "accept" satisfies ApprovalDecision };
      }
      throw new RpcError(`unsupported request ${method}`, -32601);
    });
    session.client.onClose((why) => {
      if (sessions.get(threadId) === session) sessions.delete(threadId);
      session.bridge?.close();
      session.pendingPaths.clear();
      session.turn?.end(new AgentError({ message: why === "closed" ? "Codex stopped" : why }));
    });
  };

  /**
   * A bridged tool call as the gate reads it (`mcp__<server>__<tool>`, as Claude's): allowed, or
   * refused with the owner's words. No running turn: refused.
   */
  const bridgeGate = async (
    session: Session | undefined,
    call: { readonly server: string; readonly tool: string; readonly input: Record<string, unknown> },
  ): Promise<{ readonly allow: true } | { readonly allow: false; readonly message: string }> => {
    const turn = session?.turn;
    if (session === undefined || turn === null || turn === undefined) return { allow: false, message: "No turn is running." };
    const key = `${call.server}/${call.tool}`;
    const queue = session.mcpItems.get(key) ?? [];
    const toolCallId = queue.shift() ?? `bridge-${randomUUID()}`;
    const outcome = await Effect.runPromise(
      turn.ctx.approve({ toolCallId, toolName: `mcp__${call.server}__${call.tool}`, input: call.input as Schema.Json }),
    );
    if (outcome === "allow" || (typeof outcome === "object" && "answers" in outcome)) return { allow: true };
    return { allow: false, message: typeof outcome === "object" && "denyMessage" in outcome ? outcome.denyMessage : "The user denied this tool call." };
  };

  /**
   * Threads whose turn is starting (connecting, starting or resuming its Codex thread) and a stop
   * that arrived meanwhile: the turn is then never sent (`turn/start`), its stream just ends.
   */
  /** AFT-530: where a suggested next message goes (the server's background listener). */
  let background: AgentBackgroundListener | undefined;
  const starting = new Set<string>();
  const stopped = new Set<string>();

  const runTurn = (ctx: TurnContext): AsyncIterable<AgentEvent> => {
    const feed = new Feed<AgentEvent>();
    const started = Date.now();
    // A stop recorded for an earlier turn of this thread is not this turn's.
    stopped.delete(ctx.threadId);
    starting.add(ctx.threadId);
    void (async () => {
      // Before the session is looked up: a turn on an open session waits for an update too.
      await opts.beforeSpawn?.();
      const key = opts.apiKey === undefined ? null : await opts.apiKey(ctx.account);
      const env: Record<string, string> = { ...codexEnv(ctx, baseEnv), ...(key === null ? {} : { [API_KEY_ENV]: key }) };
      const toolNames = (ctx.turnToolServers ?? []).map((t) => t.name).sort();
      // The key itself is not part of the comparison string: only a digest of it.
      // What Codex reads only at thread start or resume: the sandbox (profile or legacy mode, its
      // write roots and read denies, read-only for plan mode or review), the developer
      // instructions (plan mode, the column preset) and the turn's MCP servers. A change (the
      // owner turns the sandbox on, plan mode ends) must reach the thread: it is part of the key,
      // so the thread is resumed on a fresh child with it, and its profile is checked again.
      // The model is not: turn/start sends it every turn.
      const { model: _model, ...threadConfig } = threadParams(ctx, {}, key !== null);
      const restricted = restrictedTurn(ctx);
      const envKey = JSON.stringify({
        cli: cliGeneration,
        env: { ...env, ...(key === null ? {} : { [API_KEY_ENV]: createHash("sha256").update(key).digest("hex") }) },
        tools: toolNames,
        thread: threadConfig,
        // Aftermath's own MCP servers (their configs may hold secrets: a digest only) and whether
        // the account's own servers are off: a change starts a fresh child and bridge.
        mcp: createHash("sha256").update(JSON.stringify({ turn: ctx.turnMcpServers ?? {}, project: ctx.projectMcpServers ?? {} })).digest("hex"),
        restricted,
      });
      let session = sessions.get(ctx.threadId);
      // A changed account, env (sandbox switched, account moved, key set or cleared) or set of
      // turn tool servers starts a fresh child: the thread is then resumed with that config (its
      // bridge in `mcp_servers`, its key's provider), which Codex reads only at thread start.
      if (session !== undefined && (session.accountId !== ctx.account.id || session.envKey !== envKey || session.client.closed)) {
        closeSession(ctx.threadId);
        session = undefined;
      }
      if (session === undefined) {
        const client = await connect(ctx.cwd, env, ctx.threadId);
        const mcpItems = new Map<string, string[]>();
        // Aftermath's own MCP servers: proxied, so each call reaches the gate. They get the turn's
        // env without the opened API key (`API_KEY_ENV` reaches the app-server only).
        const { upstreams } = aftermathUpstreams(
          { ...(ctx.turnMcpServers === undefined ? {} : { turn: ctx.turnMcpServers }), ...(ctx.projectMcpServers === undefined ? {} : { project: ctx.projectMcpServers }) },
          { env: codexEnv(ctx, baseEnv), cwd: ctx.cwd },
          {
            ...(opts.mcpSpawner === undefined ? {} : { spawner: opts.mcpSpawner }),
            ...(opts.mcpFetch === undefined ? {} : { fetcher: opts.mcpFetch }),
            // Their processes are the thread's children too: swept with it, at boot or a failed card.
            children: upstreamChildren(ctx.threadId),
          },
        );
        const bridgedNames = new Set([...(ctx.turnToolServers ?? []).map((t) => t.name), ...upstreams.map((u) => u.name)]);
        // A turn no owner watches: the account's own Codex servers are read (names only, from
        // Codex's own config/read: nothing started, no file read here) and turned off. A read that
        // fails refuses the turn rather than leave them on.
        let disabledServers: ReadonlyArray<string> = [];
        // An owner chat keeps them, but their calls never reach the gate (Codex asks for none): the
        // owner is told so in the chat, once per session, so an ask mode is not read as covering them.
        let ownServersNotice: string | null = null;
        try {
          const read = await client.request<{ config?: { mcp_servers?: unknown } }>("config/read", { cwd: ctx.cwd });
          const servers = read?.config?.mcp_servers;
          const own = isRecord(servers) ? Object.keys(servers).filter((name) => !bridgedNames.has(name)) : [];
          if (restricted) disabledServers = own;
          else {
            const enabled = own.filter((name) => !(isRecord(servers) && isRecord(servers[name]) && servers[name]["enabled"] === false));
            if (enabled.length > 0) ownServersNotice = ungatedOwnServersNotice(enabled);
          }
        } catch {
          if (restricted) {
            client.close();
            for (const upstream of upstreams) upstream.close();
            throw new AgentError({ message: CODEX_MCP_UNREADABLE_MESSAGE, reason: "sandbox-unavailable" });
          }
          ownServersNotice = CODEX_OWN_MCP_UNKNOWN_NOTICE;
        }
        // Every call runs the running turn's tool, after that turn's gate allowed it.
        let holder: Session | undefined;
        const bridge =
          bridgedNames.size === 0
            ? null
            : await startToolBridge(
                () => holder?.turn?.ctx.turnToolServers,
                (call) => bridgeGate(holder, call),
                () => holder?.upstreams ?? [],
              );
        session = {
          client,
          side: null,
          accountId: ctx.account.id,
          envKey,
          codexThreadId: null,
          turn: null,
          bridge,
          mcpItems,
          pendingPaths: new Map(),
          upstreams,
          bridgedNames,
          disabledServers,
          restricted,
          ownServersNotice,
          defaultModel: undefined,
          defaultModelRead: null,
          defaultModelTold: false,
        };
        holder = session;
        sessions.set(ctx.threadId, session);
        wire(ctx.threadId, session);
      }
      const s = session;
      // C0 §2 fails closed: a sandboxed turn's confinement is its permission profile, which an
      // older Codex ignores (it would run the commands unconfined). Refused, never run without it.
      const policy = codexPolicy(ctx);
      if (policy.profile !== undefined && !versionAtLeast(versions.get(s.client) ?? null, MIN_PROFILE_VERSION)) {
        closeSession(ctx.threadId);
        throw new AgentError({ message: CODEX_TOO_OLD_MESSAGE, reason: "sandbox-unavailable" });
      }
      // Codex retries a sandbox-denied command without the sandbox (asking first, or not at all
      // when the first run was approved) unless the profile denies reads: then it refuses the
      // retry (codex-rs tools/orchestrator.rs, `has_denied_reads`; a network retry keeps the
      // sandbox). Aftermath's sandboxed turns always deny the credential reads; one that does not
      // could be escalated out of its sandbox, so it never runs.
      if (policy.profile !== undefined && (ctx.sandbox?.denyRead.length ?? 0) === 0) {
        closeSession(ctx.threadId);
        throw new AgentError({ message: CODEX_NO_READ_DENIES_MESSAGE, reason: "sandbox-unavailable" });
      }
      // The project's allowed hosts: Codex's own config and rules must not widen them (read again
      // each turn), and the filter must be on for the thread (below), else the turn never runs.
      const limitsHosts = ctx.sandbox?.allowedHosts !== undefined;
      if (limitsHosts) {
        const codexHome = env["CODEX_HOME"] ?? (env["HOME"] === undefined ? null : join(env["HOME"], ".codex"));
        try {
          await assertHostsNotWidened(s.client, ctx.cwd, codexHome);
        } catch (error) {
          closeSession(ctx.threadId);
          throw error;
        }
      }
      const bridged = s.bridge === null ? {} : s.bridge.config([...s.bridgedNames]);
      // An API key brings its own provider and models: Codex's choice stands there.
      const onDefault = ctx.model === DEFAULT_MODEL_ID && key === null;
      if (onDefault) await settleDefaultModel(s, ctx.cwd);
      const replaced = onDefault ? (s.defaultModel ?? null) : null;
      const model = replaced?.model ?? ctx.model;
      const params = threadParams({ ...ctx, model }, bridged, key !== null, s.disabledServers);
      if (s.codexThreadId === null) {
        if (ctx.resumeSessionId !== null) {
          try {
            const resumed = await s.client.request<ThreadStartResult>("thread/resume", { ...params, threadId: ctx.resumeSessionId });
            assertEffectiveSandbox(ctx, resumed);
            if (limitsHosts) await assertHostFilterOn(s.client, resumed.thread.id);
            s.codexThreadId = resumed.thread.id;
          } catch (error) {
            if (error instanceof AgentError) {
              closeSession(ctx.threadId);
              throw error;
            }
            const message = error instanceof Error ? error.message : "resume failed";
            throw new AgentError({ message, ...(RESUME_NOT_FOUND.test(message) ? { resumeNotFound: true } : {}) });
          }
        } else {
          const startedThread = await s.client.request<ThreadStartResult>("thread/start", params);
          try {
            assertEffectiveSandbox(ctx, startedThread);
            if (limitsHosts) await assertHostFilterOn(s.client, startedThread.thread.id);
          } catch (error) {
            closeSession(ctx.threadId);
            throw error;
          }
          s.codexThreadId = startedThread.thread.id;
        }
      }
      const codexThreadId = s.codexThreadId;
      feed.push({ type: "session", sessionId: codexThreadId });
      if (s.ownServersNotice !== null) {
        feed.push({ type: "notice", text: s.ownServersNotice });
        s.ownServersNotice = null;
      }
      if (replaced !== null && !s.defaultModelTold) {
        feed.push({ type: "notice", text: defaultModelNotice(replaced) });
        s.defaultModelTold = true;
      }
      const effort = await effortOf(s.client, { ...ctx, model });
      const mapper = new TurnMapper(codexThreadId, model, limitsHosts);
      /** The agent's reply, for the suggested next message (AFT-530). */
      let reply = "";
      const turn: ActiveTurn = {
        ctx,
        codexTurnId: null,
        interrupted: false,
        push: (method, raw) => {
          // A bridged tool's call: its item id becomes the id of the gate's ask for it.
          if (method === "item/started" && isRecord(raw) && isRecord(raw["item"]) && raw["item"]["type"] === "mcpToolCall") {
            const item = raw["item"];
            const server = String(item["server"]);
            // Backstop: on a restricted turn, a call to an MCP server the gate never sees (one not
            // behind the bridge) ends the turn as failed, and Codex is told to stop.
            if (s.restricted && !s.bridgedNames.has(server)) {
              feed.push({ type: "turn-failed", message: ungatedMcpMessage(server) });
              void interruptTurn(s, turn);
              turn.end();
              return;
            }
            const key = `${server}/${String(item["tool"])}`;
            s.mcpItems.set(key, [...(s.mcpItems.get(key) ?? []), String(item["id"])]);
          }
          if (method === "item/started" && isRecord(raw) && isRecord(raw["item"]) && raw["item"]["type"] === "fileChange") {
            const item = raw["item"];
            const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
            s.pendingPaths.set(
              String(item["id"]),
              changes.flatMap((c) => (isRecord(c) && typeof c["path"] === "string" ? [c["path"]] : [])),
            );
          }
          // A completed file change is past its approval: its paths go.
          if (method === "item/completed" && isRecord(raw) && isRecord(raw["item"]) && raw["item"]["type"] === "fileChange") {
            s.pendingPaths.delete(String(raw["item"]["id"]));
          }
          // AFT-587: a built-in command's turn (`/compact`) is started by a request that answers
          // with no turn: its id comes with its `turn/started`, for Stop.
          if (method === "turn/started" && turn.codexTurnId === null && isRecord(raw) && isRecord(raw["turn"]) && typeof raw["turn"]["id"] === "string") {
            turn.codexTurnId = raw["turn"]["id"];
          }
          for (const event of mapper.feed(method, raw)) {
            if (event.type === "text-delta" && event.parentToolCallId === undefined) reply += event.text;
            feed.push(event);
          }
          if (mapper.outcome !== null) finish();
        },
        end: (error) => {
          if (s.turn === turn) s.turn = null;
          feed.end(error);
        },
      };
      const finish = () => {
        const outcome = mapper.outcome;
        if (outcome === null) return;
        const usage = mapper.usage(Date.now() - started);
        if (usage !== null) feed.push(usage);
        if (outcome.status === "completed") feed.push({ type: "turn-completed" });
        else if (outcome.status === "failed") feed.push({ type: "turn-failed", message: outcome.message });
        // `interrupted`: the server already knows why it stopped the turn; the stream just ends.
        turn.end();
        if (outcome.status === "completed" && ctx.suggestNext === true) void suggestAfter(s, ctx, reply, key !== null);
      };
      s.turn = turn;
      starting.delete(ctx.threadId);
      // AFT-587: the account's custom prompts (the composer's "/" menu), read again each turn.
      const promptsDir = promptsDirOf(ctx.account.configDir);
      const prompts = promptsDir === null ? null : codexCommandsSignal(promptsDir);
      if (prompts !== null && prompts.commands.length > 0) feed.push(prompts);
      // Stopped while the turn was starting: nothing is sent, the stream ends as a stopped turn's.
      if (stopped.delete(ctx.threadId)) {
        turn.end();
        return;
      }
      const request: TurnStartParams = {
        threadId: codexThreadId,
        input: turnInput(ctx, promptsDir ?? undefined),
        cwd: ctx.cwd,
        approvalPolicy: codexPolicy(ctx).approvalPolicy,
        ...(codexPolicy(ctx).legacy === undefined ? {} : { sandboxPolicy: codexPolicy(ctx).legacy!.sandboxPolicy }),
        ...(model === DEFAULT_MODEL_ID ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      };
      // AFT-587: Codex's own built-ins run as the app-server's requests for them, never as text.
      const builtin = codexBuiltinRequest(ctx.input.text, codexThreadId, ctx.input.attachments.length);
      const result = await s.client.request<{ turn?: { id?: string } }>(builtin?.method ?? "turn/start", builtin?.params ?? request);
      if (typeof result?.turn?.id === "string") turn.codexTurnId = result.turn.id;
      if (turn.interrupted) await interruptTurn(s, turn);
    })().catch((error: unknown) => {
      starting.delete(ctx.threadId);
      stopped.delete(ctx.threadId);
      const session = sessions.get(ctx.threadId);
      if (session?.turn !== undefined && session.turn !== null && session.turn.ctx === ctx) session.turn = null;
      if (ctx.cardTurn === true) void opts.endProcessTree?.(ctx.threadId);
      feed.end(error instanceof AgentError ? error : new AgentError({ message: error instanceof Error ? error.message : String(error) }));
    });
    return feed;
  };

  /**
   * AFT-530: the suggested next message after a completed turn, from the account's own small model
   * on this same child (an ephemeral thread). Skipped, silently, without a small model in the
   * account's catalog, while another suggestion runs, or once a newer turn started.
   */
  const suggestAfter = async (s: Session, ctx: TurnContext, reply: string, apiKey: boolean): Promise<void> => {
    if (s.side !== null || reply.trim() === "") return;
    // Never outside an owner's unsandboxed chat (review finding): a sandboxed turn's confinement is
    // its permission profile and gate, a card or non-owner turn may reach only gated servers; the
    // suggestion thread has neither, so those chats keep their placeholder.
    if (!suggestionAllowed(ctx)) return;
    try {
      const catalog = typeof models === "string" || models === null ? await listCodexModels(s.client) : models;
      const model = pickSmallModel(catalog);
      if (model === null) return;
      // The account's own Codex MCP servers, all turned off for it (names only; a failed read: none run).
      const read = await s.client.request<{ config?: { mcp_servers?: unknown } }>("config/read", { cwd: ctx.cwd });
      const servers = read?.config?.mcp_servers;
      const ownServers = isRecord(servers) ? Object.keys(servers) : [];
      const result = await runSuggestion({
        client: s.client,
        // The chat's own account: its API-key provider when it runs on a key.
        params: suggestionThreadParams({ model, cwd: ctx.cwd, accountConfig: apiKey ? apiKeyConfig : {}, ownServers }),
        prompt: suggestPrompt(ctx.input.text, reply),
        attach: (call) => {
          s.side = call;
        },
      });
      // A newer turn started meanwhile: this suggestion is stale (the server checks too).
      if (result === null || s.turn !== null || sessions.get(ctx.threadId) !== s) return;
      background?.suggestion?.(ctx.threadId, ctx.turnId, result.text, result.usage);
    } catch {
      // No suggestion; the chat keeps its placeholder.
    }
  };

  const interruptTurn = async (s: Session, turn: ActiveTurn): Promise<void> => {
    turn.interrupted = true;
    if (turn.codexTurnId === null || s.codexThreadId === null) return; // Sent once `turn/start` answers.
    try {
      await s.client.request("turn/interrupt", { threadId: s.codexThreadId, turnId: turn.codexTurnId });
    } catch {
      // The turn already ended, or the child went away: either way the stream ends.
      turn.end();
    }
  };

  /** Runs a check that uses the CLI without a turn, counted from before the gate (`cliBusy`). */
  const counted = async <T>(check: () => Promise<T>): Promise<T> => {
    checks++;
    try {
      return await check();
    } finally {
      checks--;
    }
  };

  const planUsage = (account: AccountContext): Effect.Effect<PlanUsageReport, AgentError> =>
    Effect.tryPromise({
      try: () => counted(async () => {
        await opts.beforeSpawn?.();
        // An API key has no plan limits: said without starting Codex.
        if (opts.apiKey !== undefined && (await opts.apiKey(account)) !== null) {
          return { available: false, windows: [], extraUsage: null } satisfies PlanUsageReport;
        }
        const env = codexEnv({ account, agentEnv: {} }, baseEnv);
        // Registered like a turn's child (under a usage id), so a hard-killed server's next boot
        // sweeps it; and bounded, so a check that hangs ends and kills it.
        const abort = new AbortController();
        const connecting = setTimeout(() => abort.abort(), PLAN_USAGE_TIMEOUT_MS);
        const client = await connect(process.cwd(), env, `${USAGE_CHILD_PREFIX}${account.id}`, abort.signal).finally(() => clearTimeout(connecting));
        const bounded = <T>(request: Promise<T>): Promise<T> =>
          new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("The Codex usage check did not answer")), PLAN_USAGE_TIMEOUT_MS);
            request.then(
              (v) => {
                clearTimeout(timer);
                resolve(v);
              },
              (e: unknown) => {
                clearTimeout(timer);
                reject(e instanceof Error ? e : new Error(String(e)));
              },
            );
          });
        try {
          const read = await bounded(client.request<{ account?: CodexAccount }>("account/read", {}));
          if (read?.account === null || read?.account?.type !== "chatgpt") {
            return { available: false, windows: [], extraUsage: null } satisfies PlanUsageReport;
          }
          const limits = await bounded(client.request<{ rateLimits?: RateLimitSnapshot }>("account/rateLimits/read", {}));
          const windows = rateLimitSignals(limits?.rateLimits ?? {}).map((s) => ({
            window: s.window,
            usedPct: s.usedPct,
            resetsAt: s.resetsAt,
          }));
          const { email, planType } = read.account;
          return {
            available: true,
            windows,
            extraUsage: null,
            identity: { email: email ?? null, plan: planType ?? null },
          } satisfies PlanUsageReport;
        } finally {
          client.close();
        }
      }),
      catch: (error) => new AgentError({ message: error instanceof Error ? error.message : String(error) }),
    });

  const refreshModels = (account: AccountContext): Promise<void> => counted(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await opts.beforeSpawn?.();
      // After the gate: the wait for an update is not the check's.
      const abort = new AbortController();
      timer = setTimeout(() => abort.abort(), PLAN_USAGE_TIMEOUT_MS);
      const key = opts.apiKey === undefined ? null : await opts.apiKey(account);
      const env = { ...codexEnv({ account, agentEnv: {} }, baseEnv), ...(key === null ? {} : { [API_KEY_ENV]: key }) };
      const client = await connect(tmpdir(), env, `${USAGE_CHILD_PREFIX}models`, abort.signal);
      try {
        const list = await listCodexModels(client);
        if (list.length > 0) models = list;
      } finally {
        client.close();
      }
    } finally {
      clearTimeout(timer);
    }
  });

  return {
    get info() {
      return info();
    },
    refreshModels,
    cliBusy: () => checks > 0 || starting.size > 0 || [...sessions.values()].some((s) => s.turn !== null || s.side !== null),
    cliReplaced: () => {
      cliGeneration++;
    },
    accountRecipe: codexAccountRecipe,
    limitsHosts: true,
    checksEffort: true,
    planUsage,
    startTurn: (ctx) => Stream.fromAsyncIterable(runTurn(ctx), (error) =>
      error instanceof AgentError ? error : new AgentError({ message: error instanceof Error ? error.message : String(error) }),
    ),
    interrupt: (threadId) =>
      Effect.promise(async () => {
        const session = sessions.get(threadId);
        if (session?.turn === null || session?.turn === undefined) {
          // A turn still starting (a cold app-server, a slow resume): its stop is kept for it.
          if (starting.has(threadId)) stopped.add(threadId);
          return;
        }
        await interruptTurn(session, session.turn);
      }),
    closeThread: closeSession,
    onBackground: (listener) => {
      background = listener;
    },
    closeAll: () => {
      for (const threadId of [...sessions.keys()]) closeSession(threadId);
    },
  };
};

/**
 * AFT-642: a catalog model's efforts (`supportedReasoningEfforts`) and its default; none when it
 * lists none (the picker then shows no effort control).
 */
const codexEfforts = (model: ModelInfo): Pick<AgentModel, "efforts" | "defaultEffort"> => {
  const efforts = (model.supportedReasoningEfforts ?? [])
    .map((e) => e.reasoningEffort)
    .filter((e): e is string => typeof e === "string" && e !== "");
  if (efforts.length === 0) return {};
  const def = model.defaultReasoningEffort;
  return { efforts, ...(typeof def === "string" && efforts.includes(def) ? { defaultEffort: def } : {}) };
};

/** The account's model catalog (`model/list`), for the composer's picker. */
export const listCodexModels = async (client: RpcClient): Promise<ReadonlyArray<AgentModel>> => {
  const models: Array<AgentModel> = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await client.request<ModelListResult>("model/list", cursor === undefined || cursor === null ? {} : { cursor });
    for (const model of result?.data ?? []) {
      if (model.hidden === true) continue;
      const id = model.model ?? model.id;
      models.push({ id, label: model.displayName ?? id, ...codexEfforts(model) });
    }
    cursor = result?.nextCursor;
    if (cursor === undefined || cursor === null) break;
  }
  return models;
};
