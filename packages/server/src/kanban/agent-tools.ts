import {
  AGENT_BOARD_SERVER_NAME,
  AGENT_DONE_REFUSED_COPY,
  AGENT_STARTS_PER_TURN_MAX,
  E2E_UNSANDBOXED_DENIED_COPY,
  ASK_OWNER_TO_START_MORE_COPY,
  BOARD_COLUMN_LABELS,
  BOARD_COLUMNS,
  type BoardColumn,
  type BoardToolName,
  type TurnContext,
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
 * The in-process server `aftermath-board` every turn in a project with a board gets while "Let
 * agents manage cards" is on: `board_list_cards`, `board_create_card`, `board_move_card`, `board_update_card`.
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

    /**
     * What one turn's tools know: the thread and turn they were built for, and the column this
     * turn last saw each card in (its list, create, move and update results). A move without
     * `fromColumn` compares against that (review I3), so two agents acting on what they saw never
     * both win, and a card the turn never saw is refused until it lists the board.
     */
    interface TurnState {
      readonly threadId: string;
      readonly turnId: string;
      readonly seen: Map<string, BoardColumn>;
      /** The turn's Bash sandbox is on (ruling K-R12). */
      readonly sandboxed: boolean;
      /** Asks the owner in this turn (the chat's own approval gate). */
      readonly approve: TurnContext["approve"];
      /** Numbers this turn's own asks (their synthetic tool call ids). */
      asks: number;
      /** Final review I1: runs this turn's moves and creates started (or are starting). */
      starts: number;
    }
    const saw = (turn: TurnState, card: CardRow) => turn.seen.set(card.id, card.column);

    /**
     * Ruling K-R12 (stop-gap until the owner decides K-R6, which leaves the suite unsandboxed): an
     * agent on a sandboxed thread asks the owner before any move or create into Test (e2e), in
     * every mode, auto included, since the suite would run the tests an agent wrote outside the
     * sandbox. True: go on; false: the owner denied (or the turn stopped). Owner moves never ask.
     */
    const e2eAllowed = (turn: TurnState, tool: BoardToolName, input: Readonly<Record<string, unknown>>) =>
      Effect.suspend(() => {
        // Asked only with a start slot already reserved (re-review item 1): the owner never
        // approves a call the cap then refuses.
        if (!turn.sandboxed) return Effect.succeed(true);
        turn.asks += 1;
        return turn
          .approve({
            toolCallId: `${turn.turnId}-e2e-${turn.asks}`,
            toolName: `mcp__${AGENT_BOARD_SERVER_NAME}__${tool}`,
            input: Object.fromEntries(Object.entries(input).filter(([, v]) => typeof v === "string")) as Record<string, string>,
            reason: "e2e-unsandboxed",
          })
          .pipe(Effect.map((decision) => decision === "allow"));
      });
    const startsRun = (column: BoardColumn) => column === "in_progress" || column === "test";

    /**
     * Final review I1: at most `AGENT_STARTS_PER_TURN_MAX` starts per turn, so the owner is never
     * handed more undo windows at once than the toasts show. A call reserves its slot synchronously
     * before anything else (the K-R12 ask included), so two parallel calls of one turn cannot both
     * take the last one. The slot is kept only once a run started: `releaseUnused` (in the
     * handler's `ensuring`) gives back a slot still held on any other way out, a deny included.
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
        if (!inScope(caller, card.value)) return NOT_IN_SCOPE;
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
    const readBack = (name: string, card: CardRow) =>
      afterChange(name, Cards.get(card.id).pipe(withDb, Effect.map(Option.getOrElse(() => card))), card);

    /**
     * The engine's move for an agent, its refusals as tool error texts. `expectFrom`: the column
     * the agent believes the card is in; the engine refuses the move when the card is no longer
     * there (the compare-and-set).
     */
    const agentMove = (caller: Caller, turnId: string, card: CardRow, toColumn: BoardColumn, expectFrom: BoardColumn) =>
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

    const listCards = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null) return refused(UNKNOWN_COLUMN);
        const cards = (yield* Cards.listByProject(caller.thread.projectId).pipe(withDb)).filter(
          (c) => column === undefined || c.column === column,
        );
        for (const c of cards) saw(turn, c);
        return ok({ cards: cards.map((c) => cardView(c, turn.threadId)) });
      });

    const createCard = (turn: TurnState, input: Readonly<Record<string, unknown>>, slot: StartSlot = { held: false }) =>
      Effect.gen(function* () {
        const name = "board_create_card";
        const caller = yield* callerOf(turn.threadId);
        if (caller === null) return refused(TOOL_FAILED);
        const column = columnArg(input);
        if (column === null || column === undefined) return refused(UNKNOWN_COLUMN);
        // Final review C1: Done only through a passing suite or the owner.
        if (column === "done") return refused(AGENT_DONE_REFUSED_COPY);
        const title = stringArg(input, "title");
        if (title === undefined) return refused(TITLE_INVALID);
        const runsOn = startsRun(column);
        // At the cap the card is still made, unstarted: then nothing runs and nothing is asked.
        const reserved = runsOn && reserveStart(turn, slot);
        // A sandboxed turn's create into Test is let through in ask mode for its own K-R12 ask
        // (approval-gate): at the cap that ask is not made, so nothing is made either.
        if (!reserved && column === "test" && turn.sandboxed) return refused(ASK_OWNER_TO_START_MORE_COPY);
        if (reserved && column === "test" && !(yield* e2eAllowed(turn, "board_create_card", input))) {
          return refused(E2E_UNSANDBOXED_DENIED_COPY);
        }
        const run = yield* CardRuns.byTurn(turn.turnId).pipe(withDb);
        const made = yield* board
          .create({
            projectId: caller.thread.projectId,
            column: runsOn ? STAGING_COLUMN : column,
            title,
            description: stringArg(input, "body") ?? "",
            // The caller's own agent, model, account and mode. Not its sandbox: the new card's
            // thread gets the default (on), so a child never runs less confined than allowed.
            agent: caller.thread.agent,
            model: caller.thread.model,
            permissionMode: caller.thread.permissionMode,
            accountId: caller.thread.accountId,
            createdBy: { runId: Option.isSome(run) ? run.value.id : null, threadId: turn.threadId, agent: caller.thread.agent },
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
        // From here the card exists: nothing below may report "nothing was changed".
        const row: CardRow = yield* afterChange(
          name,
          Cards.get(made.card.id).pipe(withDb, Effect.map(Option.getOrNull)),
          null,
        ).pipe(
          Effect.map(
            (r) =>
              r ??
              ({
                id: made.card.id,
                projectId: made.card.projectId,
                column: made.card.column,
                title: made.card.title,
                threadId: null,
                createdByThreadId: turn.threadId,
              } as CardRow),
          ),
        );
        if (!runsOn) {
          yield* addActivity(name, row.id, `Created in ${BOARD_COLUMN_LABELS[column]} ${byLine(caller, row)}`);
          saw(turn, row);
          return ok({ card: cardView(row, turn.threadId), start: null });
        }
        // In progress / Test (e2e): the engine's start path, as a move from where it was made. The
        // card exists already: a defect here is "made, not started", never "nothing was changed".
        const moved = !reserved
          ? ({ refused: ASK_OWNER_TO_START_MORE_COPY } as const)
          : yield* agentMove(caller, turn.turnId, row, column, row.column).pipe(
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
        yield* addActivity(name, row.id, `Created in ${BOARD_COLUMN_LABELS[now.column]} ${byLine(caller, row)}`);
        saw(turn, now);
        if ("refused" in moved) {
          return ok({ card: cardView(now, turn.threadId), start: null, notStarted: moved.refused });
        }
        return ok({ card: cardView(now, turn.threadId), start: moved.start });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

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
        if (startsRun(column) && !reserveStart(turn, slot)) return refused(ASK_OWNER_TO_START_MORE_COPY);
        if (column === "test" && target.column !== "test" && !(yield* e2eAllowed(turn, "board_move_card", input))) {
          return refused(E2E_UNSANDBOXED_DENIED_COPY);
        }
        const moved = yield* agentMove(caller, turn.turnId, target, column, expectFrom);
        if (!("refused" in moved) && moved.start !== null) keepStart(slot);
        if ("refused" in moved) {
          // The refusal says where the card is; the turn now knows it.
          if (moved.refused.startsWith(MOVED_MEANWHILE_PREFIX)) {
            const now = yield* readBack(name, target);
            saw(turn, now);
          }
          return refused(moved.refused);
        }
        yield* addActivity(name, target.id, `Moved to ${BOARD_COLUMN_LABELS[column]} ${byLine(caller, target)}`);
        const now = yield* readBack(name, target);
        saw(turn, now);
        // Review M1: the agent moved its own card from inside its run: that run is over.
        const runEnded = engine.selfMoveEnded(turn.turnId) && caller.own?.id === target.id;
        return ok({ card: cardView(now, turn.threadId), start: moved.start, ...(runEnded ? { runEnded: RUN_ENDED } : {}) });
      }).pipe(Effect.ensuring(releaseUnused(turn, slot)));

    const updateCard = (turn: TurnState, input: Readonly<Record<string, unknown>>) =>
      Effect.gen(function* () {
        const name = "board_update_card";
        const caller = yield* callerOf(turn.threadId);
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
        yield* addActivity(name, target.id, `Edited ${byLine(caller, target)}`);
        const now = yield* readBack(name, target);
        saw(turn, now);
        return ok({ card: cardView(now, turn.threadId) });
      });

    /**
     * A handler that never fails: a defect before any change is a tool error, logged by tool name
     * only. The setting is checked on every call (review M3): turning it off reaches turns that
     * started before.
     */
    const guarded =
      (name: BoardToolName, run: (input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult, unknown>) =>
      (input: Readonly<Record<string, unknown>>): Effect.Effect<TurnToolResult> =>
        Effect.suspend(() =>
          engine.agentSettings().agentsManageCards ? run(input) : Effect.succeed(refused(TOOLS_OFF)),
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
      description: "The card's id (from board_list_cards). Omit it for this turn's own card.",
      required: false,
    } as const;

    const serverFor = (
      threadId: string,
      turnId: string,
      sandboxed: boolean,
      approve: TurnContext["approve"],
    ): TurnToolServer => {
      const turn: TurnState = { threadId, turnId, seen: new Map(), starts: 0, sandboxed, approve, asks: 0 };
      const tools: TurnTool[] = [
        {
          name: "board_list_cards",
          description:
            "Lists the cards of this project's board (read-only): id, title, column, and whether it is this turn's own card or one it created.",
          params: [{ ...COLUMN_PARAM, description: `Only this column (${BOARD_COLUMNS.join(", ")}).`, required: false }],
          call: guarded("board_list_cards", (input) => listCards(turn, input)),
        },
        {
          name: "board_create_card",
          description:
            `Creates a card in any column but done (only a passing test run or the owner puts a card in Done); it shows \"Created by\" this agent, and this agent may move and edit it later. It uses this agent's account and model; its own runs are sandboxed by default. Created in in_progress or test, it starts that run after the owner's undo window; one turn starts at most ${AGENT_STARTS_PER_TURN_MAX} runs.`,
          params: [
            { name: "title", description: "The card's title.", required: true },
            { name: "body", description: "The card's description (its task).", required: false },
            { ...COLUMN_PARAM, required: true },
          ],
          call: guarded("board_create_card", (input) => createCard(turn, input)),
        },
        {
          name: "board_move_card",
          description:
            `Moves this turn's own card, or a card this agent created, to a column other than done (only a passing test run or the owner puts a card in Done). A test-writing turn never moves its own card out of test. List the board first: the move is refused if the card is no longer where this turn last saw it. A move into in_progress or test starts that run after the owner's undo window (the owner can Undo it); one turn starts at most ${AGENT_STARTS_PER_TURN_MAX} runs. Moving this turn's own card ends this turn's run: finish your reply after it.`,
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
          call: guarded("board_move_card", (input) => moveCard(turn, input)),
        },
        {
          name: "board_update_card",
          description: "Changes the title or the body of this turn's own card, or of a card this agent created.",
          params: [
            CARD_ID_PARAM,
            { name: "title", description: "The new title.", required: false },
            { name: "body", description: "The new description.", required: false },
          ],
          call: guarded("board_update_card", (input) => updateCard(turn, input)),
        },
      ];
      return { name: AGENT_BOARD_SERVER_NAME, tools };
    };

    // Asked when each turn starts: the setting off, and no turn gets the server at all.
    // Only turns in a project with a board get them (final review B-M1).
    chat.setTurnTools(({ threadId, turnId, projectId, sandboxed, approve }) =>
      engine.agentSettings().agentsManageCards && board.hasBoard(projectId)
        ? [serverFor(threadId, turnId, sandboxed, approve)]
        : [],
    );
  }),
);
