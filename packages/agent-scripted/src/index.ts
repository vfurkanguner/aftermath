import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { AgentError, CLAUDE_MODELS } from "@aftermath/contracts";
import type { AgentAdapter, AgentEvent, AgentInfo, TurnContext } from "@aftermath/contracts";
import { DEFAULT_CHUNK_MS, DEFAULT_CHUNK_SIZE, Fixture } from "./fixture.js";
import type { Step } from "./fixture.js";

const FALLBACK_FIXTURE = "echo";
const DENIED_OUTPUT = "Denied by the user.";
const USAGE_INPUT_TOKENS = 10;
const USAGE_OUTPUT_TOKENS = 20;
const NO_RESUME = "none";
const SCRIPTED_SESSION_PREFIX = "scripted-";
/** The Claude CLI's own wording for a `--resume` id it has no transcript for. */
const missingResumeMessage = (sessionId: string) =>
  `No conversation found with session ID: ${sessionId}`;

const info: AgentInfo = { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: true };

const toError = (cause: unknown): AgentError =>
  new AgentError({ message: cause instanceof Error ? cause.message : String(cause) });

/** The first whitespace-separated word picks the fixture; missing file falls back to echo. */
const pickFixturePath = (dir: string, text: string): string => {
  const word = text.trim().split(/\s+/)[0] ?? "";
  if (/^[A-Za-z0-9_-]+$/.test(word)) {
    const candidate = join(dir, `${word}.json`);
    if (existsSync(candidate)) return candidate;
  }
  return join(dir, `${FALLBACK_FIXTURE}.json`);
};

const loadFixture = (path: string): Effect.Effect<Fixture, AgentError> =>
  Effect.tryPromise({ try: () => readFile(path, "utf8"), catch: toError }).pipe(
    Effect.flatMap((raw) => Effect.try({ try: () => JSON.parse(raw) as unknown, catch: toError })),
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(Fixture)(json).pipe(Effect.mapError(toError)),
    ),
  );

const NO_ATTACHMENTS = "none";
const ATTACHMENT_SEPARATOR = "; ";
const SHA_PREFIX_HEX = 12;

/** `<name> <mime> <size>B sha256:<12 hex>`: the hash is of the stored bytes, read now. */
const describeAttachments = (
  attachments: TurnContext["input"]["attachments"],
): Effect.Effect<string, AgentError> =>
  attachments.length === 0
    ? Effect.succeed(NO_ATTACHMENTS)
    : Effect.forEach(attachments, (a) =>
        Effect.tryPromise({
          try: () => readFile(a.path),
          catch: () => new AgentError({ message: `Could not read attachment ${a.name}` }),
        }).pipe(
          Effect.map((bytes) => {
            const sha = createHash("sha256").update(bytes).digest("hex").slice(0, SHA_PREFIX_HEX);
            return `${a.name} ${a.mime} ${a.size}B sha256:${sha}`;
          }),
        ),
      ).pipe(Effect.map((parts) => parts.join(ATTACHMENT_SEPARATOR)));

const chunk = (text: string, size: number): ReadonlyArray<string> => {
  const points = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < points.length; i += size) parts.push(points.slice(i, i + size).join(""));
  return parts;
};

const deltas = (
  kind: "text-delta" | "reasoning-delta",
  partId: string,
  parts: ReadonlyArray<string>,
  ms: number,
): Stream.Stream<AgentEvent> =>
  Stream.fromIterable(parts).pipe(
    Stream.mapEffect((text) =>
      Effect.sleep(ms).pipe(Effect.as({ type: kind, partId, text } as AgentEvent)),
    ),
  );

export const makeScriptedAdapter = (fixturesDir: string): AgentAdapter => {
  const running = new Map<string, Deferred.Deferred<void>>();

  const stepStream = (
    ctx: TurnContext,
    step: Step,
    index: number,
    vars: Readonly<Record<string, string>>,
  ): Stream.Stream<AgentEvent, AgentError> => {
    const fill = (text: string): string =>
      text.replace(/\{\{(prompt|sessionId|resumedFrom|cwd|attachments)\}\}/g, (_m, key: string) => vars[key] ?? "");
    switch (step.type) {
      case "text":
        return deltas(
          "text-delta",
          `${ctx.turnId}-text-${index}`,
          chunk(fill(step.text), step.chunkSize ?? DEFAULT_CHUNK_SIZE),
          step.chunkMs ?? DEFAULT_CHUNK_MS,
        );
      case "reasoning":
        return deltas(
          "reasoning-delta",
          `${ctx.turnId}-reasoning-${index}`,
          chunk(fill(step.text), DEFAULT_CHUNK_SIZE),
          step.chunkMs ?? DEFAULT_CHUNK_MS,
        );
      case "tool": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const call: AgentEvent = {
          type: "tool-call",
          toolCallId,
          name: step.name,
          input: step.input,
        };
        const result = ctx
          .approve({ toolCallId, toolName: step.name, input: step.input })
          .pipe(
            Effect.map(
              (decision): AgentEvent =>
                decision === "allow"
                  ? { type: "tool-result", toolCallId, output: step.output, isError: step.isError ?? false }
                  : { type: "tool-result", toolCallId, output: DENIED_OUTPUT, isError: true },
            ),
          );
        if (step.raceApproval !== true) return Stream.concat(Stream.make(call), Stream.fromEffect(result));
        // The ask starts (and runs until it suspends) before the call is handed to the engine.
        return Stream.unwrap(
          Effect.map(Effect.forkChild(result, { startImmediately: true }), (asked) =>
            Stream.concat(Stream.make(call), Stream.fromEffect(Fiber.join(asked))),
          ),
        );
      }
      case "fail":
        return Stream.make({ type: "turn-failed", message: step.message } as AgentEvent);
      case "crash":
        return Stream.fail(new AgentError({ message: step.message }));
      case "hang":
        return Stream.never;
    }
  };

  const startTurn: AgentAdapter["startTurn"] = (ctx) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const stop = yield* Deferred.make<void>();
        running.set(ctx.threadId, stop);
        const fixture = yield* loadFixture(pickFixturePath(fixturesDir, ctx.input.text));
        if (fixture.missingResume === true && ctx.resumeSessionId !== null) {
          if (running.get(ctx.threadId) === stop) running.delete(ctx.threadId);
          return yield* Effect.fail(
            new AgentError({
              message: missingResumeMessage(ctx.resumeSessionId),
              resumeNotFound: true,
            }),
          );
        }
        // A fresh session is named after the turn that opened it, so a replacement differs.
        const sessionId = ctx.resumeSessionId ?? `${SCRIPTED_SESSION_PREFIX}${ctx.turnId}`;
        const attachments = yield* describeAttachments(ctx.input.attachments);
        const vars = {
          cwd: ctx.cwd,
          attachments,
          prompt: ctx.input.text,
          sessionId,
          resumedFrom: ctx.resumeSessionId ?? NO_RESUME,
        };
        const steps = Stream.fromIterable(fixture.steps).pipe(
          Stream.zipWithIndex,
          Stream.flatMap(([step, index]) => stepStream(ctx, step, index, vars)),
        );
        const tail = Stream.make<ReadonlyArray<AgentEvent>>(
          {
            type: "usage",
            inputTokens: USAGE_INPUT_TOKENS,
            outputTokens: USAGE_OUTPUT_TOKENS,
            costUsd: null,
          },
          ...(fixture.omitTerminal === true ? [] : [{ type: "turn-completed" } as const]),
        );
        return Stream.make<ReadonlyArray<AgentEvent>>({ type: "session", sessionId }).pipe(
          Stream.concat(steps),
          Stream.concat(tail),
          Stream.takeUntil((event) => event.type === "turn-failed"),
          Stream.interruptWhen(Deferred.await(stop)),
          Stream.ensuring(
            Effect.sync(() => {
              if (running.get(ctx.threadId) === stop) running.delete(ctx.threadId);
            }),
          ),
        );
      }),
    );

  const interrupt: AgentAdapter["interrupt"] = (threadId) =>
    Effect.suspend(() => {
      const stop = running.get(threadId);
      return stop === undefined ? Effect.void : Deferred.succeed(stop, undefined).pipe(Effect.asVoid);
    });

  return { info, startTurn, interrupt };
};
