import {
  AGENT_BOARD_SERVER_NAME,
  AGENT_STARTS_PER_TURN_MAX,
  type CardBusy,
  ASK_OWNER_TO_START_MORE_COPY,
  BOARD_STAGE_LABELS,
  BOARD_COLUMNS,
  BOARD_GOAL_CHILDREN_MAX_KEY,
  isArchived,
  needsYouOf,
  parseGoalChildrenMax,
  CARD_PROGRESS_MAX,
  GOAL_PLAN_CARDS_MAX,
  PRECHECK_BUG_RUNS_PER_ROUND,
  PRECHECK_ERRORED_RUNS_PER_ROUND,
  PRECHECK_RUNS_PER_ROUND,
  PRECHECK_TOOL_NAME,
  PROGRESS_TOOL_NAME,
  FINDING_OUTCOME_TOOL_NAME,
  PROBLEM_KIND_COPY,
  PROBLEM_KINDS,
  PROBLEM_MESSAGE_MAX,
  PROBLEM_TOOL_NAME,
  COMMENT_TOOL_NAME,
  CARD_COMMENT_MAX,
  BUG_PROOF_FIELD_MAX,
  BUG_TEST_TOOL_NAME,
  ACCEPTANCE_KINDS,
  ACCEPTANCE_TESTS_MAX,
  ACCEPTANCE_TOOL_NAME,
  CARD_PRIORITIES,
  CARD_TYPE_COPY,
  CARD_TYPES,
  DEFAULT_CARD_PRIORITY,
  DEPS_TOOL_NAME,
  TYPE_TOOL_NAME,
  type BoardColumn,
  type BoardToolName,
  type TurnTool,
  type TurnToolResult,
  type TurnToolServer,
  ticketPlainText,
} from "@aftermath/contracts";
import { PRECHECK_RUN_LABELS, PRECHECK_SLOT_WAIT_MS, PRECHECK_SUITE_STOP_MS, PRECHECK_TURN_MARGIN_MS } from "./precheck.js";
import { depsToolAnswer } from "./worktree-modules.js";

const PRECHECK_TURN_MARGIN_MIN = PRECHECK_TURN_MARGIN_MS / 60_000;
const PRECHECK_SLOT_WAIT_MIN = PRECHECK_SLOT_WAIT_MS / 60_000;
const PRECHECK_SUITE_STOP_MIN = (PRECHECK_TURN_MARGIN_MS + PRECHECK_SUITE_STOP_MS) / 60_000;
import { type BoardCard, parseCardKey } from "@aftermath/contracts";
import { Cause, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService, type TurnCaller, type TurnOrigin } from "../chat/chat-service.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import * as CardKeys from "../db/card-keys.js";
import type { CardRow } from "../db/cards.js";
import { boardMetrics } from "../db/card-metrics.js";
import { metricsToolResult, parseSince } from "./metrics.js";
import * as Threads from "../db/threads.js";
import * as Projects from "../db/projects.js";
import { BoardService } from "./board-service.js";
import { CANCELLED_MESSAGE, KanbanEngine } from "./engine.js";
import { PRECHECK_SCREENSHOTS_KEPT_MAX } from "./test-run.js";
import {
  ASK_OWNER_EMPTY,
  ASK_OWNER_NOT_A_CARD_RUN,
  ASK_OWNER_RECORDED,
  ASK_OWNER_TOOL_NAME,
  OWNER_QUESTION_MAX,
  parseOwnerQuestion,
} from "./owner-decision.js";
import { checkDependsOn, DEPENDS_ON_MAX, parseDependsOn, sameIds } from "./dependencies.js";
import { cardStatusOf } from "./card-status.js";
import { nonOwnerAuthorOf } from "./dispatcher.js";
import { createStartsRun, moveStartsRun, ownerChatMove } from "./pipeline.js";
import { charCount, PROGRESS_NO_CARD, progressRefusal } from "./progress.js";
import { randomUUID } from "node:crypto";
import { problemReportWrite } from "./harness-write.js";
import { addComment, commitSubjectOf } from "./card-comments.js";
import {
  parseProblemInput,
  PROBLEM_REVIEW_NO_CARD,
  PROBLEM_TOO_MANY,
  problemRecordedNote,
  PROBLEMS_PER_TURN_MAX,
} from "./problem-reports.js";
import * as Outcomes from "../db/outcomes.js";
import { OUTCOME_REVIEW_REFUSED, OUTCOME_UNKNOWN, parseOutcomeInput } from "./outcomes.js";
import * as Settings from "../db/settings.js";
import {
  childrenOf,
  GOAL_HAS_PARENT,
  GOAL_MOVE_REFUSED,
  GOAL_OWNER_ONLY,
  goalFullText,
  goalOpenChildrenText,
  openChildrenOf,
  goalStatusOf,
  isGoal,
  mayManageGoal,
  PARENT_NOT_GOAL,
  placementRefusal,
  shownColumnOf,
} from "./goals.js";
import { GoalPlanner } from "./goal-planner.js";
import { BoardSetupAgent } from "./board-setup-agent-service.js";
import {
  ACCEPTANCE_GATE_NOTE,
  ACCEPTANCE_RECORDED_NOTE,
  acceptanceLine,
  acceptanceTypeRefusal,
  parseAcceptanceInput,
  agentPriorityRefusal,
  agentTypeRefusal,
  BUG_RUN_ASK,
  BUG_TEST_NOT_A_BUG,
  BUG_TEST_RECORDED_NOTE,
  bugTestLine,
  parseBugTestInput,
  priorityArg,
  TYPE_INVALID,
  typeArg,
  URGENT_KEPT,
} from "./card-fields.js";
import { PLAN_NOT_A_GOAL, PLAN_OWNER_ONLY } from "./goal-plan.js";
import { importOne, prepareTicket, TICKET_ARGS_COPY, type TicketArgs, ticketArgs } from "./ticket-import.js";

/*
 * Agent card tools (spec "Agent card tools", owner 2026-11-30: "Ajana kendi yönetimini verelim").
 * The in-process server `aftermath-board` every turn in a project with a board gets while "Let
 * agents manage cards" is on: `board_list_cards`, `board_create_card`, `board_move_card`, `board_update_card`.
 *
 * The caller is the turn the server was built for (its thread and turn id, closed over here);
 * no tool argument can name another caller. Scope (owner ruling 2026-12-04): every card of the
 * caller's project, in any column, Done included; a card of another project is "no card". Moves go through the engine's own move (the owner's path: undo window,
 * toast with Undo, max running, one test per project), plus the agent checks there: the
 * compare-and-set on the column the tool saw, never cutting another turn's run, and the depth
 * limit ("Ask the owner to continue"). Every action the agent took is written to the card's
 * activity, naming the agent. Logs carry the tool name and an outcome tag only.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const NO_OWN_CARD = "This turn has no card of its own: name the card with cardId.";
const NO_CARD = "No card with that id on this project's board.";
const COLUMN_NOT_ALLOWED = "That move is not allowed from the card's column.";
const CARD_RUNNING = "The card's agent is running; it can be moved once its turn ends (or by the owner).";
const TOOL_FAILED = "The board tool failed; nothing was changed.";
const NOTHING_TO_EDIT = "Give a title, a body, dependsOn, priority or type to change.";
const DEPENDENCIES_NOT_SET = "The card's dependencies could not be saved.";
const TITLE_INVALID = "The title must be 1 to 200 characters.";
const BODY_TOO_LARGE = "The body is too large.";
const TOO_MANY_CARDS = "The board is full.";
const KIND_INVALID = "kind must be goal (or left out for an ordinary card).";
const NOT_A_GOAL = "That card is not a goal (kind goal): use board_card_status for it.";
const PLAN_CARDS_JSON = "cards must be a JSON array of cards (see the tool's description).";
/** Goals 3: what a goal's planning run may read besides handing in its plan. */
const PLANNING_READ_TOOLS: ReadonlyArray<string> = ["board_list_cards", "board_card_status", "board_goal_status"];
/** Review I3: a move of a card this turn has not seen (no list, no earlier result) and no `fromColumn`. */
export const LIST_FIRST = "List the board first (board_list_cards): this turn has not seen that card yet.";
/** Review M1: the result of a move of the turn's own card from inside its run. */
export const RUN_ENDED = "This card's run has ended; finish your reply now.";
/** Review M3: "Let agents manage cards" was turned off while this turn ran. */
const TOOLS_OFF = "The owner turned off Let agents manage cards: the board tools do nothing now.";
const MOVED_MEANWHILE_PREFIX = "The card moved meanwhile";
/** Re-review 5: `board_create_card` made the card, but starting its run failed. */
const NOT_STARTED = "The card was made, but its run could not be started.";
/** Where a card made by `board_create_card` lands first when it is asked for a run column. */
const STAGING_COLUMN: BoardColumn = "todo";
const COLUMN_VALUES: ReadonlyArray<string> = BOARD_COLUMNS;

/** 2026-12-07: `board_stop_card` / `board_resume_card` from anywhere but the owner's own chat. */
export const OWNER_CHAT_ONLY =
  "Only the owner's own chat can stop, cancel or resume a card's run. Ask the owner (the card's Stop or Resume now on the board).";
/** AFT-607: `board_create_card` with `project` (another board) from anywhere but the owner's own chat. */
export const OTHER_PROJECT_OWNER_ONLY =
  "Only the owner's own chat can open a card on another project's board. Nothing was changed.";
/** AFT-607: a card for another board lands in its Backlog, bare (no goal, dependencies, ticket or run). */
export const OTHER_PROJECT_BACKLOG_ONLY =
  "A card for another project's board is made in its backlog only, with no kind, parentId, dependsOn or ticket source (the owner places it there). Nothing was changed.";
/** AFT-607: `project` names no board the owner has, or more than one. */
export const otherProjectNotFound = (asked: string, names: ReadonlyArray<string>): string =>
  `No single project is named “${asked}”. The owner's projects: ${names.length === 0 ? "none" : names.join(", ")}. Nothing was changed.`;
/** AFT-614: the other board has "Let agents manage cards" off. */
export const otherProjectToolsOff = (name: string): string =>
  `The owner turned off Let agents manage cards on ${name}: no card can be made there. Nothing was changed.`;
/** Metrics 1: `board_metrics` from anywhere but the owner's own chat (it carries costs). */
export const METRICS_OWNER_ONLY = "Only the owner's own chat reads the board's metrics.";
const SINCE_INVALID = "since must be a number of days (like 30d) or a date (like 2026-12-01).";
/** `board_stop_card` while the card's run is being made. */
export const RUN_STARTING = "The card's run is starting; try again in a moment. Nothing was changed.";
/** `board_resume_card` on a card with no run waiting on a retry or a rate limit. */
export const NOTHING_PAUSED = "Nothing of this card waits on a retry or a rate limit. Nothing was changed.";
/** AFT-604: `board_resume_card` on an errored card whose restart the engine refused (`CardBusy`). */
export const resumeBusyCopy = (reason: CardBusy["reason"]): string => {
  switch (reason) {
    case "running":
    case "starting":
    case "queued":
      return "The card already has a run going. Nothing was changed.";
    case "moving":
      return "The card's thread is moving to another machine; try again once it is there. Nothing was changed.";
    case "not-in-progress":
      return "The card's errored run cannot be restarted where the card is now (Resume works in In progress, and in Verify: a review with the pipeline on, or the e2e tests). Nothing was changed.";
    case "not-interrupted":
      return "The card's last run did not end in error, so there is nothing to resume. Nothing was changed.";
  }
};
/** AFT-604: the restart of an errored card could not read the card's worktree. */
export const RESUME_WORKTREE_COPY = "The card's worktree could not be read, so its run was not restarted. Nothing was changed.";
/** AFT-527: what a queued run that Resume now cannot start waits for, in words. */
const QUEUED_WAIT_WORDS: Readonly<Record<NonNullable<BoardCard["waitingFor"]>, string>> = {
  "account-login": "its account's login",
  "test-run": "a test slot",
  "machine-load": "the machine (memory pressure or load holds new suites)",
  "app-url": "the App URL (another test run uses it)",
  "agent-slot": "an agent slot (every one is taken)",
  retry: "its retry time",
  "rate-limit": "its account's rate limit",
  "whole-suite": "the whole-suite slot",
  "dispatch-hold": "the app update (the dispatcher is held)",
  "thread-busy": "its thread's turn to end",
  "card-moved": "its card to be back in its run's column",
  dispatcher: "the next dispatch",
  service: "a service its tests need (it is not reachable)",
};
export const nothingPausedCopy = (why: BoardCard["waitingFor"]): string =>
  why === null
    ? NOTHING_PAUSED
    : `Nothing of this card waits on a retry or a rate limit: its queued run waits for ${QUEUED_WAIT_WORDS[why]}. Nothing was changed.`;
/** `board_stop_card` with `cancel` and a column other than backlog. */
const CANCEL_GOES_TO_BACKLOG = "A cancelled card goes to backlog: leave column out (or give backlog).";

const forOwnerChat = (agentLabel: string, chatTitle: string): string => `by ${agentLabel} for the owner (thread “${chatTitle}”)`;
/** 2026-12-07: the activity lines of a stop, cancel and Resume now made for the owner from their own chat. */
export const ownerStopLine = (agentLabel: string, chatTitle: string): string => `Stopped ${forOwnerChat(agentLabel, chatTitle)}`;
export const ownerCancelLine = (agentLabel: string, chatTitle: string): string =>
  `Cancelled ${forOwnerChat(agentLabel, chatTitle)}: archived in Backlog, not started or merged until the owner restores it`;
export const ownerResumeNowLine = (agentLabel: string, chatTitle: string): string =>
  `Resumed now ${forOwnerChat(agentLabel, chatTitle)}`;
/** AFT-604: the activity line of an errored run restarted from the owner's chat (the Resume button's). */
export const ownerResumeLine = (agentLabel: string, chatTitle: string): string => `Resumed ${forOwnerChat(agentLabel, chatTitle)}`;

/** The activity line of a move made for the owner from their own chat that reset the card's rounds. */
export const ownerMoveLine = (column: BoardColumn, agentLabel: string, chatTitle: string): string =>
  `Moved to ${BOARD_STAGE_LABELS[column]} by ${agentLabel} for the owner (thread “${chatTitle}”); automatic rounds reset`;

const ok = (value: unknown): TurnToolResult => ({ text: JSON.stringify(value), isError: false });
const refused = (text: string): TurnToolResult => ({ text, isError: true });
/**
 * A dependency refusal returned on its own, as a sentence like the other refusals: the spec's
 * loop text ("that would make a dependency loop: …") is a fragment that also follows "but ".
 */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const stringArg = (input: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = input[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};
const columnArg = (input: Readonly<Record<string, unknown>>): BoardColumn | null | undefined => {
  const raw = stringArg(input, "column");
  if (raw === undefined) return undefined;
  return (COLUMN_VALUES as ReadonlyArray<string>).includes(raw) ? (raw as BoardColumn) : null;
};
const UNKNOWN_COLUMN = `Unknown column. Columns: ${BOARD_COLUMNS.join(", ")}.`;
const DEPENDS_ON_INVALID = "dependsOn must be card ids separated by commas.";
/**
 * The `dependsOn` argument (C1 dispatcher): absent → undefined; else the ids (`[]` clears) or the
 * refusal text. A JSON array of strings is taken too, in case an agent sends one.
 */
const dependsOnArg = (input: Readonly<Record<string, unknown>>): ReadonlyArray<string> | string | undefined => {
  const raw = input.dependsOn;
  if (raw === undefined) return undefined;
  if (typeof raw === "string") return parseDependsOn(raw);
  if (Array.isArray(raw) && raw.every((v) => typeof v === "string")) return parseDependsOn(raw.join(","));
  return DEPENDS_ON_INVALID;
};

/**
 * The fields of a card the tools read. A card just made but not read back is built from the
 * create result with only these, so nothing here may need more of `CardRow`.
 */
type ToolCard = Pick<
  CardRow,
  | "id"
  | "key"
  | "projectId"
  | "column"
  | "title"
  | "threadId"
  | "createdByThreadId"
  | "dependsOn"
  | "kind"
  | "parentId"
  | "attention"
  | "priority"
  | "cardType"
>;

/**
 * One card as the tools show it. Goals: `kind` and `parentId` when set; given the board's cards, a
 * goal shows its derived column and its progress (`goalStatusOf`), as the board does.
 */
/** The tool params that name cards: one card each, and `dependsOn`, a comma-separated list. */
const CARD_REF_PARAMS = ["cardId", "goalId", "parentId"] as const;

/**
 * Card keys: every param that names a card takes its key ("AFT-12") as well as its uuid; a key
 * becomes the uuid here, before any tool reads it. A key no card holds is left as it is (the tool
 * then answers that no such card is on the board); a card of another project is refused by the
 * tool's own project check.
 */
export const resolveCardKeys = (input: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    let out: Record<string, unknown> | null = null;
    const set = (name: string, value: unknown) => {
      out ??= { ...input };
      out[name] = value;
    };
    for (const name of CARD_REF_PARAMS) {
      const value = input[name];
      if (typeof value !== "string" || parseCardKey(value) === null) continue;
      const id = yield* CardKeys.cardIdByKey(value);
      if (id !== null) set(name, id);
    }
    const deps = input.dependsOn;
    if (typeof deps === "string" && deps.split(",").some((d) => parseCardKey(d) !== null)) {
      const ids: string[] = [];
      for (const part of deps.split(",")) {
        const id = parseCardKey(part) === null ? null : yield* CardKeys.cardIdByKey(part);
        ids.push(id ?? part.trim());
      }
      set("dependsOn", ids.join(","));
    }
    return out ?? input;
  });

/**
 * Card keys in `board_propose_plan`'s cards: each entry's `cardId` (a re-plan) and the entries of
 * its `dependsOn` that name an existing card by its key ("AFT-12") become that card's uuid. A
 * plan's own handles ("1", "2", or any handle an entry uses as its `key`) are left as they are, as
 * is anything no card holds; the planner checks the rest. Not an array: returned unchanged.
 */
export const resolvePlanCardKeys = (cards: unknown) =>
  Effect.gen(function* () {
    if (!Array.isArray(cards)) return cards;
    const handles = new Set(
      cards.flatMap((c) => (c !== null && typeof c === "object" && "key" in c ? [String((c as { key: unknown }).key)] : [])),
    );
    const idOf = (ref: unknown) =>
      Effect.gen(function* () {
        if (typeof ref !== "string" || handles.has(ref) || parseCardKey(ref) === null) return ref;
        return (yield* CardKeys.cardIdByKey(ref)) ?? ref;
      });
    const out: unknown[] = [];
    for (const c of cards) {
      if (c === null || typeof c !== "object") {
        out.push(c);
        continue;
      }
      const entry = { ...(c as Record<string, unknown>) };
      if ("cardId" in entry) entry.cardId = yield* idOf(entry.cardId);
      if (Array.isArray(entry.dependsOn)) {
        const deps: unknown[] = [];
        for (const d of entry.dependsOn) deps.push(yield* idOf(d));
        entry.dependsOn = deps;
      }
      out.push(entry);
    }
    return out;
  });

const cardView = (card: ToolCard, callerThreadId: string, cards?: ReadonlyArray<ToolCard>) => {
  const goal = isGoal(card) && cards !== undefined ? goalStatusOf(childrenOf(cards, card.id)) : null;
  return {
    id: card.id,
    key: card.key,
    title: card.title,
    column: goal !== null && !(card.column === "backlog" && card.attention === "cancelled") ? goal.column : card.column,
    thisCard: card.threadId === callerThreadId,
    createdByYou: card.createdByThreadId === callerThreadId,
    dependsOn: card.dependsOn,
    priority: card.priority,
    ...(card.cardType === null ? {} : { type: card.cardType }),
    ...(card.kind === null ? {} : { kind: card.kind }),
    ...(card.parentId === null ? {} : { parentId: card.parentId }),
    ...(goal === null ? {} : { progress: goal.progress }),
  };
};

export const agentToolsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const engine = yield* KanbanEngine;
    const board = yield* BoardService;
    const chat = yield* ChatService;
    const registry = yield* AgentRegistry;
    const planner = yield* GoalPlanner;
    const setupAgent = yield* BoardSetupAgent;

    const labelOf = (agent: string): string => {
      try {
        return registry.get(agent as Parameters<typeof registry.get>[0]).info.label;
      } catch {
        return agent;
      }
    };

    /** The turn's caller: its thread, the card that thread belongs to (if any) and the agent's label. */
    const callerOf = (threadId: string) =>
      Effect.gen(function* () {
        const thread = yield* Threads.get(threadId);
        if (Option.isNone(thread)) return null;
        const own = yield* Cards.byThread(threadId);
        return { thread: thread.value, own: Option.getOrNull(own), label: labelOf(thread.value.agent) };
      }).pipe(withDb);
    type Caller = NonNullable<Effect.Success<ReturnType<typeof callerOf>>>;

    /** "by Claude", plus whose card or chat acted when it is not the card itself. */
    const byLine = (caller: Caller, target: ToolCard): string => {
      if (caller.own !== null && caller.own.id === target.id) return `by ${caller.label}`;
      if (caller.own !== null) return `by ${caller.label} (card “${caller.own.title}”)`;
      return `by ${caller.label} (thread “${caller.thread.title}”)`;
    };

    /**
     * What one turn's tools know: the thread and turn they were built for, and the column this
     * turn last saw each card in (its list, create, move and update results). A move without
     * `fromColumn` compares against that (review I3), so two agents acting on what they saw never
     * both win, and a card the turn never saw is refused until it lists the board.
     */
    interface TurnState {
      readonly threadId: string;
      readonly turnId: string;
      /** Who started this turn (Task 5b fix round 3): a run its moves start inherits it. */
      readonly caller: TurnCaller;
      /** Remote final wave M1: the account that started this turn (undefined: this Mac); its runs inherit it. */
      readonly starterAccountId: string | undefined;
      /** Who started this turn (the owner's message, a board run, or the agent unprompted). */
      readonly origin: TurnOrigin;
      /** The turn's thread is a card's: its moves are never the owner's (`ownerChatMove`). */
      readonly cardTurn: boolean;
      /** The turn runs sandboxed: fixed at its start, whatever its thread says since. */
      readonly sandboxed: boolean;
      readonly seen: Map<string, BoardColumn>;
      /** Final review I1: runs this turn's moves and creates started (or are starting). */
      starts: number;
      /** 2026-12-12: problems this turn reported (`PROBLEMS_PER_TURN_MAX`). */
      problems: number;
    }
    const saw = (turn: TurnState, card: ToolCard) => turn.seen.set(card.id, card.column);

    /** `createCard`'s staging path (unchanged by C0 §5): `moveCard` counts Review too (`moveStartsRun`). */
    const startsRun = (column: BoardColumn) => createStartsRun(column);

    /**
     * Final review I1: at most `AGENT_STARTS_PER_TURN_MAX` starts per turn, so the owner is never
     * handed more undo windows at once than the toasts show. A call reserves its slot synchronously
     * before anything else, so two parallel calls of one turn cannot both
     * take the last one. The slot is kept only once a run started: `releaseUnused` (in the
     * handler's `ensuring`) gives back a slot still held on any other way out.
     */
    interface StartSlot {
      held: boolean;
    }
    const reserveStart = (turn: TurnState, slot: StartSlot): boolean => {
      if (turn.starts >= AGENT_STARTS_PER_TURN_MAX) return false;
      turn.starts += 1;
      slot.held = true;
      return true;
    };
    /** The start happened: the slot stays taken for the rest of the turn. */
    const keepStart = (slot: StartSlot) => {
      slot.held = false;
    };
    const releaseUnused = (turn: TurnState, slot: StartSlot) =>
      Effect.sync(() => {
        if (!slot.held) return;
        slot.held = false;
        turn.starts -= 1;
      });

    /** The target card: `cardId`, else the caller's own; a tool error text when out of reach. */
    const targetOf = (caller: Caller, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        // Review M5: an empty id names no card (it never falls back to the caller's own).
        if (input.cardId !== undefined && typeof input.cardId !== "string") return NO_CARD;
        if (input.cardId === "") return NO_CARD;
        const id = stringArg(input, "cardId") ?? caller.own?.id;
        if (id === undefined) return NO_OWN_CARD;
        const card = yield* Cards.get(id).pipe(withDb);
        if (Option.isNone(card) || card.value.projectId !== caller.thread.projectId) return NO_CARD;
        return card.value;
      });

    /**
     * After a change the agent's call succeeded (review M2): the activity line and the read-back
     * are best effort. Their failure is logged and never turns the result into "nothing was
     * changed".
     */
    const afterChange = <A>(name: string, effect: Effect.Effect<A, unknown>, fallback: A): Effect.Effect<A> =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`board tool ${name} activity not recorded`).pipe(Effect.as(fallback)),
        ),
      ) as Effect.Effect<A>;
    const addActivity = (name: string, cardId: string, text: string) =>
      afterChange(name, CardActivity.add(cardId, text).pipe(withDb), undefined);
    const readBack = (name: string, card: ToolCard): Effect.Effect<ToolCard> =>
      afterChange(name, Cards.get(card.id).pipe(withDb, Effect.map(Option.getOrElse((): ToolCard => card))), card);

    /**
     * Sets the card's dependencies (checked again under the project lock): null when set, else the
     * refusal text. A defect is logged and reported as not set, never as "nothing was changed".
     */
    const setDeps = (name: string, cardId: string, ids: ReadonlyArray<string>): Effect.Effect<string | null> =>
      board.setDependsOn(cardId, ids).pipe(
        Effect.as(null),
        Effect.catchTags({
          DependencyInvalid: (e) => Effect.succeed(e.message),
          CardNotFound: () => Effect.succeed(NO_CARD),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`board tool ${name} dependencies not set`).pipe(Effect.as(DEPENDENCIES_NOT_SET)),
        ),
      ) as Effect.Effect<string | null>;

    /**
     * The engine's move for an agent, its refusals as tool error texts. `expectFrom`: the column
     * the agent believes the card is in; the engine refuses the move when the card is no longer
     * there (the compare-and-set).
     */
    const agentMove = (
      caller: Caller,
      turn: TurnState,
      card: ToolCard,
      toColumn: BoardColumn,
      expectFrom: BoardColumn,
      /** C0 §5: the engine takes the review's start slot through it, from its own decision. */
      reserveReviewStart?: () => boolean,
      /**
       * A move made for the owner from their own chat (`ownerChatMove`): resets the card's rounds,
       * ends the card's live run (2026-12-07) and, with `cancel`, parks it as `cancelled`.
       */
      owner?: { readonly onRoundsReset: () => void; readonly onStopped: () => void; readonly cancel?: boolean },
    ) =>
      engine
        .move({
          cardId: card.id,
          toColumn,
          toIndex: 0,
          confirmInterrupt: false,
          agent: {
            callerTurnId: turn.turnId,
            callerThreadId: turn.threadId,
            expectFrom,
            label: caller.label,
            caller: turn.caller,
            starterAccountId: turn.starterAccountId,
            ...(reserveReviewStart === undefined ? {} : { reserveReviewStart }),
            ...(owner === undefined
              ? {}
              : {
                  forOwner: true,
                  onRoundsReset: owner.onRoundsReset,
                  stopsLive: true,
                  onStopped: owner.onStopped,
                  ...(owner.cancel === true ? { cancel: true } : {}),
                }),
          },
        })
        .pipe(
          Effect.map((start) => ({ start }) as const),
          Effect.catchTags({
            AgentMoveRefused: (e) => Effect.succeed({ refused: e.message } as const),
            CardInvalid: () => Effect.succeed({ refused: COLUMN_NOT_ALLOWED } as const),
            CardBusy: () => Effect.succeed({ refused: CARD_RUNNING } as const),
            CardNotFound: () => Effect.succeed({ refused: NO_CARD } as const),
          }),
        );

    /** C1: a remote non-owner's turn writing a card's prompt records them (`CardRow.nonOwnerAuthor`). */
    const nonOwnerAuthorFor = (turn: TurnState): { readonly nonOwnerAuthor?: string } =>
      turn.caller === "remote-non-owner"
        ? { nonOwnerAuthor: nonOwnerAuthorOf(turn.starterAccountId === undefined ? undefined : { accountId: turn.starterAccountId }) }
        : {};

    /**
     * 0101: a sandboxed agent writing the prompt of a card that is not its own (`targetId`; null:
     * a new card) keeps that card sandboxed (`Cards.keepSandboxed`): it cannot get out of its
     * sandbox through a waiting card.
     */
    const keepSandboxedFor = (turn: TurnState, caller: Caller, targetId: string | null): { readonly keepSandboxed?: true } =>
      (turn.sandboxed || caller.thread.sandbox !== "off") && (targetId === null || caller.own?.id !== targetId) ? { keepSandboxed: true } : {};

    /**
     * 2026-12-07: the turn acts for the owner (`ownerChatMove`, the same rule as the rounds reset of
     * 5198fa4b): the owner's own message, this Mac or the owner's remote account, in a chat that is
     * no card's, with no card run behind it. Never a card turn, a scheduled or unattended run, an
     * unprompted turn or a grantee.
     */
    const isOwnerChat = (turn: TurnState, caller: Caller) =>
      Effect.gen(function* () {
        return ownerChatMove({
          origin: turn.origin,
          caller: turn.caller,
          cardTurn: turn.cardTurn || caller.own !== null,
          cardRun: Option.isSome(yield* CardRuns.byTurn(turn.turnId).pipe(withDb)),
        });
      });

    const listCards = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null) return refused(UNKNOWN_COLUMN);
        const all = yield* Cards.listByProject(caller.thread.projectId).pipe(withDb);
        // Goals: a goal is listed in the column the board shows it in (derived from its cards).
        const cards = all.filter((c) => column === undefined || shownColumnOf(c, all) === column);
        for (const c of cards) saw(turn, c);
        return ok({ cards: cards.map((c) => cardView(c, turn.threadId, all)) });
      });

    /** "Needs you": one card's column, attention, rounds, last review, tests, merge and recent activity. */
    const cardStatus = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        const detail = yield* board.detail(target.id).pipe(Effect.option);
        if (Option.isNone(detail)) return refused(NO_CARD);
        saw(turn, target);
        return ok(cardStatusOf(detail.value, { attention: target.attention, maxRounds: engine.agentSettings(target.projectId).autoRounds }));
      });

    /** Metrics 1: the project's pipeline numbers (aggregates and the newest cards), the owner's own chat only. */
    const metrics = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        if (!(yield* isOwnerChat(turn, caller))) return refused(METRICS_OWNER_ONLY);
        const now = Date.now();
        const since = parseSince(stringArg(input, "since"), now);
        if (since === "invalid") return refused(SINCE_INVALID);
        const m = yield* boardMetrics(caller.thread.projectId, since, now).pipe(withDb);
        return ok(metricsToolResult(m));
      });

    /** Goals: one goal's derived column, progress, children (with their state) and needs-you list. */
    const goalStatus = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const goalId = stringArg(input, "goalId");
        if (goalId === undefined) return refused(NO_CARD);
        const goalRow = yield* Cards.get(goalId).pipe(withDb);
        if (Option.isNone(goalRow) || goalRow.value.projectId !== caller.thread.projectId) return refused(NO_CARD);
        if (!isGoal(goalRow.value)) return refused(NOT_A_GOAL);
        const snapshot = yield* board.snapshot(caller.thread.projectId).pipe(Effect.option);
        if (Option.isNone(snapshot)) return refused(TOOL_FAILED);
        const goal = snapshot.value.cards.find((c) => c.id === goalId);
        if (goal === undefined) return refused(NO_CARD);
        const maxRounds = engine.agentSettings(caller.thread.projectId).autoRounds;
        const children = snapshot.value.cards.filter((c) => c.parentId === goalId);
        saw(turn, goalRow.value);
        const childViews = children.map((c) => {
          const needs = needsYouOf(c, maxRounds);
          return {
            id: c.id,
            ...(c.key === undefined ? {} : { key: c.key }),
            title: c.title,
            column: c.column,
            archived: isArchived(c),
            badge: c.badge,
            dependsOn: c.dependsOn,
            ...(needs === null ? {} : { needsYou: { reason: needs.reason, action: needs.actionLabel } }),
          };
        });
        return ok({
          goal: { id: goal.id, ...(goal.key === undefined ? {} : { key: goal.key }), title: goal.title, column: goal.column, archived: isArchived(goal) },
          progress: goal.progress ?? { done: 0, total: 0 },
          childCounts: goal.childCounts,
          children: childViews,
          needsYou: childViews.flatMap((c) => (c.needsYou === undefined ? [] : [{ id: c.id, ...(c.key === undefined ? {} : { key: c.key }), title: c.title, ...c.needsYou }])),
        });
      });

    /**
     * Goals: whether this turn may make or edit a goal or a goal's card (`goalId`: the goal it
     * touches, null when it makes a new goal): the owner's own chat, or the goal's planning run.
     */
    const mayManage = (turn: TurnState, caller: Caller, goalId: string | null) =>
      Effect.map(isOwnerChat(turn, caller), (ownerChat) =>
        mayManageGoal({ ownerChat, callerCardId: caller.own?.id ?? null, goalId }),
      );

    const goalChildrenMax = Settings.get(BOARD_GOAL_CHILDREN_MAX_KEY).pipe(
      withDb,
      Effect.map((raw) => parseGoalChildrenMax(Option.getOrNull(raw))),
      Effect.orElseSucceed(() => parseGoalChildrenMax(null)),
    );

    /**
     * Ticket import: `board_create_card` with `source`/`sourceKey`(/`sourceUrl`) goes through the
     * import core (`ticket-import.ts`), as the board's CSV import does: one card per ticket (a card
     * already made for it is updated while in Backlog or To do, else reported "already on the
     * board"), Backlog or To do only, the body kept as plain text.
     */
    const importTicketCard = (
      turn: TurnState,
      caller: Caller,
      input: Readonly<Record<string, unknown>>,
      args: Exclude<TicketArgs, undefined>,
    ) =>
      Effect.gen(function* () {
        const name = "board_create_card";
        if ("refused" in args) return refused(args.refused);
        if (input.kind !== undefined && input.kind !== "") return refused(TICKET_ARGS_COPY.goal);
        // The import never places the card: refused rather than dropped, so the agent never
        // believes it filed the ticket under a goal or behind other cards.
        const given = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
        if (given(input.parentId) || given(input.dependsOn)) return refused(TICKET_ARGS_COPY.placement);
        const asked = input.column === undefined ? "backlog" : columnArg(input);
        if (asked !== "backlog" && asked !== "todo") return refused(TICKET_ARGS_COPY.column);
        const title = stringArg(input, "title");
        if (title === undefined) return refused(TITLE_INVALID);
        const priority = priorityArg(input.priority);
        if (typeof priority === "object") return refused(priority.refused);
        const priorityRefused = agentPriorityRefusal(priority);
        if (priorityRefused !== null) return refused(priorityRefused);
        const cardType = typeArg(input.type);
        if (typeof cardType === "object") return refused(cardType.refused);
        const prepared = prepareTicket({
          source: args.source,
          key: args.key,
          ...(args.url === null ? {} : { url: args.url }),
          title,
          description: stringArg(input, "body") ?? "",
        });
        if (!prepared.ok) return refused(TITLE_INVALID);
        const by = caller.own !== null ? `by ${caller.label} (card “${caller.own.title}”)` : `by ${caller.label} (thread “${caller.thread.title}”)`;
        const run = yield* CardRuns.byTurn(turn.turnId).pipe(withDb);
        const out = yield* importOne(board, {
          projectId: caller.thread.projectId,
          ticket: { ...prepared, priority, type: cardType },
          column: asked,
          by,
          // The trust rules `board_update_card` applies hold on a re-import's update too.
          agent: { mayManageGoal: (goalId: string) => mayManage(turn, caller, goalId), ...keepSandboxedFor(turn, caller, null) },
          createdBy: { runId: Option.isSome(run) ? run.value.id : null, threadId: turn.threadId, agent: caller.thread.agent },
          extra: {
            agent: caller.thread.agent,
            model: caller.thread.model,
            permissionMode: turn.caller === "remote-non-owner" || caller.thread.permissionMode === "plan" ? "ask" : caller.thread.permissionMode,
            accountId: caller.thread.accountId,
            ...nonOwnerAuthorFor(turn),
          },
        }).pipe(withDb, Effect.catchTag("NotFound", () => Effect.succeed(null)));
        if (out === null) return refused(TOOL_FAILED);
        if (out.cardId === undefined) return refused(sentence(`${out.key}: ${out.kind === "skipped" ? out.reason : "not imported"}`));
        const row = Option.getOrNull(yield* Cards.get(out.cardId).pipe(withDb));
        if (row === null) return refused(TOOL_FAILED);
        if (out.kind === "added") yield* addActivity(name, row.id, `Imported ${out.key} into ${BOARD_STAGE_LABELS[row.column]} ${by}`);
        if (out.kind === "updated") yield* addActivity(name, row.id, `Updated from ${out.key} ${by}`);
        saw(turn, row);
        return ok({
          card: cardView(row, turn.threadId),
          start: null,
          import: out.kind,
          ...(out.kind === "skipped" ? { note: `${out.key} is ${out.reason}: nothing was changed.` } : {}),
        });
      });

    /**
     * AFT-607: `board_create_card` with `project` naming another of the owner's boards (its name,
     * card key or id; archived boards excluded). Only the owner's own chat, and only a bare card in
     * that board's Backlog: nothing runs there from here, and nothing ties it to this board's cards.
     * Null when `project` names this turn's own board (the ordinary create goes on).
     */
    const createOnOtherProject = (turn: TurnState, caller: Caller, input: Readonly<Record<string, unknown>>, asked: string) =>
      Effect.gen(function* () {
        const name = "board_create_card";
        const wanted = asked.trim().toLowerCase();
        const projects = (yield* Projects.list().pipe(withDb)).filter((p) => p.archivedAt === undefined);
        const matches = projects.filter(
          (p) => p.id === asked.trim() || p.name.trim().toLowerCase() === wanted || p.cardKey?.toLowerCase() === wanted,
        );
        if (matches.length === 1 && matches[0]!.id === caller.thread.projectId) return null;
        // Checked before the name is resolved: a chat that may not reach other boards learns nothing of them.
        if (!(yield* isOwnerChat(turn, caller))) return refused(OTHER_PROJECT_OWNER_ONLY);
        const target = matches.length === 1 ? matches[0]! : undefined;
        if (target === undefined) return refused(otherProjectNotFound(asked, projects.map((p) => p.name)));
        // AFT-614: that board's own "Let agents manage cards" holds there too.
        if (!engine.agentSettings(target.id).agentsManageCards) return refused(otherProjectToolsOff(target.name));
        const given = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
        if (
          given(input.kind) ||
          given(input.parentId) ||
          given(input.dependsOn) ||
          given(input.source) ||
          given(input.sourceKey) ||
          given(input.sourceUrl)
        ) {
          return refused(OTHER_PROJECT_BACKLOG_ONLY);
        }
        if (input.column !== undefined && columnArg(input) !== "backlog") return refused(OTHER_PROJECT_BACKLOG_ONLY);
        const title = stringArg(input, "title");
        if (title === undefined) return refused(TITLE_INVALID);
        const priority = priorityArg(input.priority);
        if (typeof priority === "object") return refused(priority.refused);
        const priorityRefused = agentPriorityRefusal(priority);
        if (priorityRefused !== null) return refused(priorityRefused);
        const cardType = typeArg(input.type);
        if (typeof cardType === "object") return refused(cardType.refused);
        const made = yield* board
          .create({
            projectId: target.id,
            column: "backlog",
            title,
            description: stringArg(input, "body") ?? "",
            agent: caller.thread.agent,
            model: caller.thread.model,
            permissionMode: caller.thread.permissionMode === "plan" ? "ask" : caller.thread.permissionMode,
            accountId: caller.thread.accountId,
            createdBy: { runId: null, threadId: turn.threadId, agent: caller.thread.agent },
            ...keepSandboxedFor(turn, caller, null),
            ...(priority === undefined ? {} : { priority }),
            ...(cardType === undefined ? {} : { cardType }),
          })
          .pipe(
            Effect.map((card) => ({ card }) as const),
            Effect.catchTags({
              DependencyInvalid: (e) => Effect.succeed({ refused: sentence(e.message) } as const),
              CardInvalid: (e) =>
                Effect.succeed({
                  refused: e.reason === "title" ? TITLE_INVALID : e.reason === "too-many-cards" ? TOO_MANY_CARDS : BODY_TOO_LARGE,
                } as const),
              NotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountNotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountInvalid: () => Effect.succeed({ refused: TOOL_FAILED } as const),
            }),
          );
        if ("refused" in made) return refused(made.refused);
        const row = Option.getOrNull(yield* afterChange(name, Cards.get(made.card.id).pipe(withDb), Option.none()));
        yield* addActivity(
          name,
          made.card.id,
          `Created in ${BOARD_STAGE_LABELS.backlog} by ${caller.label} (thread “${caller.thread.title}”, another project)`,
        );
        return ok({
          project: { id: target.id, name: target.name, ...(target.cardKey === undefined ? {} : { cardKey: target.cardKey }) },
          card:
            row === null
              ? { id: made.card.id, ...(made.card.key === undefined ? {} : { key: made.card.key }), title: made.card.title, column: "backlog" }
              : cardView(row, turn.threadId),
          start: null,
        });
      });

    const createCard = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) => {
      /** C1: the card staged in Todo, held from the dispatcher until this tool's own move is done. */
      let held: string | null = null;
      return Effect.gen(function* () {
        const name = "board_create_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        // AFT-607: `project` names another board: the owner's own chat only, into its Backlog.
        if (input.project !== undefined && input.project !== "") {
          if (typeof input.project !== "string") return refused(otherProjectNotFound(String(input.project), []));
          const other = yield* createOnOtherProject(turn, caller, input, input.project);
          if (other !== null) return other;
        }
        // Ticket import: a Jira or Linear ticket the agent read with the owner's own connector.
        const ticket = ticketArgs(input);
        if (ticket !== undefined) return yield* importTicketCard(turn, caller, input, ticket);
        const kindRaw = input.kind;
        if (kindRaw !== undefined && kindRaw !== "" && kindRaw !== "goal") return refused(KIND_INVALID);
        const kind = kindRaw === "goal" ? ("goal" as const) : null;
        if (input.parentId !== undefined && typeof input.parentId !== "string") return refused(NO_CARD);
        const parentId = stringArg(input, "parentId") ?? null;
        const asked = columnArg(input);
        if (asked === null || (asked === undefined && kind !== "goal")) return refused(UNKNOWN_COLUMN);
        // 2026-12-07: a new card has no work to merge, so one made in Merge is made in Done (it
        // would wait in Merge outside the queue otherwise). Goals: a goal is kept in Backlog.
        const column: BoardColumn = kind === "goal" ? "backlog" : asked === "merge" || asked === undefined ? "done" : asked;
        const title = stringArg(input, "title");
        if (title === undefined) return refused(TITLE_INVALID);
        // Goals: only the owner's own chat makes goals, and it or the goal's planning run its cards.
        if ((kind === "goal" || parentId !== null) && !(yield* mayManage(turn, caller, parentId))) {
          return refused(GOAL_OWNER_ONLY);
        }
        // Checked before the card is made, so a bad list or place changes nothing; `create` checks
        // them again under the project lock and writes them with the card.
        const dependsOn = dependsOnArg(input);
        if (typeof dependsOn === "string") return refused(dependsOn);
        // Card fields: any priority but Urgent (the owner's and the harness's); absent: the default.
        const priority = priorityArg(input.priority);
        if (typeof priority === "object") return refused(priority.refused);
        const priorityRefused = agentPriorityRefusal(priority);
        if (priorityRefused !== null) return refused(priorityRefused);
        const cardType = typeArg(input.type);
        if (typeof cardType === "object") return refused(cardType.refused);
        const max = parentId === null ? 0 : yield* goalChildrenMax;
        if (parentId !== null || (dependsOn !== undefined && dependsOn.length > 0)) {
          const cards = yield* Cards.listByProject(caller.thread.projectId).pipe(withDb);
          if (parentId !== null) {
            const parent = cards.find((c) => c.id === parentId) ?? { kind: null, parentId: null };
            // The goal's follow-up child is the harness's: it never takes a place under the cap.
            const childCount = childrenOf(cards, parentId).filter((c) => c.kind !== "follow-up").length;
            const placement = placementRefusal({ kind, parent, childCount, max });
            if (placement !== null) return refused(placement.text);
          }
          if (dependsOn !== undefined && dependsOn.length > 0) {
            const refusal = checkDependsOn({ cardId: null, ids: dependsOn, cards, self: { kind, parentId } });
            if (refusal !== null) return refused(sentence(refusal));
          }
        }
        const runsOn = startsRun(column);
        // At the cap the card is still made, unstarted: then nothing runs and nothing is asked.
        const reserved = runsOn && reserveStart(turn, slot);
        const run = yield* CardRuns.byTurn(turn.turnId).pipe(withDb);
        const made = yield* board
          .create({
            projectId: caller.thread.projectId,
            column: runsOn ? STAGING_COLUMN : column,
            title,
            description: stringArg(input, "body") ?? "",
            // The caller's own agent, model, account and mode. Not its sandbox: a
            // sandboxed thread's card starts sandboxed (`boardAgent`), so a child never runs less
            // confined than the thread that made it.
            // Round 4 (R3-2): a remote non-owner's turn makes it asking, whatever the thread's mode.
            agent: caller.thread.agent,
            model: caller.thread.model,
            // A thread in Plan makes an Ask card: a card run is unattended, nobody would approve its plan.
            permissionMode: turn.caller === "remote-non-owner" || caller.thread.permissionMode === "plan" ? "ask" : caller.thread.permissionMode,
            accountId: caller.thread.accountId,
            createdBy: { runId: Option.isSome(run) ? run.value.id : null, threadId: turn.threadId, agent: caller.thread.agent },
            // Written with the card, under its lock: the dispatcher never sees it in Todo without them.
            dependsOn,
            // Staged in Todo for this tool's own move: the dispatcher must not take it first. The id
            // is known the moment the hold is (inside create's lock), so `ensuring` always releases it.
            ...(runsOn
              ? {
                  holdFromDispatch: (id: string) => {
                    held = id;
                  },
                }
              : {}),
            // A non-owner's turn: the dispatcher starts this card as them, never as this Mac.
            ...nonOwnerAuthorFor(turn),
            ...keepSandboxedFor(turn, caller, null),
            ...(kind === null ? {} : { kind }),
            ...(parentId === null ? {} : { parentId }),
            ...(priority === undefined ? {} : { priority }),
            ...(cardType === undefined ? {} : { cardType }),
          })
          .pipe(
            Effect.map((card) => ({ card }) as const),
            Effect.catchTags({
              DependencyInvalid: (e) => Effect.succeed({ refused: sentence(e.message) } as const),
              CardInvalid: (e) =>
                Effect.succeed({
                  refused:
                    e.reason === "title"
                      ? TITLE_INVALID
                      : e.reason === "too-many-cards"
                        ? TOO_MANY_CARDS
                        : e.reason === "goal-level"
                          ? kind === "goal"
                            ? GOAL_HAS_PARENT
                            : PARENT_NOT_GOAL
                          : e.reason === "goal-full"
                            ? goalFullText(max)
                            : BODY_TOO_LARGE,
                } as const),
              NotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountNotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountInvalid: () => Effect.succeed({ refused: TOOL_FAILED } as const),
            }),
          );
        if ("refused" in made) return refused(made.refused);
        // From here the card exists: nothing below may report "nothing was changed".
        const row: ToolCard = yield* afterChange(
          name,
          Cards.get(made.card.id).pipe(withDb, Effect.map(Option.getOrNull)),
          null,
        ).pipe(
          Effect.map(
            (r) =>
              r ??
              ({
                id: made.card.id,
                key: made.card.key ?? made.card.id.slice(0, 8),
                projectId: made.card.projectId,
                column: made.card.column,
                title: made.card.title,
                threadId: null,
                createdByThreadId: turn.threadId,
                dependsOn: dependsOn ?? [],
                kind,
                parentId,
                attention: null,
                priority: made.card.priority ?? DEFAULT_CARD_PRIORITY,
                cardType: made.card.type ?? null,
              } satisfies ToolCard),
          ),
        );
        if (!runsOn) {
          yield* addActivity(name, row.id, `Created in ${BOARD_STAGE_LABELS[column]} ${byLine(caller, row)}`);
          saw(turn, row);
          return ok({ card: cardView(row, turn.threadId), start: null });
        }
        // In progress / Test (e2e): the engine's start path, as a move from where it was made. The
        // card exists already: a defect here is "made, not started", never "nothing was changed".
        const moved = !reserved
          ? ({ refused: ASK_OWNER_TO_START_MORE_COPY } as const)
          : yield* agentMove(caller, turn, row, column, row.column).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : log(`board tool ${name} start failed`).pipe(Effect.as({ refused: NOT_STARTED } as const)),
              ),
            );
        if (!("refused" in moved) && moved.start !== null) keepStart(slot);
        // The line names where the card is now, read back after the move: a start that failed
        // after the engine had moved the card must not say it is still where it was made.
        const now = yield* readBack(name, "refused" in moved ? row : { ...row, column });
        yield* addActivity(name, row.id, `Created in ${BOARD_STAGE_LABELS[now.column]} ${byLine(caller, row)}`);
        saw(turn, now);
        if ("refused" in moved) {
          return ok({ card: cardView(now, turn.threadId), start: null, notStarted: moved.refused });
        }
        return ok({ card: cardView(now, turn.threadId), start: moved.start });
      }).pipe(
        Effect.ensuring(releaseUnused(turn, slot)),
        // Moved, refused or failed: the dispatcher may look at the card again (still in Todo or not).
        Effect.ensuring(Effect.suspend(() => (held === null ? Effect.void : engine.releaseFromDispatch(held)))),
      );
    };

    const moveCard = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) =>
      Effect.gen(function* () {
        const name = "board_move_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null || column === undefined) return refused(UNKNOWN_COLUMN);
        const fromRaw = stringArg(input, "fromColumn");
        const fromColumn = fromRaw === undefined ? undefined : columnArg({ column: fromRaw });
        if (fromColumn === null) return refused(UNKNOWN_COLUMN);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        // What the agent decided on: its `fromColumn`, else what this turn last saw (review I3).
        const expectFrom = fromColumn ?? turn.seen.get(target.id);
        if (expectFrom === undefined) return refused(LIST_FIRST);
        // C0 §5: In progress and Test (e2e) always start a run: their slot is taken here. A move
        // into Review takes one only when it requests a review run; the engine decides that under
        // the project lock and reserves through `reserveReviewStart` (refusing at the cap), so the
        // owner turning the pipeline on meanwhile never starts a review without a slot. One that
        // starts nothing (the pipeline off, or the card never ran) takes none and is never capped.
        if (moveStartsRun(column, false) && !reserveStart(turn, slot)) return refused(ASK_OWNER_TO_START_MORE_COPY);
        // 2026-12-06: a move from the owner's own chat counts as the owner's for the card's
        // automatic rounds (a drag's reset); never a card turn's, a board run's, an unprompted
        // turn's or a grantee's. The start and depth caps above and in the engine still apply.
        // 2026-12-07: and, like the owner's confirmed drag, it ends the card's live run.
        const forOwner = yield* isOwnerChat(turn, caller);
        let roundsReset = false;
        let stopped = false;
        const moved = yield* agentMove(
          caller,
          turn,
          target,
          column,
          expectFrom,
          () => reserveStart(turn, slot),
          forOwner
            ? {
                onRoundsReset: () => {
                  roundsReset = true;
                },
                onStopped: () => {
                  stopped = true;
                },
              }
            : undefined,
        );
        if (!("refused" in moved) && moved.start !== null) keepStart(slot);
        if ("refused" in moved) {
          // The refusal says where the card is; the turn now knows it.
          if (moved.refused.startsWith(MOVED_MEANWHILE_PREFIX)) {
            const now = yield* readBack(name, target);
            saw(turn, now);
          }
          return refused(moved.refused);
        }
        if (stopped) yield* addActivity(name, target.id, ownerStopLine(caller.label, caller.thread.title));
        yield* addActivity(
          name,
          target.id,
          roundsReset
            ? ownerMoveLine(column, caller.label, caller.thread.title)
            : `Moved to ${BOARD_STAGE_LABELS[column]} ${byLine(caller, target)}`,
        );
        const now = yield* readBack(name, target);
        saw(turn, now);
        // Review M1: the agent moved its own card from inside its run: that run is over.
        const runEnded = engine.selfMoveEnded(turn.turnId) && caller.own?.id === target.id;
        return ok({
          card: cardView(now, turn.threadId),
          start: moved.start,
          ...(stopped ? { stopped: true } : {}),
          ...(runEnded ? { runEnded: RUN_ENDED } : {}),
        });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

    /**
     * 2026-12-07 `board_stop_card`, the owner's own chat only: stops the card's live run as the
     * owner's Stop does (the stop written first, so a restart never resumes it; a waiting run
     * cancelled). With a column the card then moves there (the owner's confirmed drag); with
     * `cancel` it goes to Backlog as `cancelled`: archived (never pulled or merged until the owner restores it).
     */
    const stopCard = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) =>
      Effect.gen(function* () {
        const name = "board_stop_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        if (!(yield* isOwnerChat(turn, caller))) return refused(OWNER_CHAT_ONLY);
        const cancel = input.cancel === true || input.cancel === "true";
        const asked = columnArg(input);
        if (asked === null) return refused(UNKNOWN_COLUMN);
        if (cancel && asked !== undefined && asked !== "backlog") return refused(CANCEL_GOES_TO_BACKLOG);
        const fromRaw = stringArg(input, "fromColumn");
        const fromColumn = fromRaw === undefined ? undefined : columnArg({ column: fromRaw });
        if (fromColumn === null) return refused(UNKNOWN_COLUMN);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        const column = cancel ? "backlog" : asked;
        const label = caller.label;
        const chatTitle = caller.thread.title;
        // Goals: a goal has no run to stop; cancelling it archives it, asking first when cards of
        // it are still open (the owner confirms that on the board, which archives them with it).
        if (isGoal(target)) {
          if (!cancel) return refused(GOAL_MOVE_REFUSED);
          const all = yield* Cards.listByProject(target.projectId).pipe(withDb);
          const open = openChildrenOf(all, target.id);
          if (open.length > 0) return refused(`${goalOpenChildrenText(open.map((c) => c.title))} Ask the owner to archive the goal on the board (it offers to archive them with it).`);
          const archivedNow = yield* engine.archive(target.id, true).pipe(
            Effect.map(() => null),
            Effect.catchTags({
              CardNotFound: () => Effect.succeed(NO_CARD),
              CardBusy: () => Effect.succeed(CARD_RUNNING),
              CardInvalid: () => Effect.succeed(COLUMN_NOT_ALLOWED),
            }),
          );
          if (archivedNow !== null) return refused(archivedNow);
          const now = yield* readBack(name, target);
          saw(turn, now);
          return ok({ card: cardView(now, turn.threadId, all), stopped: false, cancelled: true });
        }
        // In place: no column, or the card's own (a cancel of a card already in Backlog too).
        if (column === undefined || column === target.column) {
          const outcome = yield* engine.stopForOwner(target.id).pipe(
            Effect.catchTag("CardNotFound", () => Effect.succeed("gone" as const)),
          );
          if (outcome === "gone") return refused(NO_CARD);
          if (outcome === "starting") return refused(RUN_STARTING);
          if (outcome === "stopped") yield* addActivity(name, target.id, ownerStopLine(label, chatTitle));
          if (cancel) {
            yield* engine.withProject(
              target.projectId,
              Cards.setAttention(target.id, "cancelled", CANCELLED_MESSAGE).pipe(withDb),
            );
            yield* engine.changed(target.projectId);
            yield* addActivity(name, target.id, ownerCancelLine(label, chatTitle));
          }
          const now = yield* readBack(name, target);
          saw(turn, now);
          return ok({ card: cardView(now, turn.threadId), stopped: outcome === "stopped", cancelled: cancel });
        }
        // Then moved: the owner's confirmed drag (`stopsLive`). The compare-and-set uses what the
        // turn named or saw; a card it never saw is taken where it is now (the owner asked for it).
        const expectFrom = fromColumn ?? turn.seen.get(target.id) ?? target.column;
        if (moveStartsRun(column, false) && !reserveStart(turn, slot)) return refused(ASK_OWNER_TO_START_MORE_COPY);
        let roundsReset = false;
        let stopped = false;
        const moved = yield* agentMove(caller, turn, target, column, expectFrom, () => reserveStart(turn, slot), {
          onRoundsReset: () => {
            roundsReset = true;
          },
          onStopped: () => {
            stopped = true;
          },
          cancel,
        });
        if (!("refused" in moved) && moved.start !== null) keepStart(slot);
        if ("refused" in moved) {
          if (moved.refused.startsWith(MOVED_MEANWHILE_PREFIX)) saw(turn, yield* readBack(name, target));
          return refused(moved.refused);
        }
        if (stopped) yield* addActivity(name, target.id, ownerStopLine(label, chatTitle));
        yield* addActivity(
          name,
          target.id,
          cancel
            ? ownerCancelLine(label, chatTitle)
            : roundsReset
              ? ownerMoveLine(column, label, chatTitle)
              : `Moved to ${BOARD_STAGE_LABELS[column]} ${forOwnerChat(label, chatTitle)}`,
        );
        const now = yield* readBack(name, target);
        saw(turn, now);
        return ok({ card: cardView(now, turn.threadId), start: moved.start, stopped, cancelled: cancel });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

    /**
     * 2026-12-07 `board_resume_card`, the owner's own chat only: "Resume now" on the card's run
     * paused by a retry's backoff or a rate limit (`not_before` cleared; it starts when a slot is
     * free). An account still limited pauses its retry again with a fresh reset; no round is spent.
     */
    const resumeCard = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) =>
      Effect.gen(function* () {
        const name = "board_resume_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        if (!(yield* isOwnerChat(turn, caller))) return refused(OWNER_CHAT_ONLY);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        // AFT-604: a run that ended in error restarts as the card's Resume button does; that is a
        // start, so it takes one of the turn's start slots (taken only if it really starts).
        const outcome = yield* engine
          .resumeForOwner(target.id, turn.caller, turn.starterAccountId, () => reserveStart(turn, slot))
          .pipe(
            Effect.catchTags({
              CardNotFound: () => Effect.succeed({ kind: "gone" } as const),
              CardBusy: (e) => Effect.succeed({ kind: "busy", reason: e.reason } as const),
              WorktreeError: () => Effect.succeed({ kind: "worktree" } as const),
            }),
          );
        if (outcome.kind === "gone") return refused(NO_CARD);
        if (outcome.kind === "nothing") return refused(nothingPausedCopy(engine.waitingForOf(target.id)));
        if (outcome.kind === "capped") return refused(ASK_OWNER_TO_START_MORE_COPY);
        if (outcome.kind === "busy") return refused(resumeBusyCopy(outcome.reason));
        if (outcome.kind === "worktree") return refused(RESUME_WORKTREE_COPY);
        const restarted = outcome.kind === "restarted";
        if (restarted && outcome.start !== null) keepStart(slot);
        yield* addActivity(
          name,
          target.id,
          restarted ? ownerResumeLine(caller.label, caller.thread.title) : ownerResumeNowLine(caller.label, caller.thread.title),
        );
        const now = yield* readBack(name, target);
        saw(turn, now);
        return ok({
          card: cardView(now, turn.threadId),
          resumed: true,
          ...(restarted ? { restarted: true, start: outcome.start } : {}),
        });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

    const updateCard = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const name = "board_update_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        // Ticket import: links the card to a Jira or Linear ticket (one card per ticket); its body
        // is then kept as plain text, as an import's is.
        const ticket = ticketArgs(input);
        if (ticket !== undefined && "refused" in ticket) return refused(ticket.refused);
        if (ticket !== undefined) {
          const holder = yield* Cards.byTicket(caller.thread.projectId, ticket.source, ticket.key).pipe(withDb);
          if (holder !== null && holder.id !== target.id) return refused(TICKET_ARGS_COPY.taken(ticket.key, holder.title));
        }
        const title = stringArg(input, "title");
        const rawBody = typeof input.body === "string" ? input.body : undefined;
        const body = rawBody !== undefined && ticket !== undefined ? ticketPlainText(rawBody) : rawBody;
        const dependsOn = dependsOnArg(input);
        if (typeof dependsOn === "string") return refused(dependsOn);
        const priority = priorityArg(input.priority);
        if (typeof priority === "object") return refused(priority.refused);
        const cardType = typeArg(input.type);
        if (typeof cardType === "object") return refused(cardType.refused);
        if (title === undefined && body === undefined && dependsOn === undefined && priority === undefined && cardType === undefined && ticket === undefined) {
          return refused(NOTHING_TO_EDIT);
        }
        // Card fields: an agent never sets Urgent, nor lowers a card the owner or the harness made Urgent.
        const priorityRefused = agentPriorityRefusal(priority) ?? (priority !== undefined && target.priority === "urgent" && priority !== "urgent" ? URGENT_KEPT : null);
        if (priorityRefused !== null) return refused(priorityRefused);
        // Card fields: an agent only fills an empty type; the owner's or the harness's stays.
        const typeRefused = agentTypeRefusal(target.cardType, cardType);
        if (typeRefused !== null) return refused(typeRefused);
        // Goals: a goal and its cards are edited by the owner's own chat or the goal's planning run only.
        const goalOf = isGoal(target) ? target.id : target.parentId;
        if (goalOf !== null && !(yield* mayManage(turn, caller, goalOf))) return refused(GOAL_OWNER_ONLY);
        // The list is checked before anything is written, so a bad one changes nothing.
        if (dependsOn !== undefined) {
          const cards = yield* Cards.listByProject(caller.thread.projectId).pipe(withDb);
          const refusal = checkDependsOn({ cardId: target.id, ids: dependsOn, cards });
          if (refusal !== null) return refused(sentence(refusal));
        }
        const edits = title !== undefined || body !== undefined;
        const updated = !edits
          ? ({ done: true } as const)
          : yield* board
              .update({
                cardId: target.id,
                ...(title === undefined ? {} : { title }),
                ...(body === undefined ? {} : { description: body }),
                ...nonOwnerAuthorFor(turn),
                ...keepSandboxedFor(turn, caller, target.id),
              })
              .pipe(
                Effect.map(() => ({ done: true }) as const),
                Effect.catchTags({
                  CardInvalid: (e) =>
                    Effect.succeed({ refused: e.reason === "title" ? TITLE_INVALID : BODY_TOO_LARGE } as const),
                  CardNotFound: () => Effect.succeed({ refused: NO_CARD } as const),
                  CardLocked: () => Effect.succeed({ refused: TOOL_FAILED } as const),
                  AccountNotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
                  AccountInvalid: () => Effect.succeed({ refused: TOOL_FAILED } as const),
                }),
              );
        if ("refused" in updated) return refused(updated.refused);
        if (edits) yield* addActivity(name, target.id, `Edited ${byLine(caller, target)}`);
        if (ticket !== undefined) {
          yield* Cards.setTicket(target.id, ticket).pipe(withDb);
          yield* addActivity(name, target.id, `Linked to ${ticket.key} ${byLine(caller, target)}`);
        }
        // The same list again (order aside) changes nothing: no write, no activity line.
        if (dependsOn !== undefined && !sameIds(dependsOn, target.dependsOn)) {
          const depsRefused = yield* setDeps(name, target.id, dependsOn);
          // Only a race with another change can refuse it here: say what did change.
          if (depsRefused !== null) return refused(edits ? `The card was edited, but ${depsRefused}` : sentence(depsRefused));
          yield* addActivity(
            name,
            target.id,
            `${dependsOn.length === 0 ? "Dependencies cleared" : "Dependencies changed"} ${byLine(caller, target)}`,
          );
        }
        if (priority !== undefined || cardType !== undefined) {
          yield* board
            .setFields({
              cardId: target.id,
              ...(priority === undefined ? {} : { priority }),
              ...(cardType === undefined ? {} : { type: cardType }),
              by: byLine(caller, target),
            })
            .pipe(Effect.catchTag("CardNotFound", () => Effect.void));
        }
        const now = yield* readBack(name, target);
        saw(turn, now);
        return ok({ card: cardView(now, turn.threadId) });
      });

    /**
     * Card fields: `board_set_type`, the turn's own card's type (a review turn never may). Asked of
     * a card's first run when the card has none; the owner can change it any time.
     */
    const setType = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (engine.isReviewThread(turn.threadId)) return refused(PROGRESS_NO_CARD);
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        if (own === null) return refused(PROGRESS_NO_CARD);
        const type = typeArg(input.type);
        if (type === undefined) return refused(TYPE_INVALID);
        if (typeof type === "object") return refused(type.refused);
        const typeRefused = agentTypeRefusal(own.cardType, type);
        if (typeRefused !== null) return refused(typeRefused);
        const caller = yield* callerOf(turn.threadId);
        const card = yield* board
          .setFields({ cardId: own.id, type, by: caller === null ? "by the card's agent" : byLine(caller, own) })
          .pipe(
            Effect.map((c) => c as typeof c | null),
            Effect.catchTag("CardNotFound", () => Effect.succeed(null)),
          );
        if (card === null) return refused(PROGRESS_NO_CARD);
        return ok({ type, ...(type === "bug" ? { note: BUG_RUN_ASK } : {}) });
      });

    /**
     * Card fields: `board_record_bug_test`, the turn's own bug card's regression test (the review's
     * approve is refused without it, `bugApproveRefusal`). A review turn never may.
     */
    const recordBugTest = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (engine.isReviewThread(turn.threadId)) return refused(PROGRESS_NO_CARD);
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        if (own === null) return refused(PROGRESS_NO_CARD);
        if (own.cardType !== "bug") return refused(BUG_TEST_NOT_A_BUG);
        const parsed = parseBugTestInput(input, new Date().toISOString());
        if ("refused" in parsed) return refused(parsed.refused);
        yield* engine.withProject(
          own.projectId,
          Effect.gen(function* () {
            yield* Cards.setBugProof(own.id, JSON.stringify(parsed.proof));
            yield* CardActivity.add(own.id, bugTestLine(parsed.proof));
          }).pipe(withDb),
        );
        yield* engine.changed(own.projectId);
        return ok({ recorded: true, testFile: parsed.proof.testFile, note: BUG_TEST_RECORDED_NOTE });
      });

    /**
     * AFT-609: `board_record_acceptance_tests`, the turn's own feature or bug card's acceptance
     * tests, recorded before the code change (a new record clears the owner's OK). With the owner's
     * gate on, the run ends for the owner's OK (`acceptanceWait` at its end). A review turn never may.
     */
    const recordAcceptance = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (engine.isReviewThread(turn.threadId)) return refused(PROGRESS_NO_CARD);
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        if (own === null) return refused(PROGRESS_NO_CARD);
        const typeRefused = acceptanceTypeRefusal(own.cardType);
        if (typeRefused !== null) return refused(typeRefused);
        const parsed = parseAcceptanceInput(input, new Date().toISOString());
        if ("refused" in parsed) return refused(parsed.refused);
        yield* engine.withProject(
          own.projectId,
          Effect.gen(function* () {
            yield* Cards.setAcceptance(own.id, JSON.stringify(parsed.acceptance));
            yield* CardActivity.add(own.id, acceptanceLine(parsed.acceptance));
          }).pipe(withDb),
        );
        yield* engine.changed(own.projectId);
        const gate = (own.acceptanceGate ?? 0) === 1;
        return ok({ recorded: parsed.acceptance.tests.length, waitsForOwner: gate, note: gate ? ACCEPTANCE_GATE_NOTE : ACCEPTANCE_RECORDED_NOTE });
      });

    /**
     * C1 unattended §7: replaces the turn's own card's progress note. Who may is checked on every
     * call (`progressRefusal`), so a turn that became a review's, or lost its card, is refused.
     */
    const setProgress = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        const refusal = progressRefusal({
          reviewThread: engine.isReviewThread(turn.threadId),
          ownCardId: own?.id ?? null,
          cardId: input.cardId,
          text: input.text,
        });
        if (refusal !== null || own === null) return refused(refusal ?? PROGRESS_NO_CARD);
        const text = (input.text as string).trim();
        const saved = yield* board.setProgress(own.id, text).pipe(
          Effect.as(true),
          Effect.catchTag("CardNotFound", () => Effect.succeed(false)),
        );
        if (!saved) return refused(PROGRESS_NO_CARD);
        return ok({ saved: true, characters: charCount(text) });
      });

    /**
     * 2026-12-12 (review precision): `board_finding_outcome`, the turn's own card records what each
     * review finding it holds came to (fixed, or skipped and why). A finding it holds: on it (its
     * holder), or collected into it (the weekly card holds its cards' finding keys). A review turn
     * never may.
     */
    const findingOutcome = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (engine.isReviewThread(turn.threadId)) return refused(OUTCOME_REVIEW_REFUSED);
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        if (own === null) return refused(PROGRESS_NO_CARD);
        const parsed = parseOutcomeInput(input.findings);
        if ("refused" in parsed) return refused(parsed.refused);
        const held = yield* Outcomes.findingsById(own.projectId, parsed.entries.map((e) => e.id)).pipe(withDb);
        const mine = new Set(held.filter((h) => h.holderCardId === own.id || own.followUpKeys.includes(h.key)).map((h) => h.id));
        const unknown = parsed.entries.filter((e) => !mine.has(e.id)).map((e) => e.id);
        if (unknown.length > 0) return refused(`${OUTCOME_UNKNOWN} ${unknown.join(", ")}`);
        for (const e of parsed.entries) {
          yield* Outcomes.setFindingOutcome({ id: e.id, outcome: e.outcome, reason: e.reason, cardId: own.id }).pipe(withDb);
        }
        return ok({ recorded: parsed.entries.length });
      });

    /**
     * 2026-12-12: `board_report_problem`, the turn's card (its own, or a live review run's) gets a
     * problem with its task or environment on record: on the card's activity, in Metrics, and in
     * a "Harness: …" card when an environment kind repeats (`problemReportWrite`). Never moves or
     * stops the card. At most `PROBLEMS_PER_TURN_MAX` per turn.
     */
    const reportProblem = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const cardId = engine.isReviewThread(turn.threadId)
          ? engine.reviewCardOf(turn.threadId)
          : (Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb))?.id ?? null);
        if (cardId === null) return refused(PROBLEM_REVIEW_NO_CARD);
        if (turn.problems >= PROBLEMS_PER_TURN_MAX) return refused(PROBLEM_TOO_MANY);
        const parsed = parseProblemInput(input);
        if ("refused" in parsed) return refused(parsed.refused);
        const first = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        if (first === null) return refused(PROGRESS_NO_CARD);
        // Undefined: the card went meanwhile; else the "Harness: …" card's title, or null.
        const harnessCard: string | null | undefined = yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = Option.getOrNull(yield* Cards.get(cardId));
            if (card === null) return undefined;
            // The desktop shell passes its build time (`AFTERMATH_BUILT_AT`); a dev server has none.
            const builtAt = process.env.AFTERMATH_BUILT_AT || null;
            return yield* problemReportWrite(card, { id: randomUUID(), ...parsed, nowMs: Date.now(), builtAt });
          }).pipe(withDb),
        );
        if (harnessCard === undefined) return refused(PROGRESS_NO_CARD);
        turn.problems += 1;
        // AFT-565: a task that is unclear, contradictory or impossible stops the card's implement or
        // fix run for the owner, as `board_ask_owner` does (the report is the question).
        const asked =
          parsed.kind === "task" &&
          !engine.isReviewThread(turn.threadId) &&
          engine.askOwner({ threadId: turn.threadId, turnId: turn.turnId, question: parsed.message });
        yield* engine.changed(first.projectId);
        return ok({
          recorded: true,
          kind: parsed.kind,
          harnessCard,
          note: parsed.kind === "task" && asked ? ASK_OWNER_RECORDED : problemRecordedNote(harnessCard),
        });
      });

    /**
     * AFT-565: `board_ask_owner`, the turn's own implement or fix run stops for the owner's
     * decision. The question is kept on the live run; at its end the card stays in In progress with
     * `needs-decision` (the question as its message): no review, no round spent. A review, a test
     * or an untracked turn is refused.
     */
    const askOwner = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        if (engine.isReviewThread(turn.threadId)) return refused(ASK_OWNER_NOT_A_CARD_RUN);
        const question = parseOwnerQuestion(input.question);
        if (question === null) return refused(ASK_OWNER_EMPTY);
        const own = Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb));
        if (own === null) return refused(ASK_OWNER_NOT_A_CARD_RUN);
        if (!engine.askOwner({ threadId: turn.threadId, turnId: turn.turnId, question })) return refused(ASK_OWNER_NOT_A_CARD_RUN);
        return ok({ recorded: true, note: ASK_OWNER_RECORDED });
      });

    /**
     * Comments on cards (2026-12-13): `board_comment`, the turn's card's agent (or its live review
     * run's reviewer) comments on the card, may answer a comment and attach a commit.
     */
    const comment = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const reviewer = engine.isReviewThread(turn.threadId);
        const cardId = reviewer
          ? engine.reviewCardOf(turn.threadId)
          : (Option.getOrNull(yield* Cards.byThread(turn.threadId).pipe(withDb))?.id ?? null);
        if (cardId === null) return refused(PROGRESS_NO_CARD);
        const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        if (card === null) return refused(PROGRESS_NO_CARD);
        const body = typeof input.text === "string" ? input.text : "";
        const replyTo = stringArg(input, "replyTo") ?? null;
        const commit = stringArg(input, "commit") ?? null;
        const commitSubject = yield* commitSubjectOf(cardId, card.projectId, commit).pipe(withDb);
        const written = yield* engine.withProject(
          card.projectId,
          addComment({
            cardId,
            agent: card.agent,
            author: { kind: "agent", agent: card.agent, role: reviewer ? "reviewer" : "agent" },
            body,
            parentId: replyTo,
            commitSha: commit,
            commitSubject,
            nonOwner: turn.caller === "remote-non-owner",
          }).pipe(withDb),
        );
        if ("refused" in written) return refused(written.refused);
        yield* engine.changed(card.projectId);
        return ok({ commented: true, id: written.id });
      });

    /**
     * Goals 3 `board_plan_goal`: the owner's own chat starts a goal's planning run (a read-only turn
     * in the goal's own chat, under this chat). It counts as one agent run: it takes one of the
     * turn's start slots. A card's run, a scheduled run or a grantee is refused.
     */
    const planGoal = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        if (!(yield* isOwnerChat(turn, caller))) return refused(PLAN_OWNER_ONLY);
        const goalId = stringArg(input, "goalId");
        if (goalId === undefined) return refused(NO_CARD);
        const goal = yield* Cards.get(goalId).pipe(withDb);
        if (Option.isNone(goal) || goal.value.projectId !== caller.thread.projectId) return refused(NO_CARD);
        if (!isGoal(goal.value)) return refused(PLAN_NOT_A_GOAL);
        if (!reserveStart(turn, slot)) return refused(ASK_OWNER_TO_START_MORE_COPY);
        const started = yield* planner
          .start(goalId, {
            caller: turn.caller,
            starterAccountId: turn.starterAccountId,
            fromThreadId: turn.threadId,
            by: byLine(caller, goal.value),
          })
          .pipe(
            Effect.map((plan) => ({ plan }) as const),
            Effect.catchTags({
              GoalPlanRefused: (e) => Effect.succeed({ refused: e.message } as const),
              CardNotFound: () => Effect.succeed({ refused: NO_CARD } as const),
            }),
          );
        if ("refused" in started) return refused(started.refused);
        keepStart(slot);
        saw(turn, goal.value);
        return ok({
          goalId,
          planning: true,
          replan: started.plan.replan,
          threadId: started.plan.threadId,
          note: "The goal's planning run started in the goal's own chat. Its plan waits in the goal drawer for the owner's approval (or is applied at once when the project approves goal plans automatically).",
        });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

    /** Goals 3 `board_propose_plan`: the planning run's plan (the goal's chat only, while it plans). */
    const proposePlan = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        let cards: unknown = input.cards;
        if (typeof cards === "string") {
          try {
            cards = JSON.parse(cards) as unknown;
          } catch {
            return refused(PLAN_CARDS_JSON);
          }
        }
        cards = yield* resolvePlanCardKeys(cards).pipe(withDb);
        const result = yield* planner.propose(turn.threadId, { cards, reasons: input.reasons }, caller.label);
        if ("refused" in result) return refused(result.refused);
        const plan = result.plan;
        return ok({
          state: plan.state,
          cards: plan.cards.length,
          single: plan.single,
          note:
            plan.state === "applied"
              ? "The plan was applied: its cards are in To do and the dispatcher takes over. Your turn is done: end it now."
              : "The plan waits for the owner's approval in the goal drawer. Your turn is done: end it now.",
        });
      });

    /** 2026-12-11: `board_run_e2e`, the engine's pre-review run for the turn's own card run. */
    const runE2e = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        const label = caller === null ? "the card's agent" : caller.label;
        const out = yield* engine.runPrecheck({ threadId: turn.threadId, turnId: turn.turnId, agentLabel: label, runLabel: input["run"] });
        return "refused" in out ? refused(out.refused) : { text: JSON.stringify(out.result), isError: out.result.result === "error" };
      });

    /** AFT-600: `board_install_dependencies`, the card's own install for the turn's own card run. */
    const installDeps = (turn: TurnState) =>
      Effect.gen(function* () {
        const out = yield* engine.installDependencies({ threadId: turn.threadId, turnId: turn.turnId });
        if ("refused" in out) return refused(out.refused);
        const answer = depsToolAnswer(out.sync);
        return { text: JSON.stringify(answer), isError: answer.result === "failed" };
      });

    /**
     * A handler that never fails: a defect before any change is a tool error, logged by tool name
     * only. The setting is checked on every call (review M3): turning it off reaches turns that
     * started before. `always`: the tool does not hang on the setting (`board_set_progress`).
     */
    const guarded =
      (
        name: BoardToolName,
        run: (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult, unknown>,
        always = false,
        /** P7a: the turn's board, whose "Let agents manage cards" applies. */
        projectId?: string,
      ) =>
      (input: Readonly<Record<string, unknown>>): Effect.Effect<TurnToolResult> =>
        Effect.suspend(() =>
          always || engine.agentSettings(projectId).agentsManageCards
            ? Effect.flatMap(resolveCardKeys(input).pipe(withDb), run)
            : Effect.succeed(refused(TOOLS_OFF)),
        ).pipe(
          Effect.tap((r) => log(`board tool ${name} ${r.isError ? "refused" : "ok"}`)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : log(`board tool ${name} failed`).pipe(Effect.as(refused(TOOL_FAILED))),
          ),
        ) as Effect.Effect<TurnToolResult>;

    const COLUMN_PARAM = {
      name: "column",
      description: `A board column: ${BOARD_COLUMNS.join(", ")}.`,
      values: BOARD_COLUMNS,
    } as const;
    const CARD_ID_PARAM = {
      name: "cardId",
      description: "The card's id or key (AFT-12; from board_list_cards). Omit it for this turn's own card.",
      required: false,
    } as const;
    const DEPENDS_ON_PARAM = {
      name: "dependsOn",
      description: `Ids or keys (AFT-12) of cards of this board (from board_list_cards) this card waits on, separated by commas; at most ${DEPENDS_ON_MAX}, no loops. A goal may be named too: it is met once all its cards are done (a goal itself waits only on other goals, and its cards wait on them too). With auto-pull on, a Todo card starts only once those are done (or merged while still in Merge).`,
      required: false,
    } as const;

    const serverFor = (
      projectId: string,
      threadId: string,
      turnId: string,
      caller: TurnCaller,
      starterAccountId: string | undefined,
      origin: TurnOrigin,
      cardTurn: boolean,
      sandboxed: boolean,
      has: { readonly manage: boolean; readonly progress: boolean; readonly planning?: boolean; readonly problemOnly?: boolean },
    ): TurnToolServer => {
      const turn: TurnState = { threadId, turnId, caller, starterAccountId, origin, cardTurn, sandboxed, seen: new Map(), starts: 0, problems: 0 };
      const guardedHere = (name: BoardToolName, run: (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult, unknown>, always = false) =>
        guarded(name, run, always, projectId);
      const problemTool: TurnTool = {
        name: PROBLEM_TOOL_NAME,
        description: `Tells Aftermath that this card's environment or task is broken, so the owner sees it: on the card, in Metrics, and, when other runs report the same kind, on one "Harness: …" card in To do. Use it when something outside your code keeps you from doing or checking the work (the browser or app cannot launch, an MCP server did not connect, node_modules or a tool is missing, the sandbox blocks what the task needs), or when the task itself is unclear, contradictory or impossible as written. A failure your own change caused is not a problem to report: fix it. An environment kind never stops or moves the card: carry on with what you can. The task kind on an implement or fix run counts as a question for the owner (as ${ASK_OWNER_TOOL_NAME}): when the turn ends the card waits in In progress for their decision, with no review. At most ${PROBLEMS_PER_TURN_MAX} per turn.`,
        params: [
          {
            name: "kind",
            description: `What it is about: ${PROBLEM_KINDS.map((k) => `${k} (${PROBLEM_KIND_COPY[k]})`).join("; ")}.`,
            values: PROBLEM_KINDS,
            required: true,
          },
          {
            name: "message",
            description: `What failed and how: the command or step, the error it gave, and what you could not do because of it (at most ${PROBLEM_MESSAGE_MAX} characters).`,
            required: true,
          },
        ],
        call: guardedHere(PROBLEM_TOOL_NAME, (input) => reportProblem(turn, input), true),
      };
      const askOwnerTool: TurnTool = {
        name: ASK_OWNER_TOOL_NAME,
        description: `Stops this card for the owner's decision. Use it when the card's own rule says to stop and wait for the owner, or when a choice only the owner can make blocks the work (not for what you can decide from the card, the spec and the repo). When this turn ends, the card stays in In progress with your question in the owner's "Needs you" (on the board, as a notification and on their phone): no review starts and no automatic round is spent. Their answer, written in this card's chat, starts your next run. Put what you found and the options you see in the question, update the progress note, then end your turn. At most ${OWNER_QUESTION_MAX} characters.`,
        params: [{ name: "question", description: "What the owner must decide, with the options you see and what each means.", required: true }],
        call: guardedHere(ASK_OWNER_TOOL_NAME, (input) => askOwner(turn, input), true),
      };
      const commentTool: TurnTool = {
        name: COMMENT_TOOL_NAME,
        description: `Comments on this card, where the owner and other agents read it: what you found, a question, or what a commit did. People and agents mention each other with @name (@agent: the card's agent, @reviewer: its reviewer); a mentioned agent gets the comment on its next run, except that the card's own agent's comments never reach its independent review. At most ${CARD_COMMENT_MAX} characters.`,
        params: [
          { name: "text", description: "The comment (markdown).", required: true },
          { name: "replyTo", description: "The id of the comment this answers (the comment ids are in your prompt).", required: false },
          { name: "commit", description: "A commit id (sha) this comment is about, to attach it.", required: false },
        ],
        call: guardedHere(COMMENT_TOOL_NAME, (input) => comment(turn, input), true),
      };
      const progressTools: TurnTool[] = [
        {
          name: PROGRESS_TOOL_NAME,
          description: `Replaces this card's progress note: what earlier runs decided, what is done and what comes next. Every later run of this card (after a retry, a restart, a review or a failed test) starts with it. Update it before you end your turn. At most ${CARD_PROGRESS_MAX} characters; an empty text clears it.`,
          params: [{ name: "text", description: "The whole note (it replaces the previous one).", required: true }],
          call: guardedHere(PROGRESS_TOOL_NAME, (input) => setProgress(turn, input), true),
        },
        {
          name: FINDING_OUTCOME_TOOL_NAME,
          description:
            'Records what review findings held by this card came to, by their ids (a follow-up card lists each finding with "id f…"): fixed, or skipped with the reason (not worth doing, wrong, or no longer applies). Call it once you have worked them, before you end your turn. Metrics counts which findings led to a change.',
          params: [
            {
              name: "findings",
              description: 'A JSON array: [{"id":"f1a2b3c4d","outcome":"fixed"},{"id":"f5e6f7a8b","outcome":"skipped","reason":"why"}].',
              required: true,
            },
          ],
          call: guardedHere(FINDING_OUTCOME_TOOL_NAME, (input) => findingOutcome(turn, input), true),
        },
        {
          name: PRECHECK_TOOL_NAME,
          description: `Asks Aftermath to run the e2e tests this card's current changes affect (the same selection the Test stage makes, uncommitted changes included) in this card's worktree, outside the sandbox, where the app and its browser can start. Use it when you changed UI or app behaviour you could not run here and want to see it pass before review, or when the sandbox blocked a check your change needs that the project's E2E command runs beside the tests (in Aftermath's own repo: the iPhone app's simulator build and AftermathKit's swift test for apps/ios changes, the cloud host's Docker smoke for infra/cloud-host, the server CLI or the headless server); skip it for changes no e2e test or check covers. It waits for a free test slot (shared with every card's Test stage; the whole suite runs only when the change touches the e2e harness or the app's boot path) and returns when the run ends, often 5 to 25 minutes: passed or failed, the failing tests with their messages, where the report is (under .aftermath/e2e-precheck in this worktree), and the screenshots the tests saved, passing ones included (at most ${PRECHECK_SCREENSHOTS_KEPT_MAX}, each named with its test and its file there, to Read). It always returns before this turn's time limit: a run not over ${PRECHECK_TURN_MARGIN_MIN} min before that limit (still waiting for a slot or still running) is stopped and answers timed-out (saying whether it was still waiting for a slot or running); a suite still running ${PRECHECK_SUITE_STOP_MIN} min before that limit stops itself and answers incomplete with the tests it ran; and it is refused when too little time is left. It waits at most ${PRECHECK_SLOT_WAIT_MIN} min for a test slot: when none came free by then it answers no-slot at once, naming what holds the slots (main's whole-suite run, another card's Test run, a paused board), and that does not count either. At most ${PRECHECK_RUNS_PER_ROUND} runs per round (a bug card: ${PRECHECK_BUG_RUNS_PER_ROUND}, for its regression test failing without the fix and passing with it), one at a time; a run that timed out, found no slot or was stopped does not count, nor do up to ${PRECHECK_ERRORED_RUNS_PER_ROUND} that errored (after that it is refused for the round). It never moves the card, and the Test stage still runs after review. Needs "Run the test suite outside the sandbox" on for the project. Say what the run is with "run" (shown on the card and in the answer, so a run with the fix undone is never read as the card's result): without-fix (a bug's control run, your fix undone: its regression test should fail), with-fix (the card's change as it is) or rerun; on a bug card always say it.`,
          params: [
            {
              name: "run",
              description: `What this run is: ${PRECHECK_RUN_LABELS.join(", ")}. Unsaid: the round's first run is the card's run, a later one a rerun (a bug card's shows as not labelled).`,
              values: PRECHECK_RUN_LABELS,
              required: false,
            },
          ],
          call: guardedHere(PRECHECK_TOOL_NAME, (input) => runE2e(turn, input), true),
        },
        {
          name: DEPS_TOOL_NAME,
          description:
            "Installs the dependencies this card's package.json files now name, in its own worktree, outside the sandbox, so its tests can use them. This worktree's node_modules mirrors the project checkout's, so `pnpm add` and `pnpm install` fail here (ERR_PNPM_ENOENT, \"Operation not permitted\"): to add, remove or change a dependency, edit the package.json (dependencies, devDependencies, …) with the version range you want, then call this. The harness runs pnpm install (no lifecycle scripts, no pnpmfile) and updates pnpm-lock.yaml to match: commit both with your change. Refused when the card changes the pnpm config (.npmrc, pnpm-workspace.yaml, .pnpmfile.cjs), or when a dependency spec is a local path (file:, link:, portal:, a tarball, a patch) that leads outside this worktree, or a git+file: repository. A card that changes no dependency keeps the mirror. After the card merges, the project's checkout is installed again so the next cards get the new dependency.",
          params: [],
          call: guardedHere(DEPS_TOOL_NAME, () => installDeps(turn), true),
        },
        problemTool,
        askOwnerTool,
        commentTool,
        {
          name: TYPE_TOOL_NAME,
          description: `Sets this card's type: ${CARD_TYPES.map((t) => `${t} (${CARD_TYPE_COPY[t]})`).join("; ")}. Set it at the card's first run when it has none, from what the card asks; a type already set stays (only the owner changes it). A bug is done only with a regression test (${BUG_TEST_TOOL_NAME}); a chore may take the light review path.`,
          params: [{ name: "type", description: `One of: ${CARD_TYPES.join(", ")}.`, values: CARD_TYPES, required: true }],
          call: guardedHere(TYPE_TOOL_NAME, (input) => setType(turn, input), true),
        },
        {
          name: BUG_TEST_TOOL_NAME,
          description: `Records this bug card's regression test: a test in this card's change that fails without the fix and passes with it. Run it with your fix undone, then with it, and give both outputs (the relevant lines; each at most ${BUG_PROOF_FIELD_MAX} characters). The review cannot approve a bug without it, and checks it. Calling it again replaces the record.`,
          params: [
            { name: "testFile", description: "The test file, relative to the worktree root; it must be part of this card's change.", required: true },
            { name: "testName", description: "The test's name (as the runner reports it).", required: true },
            { name: "command", description: "The command that runs it.", required: true },
            { name: "failedBefore", description: "What it printed without the fix (failing).", required: true },
            { name: "passedAfter", description: "What it printed with the fix (passing).", required: true },
          ],
          call: guardedHere(BUG_TEST_TOOL_NAME, (input) => recordBugTest(turn, input), true),
        },
        {
          name: ACCEPTANCE_TOOL_NAME,
          description: `Records this feature or bug card's acceptance tests before you change product code: short tests in this card's change that check the result the way a user would (e2e, property or differential where they fit; a bug's reproduction), so the owner sees on the card what done means. The review checks the change against them. When the owner asked to approve them first, the card then waits for the owner's OK before the code change. Calling it again replaces the record (and needs a new OK).`,
          params: [
            {
              name: "tests",
              description: `A JSON array of 1 to ${ACCEPTANCE_TESTS_MAX} tests: [{"file":"e2e/login.spec.ts","name":"the test's name","kind":"e2e","checks":"what it checks, in a user's words"}]; kind: ${ACCEPTANCE_KINDS.join(", ")}.`,
              required: true,
            },
          ],
          call: guardedHere(ACCEPTANCE_TOOL_NAME, (input) => recordAcceptance(turn, input), true),
        },
      ];
      const manageTools: TurnTool[] = [
        {
          name: "board_list_cards",
          description:
            "Lists the cards of this project's board (read-only): id, key (AFT-12: every tool takes it in place of the id), title, column, kind (goal, …) and parentId (the card's goal) when set, a goal's progress (done/total; its column follows its cards), and whether it is this turn's own card or one it created.",
          params: [{ ...COLUMN_PARAM, description: `Only this column (${BOARD_COLUMNS.join(", ")}).`, required: false }],
          call: guardedHere("board_list_cards", (input) => listCards(turn, input)),
        },
        {
          name: "board_card_status",
          description:
            "One card's status (read-only; omit cardId for this turn's own card): its column, attention and whether it needs the owner (why, and the action that unblocks it), automatic rounds used of the limit, the last review's verdict and findings (severity, file:line, text, new or still not fixed), the last test report's summary, merge state, progress note and recent activity.",
          params: [CARD_ID_PARAM],
          call: guardedHere("board_card_status", (input) => cardStatus(turn, input)),
        },
        {
          name: "board_slots",
          description:
            "The e2e test slots now, across every project (read-only): how many may run at once, who holds each slot (a card's Test run, a board_run_e2e run, main's whole-suite run or a bisection probe, with its run and card ids and how long it has held it), the suites outside the Test stage waiting for one in line order, the Test runs queued, the whole-suite slot's holder and line, and whether the board holds every new start (an app update installing). Use it when a test run or board_run_e2e waits and you need to know why.",
          params: [],
          call: guardedHere("board_slots", () => Effect.succeed(ok(engine.slotState()))),
        },
        {
          name: "board_ci_timing",
          description:
            "Per-step CI/check timing for a card (read-only; omit cardId for this turn's own card): compares each check step's wall-clock and CPU time against the median of the last 10 passing runs and diagnoses normal, code-regression, or host-throttled.",
          params: [CARD_ID_PARAM],
          call: guardedHere("board_ci_timing", (input) =>
            Effect.gen(function* () {
              const caller = yield* callerOf(turn.threadId);
              if (caller === null) return refused(TOOL_FAILED);
              const target = yield* targetOf(caller, input);
              if (typeof target === "string") return refused(target);
              const report = yield* engine.cardTimingReport(target.id);
              return ok({ cardId: target.id, report });
            }),
          ),
        },
        {
          name: "board_repro_check",
          description:
            "Exact local reproduction commands for a card's workflow checks (read-only; omit cardId for this turn's own card), runnable directly inside the card's worktree without round-tripping through the queue.",
          params: [CARD_ID_PARAM],
          call: guardedHere("board_repro_check", (input) =>
            Effect.gen(function* () {
              const caller = yield* callerOf(turn.threadId);
              if (caller === null) return refused(TOOL_FAILED);
              const target = yield* targetOf(caller, input);
              if (typeof target === "string") return refused(target);
              const commands = yield* engine.cardReproCommands(target.id);
              return ok({ cardId: target.id, commands });
            }),
          ),
        },
        {
          name: "board_goal_status",
          description:
            "One goal's status (read-only): its column (derived from its cards: backlog while all are in backlog, in_progress once any is in todo…merge, done when all are done or archived), its progress (done/total), its cards per column, each card with its column and state, and the cards that need the owner (why, and the action that unblocks it).",
          params: [{ name: "goalId", description: "The goal's id or key (AFT-12; from board_list_cards: kind goal).", required: true }],
          call: guardedHere("board_goal_status", (input) => goalStatus(turn, input)),
        },
        {
          name: "board_metrics",
          description:
            "Only the owner's own chat: this board's pipeline numbers (read-only). `summary` answers \"how are we doing?\" on its own: read it to the owner first, then the details if asked. Aggregates: first-pass yield (merged with no fix round, %), mean rounds, median/p90 waits (Review approved to test start, test end to merge, time in each column, test run time), review approved to merged, cost ($ total and per finished card), stuck cards, test time (whole suite vs affected), rate-limit pauses and the time lost, the card ids behind each number (behind) and the top stall reasons (how often, how often the owner had to act, median time to clear). Then the newest cards: rounds, runs of each kind (implement, review, test, fix, merge check), time per column, waits, test runs (minutes, whole suite or affected tests), tokens and $, each stall (reason, start, clear, owner acted), merged and reverted. Times are milliseconds.",
          params: [
            {
              name: "since",
              description: "Only cards finished since then (plus every card still on the way): a number of days (30d) or a date (2026-12-01). Default: all.",
              required: false,
            },
          ],
          call: guardedHere("board_metrics", (input) => metrics(turn, input)),
        },
        {
          name: "board_create_card",
          description:
            `Creates a card in any column; it shows \"Created by\" this agent. To bring a Jira or Linear ticket onto the board, read it with the owner's connector, then give source, sourceKey and sourceUrl: one card per ticket (a card already made for it is updated while it is in backlog or todo; otherwise the result says it is already on the board), in backlog (default) or todo only, the body kept as plain text; title, body, priority and type as the ticket says. It uses this agent's account and model; its own runs are sandboxed by default. Created in in_progress or test, it starts that run after the owner's undo window; one turn starts at most ${AGENT_STARTS_PER_TURN_MAX} runs.`,
          params: [
            { name: "title", description: "The card's title.", required: true },
            { name: "body", description: "The card's description (its task).", required: false },
            { ...COLUMN_PARAM, description: `${COLUMN_PARAM.description} Required, except for a goal (kept in backlog).`, required: false },
            { ...DEPENDS_ON_PARAM, description: `${DEPENDS_ON_PARAM.description} Default: none.` },
            {
              name: "kind",
              description:
                "goal: make a goal (a card with no code that groups up to a few cards; its column follows theirs and it never runs). Only the owner's own chat makes goals. Default: an ordinary card.",
              values: ["goal"],
              required: false,
            },
            {
              name: "priority",
              description: `How urgent it is: ${CARD_PRIORITIES.filter((p) => p !== "urgent").join(", ")} (urgent is the owner's only). The dispatcher starts To do cards by priority, then order. Default: medium (a goal's card: its goal's).`,
              values: CARD_PRIORITIES.filter((p) => p !== "urgent"),
              required: false,
            },
            {
              name: "type",
              description: `What kind of work it is: ${CARD_TYPES.map((t) => `${t} (${CARD_TYPE_COPY[t]})`).join("; ")}. Default: left for the card's agent to set at its first run.`,
              values: CARD_TYPES,
              required: false,
            },
            {
              name: "source",
              description:
                "Ticket import: jira or linear, for a ticket you read with the owner's own Atlassian or Linear connector (Aftermath never calls those tools itself). Give it with sourceKey.",
              values: ["jira", "linear"],
              required: false,
            },
            { name: "sourceKey", description: "Ticket import: the ticket's key (ATT-123, ENG-42).", required: false },
            { name: "sourceUrl", description: "Ticket import: the ticket's link (https).", required: false },
            {
              name: "parentId",
              description:
                "The goal this card belongs to (two levels only: a goal has no parent, a goal's card is no goal). Only the owner's own chat or the goal's planning run adds cards to a goal; a card's own run never does. Such a card may depend only on cards of the same goal, on cards with no goal, or on another goal as a whole (met once all its cards are done).",
              required: false,
            },
            {
              name: "project",
              description:
                "Only the owner's own chat, when the owner asks for a card on another of their projects: that project's name (or card key). The card is made in that board's backlog, with only title, body, priority and type (no kind, parentId, dependsOn, ticket source or other column). Default: this board.",
              required: false,
            },
          ],
          call: guardedHere("board_create_card", (input) => createCard(turn, input)),
        },
        {
          name: "board_move_card",
          description:
            `Moves any card of this project's board to any column, done included (omit cardId for this turn's own card). A card whose run belongs to another turn, or that the owner started, cannot be moved while that run is live, except from the owner's own chat when the owner asks for it: then the run is stopped first. A test-writing turn never moves its own card out of test. An archived card (Backlog, cancelled) never leaves Backlog by a move, the owner's chat included: the owner restores it first. List the board first: the move is refused if the card is no longer where this turn last saw it. A move into in_progress or test starts that run, and a move into review starts its review when the automatic pipeline is on and the card has run before, after the owner's undo window (the owner can Undo it); one turn starts at most ${AGENT_STARTS_PER_TURN_MAX} runs. Moving this turn's own card ends this turn's run: finish your reply after it.`,
          params: [
            CARD_ID_PARAM,
            { ...COLUMN_PARAM, required: true },
            {
              ...COLUMN_PARAM,
              name: "fromColumn",
              description:
                "The column you saw the card in. Default: where this turn last saw it (board_list_cards or a previous result). If it has moved since, nothing is changed and you are told where it is now.",
              required: false,
            },
          ],
          call: guardedHere("board_move_card", (input) => moveCard(turn, input)),
        },
        {
          name: "board_update_card",
          description:
            "Changes the title, the body, the dependencies, the priority, the type or the linked Jira/Linear ticket (source, sourceKey, sourceUrl) of any card of this project's board (omit cardId for this turn's own card).",
          params: [
            CARD_ID_PARAM,
            { name: "title", description: "The new title.", required: false },
            { name: "body", description: "The new description.", required: false },
            {
              name: "priority",
              description: `How urgent it is: ${CARD_PRIORITIES.filter((p) => p !== "urgent").join(", ")} (urgent is the owner's only). The dispatcher starts To do cards by priority, then order. An Urgent card's priority stays as the owner set it.`,
              values: CARD_PRIORITIES.filter((p) => p !== "urgent"),
              required: false,
            },
            {
              name: "type",
              description: `What kind of work it is: ${CARD_TYPES.map((t) => `${t} (${CARD_TYPE_COPY[t]})`).join("; ")}. Only an empty type may be set: one already set stays (the owner changes it). Omit it to leave the type alone.`,
              values: CARD_TYPES,
              required: false,
            },

            {
              name: "source",
              description:
                "Ticket import: jira or linear, for a ticket you read with the owner's own Atlassian or Linear connector (Aftermath never calls those tools itself). Links this card to that ticket (one card per ticket). Give it with sourceKey.",
              values: ["jira", "linear"],
              required: false,
            },
            { name: "sourceKey", description: "Ticket import: the ticket's key (ATT-123, ENG-42).", required: false },
            { name: "sourceUrl", description: "Ticket import: the ticket's link (https).", required: false },
            {
              ...DEPENDS_ON_PARAM,
              description: `${DEPENDS_ON_PARAM.description} Replaces the card's list; an empty string clears it. Omit it to leave the list alone.`,
            },
          ],
          call: guardedHere("board_update_card", (input) => updateCard(turn, input)),
        },
        {
          name: "board_plan_goal",
          description:
            "Only the owner's own chat, when the owner asks for it: starts a goal's planning run (\"Plan this goal\"; on a goal with cards, a re-plan). A read-only agent turn in the goal's own chat reads the goal's brief, the repo and the docs it names and proposes the goal's cards (1 to 7, with dependencies); the owner approves the plan in the goal drawer, unless the project approves goal plans automatically. It counts as one started run. Refused in a card's chat, a scheduled or unattended run, and a chat that is not the owner's.",
          params: [{ name: "goalId", description: "The goal's id or key (AFT-12; from board_list_cards: kind goal).", required: true }],
          call: guardedHere("board_plan_goal", (input) => planGoal(turn, input)),
        },
        {
          name: "board_stop_card",
          description:
            "Only when the owner asks for it in this chat (never from a card's own run): stops a card's running or waiting run, as the owner's Stop does; it is not resumed after a restart. With column, the card then moves there. With cancel, the card is archived in backlog (marked cancelled): it is not started or merged until the owner restores it. Refused in a card's chat, a scheduled or unattended run, and a chat that is not the owner's.",
          params: [
            CARD_ID_PARAM,
            { ...COLUMN_PARAM, description: `Where the card goes once stopped (${BOARD_COLUMNS.join(", ")}). Omit it to leave the card where it is.`, required: false },
            {
              name: "cancel",
              description: "true: cancel the card (archived in backlog, marked cancelled, never started or merged until the owner restores it).",
              values: ["true", "false"],
              required: false,
            },
            {
              ...COLUMN_PARAM,
              name: "fromColumn",
              description: "The column you saw the card in. Default: where this turn last saw it, else where it is now.",
              required: false,
            },
          ],
          call: guardedHere("board_stop_card", (input) => stopCard(turn, input)),
        },
        {
          name: "board_resume_card",
          description:
            "Only when the owner asks for it in this chat: \"Resume now\" on a card whose queued run waits for a retry's backoff or a rate limit's reset. It starts as soon as a slot is free; if the account is still limited it is paused again with a fresh reset time (no round spent). Refused in a card's chat, a scheduled or unattended run, and a chat that is not the owner's.",
          params: [CARD_ID_PARAM],
          call: guardedHere("board_resume_card", (input) => resumeCard(turn, input)),
        },
      ];
      // 2026-12-12: a review run reports problems too (its browser, its tools), and nothing else here.
      if (has.problemOnly) return { name: AGENT_BOARD_SERVER_NAME, tools: [problemTool, commentTool] };
      // Goals 3: a goal's own chat plans: it reads the board and hands in its plan, nothing else
      // (no card is made, moved or edited from there: only the plan's approval makes them).
      if (has.planning) {
        // The read tools as the planning run gets them: whatever "Let agents manage cards" says.
        const reads: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult, unknown>>> = {
          board_list_cards: (input) => listCards(turn, input),
          board_card_status: (input) => cardStatus(turn, input),
          board_goal_status: (input) => goalStatus(turn, input),
        };
        const readOnly = manageTools
          .filter((t) => PLANNING_READ_TOOLS.includes(t.name))
          .map((t) => ({ ...t, call: guardedHere(t.name as BoardToolName, (input) => reads[t.name]!(input), true) }));
        const propose: TurnTool = {
          name: "board_propose_plan",
          description: `Hands in this goal's plan (once; the planning run only). The plan is 1 to ${GOAL_PLAN_CARDS_MAX} cards; with one card the goal is kept whole (say why in reasons). Work too small to merge on its own belongs inside a card, never as a card of its own.`,
          params: [
            {
              name: "cards",
              description:
                "A JSON array of cards, in order. Each card: key (a short handle such as 1, 2, 3), title, description (the card's brief as the owner writes them: the goal, why, and done when, with the tests that prove it), size (S, M or L), dependsOn (an array of the keys of this plan's cards, or the ids or keys (AFT-12) of the goal's existing cards, it waits on), and on a re-plan only cardId (the id or key of an existing card that has not started, to adjust it).",
              required: true,
            },
            { name: "reasons", description: "Why the goal is split so, or why it stays one card.", required: true },
          ],
          call: guardedHere("board_propose_plan", (input) => proposePlan(turn, input), true),
        };
        return { name: AGENT_BOARD_SERVER_NAME, tools: [...readOnly, propose] };
      }
      // Metrics 1: the board's numbers are for the owner's own chats; a card's turn never sees them.
      const manage = cardTurn ? manageTools.filter((t) => t.name !== "board_metrics") : manageTools;
      const tools = [...(has.manage ? manage : []), ...(has.progress ? progressTools : [])];
      return { name: AGENT_BOARD_SERVER_NAME, tools };
    };

    // Asked when each turn starts. Only turns in a project with a board get any (final review B-M1).
    // A review run's turn never gets them (pipeline): the reviewer only reads, so it can neither
    // make cards nor start runs, nor write the card's progress note. It gets `board_report_problem`
    // alone while its run is live (2026-12-12); an ended review thread gets nothing.
    // The card tools need the setting; C1 §7: a card's turn gets `board_set_progress` regardless.
    // Neither, and the turn gets no server at all.
    chat.addTurnTools(({ threadId, turnId, projectId, caller, starterAccountId, cardTurn, unattended, origin, sandboxed }) => {
      if (!board.hasBoard(projectId)) return [];
      // A board's setup chat gets only its own tool (`board_propose_setup`), never the card tools.
      if (setupAgent.projectOfThread(threadId) !== undefined) return [];
      if (engine.isReviewThread(threadId)) {
        return engine.reviewCardOf(threadId) === null
          ? []
          : [serverFor(projectId, threadId, turnId, caller, starterAccountId, origin, true, sandboxed, { manage: false, progress: false, problemOnly: true })];
      }
      // Goals 3: a goal's chat (its planning run) gets the planning tools, whatever the setting.
      if (planner.goalOfThread(threadId) !== undefined) {
        return [serverFor(projectId, threadId, turnId, caller, starterAccountId, origin, true, sandboxed, { manage: false, progress: false, planning: true })];
      }
      const has = { manage: engine.agentSettings(projectId).agentsManageCards, progress: cardTurn };
      // Scheduled tasks §2: an unattended scheduled chat's moves are never the owner's either.
      const notOwner = cardTurn || unattended;
      return has.manage || has.progress ? [serverFor(projectId, threadId, turnId, caller, starterAccountId, origin, notOwner, sandboxed, has)] : [];
    });
  }),
);
