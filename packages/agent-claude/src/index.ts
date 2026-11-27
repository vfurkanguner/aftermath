import {
  AgentError,
  CLAUDE_MODELS,
  DEFAULT_MODEL_ID,
  type AgentAdapter,
  type AgentEvent,
  type TurnContext,
} from "@aftermath/contracts";
import {
  query,
  type CanUseTool,
  type HookCallback,
  type Options,
  type Query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Effect, Exit, Stream, type Schema } from "effect";
import { makeMapState, mapSdkMessage } from "./map-messages.js";

export { mapSdkMessage, makeMapState, type MapState } from "./map-messages.js";

/** How long `interrupt` waits for the stream to end before it aborts the subprocess. */
const INTERRUPT_ABORT_AFTER_MS = 5_000;

/** Write tools whose target path the outside-cwd guard inspects. */
const WRITE_TOOLS_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";

const DENY_MESSAGE = "The user denied this action.";

interface RunningTurn {
  readonly query: Query;
  readonly abort: AbortController;
  /** Resolves once the turn's stream has ended, whatever the cause. */
  readonly ended: Promise<void>;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const toAgentError = (error: unknown): AgentError => new AgentError({ message: errorMessage(error) });

async function* promptFor(text: string): AsyncGenerator<SDKUserMessage> {
  yield {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
  };
}

const makeCanUseTool =
  (ctx: TurnContext): CanUseTool =>
  async (name, input, { toolUseID, signal, blockedPath }) => {
    let decision: "allow" | "deny";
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
    return decision === "allow"
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: DENY_MESSAGE };
  };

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

const sleep = (ms: number): { done: Promise<false>; cancel: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return { done, cancel: () => clearTimeout(timer) };
};

export const makeClaudeAdapter = (): AgentAdapter => {
  const running = new Map<string, RunningTurn>();

  const startTurn = (ctx: TurnContext): Stream.Stream<AgentEvent, AgentError> =>
    Stream.suspend(() => {
      const abort = new AbortController();
      const options: Options = {
        cwd: ctx.cwd,
        resume: ctx.resumeSessionId ?? undefined,
        ...(ctx.model === DEFAULT_MODEL_ID ? {} : { model: ctx.model }),
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code" },
        tools: { type: "preset", preset: "claude_code" },
        permissionMode: "default",
        canUseTool: makeCanUseTool(ctx),
        hooks: {
          PreToolUse: [{ matcher: WRITE_TOOLS_MATCHER, hooks: [makeOutsideCwdHook(ctx)] }],
        },
        includePartialMessages: true,
        abortController: abort,
        // `env` is omitted on purpose: the subprocess inherits the server env.
      };

      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => {
        markEnded = resolve;
      });

      let q: Query;
      try {
        q = query({ prompt: promptFor(ctx.input.text), options });
      } catch (error) {
        return Stream.fail(toAgentError(error));
      }
      const turn: RunningTurn = { query: q, abort, ended };
      running.set(ctx.threadId, turn);

      const state = makeMapState();
      return Stream.fromAsyncIterable(q, toAgentError).pipe(
        Stream.flatMap((msg) => Stream.fromIterable(mapSdkMessage(msg, state))),
        Stream.onExit((exit) =>
          Effect.sync(() => {
            // Stopped from outside (fiber interrupted) or failed: make sure the subprocess goes.
            if (!Exit.isSuccess(exit) && !abort.signal.aborted) abort.abort();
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
  };
};
