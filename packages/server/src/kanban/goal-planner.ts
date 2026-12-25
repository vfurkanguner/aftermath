import {
  type AgentId,
  BOARD_GOAL_CHILDREN_MAX_KEY,
  CardNotFound,
  GOAL_AUTO_APPROVE_KEY_PREFIX,
  type GoalPlan,
  type GoalPlanCard,
  GoalPlanRefused,
  parseGoalChildrenMax,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { ChatService, type TurnCaller } from "../chat/chat-service.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as GoalPlans from "../db/goal-plans.js";
import type { GoalPlanRow } from "../db/goal-plans.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import { BoardService } from "./board-service.js";
import { projectKey } from "./e2e-config.js";
import { KanbanEngine } from "./engine.js";
import {
  applyOrder,
  checkPlan,
  hasStarted,
  PLAN_APP_RESTARTED,
  PLAN_ARCHIVED,
  PLAN_ENDED_WITHOUT_PLAN,
  PLAN_NO_DRAFT,
  PLAN_NOT_A_GOAL,
  PLAN_NOT_PLANNING,
  PLAN_RUN_FAILED,
  PLAN_RUN_STOPPED,
  PLAN_RUNNING,
  PLAN_START_FAILED,
  PLANNER_SYSTEM_PROMPT,
  type PlanBody,
  type PlanChild,
  planningPrompt,
  resolvedDeps,
} from "./goal-plan.js";
import { childrenOf, isGoal } from "./goals.js";

/*
 * Goals 3 (owner decision 2026-12-11): the planning run. "Plan this goal" (the goal drawer, or
 * `board_plan_goal` from the owner's own chat) gives the goal its own chat (a sub-chat under the
 * owner's chat it was asked from) and sends one turn there: read-only (`PLANNER_DISALLOWED_TOOLS`,
 * the planner's system prompt), it reads the brief, the repo and the docs the brief names, and
 * hands in its plan with `board_propose_plan` (`propose`). The plan waits as a draft the owner edits
 * and approves (`approve`: the cards made in To do with their dependencies, as the owner's: depth 0
 * for the dispatcher), or, with "Approve goal plans automatically" on for the project, it is
 * applied at once as the planning agent's cards (`createdBy`: depth 1, the C0 depth cap applies) and
 * the owner is told (a `goal-planned` board notice). Only the planning run proposes a goal's
 * cards; a card's run never may (`board_plan_goal` is the owner chat's; `board_propose_plan` is
 * only in a goal's chat while it plans).
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/** A planning turn reads only: no edits, no shell (the planner's prompt says so too). */
export const PLANNER_DISALLOWED_TOOLS: ReadonlyArray<string> = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

/** The goal's activity lines. */
export const planStartedLine = (by: string): string => `Planning started ${by}`;
export const planDraftLine = (n: number): string => `Plan ready for review: ${n} card${n === 1 ? "" : "s"}`;
export const planApprovedLine = (n: number): string => `Plan approved by the owner: ${n} card${n === 1 ? "" : "s"} made or adjusted in To do`;
export const planAutoLine = (n: number, agent: string): string =>
  `Plan applied automatically (Approve goal plans automatically): ${n} card${n === 1 ? "" : "s"} made or adjusted in To do by ${agent}`;
export const planFailedLine = (error: string): string => `Planning failed: ${error}`;

export interface PlanStarter {
  readonly caller: TurnCaller;
  readonly starterAccountId?: string | undefined;
  /** The chat it was asked from (the goal's chat goes under its root); absent: the board. */
  readonly fromThreadId?: string | null | undefined;
  /** Who asked, for the activity line ("by the owner", "by Claude (thread “…”)"). */
  readonly by: string;
}

export interface GoalPlannerShape {
  /** "Plan this goal" / "Re-plan": the planning run starts. */
  readonly start: (goalId: string, starter: PlanStarter) => Effect.Effect<GoalPlan, CardNotFound | GoalPlanRefused>;
  readonly get: (goalId: string) => Effect.Effect<GoalPlan | null, CardNotFound>;
  /** The owner's draft edits. */
  readonly save: (goalId: string, cards: ReadonlyArray<GoalPlanCard>) => Effect.Effect<GoalPlan, CardNotFound | GoalPlanRefused>;
  /** The owner's Approve (with their last edits, when given). */
  readonly approve: (goalId: string, cards?: ReadonlyArray<GoalPlanCard>) => Effect.Effect<GoalPlan, CardNotFound | GoalPlanRefused>;
  /** Drops the plan (a planning turn still at work is stopped). */
  readonly discard: (goalId: string) => Effect.Effect<void, CardNotFound>;
  /** `board_propose_plan`: the plan a goal's planning turn hands in; the refusal text otherwise. */
  readonly propose: (
    threadId: string,
    input: { readonly cards: unknown; readonly reasons: unknown },
    agentLabel: string,
  ) => Effect.Effect<{ readonly plan: GoalPlan } | { readonly refused: string }>;
  /** The goal whose chat `threadId` is (synchronous: the turn tools ask it). */
  readonly goalOfThread: (threadId: string) => string | undefined;
  readonly autoApprove: (projectId: string) => Effect.Effect<boolean>;
  readonly setAutoApprove: (projectId: string, on: boolean) => Effect.Effect<void>;
}

export class GoalPlanner extends Context.Service<GoalPlanner, GoalPlannerShape>()("aftermath/GoalPlanner") {}

/** A stored plan as the RPCs return it (no project or turn id). */
const view = (row: GoalPlanRow): GoalPlan => {
  const { projectId: _p, turnId: _t, appliedReasons: _r, ...plan } = row;
  return plan;
};

/** Follow-ups 5.3: a second start, Approve or save while one is at work on the goal. */
export const PLAN_BUSY = "The goal's plan is being changed already: wait a moment, then try again.";

const asChild = (c: CardRow): PlanChild => ({
  id: c.id,
  title: c.title,
  column: c.column,
  attention: c.attention,
  threadId: c.threadId,
  dependsOn: c.dependsOn,
  ...(c.kind === "follow-up" ? { harness: true } : {}),
});

/** A typed failure's text for the owner (its `message`, else its tag and reason). */
const describe = (e: unknown): string => {
  if (typeof e !== "object" || e === null) return String(e);
  const r = e as { readonly message?: unknown; readonly _tag?: unknown; readonly reason?: unknown };
  if (typeof r.message === "string" && r.message !== "") return r.message;
  return [r._tag, r.reason].filter((v) => typeof v === "string").join(": ") || "failed";
};

export const goalPlannerLayer = Layer.effect(
  GoalPlanner,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const chat = yield* ChatService;
    const board = yield* BoardService;
    const engine = yield* KanbanEngine;

    /** thread id → goal id: every goal's chat. */
    const goalThreads = new Map<string, string>();
    for (const row of yield* GoalPlans.threadGoals.pipe(withDb)) goalThreads.set(row.threadId, row.goalId);
    // Boot: no turn survives a restart, so a plan still `planning` never gets its plan.
    for (const row of yield* GoalPlans.listPlanning.pipe(withDb)) {
      yield* GoalPlans.setFailed(row.goalId, PLAN_APP_RESTARTED, ["planning"]).pipe(withDb);
    }

    const refuse = (message: string) => Effect.fail(new GoalPlanRefused({ message }));

    const goalOf = (goalId: string) =>
      Effect.gen(function* () {
        const row = yield* Cards.get(goalId).pipe(withDb);
        if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId: goalId }));
        return row.value;
      });

    const goalChildrenMax = Settings.get(BOARD_GOAL_CHILDREN_MAX_KEY).pipe(
      withDb,
      Effect.map((raw) => parseGoalChildrenMax(Option.getOrNull(raw))),
      Effect.orElseSucceed(() => parseGoalChildrenMax(null)),
    );

    const childrenNow = (goal: CardRow) =>
      Cards.listByProject(goal.projectId).pipe(withDb, Effect.map((cards) => childrenOf(cards, goal.id)));

    const autoApprove = (projectId: string) =>
      Settings.get(projectKey(GOAL_AUTO_APPROVE_KEY_PREFIX, projectId)).pipe(
        withDb,
        Effect.map((raw) => Option.getOrNull(raw) === "true"),
        Effect.orElseSucceed(() => false),
      );

    const activity = (goalId: string, text: string) =>
      CardActivity.add(goalId, text).pipe(
        withDb,
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`goal plan ${goalId} activity not recorded`))),
      );

    const readPlan = (goalId: string) => GoalPlans.get(goalId).pipe(withDb);

    /**
     * Follow-ups 5.3: goals a start, an Approve, a save or an automatic apply is working
     * on. Each checks the plan's state and then acts in separate steps (`apply` cannot run under the
     * project lock: the board's own writes take it), so two at once (a double submit, two windows)
     * would both act on one draft: every card made twice. The second is refused (`busy`) instead.
     */
    const claimedGoals = new Set<string>();
    const claimed = <A, E, R, B, E2>(goalId: string, effect: Effect.Effect<A, E, R>, busy: Effect.Effect<B, E2>) =>
      Effect.suspend((): Effect.Effect<A | B, E | E2, R> => {
        if (claimedGoals.has(goalId)) return busy;
        claimedGoals.add(goalId);
        return effect.pipe(Effect.ensuring(Effect.sync(() => claimedGoals.delete(goalId))));
      });

    const fail = (goal: CardRow, error: string, from: ReadonlyArray<GoalPlanRow["state"]>) =>
      Effect.gen(function* () {
        const changed = yield* GoalPlans.setFailed(goal.id, error, from).pipe(withDb);
        if (changed) {
          yield* activity(goal.id, planFailedLine(error));
          yield* engine.changed(goal.projectId);
        }
      });

    /**
     * Applies a checked plan: the entries in dependency order, each new one made in To do under
     * the goal with its dependencies, each adjusted one (a re-plan) edited after checking again
     * that it has not started. `by`: the owner's Approve (owner-made cards) or `auto` (the planning
     * agent's cards). Stops at the first refusal and says where (its text; null: applied); what
     * was made stays.
     */
    const apply = (goal: CardRow, body: PlanBody, by: "owner" | "auto", agentLabel = "the planning run") =>
      Effect.gen(function* () {
        // 0101: the plan is its planning agent's text: its cards are as confined as that run.
        const keepSandboxed = yield* Cards.anyConfined([goal.id]).pipe(withDb);
        const idOfKey = new Map<string, string>();
        const touched: string[] = [];
        for (const c of body.cards) if (c.cardId !== undefined) idOfKey.set(c.key, c.cardId);
        const order = applyOrder(body.cards);
        for (const [i, entry] of order.entries()) {
          const deps = resolvedDeps(entry, idOfKey);
          const outcome = yield* Effect.gen(function* () {
            if (entry.cardId !== undefined) {
              const now = yield* Cards.get(entry.cardId).pipe(withDb);
              if (Option.isNone(now) || now.value.parentId !== goal.id) return `“${entry.title}” is no longer a card of this goal`;
              if (hasStarted(now.value)) return `“${now.value.title}” has started meanwhile: a plan never edits a started card`;
              // The goal's follow-up child is the harness's (its findings, its dependencies): a plan
              // may name it (as a dependency of others) but never rewrites it.
              if (now.value.kind === "follow-up") return null;
              yield* board.update({ cardId: entry.cardId, title: entry.title, description: entry.description, keepSandboxed });
              yield* board.setDependsOn(entry.cardId, deps);
              touched.push(entry.cardId);
              return null;
            }
            const made = yield* board.create({
              projectId: goal.projectId,
              column: "todo",
              title: entry.title,
              description: entry.description,
              agent: goal.agent,
              model: goal.model,
              permissionMode: goal.permissionMode === "plan" ? "ask" : goal.permissionMode,
              accountId: goal.accountId,
              parentId: goal.id,
              dependsOn: deps,
              keepSandboxed,
              // C0 depth cap: an approved plan's cards are the owner's (depth 0); an automatically
              // applied one's are the planning agent's (depth 1, like any agent-made card).
              ...(by === "auto" && goal.threadId !== null
                ? { createdBy: { runId: null, threadId: goal.threadId, agent: goal.agent as AgentId } }
                : {}),
            });
            idOfKey.set(entry.key, made.id);
            touched.push(made.id);
            return null;
          }).pipe(Effect.catch((e: unknown) => Effect.succeed(describe(e))));
          if (outcome !== null) {
            const error = `Applying the plan stopped at card ${i + 1} (“${entry.title}”): ${outcome}.${touched.length > 0 ? ` ${touched.length} card${touched.length === 1 ? " was" : "s were"} made or adjusted before it.` : ""}`;
            yield* fail(goal, error, ["draft"]);
            return error;
          }
        }
        yield* GoalPlans.setApplied(goal.id, body, by, touched).pipe(withDb);
        yield* activity(goal.id, by === "owner" ? planApprovedLine(touched.length) : planAutoLine(touched.length, agentLabel));
        yield* engine.changed(goal.projectId);
        // The dispatcher takes over from here (auto-pull on: it starts what it can).
        yield* engine.dispatch().pipe(Effect.catchCause(() => Effect.void));
        return null;
      });

    const start = (goalId: string, starter: PlanStarter) =>
      claimed(goalId, startClaimed(goalId, starter), refuse(PLAN_BUSY));

    const startClaimed = (goalId: string, starter: PlanStarter) =>
      Effect.gen(function* () {
        const goal = yield* goalOf(goalId);
        if (!isGoal(goal)) return yield* refuse(PLAN_NOT_A_GOAL);
        if (goal.column === "backlog" && goal.attention === "cancelled") return yield* refuse(PLAN_ARCHIVED);
        const existing = yield* readPlan(goalId);
        if (Option.isSome(existing) && existing.value.state === "planning") return yield* refuse(PLAN_RUNNING);
        const children = (yield* childrenNow(goal)).map(asChild);
        const max = yield* goalChildrenMax;
        yield* GoalPlans.begin({ goalId, projectId: goal.projectId, replan: children.length > 0, threadId: goal.threadId }).pipe(withDb);
        const started = yield* Effect.gen(function* () {
          let threadId = goal.threadId;
          if (threadId === null) {
            // The goal's own chat: a sub-chat under the root of the chat it was asked from (the
            // board: a chat of its own).
            const from = starter.fromThreadId ?? null;
            const fromThread = from === null ? Option.none() : yield* Threads.get(from).pipe(withDb);
            const parentThreadId = Option.isSome(fromThread) ? (fromThread.value.parentThreadId ?? fromThread.value.id) : null;
            const thread = yield* chat.createThreadInternal({
              projectId: goal.projectId,
              agent: goal.agent,
              model: goal.model,
              permissionMode: goal.permissionMode === "plan" ? "ask" : goal.permissionMode,
              title: goal.title,
              accountId: goal.accountId,
              parentThreadId,
              hidden: false,
              shared: true,
              boardAgent: {
                from: [goal.createdByThreadId, from],
                nonOwner: goal.nonOwnerAuthor !== null || starter.caller === "remote-non-owner",
              },
            });
            const bound = yield* Cards.setThread(goal.id, thread.id).pipe(withDb);
            if (!bound) return yield* Effect.fail(PLAN_START_FAILED);
            threadId = thread.id;
            goalThreads.set(thread.id, goal.id);
            yield* Threads.touchParentOf(thread.id).pipe(withDb, Effect.catchCause(() => Effect.void));
            yield* chat.workspaceChanged;
          }
          goalThreads.set(threadId, goal.id);
          yield* GoalPlans.setThread(goal.id, threadId, null).pipe(withDb);
          const prompt = planningPrompt({ goal, children, max });
          // 0101: the prompt holds the goal and its cards' titles.
          let confine = yield* Cards.mustSandbox(goal.id).pipe(withDb);
          for (const c of children) confine ||= yield* Cards.mustSandbox(c.id).pipe(withDb);
          if (confine) {
            yield* Threads.setSandbox(threadId, "on").pipe(withDb);
            yield* chat.workspaceChanged;
          }
          const sent = yield* chat.sendFromBoard(threadId, prompt, [], undefined, starter.caller, starter.starterAccountId);
          yield* GoalPlans.setThread(goal.id, threadId, sent.turnId).pipe(withDb);
          return null;
        }).pipe(
          Effect.catch((e: unknown) =>
            Effect.succeed(
              typeof e === "string"
                ? e
                : (e as { readonly _tag?: string })._tag === "ThreadBusy"
                  ? "The goal's thread is busy: wait for its turn to end, then plan again."
                  : PLAN_START_FAILED,
            ),
          ),
        );
        if (started !== null) {
          // Nothing was sent: the row this run replaced (a draft the owner edited, an applied
          // record, a failure) comes back as it was. A goal never planned shows the failure.
          if (Option.isSome(existing)) {
            yield* GoalPlans.restore(existing.value).pipe(withDb);
            yield* engine.changed(goal.projectId);
          } else {
            yield* fail(goal, started, ["planning"]);
          }
          return yield* refuse(started);
        }
        yield* activity(goal.id, planStartedLine(starter.by));
        yield* engine.changed(goal.projectId);
        const plan = yield* readPlan(goalId);
        if (Option.isNone(plan)) return yield* refuse(PLAN_START_FAILED);
        return view(plan.value);
      });

    const get = (goalId: string) =>
      Effect.gen(function* () {
        yield* goalOf(goalId);
        const plan = yield* readPlan(goalId);
        return Option.isNone(plan) ? null : view(plan.value);
      });

    /** The draft as it is stored now, checked again against the goal's cards (the owner's edits or not). */
    const checkedDraft = (goal: CardRow, plan: GoalPlanRow, cards: ReadonlyArray<GoalPlanCard>) =>
      Effect.gen(function* () {
        const children = (yield* childrenNow(goal)).map(asChild);
        const checked = checkPlan({ cards, reasons: plan.reasons, children, max: yield* goalChildrenMax, owner: true });
        if ("refused" in checked) return yield* refuse(checked.refused);
        // A plan edited down to one card on a fresh goal is still "kept whole" only if the planner said so.
        return { ...checked.plan, single: plan.single && checked.plan.cards.length === 1 };
      });

    const save = (goalId: string, cards: ReadonlyArray<GoalPlanCard>) =>
      claimed(goalId, saveClaimed(goalId, cards), refuse(PLAN_BUSY));

    const saveClaimed = (goalId: string, cards: ReadonlyArray<GoalPlanCard>) =>
      Effect.gen(function* () {
        const goal = yield* goalOf(goalId);
        const plan = yield* readPlan(goalId);
        if (Option.isNone(plan) || plan.value.state !== "draft") return yield* refuse(PLAN_NO_DRAFT);
        const body = yield* checkedDraft(goal, plan.value, cards);
        const saved = yield* GoalPlans.setDraft(goalId, body, ["draft"]).pipe(withDb);
        if (!saved) return yield* refuse(PLAN_NO_DRAFT);
        yield* engine.changed(goal.projectId);
        return view(Option.getOrThrow(yield* readPlan(goalId)));
      });

    const approve = (goalId: string, cards?: ReadonlyArray<GoalPlanCard>) =>
      claimed(goalId, approveClaimed(goalId, cards), refuse(PLAN_BUSY));

    const approveClaimed = (goalId: string, cards?: ReadonlyArray<GoalPlanCard>) =>
      Effect.gen(function* () {
        const goal = yield* goalOf(goalId);
        const plan = yield* readPlan(goalId);
        if (Option.isNone(plan) || plan.value.state !== "draft") return yield* refuse(PLAN_NO_DRAFT);
        const body = yield* checkedDraft(goal, plan.value, cards ?? plan.value.cards);
        const refusal = yield* apply(goal, body, "owner");
        if (refusal !== null) return yield* refuse(refusal);
        return view(Option.getOrThrow(yield* readPlan(goalId)));
      });

    const discard = (goalId: string) =>
      Effect.gen(function* () {
        const goal = yield* goalOf(goalId);
        const plan = yield* readPlan(goalId);
        if (Option.isNone(plan)) return;
        if (plan.value.state === "planning" && plan.value.threadId !== null) {
          yield* chat.interruptTurn(plan.value.threadId, undefined, undefined, plan.value.turnId ?? undefined);
        }
        yield* GoalPlans.discard(goalId).pipe(withDb);
        yield* engine.changed(goal.projectId);
      });

    const propose = (threadId: string, input: { readonly cards: unknown; readonly reasons: unknown }, agentLabel: string) =>
      Effect.gen(function* () {
        const goalId = goalThreads.get(threadId);
        if (goalId === undefined) return { refused: PLAN_NOT_PLANNING } as const;
        const goal = yield* Cards.get(goalId).pipe(withDb);
        const plan = yield* readPlan(goalId);
        if (Option.isNone(goal) || Option.isNone(plan) || plan.value.state !== "planning") return { refused: PLAN_NOT_PLANNING } as const;
        const children = (yield* childrenNow(goal.value)).map(asChild);
        const checked = checkPlan({ cards: input.cards, reasons: input.reasons, children, max: yield* goalChildrenMax });
        if ("refused" in checked) return { refused: checked.refused } as const;
        const saved = yield* GoalPlans.setDraft(goalId, checked.plan, ["planning"]).pipe(withDb);
        if (!saved) return { refused: PLAN_NOT_PLANNING } as const;
        if (yield* autoApprove(goal.value.projectId)) {
          // Under the goal's claim, and only while the draft is still the one just stored: an
          // Approve the owner sent meanwhile applies it instead, never both.
          const refusal = yield* claimed(
            goalId,
            Effect.gen(function* () {
              const now = yield* readPlan(goalId);
              if (Option.isNone(now) || now.value.state !== "draft") return null;
              // The draft as stored now: an owner's Save that landed before the claim is what applies.
              const { cards, reasons, single } = now.value;
              return yield* apply(goal.value, { cards, reasons, single }, "auto", agentLabel);
            }),
            Effect.succeed(null),
          );
          if (refusal !== null) return { refused: refusal } as const;
        } else {
          yield* activity(goalId, planDraftLine(checked.plan.cards.length));
          yield* engine.changed(goal.value.projectId);
        }
        return { plan: view(Option.getOrThrow(yield* readPlan(goalId))) } as const;
      });

    // A goal's chat reads only, whoever sends there (the planning run or the owner's own message).
    chat.addTurnPrompt(({ threadId }) =>
      Effect.succeed(
        goalThreads.has(threadId) ? { systemPromptAppend: PLANNER_SYSTEM_PROMPT, disallowedTools: PLANNER_DISALLOWED_TOOLS } : {},
      ),
    );

    // The planning turn ended without handing in a plan (or failed, or was stopped): the plan fails.
    const onActivity = (a: Stream.Success<typeof chat.activity>) =>
      Effect.gen(function* () {
        if (a.type !== "turn-ended") return;
        const goalId = goalThreads.get(a.threadId);
        if (goalId === undefined) return;
        const plan = yield* readPlan(goalId);
        if (Option.isNone(plan) || plan.value.state !== "planning") return;
        if (plan.value.turnId !== null && plan.value.turnId !== a.turnId) return;
        const goal = yield* Cards.get(goalId).pipe(withDb);
        if (Option.isNone(goal)) return;
        const error =
          a.outcome === "completed" ? PLAN_ENDED_WITHOUT_PLAN : a.outcome === "interrupted" ? PLAN_RUN_STOPPED : (a.message ?? PLAN_RUN_FAILED);
        yield* fail(goal.value, error, ["planning"]);
      }).pipe(
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("goal planner activity failed"))),
      );
    yield* Effect.forkScoped(Stream.runForEach(chat.activity, onActivity));

    return {
      start: (goalId, starter) => start(goalId, starter),
      get,
      save,
      approve,
      discard,
      propose,
      goalOfThread: (threadId) => goalThreads.get(threadId),
      autoApprove,
      setAutoApprove: (projectId, on) =>
        Settings.set(projectKey(GOAL_AUTO_APPROVE_KEY_PREFIX, projectId), on ? "true" : "false").pipe(withDb),
    } satisfies GoalPlannerShape;
  }),
);
