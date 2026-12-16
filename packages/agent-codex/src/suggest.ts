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
  readonly cwd: string;
  readonly model: string;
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
    const params: ThreadStartParams = {
      model: opts.model,
      cwd: opts.cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      developerInstructions: SUGGEST_INSTRUCTIONS,
      ephemeral: true,
    };
    const thread = await opts.client.request<{ thread: { id: string } }>("thread/start", params);
    sideThreadId = thread.thread.id;
    mapper = new TurnMapper(sideThreadId, opts.model);
    const request: TurnStartParams = {
      threadId: sideThreadId,
      input: [{ type: "text", text: opts.prompt }],
      cwd: opts.cwd,
      approvalPolicy: "never",
      model: opts.model,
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
