import {
  AGENT_BOARD_SERVER_NAME,
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  type BoardToolName,
  type TurnTool,
  type TurnToolResult,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Cause, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Threads from "../db/threads.js";
import { BoardService } from "./board-service.js";
import { KanbanEngine } from "./engine.js";

/*
 * Agent card tools (spec "Agent card tools", owner 2026-11-30: "Ajana kendi yönetimini verelim").
 * The in-process server `aftermath-board` every turn in a project gets while "Let agents manage
 * cards" is on: `board_list_cards`, `board_create_card`, `board_move_card`, `board_update_card`.
 *
 * The caller is the turn the server was built for (its thread and turn id, closed over here);
 * no tool argument can name another caller. Scope: the caller's own card (the card whose thread
 * this is) and the cards that thread's agent created; any other card is refused with a tool
 * error that says why. Moves go through the engine's own move (the owner's path: undo window,
 * toast with Undo, max running, one test per project), plus the agent checks there: the
 * compare-and-set on the column the tool saw, never cutting another turn's run, and the depth
 * limit ("Ask the owner to continue"). Every action the agent took is written to the card's
 * activity, naming the agent. Logs carry the tool name and an outcome tag only.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const NOT_IN_SCOPE =
  "That card is not this card and was not created by it: an agent manages only its own card and the cards it created. Ask the owner to change it.";
const NO_OWN_CARD = "This turn has no card of its own: name the card with cardId.";
const NO_CARD = "No card with that id on this project's board.";
const COLUMN_NOT_ALLOWED = "That move is not allowed from the card's column.";
const CARD_RUNNING = "The card's agent is running; it can be moved once its turn ends (or by the owner).";
const TOOL_FAILED = "The board tool failed; nothing was changed.";
const NOTHING_TO_EDIT = "Give a title or a body to change.";
const TITLE_INVALID = "The title must be 1 to 200 characters.";
const BODY_TOO_LARGE = "The body is too large.";
const TOO_MANY_CARDS = "The board is full.";
/** Where a card made by `board_create_card` lands first when it is asked for a run column. */
const STAGING_COLUMN: BoardColumn = "todo";
const COLUMN_VALUES: ReadonlyArray<string> = BOARD_COLUMNS;

const ok = (value: unknown): TurnToolResult => ({ text: JSON.stringify(value), isError: false });
const refused = (text: string): TurnToolResult => ({ text, isError: true });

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

const cardView = (card: CardRow, callerThreadId: string) => ({
  id: card.id,
  title: card.title,
  column: card.column,
  thisCard: card.threadId === callerThreadId,
  createdByYou: card.createdByThreadId === callerThreadId,
});

export const agentToolsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const engine = yield* KanbanEngine;
    const board = yield* BoardService;
    const chat = yield* ChatService;
    const registry = yield* AgentRegistry;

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
    const byLine = (caller: Caller, target: CardRow): string => {
      if (caller.own !== null && caller.own.id === target.id) return `by ${caller.label}`;
      if (caller.own !== null) return `by ${caller.label} (card “${caller.own.title}”)`;
      return `by ${caller.label} (chat “${caller.thread.title}”)`;
    };

    const inScope = (caller: Caller, card: CardRow): boolean =>
      card.projectId === caller.thread.projectId &&
      (card.threadId === caller.thread.id || card.createdByThreadId === caller.thread.id);

    /** The target card: `cardId`, else the caller's own; a tool error text when out of reach. */
    const targetOf = (caller: Caller, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const id = stringArg(input, "cardId") ?? caller.own?.id;
        if (id === undefined) return NO_OWN_CARD;
        const card = yield* Cards.get(id).pipe(withDb);
        if (Option.isNone(card) || card.value.projectId !== caller.thread.projectId) return NO_CARD;
        if (!inScope(caller, card.value)) return NOT_IN_SCOPE;
        return card.value;
      });

    /**
     * The engine's move for an agent, its refusals as tool error texts. `expectFrom`: the column
     * the agent believes the card is in (its `fromColumn`, else the column read now); the engine
     * refuses the move when the card is no longer there (the compare-and-set).
     */
    const agentMove = (caller: Caller, turnId: string, card: CardRow, toColumn: BoardColumn, expectFrom: BoardColumn = card.column) =>
      engine
        .move({
          cardId: card.id,
          toColumn,
          toIndex: 0,
          confirmInterrupt: false,
          agent: { callerTurnId: turnId, expectFrom, label: caller.label },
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

    const listCards = (threadId: string, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null) return refused(UNKNOWN_COLUMN);
        const cards = yield* Cards.listByProject(caller.thread.projectId).pipe(withDb);
        return ok({
          cards: cards.filter((c) => column === undefined || c.column === column).map((c) => cardView(c, threadId)),
        });
      });

    const createCard = (threadId: string, turnId: string, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null || column === undefined) return refused(UNKNOWN_COLUMN);
        const title = stringArg(input, "title");
        if (title === undefined) return refused(TITLE_INVALID);
        const run = yield* CardRuns.byTurn(turnId).pipe(withDb);
        const runsOn = column === "in_progress" || column === "test";
        const made = yield* board
          .create({
            projectId: caller.thread.projectId,
            column: runsOn ? STAGING_COLUMN : column,
            title,
            description: stringArg(input, "body") ?? "",
            // The caller's own agent, model, account and mode.
            agent: caller.thread.agent,
            model: caller.thread.model,
            permissionMode: caller.thread.permissionMode,
            accountId: caller.thread.accountId,
            createdBy: { runId: Option.isSome(run) ? run.value.id : null, threadId, agent: caller.thread.agent },
          })
          .pipe(
            Effect.map((card) => ({ card }) as const),
            Effect.catchTags({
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
        const row = Option.getOrNull(yield* Cards.get(made.card.id).pipe(withDb));
        if (row === null) return refused(TOOL_FAILED);
        if (!runsOn) {
          yield* CardActivity.add(row.id, `Created in ${BOARD_COLUMN_LABELS[column]} ${byLine(caller, row)}`).pipe(withDb);
          return ok({ card: cardView(row, threadId), start: null });
        }
        // In progress / Test (e2e): the engine's start path, as a move from where it was made.
        const moved = yield* agentMove(caller, turnId, row, column);
        const landed = "refused" in moved ? STAGING_COLUMN : column;
        yield* CardActivity.add(row.id, `Created in ${BOARD_COLUMN_LABELS[landed]} ${byLine(caller, row)}`).pipe(withDb);
        const now = Option.getOrElse(yield* Cards.get(row.id).pipe(withDb), () => row);
        if ("refused" in moved) {
          return ok({ card: cardView(now, threadId), start: null, notStarted: moved.refused });
        }
        return ok({ card: cardView(now, threadId), start: moved.start });
      });

    const moveCard = (threadId: string, turnId: string, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null || column === undefined) return refused(UNKNOWN_COLUMN);
        const fromRaw = stringArg(input, "fromColumn");
        const fromColumn = fromRaw === undefined ? undefined : columnArg({ column: fromRaw });
        if (fromColumn === null) return refused(UNKNOWN_COLUMN);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        const moved = yield* agentMove(caller, turnId, target, column, fromColumn);
        if ("refused" in moved) return refused(moved.refused);
        yield* CardActivity.add(target.id, `Moved to ${BOARD_COLUMN_LABELS[column]} ${byLine(caller, target)}`).pipe(withDb);
        const now = Option.getOrElse(yield* Cards.get(target.id).pipe(withDb), () => target);
        return ok({ card: cardView(now, threadId), start: moved.start });
      });

    const updateCard = (threadId: string, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const target = yield* targetOf(caller, input);
        if (typeof target === "string") return refused(target);
        const title = stringArg(input, "title");
        const body = typeof input.body === "string" ? input.body : undefined;
        if (title === undefined && body === undefined) return refused(NOTHING_TO_EDIT);
        const updated = yield* board
          .update({
            cardId: target.id,
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { description: body }),
          })
          .pipe(
            Effect.map(() => ({ done: true }) as const),
            Effect.catchTags({
              CardInvalid: (e) => Effect.succeed({ refused: e.reason === "title" ? TITLE_INVALID : BODY_TOO_LARGE } as const),
              CardNotFound: () => Effect.succeed({ refused: NO_CARD } as const),
              CardLocked: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountNotFound: () => Effect.succeed({ refused: TOOL_FAILED } as const),
              AccountInvalid: () => Effect.succeed({ refused: TOOL_FAILED } as const),
            }),
          );
        if ("refused" in updated) return refused(updated.refused);
        yield* CardActivity.add(target.id, `Edited ${byLine(caller, target)}`).pipe(withDb);
        const now = Option.getOrElse(yield* Cards.get(target.id).pipe(withDb), () => target);
        return ok({ card: cardView(now, threadId) });
      });

    /** A handler that never fails: a defect is a tool error, logged by tool name only. */
    const guarded =
      (name: BoardToolName, run: (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult, unknown>) =>
      (input: Readonly<Record<string, unknown>>): Effect.Effect<TurnToolResult> =>
        run(input).pipe(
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
      description: "The card's id (from board_list_cards). Omit it for this turn's own card.",
      required: false,
    } as const;

    const serverFor = (threadId: string, turnId: string): TurnToolServer => {
      const tools: TurnTool[] = [
        {
          name: "board_list_cards",
          description:
            "Lists the cards of this project's board (read-only): id, title, column, and whether it is this turn's own card or one it created.",
          params: [{ ...COLUMN_PARAM, description: `Only this column (${BOARD_COLUMNS.join(", ")}).`, required: false }],
          call: guarded("board_list_cards", (input) => listCards(threadId, input)),
        },
        {
          name: "board_create_card",
          description:
            "Creates a card in any column; it shows \"Created by\" this agent, and this agent may move and edit it later. Created in in_progress or test, it starts that run after the owner's undo window.",
          params: [
            { name: "title", description: "The card's title.", required: true },
            { name: "body", description: "The card's description (its task).", required: false },
            { ...COLUMN_PARAM, required: true },
          ],
          call: guarded("board_create_card", (input) => createCard(threadId, turnId, input)),
        },
        {
          name: "board_move_card",
          description:
            "Moves this turn's own card, or a card this agent created, to a column. A move into in_progress or test starts that run after the owner's undo window (the owner can Undo it).",
          params: [
            CARD_ID_PARAM,
            { ...COLUMN_PARAM, required: true },
            {
              ...COLUMN_PARAM,
              name: "fromColumn",
              description:
                "The column you saw the card in (board_list_cards). If it has moved since, nothing is changed and you are told where it is now.",
              required: false,
            },
          ],
          call: guarded("board_move_card", (input) => moveCard(threadId, turnId, input)),
        },
        {
          name: "board_update_card",
          description: "Changes the title or the body of this turn's own card, or of a card this agent created.",
          params: [
            CARD_ID_PARAM,
            { name: "title", description: "The new title.", required: false },
            { name: "body", description: "The new description.", required: false },
          ],
          call: guarded("board_update_card", (input) => updateCard(threadId, input)),
        },
      ];
      return { name: AGENT_BOARD_SERVER_NAME, tools };
    };

    // Asked when each turn starts: the setting off, and no turn gets the server at all.
    chat.setTurnTools(({ threadId, turnId }) =>
      engine.agentSettings().agentsManageCards ? [serverFor(threadId, turnId)] : [],
    );
  }),
);
