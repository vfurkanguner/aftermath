import type { TurnInput } from "@aftermath/contracts";
import { Effect } from "effect";
import type { BackgroundJobs } from "./background-jobs.js";
import { RUN_JOB_GUIDANCE } from "./board-jobs.js";
import type { TurnPromptOptions, TurnPromptProvider } from "./chat-service.js";

/**
 * A turn's system-prompt append, disallowed tools and time limit (none: no field), and the input
 * it sends the agent.
 *
 * AFT-603: the turn's one-off note (AFT-571: the cut background jobs of an earlier session, told
 * once) rides on the turn's message, never in the system prompt. The prompt is part of the
 * adapter's session key, so a note there changed the key twice (the turn with it, then the turn
 * without) and each change replaced the session, cutting the background work it ran: one cut bred
 * the next. An unprompted turn sends no message: the note stays untold for the next one.
 */
export const turnPromptAndInput = (p: {
  readonly turn: Parameters<TurnPromptProvider>[0];
  readonly unprompted: boolean;
  readonly input: TurnInput;
  readonly providers: ReadonlyArray<TurnPromptProvider>;
  readonly jobs: Pick<BackgroundJobs, "turnNote">;
  readonly log: (line: string) => Effect.Effect<void>;
  /** AFT-611: the turn's deny rules (`turnDenyRules`: built-in, then the project's), first. */
  readonly denyRules?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const appends: string[] = [];
    const disallowed: string[] = [];
    let timeLimitMs: number | undefined;
    let boardRun = false;
    // AFT-571: long work goes to board_run_job (the same text every turn: the key stays).
    appends.push(RUN_JOB_GUIDANCE);
    disallowed.push(...(p.denyRules ?? []));
    for (const provider of p.providers) {
      const got = yield* Effect.suspend(() => provider(p.turn)).pipe(
        Effect.catchCause(() => p.log(`turn ${p.turn.turnId} turn prompt provider failed`).pipe(Effect.as({} as TurnPromptOptions))),
      );
      if (got.systemPromptAppend !== undefined && got.systemPromptAppend !== "") appends.push(got.systemPromptAppend);
      if (got.disallowedTools !== undefined) disallowed.push(...got.disallowedTools);
      // The shortest limit wins (one provider sets it today: the board's watchdog).
      if (got.timeLimitMs !== undefined && got.timeLimitMs > 0) timeLimitMs = Math.min(timeLimitMs ?? Infinity, got.timeLimitMs);
      if (got.boardRun === true) boardRun = true;
    }
    const note = p.unprompted ? null : yield* p.jobs.turnNote(p.turn.threadId);
    return {
      prompt: {
        ...(appends.length === 0 ? {} : { systemPromptAppend: appends.join("\n\n") }),
        ...(disallowed.length === 0 ? {} : { disallowedTools: disallowed }),
        ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
        ...(boardRun ? { boardRun: true as const } : {}),
      } satisfies TurnPromptOptions,
      input: note === null ? p.input : { ...p.input, text: `${note}\n\n${p.input.text}` },
    };
  });
