import type { AgentEvent } from "@aftermath/contracts";
import { TurnMapper } from "./map.js";
import type { ThreadStartParams, TurnStartParams } from "./protocol.js";
import type { RpcClient } from "./rpc.js";

/*
 * AFT-530: the suggested next message for a Codex chat. Codex's app-server has no suggestion of its
 * own, so after a turn completed the same app-server (the chat's own account and login) runs one
 * ephemeral thread on the account's small model, with no tools and nothing saved, and its one-line
 * answer is the suggestion. Never with a model outside the account's own catalog.
 */

/** The account's small, fast models, in order of preference (matched on the catalog's ids). */
const SMALL_MODEL = [/mini/i, /nano/i, /spark/i, /flash/i, /lite/i];

/** The account's small model from its catalog (`model/list`), or null: then no suggestion. */
export const pickSmallModel = (catalog: ReadonlyArray<{ readonly id: string }>): string | null => {
  for (const pattern of SMALL_MODEL) {
    const found = catalog.find((m) => pattern.test(m.id));
    if (found !== undefined) return found.id;
  }
  return null;
};

/** What each side of the exchange contributes at most (characters: a small token budget). */
export const SUGGEST_CONTEXT_CHARS = 1_500;
/** A suggestion that takes longer than this is dropped. */
export const SUGGEST_TIMEOUT_MS = 30_000;

export const SUGGEST_INSTRUCTIONS = [
  "You predict the user's next message in a coding chat.",
  "Reply with that message only: one line, at most 12 words, in the language the user writes in.",
  "Make it specific to what just happened (e.g. \"Run the tests\", \"Commit this\", \"Yes, go ahead with option 2\").",
  "Do not use tools. No quotes, no explanation. Reply with nothing if no natural next message exists.",
].join(" ");

const tail = (text: string): string => (text.length <= SUGGEST_CONTEXT_CHARS ? text : `…${text.slice(-SUGGEST_CONTEXT_CHARS)}`);

/** The one message the small model reads: the owner's last message and the agent's reply, trimmed. */
export const suggestPrompt = (userText: string, reply: string): string =>
  `The user wrote:\n${tail(userText.trim())}\n\nThe assistant replied:\n${tail(reply.trim())}\n\nThe user's next message:`;

/**
 * The suggestion thread's params (review finding, AFT-530): the chat's own account (`config` holds
 * its API-key provider when the chat runs on a key), every MCP server of the account's own Codex
 * config off, no shell or web search, a read-only sandbox, and an approval policy under which
 * anything Codex does not hold safe is asked for (and the adapter declines every ask of this
 * thread). Only for an owner's unsandboxed chat: the adapter never runs it for a sandboxed, card
 * or non-owner turn.
 */
export const suggestionThreadParams = (opts: {
  readonly model: string;
  readonly cwd: string;
  /** The chat's API-key provider config (`apiKeyConfig`) when it runs on a key; else nothing. */
  readonly accountConfig: Readonly<Record<string, unknown>>;
  /** The MCP servers of the account's own Codex config (`config/read`): all turned off. */
  readonly ownServers: ReadonlyArray<string>;
}): ThreadStartParams => ({
  model: opts.model,
  cwd: opts.cwd,
  approvalPolicy: "untrusted",
  sandbox: "read-only",
  developerInstructions: SUGGEST_INSTRUCTIONS,
  ephemeral: true,
  config: {
    ...opts.accountConfig,
    features: { shell_tool: false, web_search_request: false },
    ...(opts.ownServers.length === 0
      ? {}
      : { mcp_servers: Object.fromEntries(opts.ownServers.map((name) => [name, { enabled: false }])) }),
  },
});

/**
 * Whether Codex applied what the suggestion thread asked for: a read-only sandbox and the asking
 * approval policy. A `config.toml` that overrides either (a `sandbox_mode`, a default approval)
 * fails it, and the call is dropped before anything is sent.
 */
export const suggestionThreadHolds = (result: unknown): boolean => {
  if (typeof result !== "object" || result === null) return false;
  const r = result as Record<string, unknown>;
  const sandbox = r["sandbox"];
  const readOnly = typeof sandbox === "object" && sandbox !== null && (sandbox as Record<string, unknown>)["type"] === "readOnly";
  const networkOff = readOnly && (sandbox as Record<string, unknown>)["networkAccess"] !== true;
  return networkOff && r["approvalPolicy"] === "untrusted";
};

/** One running suggestion call: it hears its own thread's notifications. */
export interface SideCall {
  readonly threadId: () => string | null;
  readonly push: (method: string, params: unknown) => void;
}

/**
 * Runs the ephemeral call on `client`; resolves to its text and usage, or null (no small model,
 * a failure, an empty answer, or no answer in time). Never throws. `attach` hands the call to the
 * session's notification routing while it runs, and is called with null when it is done.
 */
export const runSuggestion = async (opts: {
  readonly client: RpcClient;
  readonly params: ThreadStartParams;
  readonly prompt: string;
  readonly attach: (call: SideCall | null) => void;
  readonly timeoutMs?: number;
}): Promise<{ readonly text: string; readonly usage: Extract<AgentEvent, { type: "usage" }> | undefined } | null> => {
  let sideThreadId: string | null = null;
  let mapper: TurnMapper | null = null;
  let text = "";
  const started = Date.now();
  let settle: (ok: boolean) => void = () => {};
  const done = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => settle(false), opts.timeoutMs ?? SUGGEST_TIMEOUT_MS);
  timer.unref?.();
  opts.attach({
    threadId: () => sideThreadId,
    push: (method, params) => {
      if (mapper === null) return;
      for (const event of mapper.feed(method, params)) if (event.type === "text-delta") text += event.text;
      if (mapper.outcome !== null) settle(mapper.outcome.status === "completed");
    },
  });
  try {
    const params = opts.params;
    const model = params.model ?? "default";
    const thread = await opts.client.request<{ thread: { id: string } }>("thread/start", params);
    sideThreadId = thread.thread.id;
    // Not what was asked for (a config.toml override): nothing is sent on it.
    if (!suggestionThreadHolds(thread)) return null;
    mapper = new TurnMapper(sideThreadId, model);
    const request: TurnStartParams = {
      threadId: sideThreadId,
      input: [{ type: "text", text: opts.prompt }],
      cwd: params.cwd,
      approvalPolicy: params.approvalPolicy,
      ...(params.model === undefined ? {} : { model: params.model }),
    };
    await opts.client.request("turn/start", request);
    const ok = await done;
    if (!ok || text.trim() === "") return null;
    const usage = mapper.usage(Date.now() - started);
    return { text, usage: usage?.type === "usage" ? usage : undefined };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    opts.attach(null);
  }
};
