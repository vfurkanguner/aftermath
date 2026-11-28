import {
  AgentError,
  CLAUDE_MODELS,
  DEFAULT_MODEL_ID,
  type AgentAdapter,
  type AgentEvent,
  type TurnAttachment,
  type TurnContext,
  type TurnInput,
} from "@aftermath/contracts";
import type {
  CanUseTool,
  HookCallback,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { readFile } from "node:fs/promises";
import { Effect, Exit, Stream, type Schema } from "effect";
import { makeMapState, mapSdkMessage } from "./map-messages.js";

export {
  mapSdkMessage,
  makeMapState,
  type MapState,
  type MapStateOptions,
} from "./map-messages.js";

/** How long `interrupt` waits for the stream to end before it aborts the subprocess. */
const INTERRUPT_ABORT_AFTER_MS = 5_000;

/** Write tools whose target path the outside-cwd guard inspects. */
const WRITE_TOOLS_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";

const DENY_MESSAGE = "The user denied this action.";

/** The turn's failure when the SDK package (or its native binary's loader) cannot be imported. */
export const SDK_UNAVAILABLE_MESSAGE = "Claude Agent SDK not available";

/**
 * What the Claude CLI prints (stderr, carried into the SDK's exit error, or an error
 * result) when `--resume` names a transcript it no longer has.
 */
const RESUME_NOT_FOUND = /No conversation found/;

/** Env variables the Claude child never inherits: the app's own settings and test switches. */
const PRIVATE_ENV_PREFIX = "AFTERMATH_";

const childEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith(PRIVATE_ENV_PREFIX)),
  );

type QueryFn = typeof import("@anthropic-ai/claude-agent-sdk").query;
let sdkQuery: Promise<QueryFn> | undefined;

/**
 * The SDK is loaded on the first turn, not at module load: a packaging that drops it
 * fails Claude turns only, and the server (projects, history) keeps running.
 * A failed load is not cached, so a later turn tries again.
 */
const loadQuery = (): Effect.Effect<QueryFn, AgentError> =>
  Effect.tryPromise({
    try: () => {
      sdkQuery ??= import("@anthropic-ai/claude-agent-sdk").then((sdk) => sdk.query);
      return sdkQuery;
    },
    catch: (cause) => {
      sdkQuery = undefined;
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

export interface ClaudeAdapterOptions {
  /**
   * Test-only: the SDK's `query()` replaced. Everything else (prompt, options, the mapping, the
   * resume classification) is the adapter's own. Only `replaySdkFrames` sets it.
   */
  readonly query?: QueryFn;
}

export const makeClaudeAdapter = (opts: ClaudeAdapterOptions = {}): AgentAdapter => {
  const running = new Map<string, RunningTurn>();

  const startTurn = (ctx: TurnContext): Stream.Stream<AgentEvent, AgentError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const query = opts.query ?? (yield* loadQuery());
        if (ctx.input.text === "" && ctx.input.attachments.length === 0) {
          return yield* Effect.fail(new AgentError({ message: "Nothing to send" }));
        }
        const images = yield* loadImages(ctx.input);
        return runTurn(query, ctx, images);
      }),
    );

  const runTurn = (
    query: QueryFn,
    ctx: TurnContext,
    images: ReadonlyArray<LoadedImage>,
  ): Stream.Stream<AgentEvent, AgentError> =>
    Stream.suspend(() => {
      const resuming = ctx.resumeSessionId !== null;
      /** A failure that says the resumed session is gone, while resuming: flagged for the engine. */
      const classify = (message: string): AgentError =>
        new AgentError({
          message,
          ...(resuming && RESUME_NOT_FOUND.test(message) ? { resumeNotFound: true } : {}),
        });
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
        // The server env minus every AFTERMATH_* variable (the token is never in it).
        env: childEnv(),
      };

      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => {
        markEnded = resolve;
      });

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
      return Stream.fromAsyncIterable(q, (error) => classify(errorMessage(error))).pipe(
        Stream.flatMap((msg) => Stream.fromIterable(mapSdkMessage(msg, state))),
        // An error result that says the resumed session is gone becomes the flagged error.
        Stream.mapEffect((event) =>
          event.type === "turn-failed" && classify(event.message).resumeNotFound === true
            ? Effect.fail(classify(event.message))
            : Effect.succeed(event),
        ),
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

/** Yields between replayed frames, so a Stop can land mid-turn as it would on a live stream. */
const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * E2E only (the scripted agent's `sdkFrames` fixtures, never a packaged app): one turn of this
 * adapter whose SDK `query()` replays `frames`, raw SDK messages recorded in the SDK's own
 * shapes. The frames run through the adapter's real mapping (`mapSdkMessage`): the cumulative
 * differencing, the drop rules, `conversation_reset` and every rate-limit conversion. The
 * frames are not validated: they are the test's own recordings.
 */
export const replaySdkFrames = (
  ctx: TurnContext,
  frames: ReadonlyArray<unknown>,
): Stream.Stream<AgentEvent, AgentError> => {
  const query: QueryFn = ({ options }) => {
    const signal = options?.abortController?.signal;
    async function* replay(): AsyncGenerator<SDKMessage, void> {
      for (const frame of frames) {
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
  return makeClaudeAdapter({ query }).startTurn(ctx);
};
