/*
 * A generic Agent Client Protocol adapter: drives any ACP agent (a child speaking ACP over stdio)
 * behind Aftermath's `AgentAdapter` contract. An agent package (Antigravity, later others) gives
 * an `AcpAgentSpec`: how to start its unmodified runtime, the env an account adds, which sign-in
 * method an account uses. One child per Aftermath thread, kept between turns; the ACP session id
 * is the thread's session id, so a restart reloads it (`session/load`) when the agent can.
 *
 * Approvals: every `session/request_permission` goes to the server's gate (`ctx.approve`) as
 * Claude's tool (`map.ts`); only `allow_once` is ever selected, so the agent never learns a
 * standing allow that would skip the gate. The client offers no file system or terminal
 * capability: the agent's own tools do the work, under its permission requests.
 *
 * Tools: the turn's in-process tool servers (`aftermath-board`, the review verdict) and Aftermath's
 * own MCP servers reach the agent through one loopback MCP bridge per session (agent-codex's), given
 * to the session as `http` MCP servers with a per-session bearer header (never in the env); each
 * call goes through the gate as Claude's `mcp__<server>__<tool>`. An agent that takes no HTTP MCP
 * server cannot run a turn that needs the in-process tools (a card's): refused. Aftermath's own
 * MCP servers start with `spec.upstreamEnv` (never the account's opened key: they are third-party
 * processes).
 *
 * Sandbox: ACP has no way to hand an agent a write/read policy, so a sandboxed turn runs the whole
 * agent child confined (`spec.confine`: seatbelt or bubblewrap, from the server). An agent with no
 * confinement refuses a sandboxed turn; it never runs one unconfined.
 *
 * The gate's limit: an agent may apply its own permission rules and its own MCP servers (agy's
 * `~/.gemini/config`) before asking, and ACP cannot turn those off, so such calls never reach the
 * gate. On an owner's chat that is the owner's own agent configuration; on a turn no owner watches
 * (a card, a review, a remote non-owner) an agent marked `ownRulesBypassGate` runs only sandboxed,
 * where whatever its rules allow stays confined to the turn's sandbox. Unsandboxed: refused.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  type AccountContext,
  type AccountRecipe,
  AgentError,
  type AgentAdapter,
  type AgentEvent,
  type AgentInfo,
  type CommandsSignal,
  DEFAULT_MODEL_ID,
  READ_ONLY_TOOLS,
  type SandboxPolicy,
  type TurnContext,
} from "@aftermath/contracts";
import { aftermathUpstreams, type BridgeUpstream, type StdioSpawner, startToolBridge, type ToolBridge } from "@aftermath/agent-codex";
import { Effect, type Schema, Stream } from "effect";
import { commandsFromAcp, isAllowed, permissionAsks, permissionOutcome, UpdateMapper, usageEvent } from "./map.js";
import {
  ACP_PROTOCOL_VERSION,
  AUTH_REQUIRED_CODE,
  type ContentBlock,
  type InitializeResult,
  type McpServer,
  type LoadSessionResult,
  METHODS,
  type NewSessionResult,
  type PromptResult,
  type RequestPermissionParams,
  type RequestPermissionResult,
} from "./protocol.js";
import { RpcClient, RpcError, stdioTransport, type Transport } from "./rpc.js";

export interface AcpChild {
  readonly transport: Transport;
  readonly pid?: number;
}

export interface AcpSpawnRequest {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** What one ACP agent is: the generic adapter's only agent-specific input. */
export interface AcpAgentSpec {
  readonly info: AgentInfo;
  readonly accountRecipe: AccountRecipe;
  /** The executable (on PATH) and its argv that start the agent's ACP server. */
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Shown when the executable is missing. */
  readonly missingMessage: string;
  /** Shown when the agent needs a sign-in the client cannot do (a browser login). */
  readonly signInMessage: string;
  /**
   * The child's env for a turn's account (credentials included, opened per spawn: never logged).
   * The adapter never adds the server's own env: the spec decides every name.
   */
  readonly env: (ctx: Pick<TurnContext, "account" | "agentEnv" | "agentEnvAllow" | "projectEnv">) => Promise<Record<string, string>>;
  /**
   * The env Aftermath's own MCP servers (the project's and the turn's, proxied through the bridge)
   * start with: the turn's env WITHOUT the account's credentials. Those servers are third-party
   * processes; the opened key reaches the agent child alone (as Codex's `API_KEY_ENV`).
   */
  readonly upstreamEnv: (ctx: Pick<TurnContext, "account" | "agentEnv" | "agentEnvAllow" | "projectEnv">) => Record<string, string>;
  /**
   * The agent applies rules of its own before asking (agy's permission rules, its own MCP servers
   * in its config), so some of its calls never reach `session/request_permission` and the gate.
   * Such an agent runs a turn no owner watches (a card's, a review's, a remote non-owner's) only
   * sandboxed: confined, whatever its rules let through stays inside the turn's sandbox.
   */
  readonly ownRulesBypassGate?: boolean;
  /**
   * The agent never asks before it acts (Pi), so the gate sees none of its calls: it runs only
   * sandboxed, and refuses a turn that must ask first or change nothing (ask, plan, a review).
   */
  readonly neverAsks?: boolean;
  /** An owner's chat runs without Aftermath's tools when the agent takes no HTTP MCP server. */
  readonly worksWithoutTools?: boolean;
  /**
   * The ACP auth method an account signs in with when the agent asks (`AUTH_REQUIRED`), or null
   * when the agent's own cached login is the account's (a browser sign-in done outside ACP).
   */
  readonly authMethod: (account: AccountContext) => Promise<string | null>;
  /** The session mode a turn asks for: ask before acting, or plan. Absent ids are not sent. */
  readonly modeFor?: (ctx: Pick<TurnContext, "planMode">) => string | null;
  /**
   * Runs `file args` confined to `policy`; null when this platform cannot. A sandboxed turn with
   * no confinement is refused.
   */
  readonly confine?: (policy: SandboxPolicy, file: string, args: ReadonlyArray<string>) => readonly [string, ReadonlyArray<string>] | null;
}

export interface AcpAdapterOptions {
  /** Starts the agent child; the default spawns the spec's command. Tests pass a fake. */
  readonly spawnAgent?: (req: AcpSpawnRequest) => AcpChild;
  readonly version?: string;
  readonly onChildSpawned?: (pid: number, threadId: string) => void;
  readonly onChildExited?: (pid: number) => void;
  /** A card turn's failure ends the thread's whole process tree. */
  readonly endProcessTree?: (threadId: string) => Promise<void>;
  /** Awaited before each turn (the CLI may be being replaced by its updater). */
  readonly beforeSpawn?: () => Promise<void>;
  /** Reads an attachment (tests). */
  readonly readAttachment?: (path: string) => Promise<Buffer>;
  /** Starts a proxied stdio MCP server (tests pass a fake). */
  readonly mcpSpawner?: StdioSpawner;
}

export const CLIENT_INFO = { name: "aftermath", title: "Aftermath" } as const;

const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];

/** A plan-mode or review turn: only reads are ever allowed, whatever the gate's mode. */
export const readOnlyTurn = (ctx: Pick<TurnContext, "planMode" | "disallowedTools">): boolean =>
  ctx.planMode === true || (ctx.disallowedTools !== undefined && ctx.disallowedTools.some((tool) => WRITE_TOOLS.includes(tool)));

export const NO_HTTP_MCP_MESSAGE = (label: string): string =>
  `${label} cannot reach Aftermath's tools (it takes no HTTP MCP server), so it cannot run this turn.`;

/** A turn no owner watches: its agent's every call must reach the gate. */
export const unwatchedTurn = (ctx: Pick<TurnContext, "cardTurn" | "forceAsk">): boolean => ctx.cardTurn === true || ctx.forceAsk === true;

export const UNWATCHED_UNSANDBOXED_MESSAGE = (label: string): string =>
  `${label} applies its own permission rules and MCP servers before Aftermath's approvals, so it runs card, review and shared-access turns only with the sandbox on. Turn the sandbox on for this card, or use another agent.`;

export const SANDBOX_UNAVAILABLE_MESSAGE = (label: string): string =>
  `${label} cannot run a sandboxed turn on this computer (its process could not be confined). Turn the sandbox off for this chat, or use another agent.`;

export const NEVER_ASKS_UNSANDBOXED_MESSAGE = (label: string): string =>
  `${label} never asks before it acts, so it runs only with the sandbox on. Turn the sandbox on for this thread, or use another agent.`;

export const NEVER_ASKS_MODE_MESSAGE = (label: string): string =>
  `${label} never asks before it acts, so it cannot run in Ask or Plan mode. Choose Auto, or use another agent.`;

const defaultSpawn =
  (missing: string) =>
  (req: AcpSpawnRequest): AcpChild => {
    const child = spawn(req.file, [...req.args], { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "ignore"] });
    const exitListeners: Array<(why: string) => void> = [];
    child.on("error", (error) => {
      for (const listener of exitListeners) listener(error.message.includes("ENOENT") ? missing : error.message);
    });
    child.on("exit", (code, signal) => {
      for (const listener of exitListeners) listener(`the agent exited (${signal ?? code ?? "?"})`);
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

interface ActiveTurn {
  readonly ctx: TurnContext;
  readonly mapper: UpdateMapper;
  readonly push: (event: AgentEvent) => void;
  cancelled: boolean;
}

interface Session {
  readonly client: RpcClient;
  readonly accountId: string;
  readonly envKey: string;
  readonly init: InitializeResult;
  acpSessionId: string | null;
  /** Updates are dropped while a reloaded session replays its history. */
  loading: boolean;
  turn: ActiveTurn | null;
  currentModel: string | null;
  currentMode: string | null;
  /** The session offers `model` as a config option (else `session/set_model` when it listed models). */
  modelOption: boolean;
  /** The session offers its modes as a config option (`mode`), not as ACP session modes. */
  modeOption: boolean;
  modes: ReadonlyArray<string>;
  /**
   * AFT-587: the commands each ACP session last announced (`available_commands_update`), by its
   * id: an agent announces them as `session/new` answers, before the adapter has the id.
   */
  readonly commands: Map<string, CommandsSignal>;
  /** The loopback bridge carrying the turns' tools and Aftermath's MCP servers; null: none. */
  readonly bridge: ToolBridge | null;
  readonly upstreams: ReadonlyArray<BridgeUpstream>;
  /** The session's MCP servers (`session/new` and `session/load` take them). */
  readonly mcpServers: ReadonlyArray<McpServer>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const RESUME_NOT_FOUND = /not found|no (such )?(session|conversation)|unknown session/i;

/** The user message as ACP content: the text, images inline (when the agent takes them), other files as links. */
export const promptBlocks = async (
  ctx: Pick<TurnContext, "input">,
  images: boolean,
  read: (path: string) => Promise<Buffer>,
): Promise<ReadonlyArray<ContentBlock>> => {
  const blocks: ContentBlock[] = [{ type: "text", text: ctx.input.text }];
  for (const a of ctx.input.attachments) {
    if (a.kind === "image" && images) {
      blocks.push({ type: "image", data: (await read(a.path)).toString("base64"), mimeType: a.mime, uri: pathToFileURL(a.path).href });
    } else {
      blocks.push({ type: "resource_link", uri: pathToFileURL(a.path).href, name: a.name, mimeType: a.mime, size: a.size });
    }
  }
  return blocks;
};

type Choice = { readonly value: string; readonly name?: string };

/** The values of a session's config option `id`, whichever group each is in. */
const optionValues = (result: LoadSessionResult, id: string): ReadonlyArray<Choice> | null => {
  const option = result.configOptions?.find((o) => isRecord(o) && o.id === id);
  if (option === undefined || !Array.isArray(option.options)) return null;
  const flat = option.options.flatMap((o: unknown) => (isRecord(o) && Array.isArray(o["options"]) ? (o["options"] as unknown[]) : [o]));
  return flat.flatMap((o) => (isRecord(o) && typeof o["value"] === "string" ? [{ value: o["value"], ...(typeof o["name"] === "string" ? { name: o["name"] } : {}) }] : []));
};

/** The models a session offers: its `model` config option's values, else its model list. */
export const sessionModels = (result: LoadSessionResult): ReadonlyArray<{ id: string; label: string }> => {
  const offered = optionValues(result, "model");
  if (offered !== null) return offered.map((o) => ({ id: o.value, label: o.name ?? o.value }));
  return (result.models?.availableModels ?? []).flatMap((m) =>
    isRecord(m) && typeof m.modelId === "string" ? [{ id: m.modelId, label: typeof m.name === "string" ? m.name : m.modelId }] : [],
  );
};

export const makeAcpAdapter = (spec: AcpAgentSpec, opts: AcpAdapterOptions = {}): AgentAdapter => {
  const sessions = new Map<string, Session>();
  const spawnAgent = opts.spawnAgent ?? defaultSpawn(spec.missingMessage);
  const read = opts.readAttachment ?? ((path: string) => readFile(path));
  let models: ReadonlyArray<{ id: string; label: string }> = [];
  const info = (): AgentInfo => ({
    ...spec.info,
    models: [...spec.info.models, ...models.filter((m) => !spec.info.models.some((d) => d.id === m.id) && m.id !== DEFAULT_MODEL_ID)],
  });
  /** Counts the CLI's replacements: part of each session's key, so an older child is not reused. */
  let cliGeneration = 0;
  const starting = new Set<string>();
  const stopped = new Set<string>();

  const closeSession = (threadId: string): void => {
    const session = sessions.get(threadId);
    if (session === undefined) return;
    sessions.delete(threadId);
    session.client.close();
    session.bridge?.close();
    for (const upstream of session.upstreams) upstream.close();
  };

  /** A bridged call as the gate reads it (`mcp__<server>__<tool>`): allowed, or refused with the owner's words. */
  const bridgeGate = async (
    session: Session | undefined,
    call: { readonly server: string; readonly tool: string; readonly input: Record<string, unknown> },
  ): Promise<{ readonly allow: true } | { readonly allow: false; readonly message: string }> => {
    const turn = session?.turn;
    if (turn === null || turn === undefined) return { allow: false, message: "No turn is running." };
    const toolName = `mcp__${call.server}__${call.tool}`;
    const outcome = await Effect.runPromise(
      turn.ctx.approve({ toolCallId: `bridge-${call.server}-${randomUUID()}`, toolName, input: call.input as Schema.Json }),
    );
    if (isAllowed(outcome)) return { allow: true };
    return { allow: false, message: typeof outcome === "object" && "denyMessage" in outcome ? outcome.denyMessage : "The user denied this tool call." };
  };

  const onPermission = async (session: Session, params: unknown): Promise<RequestPermissionResult> => {
    const turn = session.turn;
    if (turn === null || !isRecord(params) || !isRecord(params["toolCall"]) || !Array.isArray(params["options"])) {
      return { outcome: { outcome: "cancelled" } };
    }
    const p = params as unknown as RequestPermissionParams;
    if (turn.cancelled) return { outcome: { outcome: "cancelled" } };
    const asks = permissionAsks(p.toolCall, `acp-${Date.now()}`);
    // Nothing the gate could judge (a file change naming no file): refused.
    if (asks.length === 0) return { outcome: permissionOutcome(p.options, false) };
    const readOnly = readOnlyTurn(turn.ctx);
    for (const ask of asks) {
      if (readOnly && !READ_ONLY_TOOLS.includes(ask.toolName)) return { outcome: permissionOutcome(p.options, false) };
      const outcome = await Effect.runPromise(turn.ctx.approve(ask));
      if (!isAllowed(outcome)) return { outcome: permissionOutcome(p.options, false) };
    }
    return { outcome: permissionOutcome(p.options, true) };
  };

  const wire = (threadId: string, session: Session): void => {
    session.client.onNotification((method, params) => {
      if (method !== METHODS.update || !isRecord(params)) return;
      const update = params["update"];
      // AFT-587: an agent announces its commands when the session opens, before any turn: kept,
      // and handed to each turn (the composer's catalog).
      const commands = commandsFromAcp(update);
      if (commands !== null && typeof params["sessionId"] === "string") {
        session.commands.set(params["sessionId"], commands);
        if (params["sessionId"] === session.acpSessionId) session.turn?.push(commands);
        return;
      }
      if (params["sessionId"] !== session.acpSessionId) return;
      if (session.loading || session.turn === null) return;
      if (isRecord(update) && update["sessionUpdate"] === "current_mode_update" && typeof update["currentModeId"] === "string") {
        session.currentMode = update["currentModeId"];
      }
      for (const event of session.turn.mapper.feed(update)) session.turn.push(event);
    });
    session.client.onRequest(async (method, params) => {
      if (method === METHODS.requestPermission) return onPermission(session, params);
      // No file system or terminal capability was offered: anything else is refused.
      throw new RpcError(`unsupported request ${method}`, -32601);
    });
    session.client.onClose(() => {
      if (sessions.get(threadId) === session) sessions.delete(threadId);
      session.bridge?.close();
      for (const upstream of session.upstreams) upstream.close();
    });
  };

  const connect = async (ctx: TurnContext, env: Record<string, string>): Promise<{ client: RpcClient; init: InitializeResult }> => {
    let file = spec.command;
    let args: ReadonlyArray<string> = spec.args;
    if (ctx.sandbox !== null) {
      const confined = spec.confine?.(ctx.sandbox, file, args) ?? null;
      if (confined === null) throw new AgentError({ message: SANDBOX_UNAVAILABLE_MESSAGE(spec.info.label), reason: "sandbox-unavailable" });
      [file, args] = confined;
    }
    const child = spawnAgent({ file, args, cwd: ctx.cwd, env });
    if (child.pid !== undefined) {
      const pid = child.pid;
      opts.onChildSpawned?.(pid, ctx.threadId);
      child.transport.onClose(() => opts.onChildExited?.(pid));
    }
    const client = new RpcClient(child.transport);
    const init = await client.request<InitializeResult>(METHODS.initialize, {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { ...CLIENT_INFO, version: opts.version ?? "0.0.0" },
    });
    return { client, init: isRecord(init) ? init : {} };
  };

  /** A session call that may need the account's sign-in first: signed in once, then retried. */
  const withAuth = async <T>(session: Session, account: AccountContext, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== AUTH_REQUIRED_CODE) throw error;
      const method = await spec.authMethod(account);
      const offered = (session.init.authMethods ?? []).some((m) => isRecord(m) && m.id === method);
      if (method === null || !offered) throw new AgentError({ message: spec.signInMessage });
      await session.client.request(METHODS.authenticate, { methodId: method });
      return await call();
    }
  };

  const applySessionState = (session: Session, result: LoadSessionResult): void => {
    const list = sessionModels(result);
    if (list.length > 0) models = list;
    session.modelOption = result.configOptions?.some((o) => isRecord(o) && o.id === "model") === true;
    session.currentModel =
      result.configOptions?.find((o) => isRecord(o) && o.id === "model")?.currentValue ?? result.models?.currentModelId ?? null;
    const modes = (result.modes?.availableModes ?? []).flatMap((m) => (isRecord(m) && typeof m.id === "string" ? [m.id] : []));
    const offered = modes.length > 0 ? null : optionValues(result, "mode");
    session.modeOption = offered !== null;
    session.modes = offered?.map((o) => o.value) ?? modes;
    session.currentMode =
      (offered === null ? result.modes?.currentModeId : result.configOptions?.find((o) => isRecord(o) && o.id === "mode")?.currentValue) ?? null;
  };

  const runTurn = (ctx: TurnContext): AsyncIterable<AgentEvent> => {
    const feed = new Feed<AgentEvent>();
    const started = Date.now();
    stopped.delete(ctx.threadId);
    starting.add(ctx.threadId);
    void (async () => {
      // Its own rules could let a call past the gate: on a turn no owner watches, only confined.
      if (spec.neverAsks === true) {
        if (ctx.sandbox === null) throw new AgentError({ message: NEVER_ASKS_UNSANDBOXED_MESSAGE(spec.info.label), reason: "sandbox-unavailable" });
        if (ctx.askMode === true || readOnlyTurn(ctx)) throw new AgentError({ message: NEVER_ASKS_MODE_MESSAGE(spec.info.label) });
      }
      if (spec.ownRulesBypassGate === true && unwatchedTurn(ctx) && ctx.sandbox === null) {
        throw new AgentError({ message: UNWATCHED_UNSANDBOXED_MESSAGE(spec.info.label), reason: "sandbox-unavailable" });
      }
      // Before the session is looked up: a turn on an open session waits for an update too.
      await opts.beforeSpawn?.();
      const env = await spec.env(ctx);
      // What the child reads only at start: its env (a digest: it may hold a key) and the sandbox.
      // And the session's MCP servers: the tool servers' names, Aftermath's servers (a digest:
      // their configs may hold secrets). A change starts a fresh child, which reloads the session.
      const toolNames = (ctx.turnToolServers ?? []).map((t) => t.name).sort();
      const envKey = createHash("sha256")
        .update(JSON.stringify({ cli: cliGeneration, env, sandbox: ctx.sandbox, tools: toolNames, mcp: { turn: ctx.turnMcpServers ?? {}, project: ctx.projectMcpServers ?? {} } }))
        .digest("hex");
      let session = sessions.get(ctx.threadId);
      if (session !== undefined && (session.accountId !== ctx.account.id || session.envKey !== envKey || session.client.closed)) {
        closeSession(ctx.threadId);
        session = undefined;
      }
      if (session === undefined) {
        const { client, init } = await connect(ctx, env);
        const http = init.agentCapabilities?.mcpCapabilities?.http === true;
        // An owner's chat goes on without Aftermath's tools; a card's turn needs them.
        if (toolNames.length > 0 && !http && (unwatchedTurn(ctx) || spec.worksWithoutTools !== true)) {
          client.close();
          throw new AgentError({ message: NO_HTTP_MCP_MESSAGE(spec.info.label) });
        }
        // Aftermath's own MCP servers: proxied through the bridge, so each call reaches the gate.
        const { upstreams } = http
          ? aftermathUpstreams(
              { ...(ctx.turnMcpServers === undefined ? {} : { turn: ctx.turnMcpServers }), ...(ctx.projectMcpServers === undefined ? {} : { project: ctx.projectMcpServers }) },
              // Never the account's key: these are third-party processes.
              { env: spec.upstreamEnv(ctx), cwd: ctx.cwd },
              {
                ...(opts.mcpSpawner === undefined ? {} : { spawner: opts.mcpSpawner }),
                // Their processes are the thread's children too: swept with it, at boot or a failed card.
                children: {
                  onSpawned: (pid) => opts.onChildSpawned?.(pid, ctx.threadId),
                  onExited: (pid) => opts.onChildExited?.(pid),
                },
              },
            )
          : { upstreams: [] as ReadonlyArray<BridgeUpstream> };
        const names = http ? [...new Set([...toolNames, ...upstreams.map((u) => u.name)])] : [];
        const listed = sessionModels({ models: init._meta?.modelState ?? null });
        if (listed.length > 0) models = listed;
        let holder: Session | undefined;
        const bridge =
          names.length === 0
            ? null
            : await startToolBridge(
                () => holder?.turn?.ctx.turnToolServers,
                (call) => bridgeGate(holder, call),
                () => holder?.upstreams ?? [],
              );
        const mcpServers: McpServer[] =
          bridge === null
            ? []
            : Object.entries(bridge.config(names)).map(([name, entry]) => {
                const e = entry as { url: string; http_headers: Record<string, string> };
                return { type: "http" as const, name, url: e.url, headers: Object.entries(e.http_headers).map(([n, value]) => ({ name: n, value })) };
              });
        session = {
          client,
          accountId: ctx.account.id,
          envKey,
          init,
          acpSessionId: null,
          loading: false,
          turn: null,
          currentModel: null,
          currentMode: null,
          modelOption: false,
          modeOption: false,
          modes: [],
          commands: new Map(),
          bridge,
          upstreams,
          mcpServers,
        };
        holder = session;
        sessions.set(ctx.threadId, session);
        wire(ctx.threadId, session);
      }
      const s = session;
      if (s.acpSessionId === null) {
        const base = { cwd: ctx.cwd, mcpServers: s.mcpServers };
        if (ctx.resumeSessionId !== null && s.init.agentCapabilities?.loadSession === true) {
          s.loading = true;
          try {
            const loaded = await withAuth(s, ctx.account, () =>
              s.client.request<LoadSessionResult>(METHODS.loadSession, { ...base, sessionId: ctx.resumeSessionId }),
            );
            applySessionState(s, isRecord(loaded) ? loaded : {});
            s.acpSessionId = ctx.resumeSessionId;
          } catch (error) {
            if (error instanceof AgentError) throw error;
            const message = error instanceof Error ? error.message : "load failed";
            throw new AgentError({ message, ...(RESUME_NOT_FOUND.test(message) ? { resumeNotFound: true } : {}) });
          } finally {
            s.loading = false;
          }
        } else if (ctx.resumeSessionId !== null) {
          // The agent cannot reload a session: the engine starts the thread's session afresh.
          throw new AgentError({ message: `${spec.info.label} cannot resume this session`, resumeNotFound: true });
        } else {
          const created = await withAuth(s, ctx.account, () => s.client.request<NewSessionResult>(METHODS.newSession, base));
          if (!isRecord(created) || typeof created.sessionId !== "string") throw new AgentError({ message: `${spec.info.label} did not start a session` });
          applySessionState(s, created);
          s.acpSessionId = created.sessionId;
        }
      }
      const sessionId = s.acpSessionId!;
      feed.push({ type: "session", sessionId });
      // The turn's mode (ask first, or plan) and model, when the agent offers them.
      const mode = spec.modeFor?.(ctx) ?? null;
      if (mode !== null && s.modes.includes(mode) && s.currentMode !== mode) {
        if (s.modeOption) await s.client.request(METHODS.setConfigOption, { sessionId, configId: "mode", value: mode });
        else await s.client.request(METHODS.setMode, { sessionId, modeId: mode });
        s.currentMode = mode;
      }
      if (ctx.model !== DEFAULT_MODEL_ID && s.currentModel !== ctx.model) {
        if (s.modelOption) await s.client.request(METHODS.setConfigOption, { sessionId, configId: "model", value: ctx.model });
        else await s.client.request(METHODS.setModel, { sessionId, modelId: ctx.model });
        s.currentModel = ctx.model;
      }
      const turn: ActiveTurn = { ctx, mapper: new UpdateMapper(ctx.turnId), push: (event) => feed.push(event), cancelled: false };
      s.turn = turn;
      const announced = s.commands.get(sessionId);
      if (announced !== undefined) feed.push(announced);
      starting.delete(ctx.threadId);
      if (stopped.delete(ctx.threadId)) {
        s.turn = null;
        feed.end();
        return;
      }
      const prompt = await promptBlocks(ctx, s.init.agentCapabilities?.promptCapabilities?.image === true, read);
      let result: PromptResult | undefined;
      try {
        result = await s.client.request<PromptResult>(METHODS.prompt, { sessionId, prompt });
      } finally {
        for (const event of turn.mapper.unfinished()) feed.push(event);
        if (s.turn === turn) s.turn = null;
      }
      const usage = usageEvent(result, ctx.model, Date.now() - started);
      if (usage !== null) feed.push(usage);
      const stop = isRecord(result) ? result.stopReason : undefined;
      if (stop === "cancelled" || turn.cancelled) {
        // The server knows why it stopped the turn; the stream just ends.
      } else if (stop === "refusal") {
        feed.push({ type: "turn-failed", message: `${spec.info.label} refused to continue.` });
      } else if (stop === "max_tokens" || stop === "max_turn_requests") {
        feed.push({ type: "turn-failed", message: `${spec.info.label} stopped: ${stop === "max_tokens" ? "the token limit" : "the request limit"} was reached.` });
      } else {
        feed.push({ type: "turn-completed" });
      }
      feed.end();
    })().catch((error: unknown) => {
      starting.delete(ctx.threadId);
      stopped.delete(ctx.threadId);
      const session = sessions.get(ctx.threadId);
      if (session?.turn?.ctx === ctx) session.turn = null;
      if (ctx.cardTurn === true) void opts.endProcessTree?.(ctx.threadId);
      feed.end(error instanceof AgentError ? error : new AgentError({ message: error instanceof Error ? error.message : String(error) }));
    });
    return feed;
  };

  return {
    get info() {
      return info();
    },
    accountRecipe: spec.accountRecipe,
    ...(spec.ownRulesBypassGate === true ? { unwatchedNeedsSandbox: true } : {}),
    startTurn: (ctx) =>
      Stream.fromAsyncIterable(runTurn(ctx), (error) =>
        error instanceof AgentError ? error : new AgentError({ message: error instanceof Error ? error.message : String(error) }),
      ),
    interrupt: (threadId) =>
      Effect.sync(() => {
        const session = sessions.get(threadId);
        const turn = session?.turn;
        if (session === undefined || turn === null || turn === undefined) {
          if (starting.has(threadId)) stopped.add(threadId);
          return;
        }
        turn.cancelled = true;
        // ACP: a notification; the pending prompt then answers `cancelled`.
        session.client.notify(METHODS.cancel, { sessionId: session.acpSessionId });
      }),
    closeThread: closeSession,
    cliBusy: () => starting.size > 0 || [...sessions.values()].some((s) => s.turn !== null),
    cliReplaced: () => {
      cliGeneration++;
    },
    closeAll: () => {
      for (const threadId of [...sessions.keys()]) closeSession(threadId);
    },
  };
};
