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
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  type AccountContext,
  type AccountRecipe,
  AgentError,
  type AgentAdapter,
  type AgentEvent,
  type AgentInfo,
  DEFAULT_MODEL_ID,
  type ApproveOutcome,
  type PlanUsageReport,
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
  type ModelListResult,
  type RateLimitSnapshot,
  type ThreadStartParams,
  type ThreadStartResult,
  type TurnStartParams,
  type UserInput,
} from "./protocol.js";
import { RpcClient, RpcError, stdioTransport, type Transport } from "./rpc.js";
import { startToolBridge, type ToolBridge } from "./tool-bridge.js";

export * from "./map.js";
export * from "./protocol.js";
export { RpcClient, RpcError, type Transport } from "./rpc.js";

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
  authArgv: (action) => (action === "status" ? ["login", "status"] : [action]),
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
  /** Starts an app-server; the default runs `codex app-server`. Tests pass a fake. */
  readonly spawnServer?: (req: SpawnRequest) => CodexChild;
  /** The account's sealed OpenAI API key, or null for a CLI-login account. Never logged. */
  readonly apiKey?: (account: AccountContext) => Promise<string | null>;
  readonly version?: string;
  readonly onChildSpawned?: (pid: number, threadId: string) => void;
  readonly onChildExited?: (pid: number) => void;
  /** A card turn's failure ends the thread's whole process tree. */
  readonly endProcessTree?: (threadId: string) => Promise<void>;
  /** The process env the child env is built from (tests). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/**
 * The child's env: the denylist path (the owner's env) on an owner chat; on a sandboxed card or
 * review turn (`agentEnvAllow` present) an allowlist, as for Claude (C0 trust §2). The account's
 * `CODEX_HOME` and the turn's `agentEnv` go on top either way.
 */
export const codexEnv = (
  ctx: Pick<TurnContext, "account" | "agentEnv" | "agentEnvAllow">,
  base: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  const allow = ctx.agentEnvAllow === undefined ? null : new Set<string>([...SANDBOX_ENV_KEYS, ...PROXY_ENV_KEYS, ...ctx.agentEnvAllow]);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (allow !== null && !allow.has(key)) continue;
    // The account decides the credential: an inherited key or home never leaks in.
    if ((CODEX_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key)) continue;
    env[key] = value;
  }
  return { ...env, ...codexAccountRecipe.env(ctx.account), ...ctx.agentEnv };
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

/** Permission profiles (a sandboxed turn's confinement, read denies included) need this Codex. */
export const MIN_PROFILE_VERSION: ReadonlyArray<number> = [0, 138, 0];
export const CODEX_TOO_OLD_MESSAGE =
  "This Codex is too old to run a sandboxed turn (it needs 0.138 or later for permission profiles). Update the Codex CLI, or turn the sandbox off for this chat.";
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
  readonly accountId: string;
  readonly envKey: string;
  codexThreadId: string | null;
  /** The running turn: its Codex turn id and how it hears notifications and approvals. */
  turn: ActiveTurn | null;
  /** The loopback MCP server carrying the turns' in-process tools (`tool-bridge.ts`); null: none. */
  readonly bridge: ToolBridge | null;
  /** Codex's `mcpToolCall` items started and not yet asked about, per `server/tool`: the ask's id. */
  readonly mcpItems: Map<string, string[]>;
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
export const turnInput = (ctx: Pick<TurnContext, "input">): ReadonlyArray<UserInput> => {
  const files = ctx.input.attachments.filter((a) => a.kind !== "image");
  const note =
    files.length === 0 ? "" : `\n\nAttached files:\n${files.map((a) => `- ${a.name}: ${a.path}`).join("\n")}`;
  return [
    { type: "text", text: `${ctx.input.text}${note}` },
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
 * Turn-scoped stdio MCP servers and the bridged in-process tool servers (`bridged`: their
 * `mcp_servers` entries, from `ToolBridge.config`) as Codex `mcp_servers` config.
 */
const mcpConfig = (ctx: TurnContext, bridged: Record<string, unknown>): Record<string, unknown> | undefined => {
  const servers: Record<string, unknown> = { ...bridged };
  for (const [name, server] of Object.entries(ctx.turnMcpServers ?? {})) {
    servers[name] = { command: server.command, args: [...server.args], env: { ...server.env } };
  }
  return Object.keys(servers).length === 0 ? undefined : { mcp_servers: servers };
};

export const threadParams = (
  ctx: TurnContext,
  bridged: Record<string, unknown> = {},
  apiKey = false,
): ThreadStartParams => {
  const policy = codexPolicy(ctx);
  const mcp = mcpConfig(ctx, bridged);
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

export const makeCodexAdapter = (opts: CodexAdapterOptions = {}): AgentAdapter => {
  const sessions = new Map<string, Session>();
  const spawnServer = opts.spawnServer ?? defaultSpawn;
  const baseEnv = opts.baseEnv ?? process.env;

  const connect = async (cwd: string, env: Record<string, string>, threadId: string | null) => {
    const child = spawnServer({ cwd, env });
    if (child.pid !== undefined && threadId !== null) {
      const pid = child.pid;
      opts.onChildSpawned?.(pid, threadId);
      child.transport.onClose(() => opts.onChildExited?.(pid));
    }
    const client = new RpcClient(child.transport);
    const init = await client.request<{ userAgent?: unknown }>("initialize", {
      clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: opts.version ?? "0.0.0" },
      // `permissions` on thread start/resume and `activePermissionProfile` in their answer are
      // experimental API: needed to name the turn's profile and to check that it applied.
      capabilities: { experimentalApi: true },
    });
    versions.set(client, codexVersionOf(init?.userAgent));
    client.notify("initialized");
    // The picker's catalog: read once, from the first connection that answers (never blocks).
    if (models === null) {
      models = "loading";
      listCodexModels(client).then(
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
  let models: ReadonlyArray<{ id: string; label: string }> | "loading" | null = null;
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
  };

  const wire = (threadId: string, session: Session): void => {
    session.client.onNotification((method, params) => session.turn?.push(method, params));
    session.client.onRequest(async (method, params) => {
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
        const paths = pendingPaths.get(p.itemId) ?? [];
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
  const starting = new Set<string>();
  const stopped = new Set<string>();

  /** The paths a file change item touches (from its `item/started`), for its approval's ask. */
  const pendingPaths = new Map<string, ReadonlyArray<string>>();

  const runTurn = (ctx: TurnContext): AsyncIterable<AgentEvent> => {
    const feed = new Feed<AgentEvent>();
    const started = Date.now();
    // A stop recorded for an earlier turn of this thread is not this turn's.
    stopped.delete(ctx.threadId);
    starting.add(ctx.threadId);
    void (async () => {
      const key = opts.apiKey === undefined ? null : await opts.apiKey(ctx.account);
      const env = { ...codexEnv(ctx, baseEnv), ...(key === null ? {} : { [API_KEY_ENV]: key }) };
      const toolNames = (ctx.turnToolServers ?? []).map((t) => t.name).sort();
      // The key itself is not part of the comparison string: only a digest of it.
      // What Codex reads only at thread start or resume: the sandbox (profile or legacy mode, its
      // write roots and read denies, read-only for plan mode or review), the developer
      // instructions (plan mode, the column preset) and the turn's MCP servers. A change (the
      // owner turns the sandbox on, plan mode ends) must reach the thread: it is part of the key,
      // so the thread is resumed on a fresh child with it, and its profile is checked again.
      // The model is not: turn/start sends it every turn.
      const { model: _model, ...threadConfig } = threadParams(ctx, {}, key !== null);
      const envKey = JSON.stringify({
        env: { ...env, ...(key === null ? {} : { [API_KEY_ENV]: createHash("sha256").update(key).digest("hex") }) },
        tools: toolNames,
        thread: threadConfig,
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
        // Every call runs the running turn's tool, after that turn's gate allowed it.
        let holder: Session | undefined;
        const bridge =
          (ctx.turnToolServers ?? []).length === 0
            ? null
            : await startToolBridge(
                () => holder?.turn?.ctx.turnToolServers,
                (call) => bridgeGate(holder, call),
              );
        session = { client, accountId: ctx.account.id, envKey, codexThreadId: null, turn: null, bridge, mcpItems };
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
      const bridged = s.bridge === null ? {} : s.bridge.config((ctx.turnToolServers ?? []).map((t) => t.name));
      const params = threadParams(ctx, bridged, key !== null);
      if (s.codexThreadId === null) {
        if (ctx.resumeSessionId !== null) {
          try {
            const resumed = await s.client.request<ThreadStartResult>("thread/resume", { ...params, threadId: ctx.resumeSessionId });
            assertEffectiveSandbox(ctx, resumed);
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
          } catch (error) {
            closeSession(ctx.threadId);
            throw error;
          }
          s.codexThreadId = startedThread.thread.id;
        }
      }
      const codexThreadId = s.codexThreadId;
      feed.push({ type: "session", sessionId: codexThreadId });
      const mapper = new TurnMapper(codexThreadId, ctx.model);
      const turn: ActiveTurn = {
        ctx,
        codexTurnId: null,
        interrupted: false,
        push: (method, raw) => {
          // A bridged tool's call: its item id becomes the id of the gate's ask for it.
          if (method === "item/started" && isRecord(raw) && isRecord(raw["item"]) && raw["item"]["type"] === "mcpToolCall") {
            const item = raw["item"];
            const key = `${String(item["server"])}/${String(item["tool"])}`;
            s.mcpItems.set(key, [...(s.mcpItems.get(key) ?? []), String(item["id"])]);
          }
          if (method === "item/started" && isRecord(raw) && isRecord(raw["item"]) && raw["item"]["type"] === "fileChange") {
            const item = raw["item"];
            const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
            pendingPaths.set(
              String(item["id"]),
              changes.flatMap((c) => (isRecord(c) && typeof c["path"] === "string" ? [c["path"]] : [])),
            );
          }
          for (const event of mapper.feed(method, raw)) feed.push(event);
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
      };
      s.turn = turn;
      starting.delete(ctx.threadId);
      // Stopped while the turn was starting: nothing is sent, the stream ends as a stopped turn's.
      if (stopped.delete(ctx.threadId)) {
        turn.end();
        return;
      }
      const request: TurnStartParams = {
        threadId: codexThreadId,
        input: turnInput(ctx),
        cwd: ctx.cwd,
        approvalPolicy: codexPolicy(ctx).approvalPolicy,
        ...(codexPolicy(ctx).legacy === undefined ? {} : { sandboxPolicy: codexPolicy(ctx).legacy!.sandboxPolicy }),
        ...(ctx.model === "default" ? {} : { model: ctx.model }),
      };
      const result = await s.client.request<{ turn?: { id?: string } }>("turn/start", request);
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

  const planUsage = (account: AccountContext): Effect.Effect<PlanUsageReport, AgentError> =>
    Effect.tryPromise({
      try: async () => {
        // An API key has no plan limits: said without starting Codex.
        if (opts.apiKey !== undefined && (await opts.apiKey(account)) !== null) {
          return { available: false, windows: [], extraUsage: null } satisfies PlanUsageReport;
        }
        const env = codexEnv({ account, agentEnv: {} }, baseEnv);
        const client = await connect(process.cwd(), env, null);
        try {
          const read = await client.request<{ account?: CodexAccount }>("account/read", {});
          if (read?.account === null || read?.account?.type !== "chatgpt") {
            return { available: false, windows: [], extraUsage: null } satisfies PlanUsageReport;
          }
          const limits = await client.request<{ rateLimits?: RateLimitSnapshot }>("account/rateLimits/read", {});
          const windows = rateLimitSignals(limits?.rateLimits ?? {}).map((s) => ({
            window: s.window,
            usedPct: s.usedPct,
            resetsAt: s.resetsAt,
          }));
          return { available: true, windows, extraUsage: null } satisfies PlanUsageReport;
        } finally {
          client.close();
        }
      },
      catch: (error) => new AgentError({ message: error instanceof Error ? error.message : String(error) }),
    });

  return {
    get info() {
      return info();
    },
    accountRecipe: codexAccountRecipe,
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
    closeAll: () => {
      for (const threadId of [...sessions.keys()]) closeSession(threadId);
    },
  };
};

/** The account's model catalog (`model/list`), for the composer's picker. */
export const listCodexModels = async (client: RpcClient): Promise<ReadonlyArray<{ id: string; label: string }>> => {
  const models: Array<{ id: string; label: string }> = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await client.request<ModelListResult>("model/list", cursor === undefined || cursor === null ? {} : { cursor });
    for (const model of result?.data ?? []) {
      if (model.hidden === true) continue;
      const id = model.model ?? model.id;
      models.push({ id, label: model.displayName ?? id });
    }
    cursor = result?.nextCursor;
    if (cursor === undefined || cursor === null) break;
  }
  return models;
};
