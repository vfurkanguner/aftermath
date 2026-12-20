import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentAdapter, AgentEvent, AgentError, RunnerBranch, RunnerRunTool, TurnContext, TurnToolResult, TurnToolServer } from "@aftermath/contracts";
import { Effect, Queue, Stream } from "effect";
import { captureWorktree } from "../git/move.js";
import type { PeerHttp } from "../thread-move/client.js";
import { recoverFromRunner, runOnRunner, type RunnerRunOutcome } from "./client.js";
import { returnToWorktree } from "./git.js";
import { RUNNER_TROUBLE_PREFIX } from "./trouble.js";

/*
 * Runner runs (AFT-630), this Mac's side in the chat: a card turn the board placed on a runner
 * runs through this adapter instead of the agent here. The chat does everything else as for any
 * turn (the user message, the live events in the card's drawer, the turn's end the board reads),
 * so the board's handling of the run is the same as a local one. The turn's board tools (the
 * review's verdict, the progress note, ...) are the chat's own for this turn and run here when the
 * runner relays their calls. The account the chat resolved is never sent: the runner uses its own.
 */

/** Where the board placed a card turn (set before the turn's send, cleared at its end). */
export interface RunnerAssignment {
  readonly cardId: string;
  /**
   * Put before the turn's prompt there: the card's task, for a run whose prompt is not the whole
   * task (a fix: the review's findings) since the card thread's conversation stays here.
   */
  readonly briefing: string | null;
  readonly machineId: string;
  readonly machineName: string;
  readonly column: "implement" | "review";
  readonly cardKey: string;
  readonly title: string;
  /** The project's checkout here, the card branch's slug and its stored base. */
  readonly projectRoot: string;
  readonly slug: string;
  readonly baseSha: string | null;
  readonly repo: { readonly name: string; readonly rootCommits: readonly string[]; readonly originUrl: string | null };
}

/** A run lost while the runner held the card's branch: taken back before the card's next run. */
export interface LostRun {
  readonly runId: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly projectRoot: string;
  readonly slug: string;
  readonly worktreePath: string;
  readonly sent: RunnerBranch;
  readonly readOnly: boolean;
}

/** Where lost runs are kept (the board's settings), by card. */
export interface LostRunStore {
  readonly load: (cardId: string) => Effect.Effect<LostRun | null>;
  readonly save: (cardId: string, run: LostRun) => Effect.Effect<void>;
  readonly clear: (cardId: string) => Effect.Effect<void>;
}

export type RecoverState =
  /** Nothing held elsewhere: the card's run may start. */
  | { readonly _tag: "clear"; readonly line: string | null }
  /** A runner holds the card's work and cannot be reached now: the run waits for it. */
  | { readonly _tag: "held"; readonly text: string };

export const RECOVER_COPY = {
  held: "{machine} holds this card's work from a lost run (branch aftermath/rr-{run}). It comes back once {machine} is reachable; the card's run starts after that.",
  back: "Took back this card's work from a lost run on {machine}.",
  gone: "{machine} no longer had the work of this card's lost run.",
  conflict: "The work of this card's lost run on {machine} did not follow this card's branch any more; it stays there on branch aftermath/rr-{run}.",
} as const;

export interface RunnerRouterDeps {
  readonly peer: (machineId: string) => Effect.Effect<PeerHttp | null>;
  readonly dataDir: string;
  /** A run that ended badly (lost, refused, not taken back): the board's harness failure. */
  readonly onTrouble?: (p: { readonly threadId: string; readonly machineName: string; readonly outcome: Exclude<RunnerRunOutcome, { _tag: "ended" }> }) => Effect.Effect<void>;
  readonly lostAfterMs?: number;
  readonly pollMs?: number;
  /** Absent: a lost run's work is not tracked (tests). */
  readonly lost?: LostRunStore;
}


const toolsOf = (servers: ReadonlyArray<TurnToolServer> | undefined): RunnerRunTool[] =>
  (servers ?? []).flatMap((s) =>
    s.tools.map((t) => ({
      server: s.name,
      name: t.name,
      description: t.description,
      params: t.params.map((p) => ({ name: p.name, description: p.description, required: p.required, ...(p.values === undefined ? {} : { values: [...p.values] }), ...(p.type === undefined ? {} : { type: p.type }) })),
    })),
  );

export const makeRunnerRouter = (deps: RunnerRouterDeps) => {
  const assigned = new Map<string, RunnerAssignment>();
  /** Turns running on a runner now, by thread: how to stop one. */
  const live = new Map<string, () => Effect.Effect<void>>();

  const runnerAdapter = (base: AgentAdapter, a: RunnerAssignment): AgentAdapter => ({
    ...base,
    startTurn: (ctx: TurnContext) =>
      Stream.callback<AgentEvent, AgentError>((queue) =>
        Effect.gen(function* () {
          const runId = randomUUID();
          const staging = join(deps.dataDir, "runner-runs-out", runId);
          yield* Effect.promise(() => mkdir(staging, { recursive: true }));
          const servers = ctx.turnToolServers ?? [];
          const callTool = (server: string, name: string, input: Readonly<Record<string, unknown>>): Effect.Effect<TurnToolResult> => {
            const tool = servers.find((s) => s.name === server)?.tools.find((t) => t.name === name);
            return tool === undefined ? Effect.succeed({ text: `No such tool here: ${server}/${name}`, isError: true }) : tool.call(input);
          };
          const offer = (e: AgentEvent) => Effect.sync(() => void Queue.offerUnsafe(queue, e));
          yield* offer({ type: "notice", text: `Running on ${a.machineName}` });
          let part = 0;
          const run = runOnRunner(
            {
              machineName: a.machineName,
              peer: () => deps.peer(a.machineId),
              capture: (s) => captureWorktree({ root: a.projectRoot, worktreePath: ctx.cwd, slug: a.slug, storedBaseSha: a.baseSha, staging: s, moveId: runId }),
              returnBack: (p) => returnToWorktree({ root: a.projectRoot, worktreePath: ctx.cwd, slug: a.slug, runId, ...p }),
              readOnly: a.column === "review",
              callTool,
              onEvents: (events) =>
                Effect.forEach(events, (e) => {
                  part += 1;
                  // A tool the runner's agent used: shown as a call that already ran (its output stays there).
                  if (e.kind === "tool") {
                    const toolCallId = `runner-${runId}-${e.seq}`;
                    return offer({ type: "tool-call", toolCallId, name: e.text, input: {} }).pipe(
                      Effect.andThen(offer({ type: "tool-result", toolCallId, output: `Ran on ${a.machineName}`, isError: false })),
                    );
                  }
                  return offer({ type: "text-delta", partId: `runner-${runId}-${part}`, text: `${e.text}\n\n` });
                }).pipe(Effect.asVoid),
              staging,
              ...(deps.lostAfterMs === undefined ? {} : { lostAfterMs: deps.lostAfterMs }),
              ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }),
            },
            {
              runId,
              column: a.column,
              cardKey: a.cardKey,
              title: a.title,
              repo: { name: a.repo.name, rootCommits: [...a.repo.rootCommits], originUrl: a.repo.originUrl },
              slug: a.slug,
              prompt: a.briefing === null ? ctx.input.text : `${a.briefing}\n\n${ctx.input.text}`,
              sandboxed: ctx.sandbox !== null,
              tools: toolsOf(servers),
              agent: base.info.id,
              model: ctx.model,
              systemPromptAppend: ctx.systemPromptAppend ?? null,
              disallowedTools: [...(ctx.disallowedTools ?? [])],
            },
          );
          const fiber = yield* Effect.forkScoped(
            run.pipe(
              Effect.flatMap((outcome) =>
                Effect.gen(function* () {
                  if (outcome._tag === "ended") {
                    if (outcome.outcome === "completed") yield* offer({ type: "turn-completed" });
                    else yield* offer({ type: "turn-failed", message: outcome.message ?? `The turn on ${a.machineName} ${outcome.outcome === "interrupted" ? "was interrupted" : "failed"}` });
                  } else {
                    if (outcome._tag === "lost" && outcome.runId !== null && outcome.sent !== null && deps.lost !== undefined) {
                      yield* deps.lost
                        .save(a.cardId, {
                          runId: outcome.runId,
                          machineId: a.machineId,
                          machineName: a.machineName,
                          projectRoot: a.projectRoot,
                          slug: a.slug,
                          worktreePath: ctx.cwd,
                          sent: outcome.sent,
                          readOnly: a.column === "review",
                        })
                        .pipe(Effect.catchCause(() => Effect.void));
                    }
                    if (deps.onTrouble !== undefined) yield* deps.onTrouble({ threadId: ctx.threadId, machineName: a.machineName, outcome }).pipe(Effect.catchCause(() => Effect.void));
                    yield* offer({ type: "turn-failed", message: `${RUNNER_TROUBLE_PREFIX}${outcome.text}` });
                  }
                }),
              ),
              Effect.ensuring(
                Effect.gen(function* () {
                  live.delete(ctx.threadId);
                  // One turn per assignment: the thread's next turn runs here unless placed again.
                  if (assigned.get(ctx.threadId) === a) assigned.delete(ctx.threadId);
                  yield* Effect.promise(() => rm(staging, { recursive: true, force: true }));
                  yield* Queue.end(queue);
                }),
              ),
            ),
          );
          // Stop: the runner stops its turn and keeps its work; this side ends as interrupted.
          live.set(ctx.threadId, () =>
            Effect.gen(function* () {
              const peer = yield* deps.peer(a.machineId);
              if (peer !== null) yield* Effect.promise(() => peer.json("POST", `/runner-run/${runId}/cancel`).catch(() => null)).pipe(Effect.ensuring(Effect.sync(() => peer.release())));
            }),
          );
          return fiber;
        }),
      ),
    interrupt: (threadId) => {
      const stop = live.get(threadId);
      return stop === undefined ? base.interrupt(threadId) : stop();
    },
  });

  /** A lost run of the card taken back from its runner, if any (before any run of the card starts). */
  const recover = (cardId: string): Effect.Effect<RecoverState> =>
    Effect.gen(function* () {
      const store = deps.lost;
      if (store === undefined) return { _tag: "clear", line: null } as const;
      const rec = yield* store.load(cardId);
      if (rec === null) return { _tag: "clear", line: null } as const;
      const say = (t: string) => t.replaceAll("{machine}", rec.machineName).replaceAll("{run}", rec.runId.toLowerCase());
      const staging = join(deps.dataDir, "runner-runs-out", `recover-${rec.runId}`);
      yield* Effect.promise(() => mkdir(staging, { recursive: true }));
      const out = yield* recoverFromRunner(
        {
          machineName: rec.machineName,
          peer: () => deps.peer(rec.machineId),
          returnBack: (p) => returnToWorktree({ root: rec.projectRoot, worktreePath: rec.worktreePath, slug: rec.slug, runId: rec.runId, ...p }),
          staging,
          readOnly: rec.readOnly,
          ...(deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }),
        },
        rec.runId,
        rec.sent,
      ).pipe(Effect.ensuring(Effect.promise(() => rm(staging, { recursive: true, force: true }))));
      if (out._tag === "offline" || out._tag === "lost") return { _tag: "held", text: say(RECOVER_COPY.held) } as const;
      yield* store.clear(cardId);
      if (out._tag === "gone") return { _tag: "clear", line: say(RECOVER_COPY.gone) } as const;
      if (out._tag === "ended") return { _tag: "clear", line: say(RECOVER_COPY.back) } as const;
      return { _tag: "clear", line: say(RECOVER_COPY.conflict) } as const;
    });

  return {
    recover,
    /** The board placed the next turn of `threadId` on a runner. */
    assign: (threadId: string, a: RunnerAssignment) => void assigned.set(threadId, a),
    clear: (threadId: string) => void assigned.delete(threadId),
    assignedTo: (threadId: string): RunnerAssignment | undefined => assigned.get(threadId),
    runningOnRunner: (threadId: string) => live.has(threadId),
    /** Card turns placed on each machine now (assigned and not ended). */
    busy: (): Map<string, number> => {
      const out = new Map<string, number>();
      for (const a of assigned.values()) out.set(a.machineId, (out.get(a.machineId) ?? 0) + 1);
      return out;
    },
    /** The adapter a turn of `threadId` runs through (the chat asks this for every turn). */
    route: (threadId: string, base: AgentAdapter): AgentAdapter => {
      const a = assigned.get(threadId);
      return a === undefined ? base : runnerAdapter(base, a);
    },
  };
};

export type RunnerRouter = ReturnType<typeof makeRunnerRouter>;
