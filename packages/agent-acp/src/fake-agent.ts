/*
 * An in-process fake ACP agent for tests: answers initialize, authenticate and the session
 * methods, and plays a script per prompt (updates, permission requests, a stop reason).
 */
import type { Transport } from "./rpc.js";

export type FakeStep =
  | { readonly update: Record<string, unknown> }
  /** Asks for permission; the selected option id (or "cancelled") is recorded in `decisions`. */
  | { readonly permission: { readonly toolCall: Record<string, unknown>; readonly options?: ReadonlyArray<Record<string, unknown>> } }
  /** Waits for a `session/cancel`. */
  | { readonly waitCancel: true }
  /** Calls a tool on one of the session's HTTP MCP servers; the answer is recorded in `mcpResults`. */
  | { readonly mcpCall: { readonly server: string; readonly tool: string; readonly input: Record<string, unknown> } };

export interface FakeAgentOptions {
  readonly authMethods?: ReadonlyArray<{ id: string; name: string }>;
  /** Session calls answer `-32000` until one of these methods is authenticated. */
  readonly requireAuth?: ReadonlyArray<string>;
  readonly loadSession?: boolean;
  /** Advertises `mcpCapabilities.http`. */
  readonly mcpHttp?: boolean;
  readonly models?: ReadonlyArray<{ value: string; name: string }>;
  readonly modes?: ReadonlyArray<string>;
  /** AFT-587: sent as an `available_commands_update` right after `session/new` answers. */
  readonly commands?: ReadonlyArray<Record<string, unknown>>;
  /** The script of each prompt, in order. */
  readonly prompts: ReadonlyArray<{ readonly steps: ReadonlyArray<FakeStep>; readonly stopReason?: string; readonly usage?: Record<string, unknown> }>;
}

export const DEFAULT_OPTIONS = [
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject-once", name: "Deny", kind: "reject_once" },
];

export interface FakeAgent {
  readonly transport: Transport;
  /** Every request the client sent, by method. */
  readonly received: Array<{ method: string; params: unknown }>;
  readonly decisions: string[];
  readonly mcpResults: unknown[];
  closed: boolean;
}

export const fakeAcpAgent = (opts: FakeAgentOptions): FakeAgent => {
  let lineListener: (line: string) => void = () => {};
  const closeListeners: Array<(why: string) => void> = [];
  const received: Array<{ method: string; params: unknown }> = [];
  const decisions: string[] = [];
  const mcpResults: unknown[] = [];
  let mcpServers: ReadonlyArray<Record<string, unknown>> = [];
  let authed = (opts.requireAuth ?? []).length === 0;
  let nextId = 1000;
  const pending = new Map<number, (result: unknown) => void>();
  let cancelWaiter: (() => void) | null = null;
  let promptIndex = 0;
  let sessionCount = 0;
  const agent: FakeAgent = {
    received,
    decisions,
    mcpResults,
    closed: false,
    transport: {
      send: (line) => void handle(JSON.parse(line) as Record<string, unknown>),
      onLine: (listener) => {
        lineListener = listener;
      },
      onClose: (listener) => {
        closeListeners.push(listener);
      },
      close: () => {
        agent.closed = true;
        for (const listener of closeListeners) listener("closed");
      },
    },
  };
  const emit = (message: Record<string, unknown>) => queueMicrotask(() => lineListener(JSON.stringify({ jsonrpc: "2.0", ...message })));
  const ask = (method: string, params: unknown) =>
    new Promise<unknown>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      emit({ id, method, params });
    });
  const sessionState = () => ({
    ...(opts.models === undefined
      ? {}
      : { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: opts.models[0]?.value, options: opts.models }] }),
    ...(opts.modes === undefined ? {} : { modes: { currentModeId: opts.modes[0], availableModes: opts.modes.map((id) => ({ id, name: id })) } }),
  });
  const handle = async (message: Record<string, unknown>) => {
    const { id, method, params } = message as { id?: number; method?: string; params?: Record<string, unknown> };
    if (method === undefined) {
      if (typeof id === "number") pending.get(id)?.((message as { result?: unknown }).result);
      return;
    }
    received.push({ method, params });
    const reply = (result: unknown) => emit({ id, result });
    const fail = (code: number, msg: string) => emit({ id, error: { code, message: msg } });
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: opts.loadSession === true,
            promptCapabilities: { image: true },
            mcpCapabilities: { http: opts.mcpHttp === true },
          },
          authMethods: opts.authMethods ?? [],
        });
      case "authenticate":
        if ((opts.requireAuth ?? []).includes(String(params?.["methodId"]))) authed = true;
        return reply({});
      case "session/new":
        if (!authed) return fail(-32000, "Authentication required");
        mcpServers = Array.isArray(params?.["mcpServers"]) ? (params["mcpServers"] as Array<Record<string, unknown>>) : [];
        reply({ sessionId: `sess-${++sessionCount}`, ...sessionState() });
        if (opts.commands !== undefined) {
          emit({ method: "session/update", params: { sessionId: `sess-${sessionCount}`, update: { sessionUpdate: "available_commands_update", availableCommands: opts.commands } } });
        }
        return;
      case "session/load":
        if (!authed) return fail(-32000, "Authentication required");
        if (opts.loadSession !== true) return fail(-32601, "not supported");
        // A reload replays history first: the client must not show it again.
        emit({ method: "session/update", params: { sessionId: params?.["sessionId"], update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } } } });
        return reply(sessionState());
      case "session/set_mode":
      case "session/set_config_option":
      case "session/set_model":
        return reply({});
      case "session/cancel":
        cancelWaiter?.();
        return;
      case "session/prompt": {
        const script = opts.prompts[promptIndex++] ?? { steps: [] };
        const sessionId = params?.["sessionId"];
        let cancelled = false;
        for (const step of script.steps) {
          if ("update" in step) emit({ method: "session/update", params: { sessionId, update: step.update } });
          else if ("permission" in step) {
            const result = (await ask("session/request_permission", {
              sessionId,
              toolCall: step.permission.toolCall,
              options: step.permission.options ?? DEFAULT_OPTIONS,
            })) as { outcome?: { outcome?: string; optionId?: string } };
            decisions.push(result?.outcome?.outcome === "selected" ? String(result.outcome.optionId) : "cancelled");
          } else if ("mcpCall" in step) {
            const server = mcpServers.find((s) => s["name"] === step.mcpCall.server);
            if (server === undefined) {
              mcpResults.push("no such server");
            } else {
              const headers = Object.fromEntries(
                (server["headers"] as Array<{ name: string; value: string }>).map((h) => [h.name, h.value]),
              );
              const response = await fetch(String(server["url"]), {
                method: "POST",
                headers: { ...headers, "content-type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: step.mcpCall.tool, arguments: step.mcpCall.input } }),
              });
              mcpResults.push(((await response.json()) as { result?: unknown }).result);
            }
          } else {
            await new Promise<void>((resolve) => {
              cancelWaiter = resolve;
            });
            cancelled = true;
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return reply({ stopReason: cancelled ? "cancelled" : (script.stopReason ?? "end_turn"), ...(script.usage === undefined ? {} : { usage: script.usage }) });
      }
      default:
        return fail(-32601, `unknown method ${method}`);
    }
  };
  return agent;
};
