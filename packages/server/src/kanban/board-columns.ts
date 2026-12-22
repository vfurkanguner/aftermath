import {
  type AgentId,
  BOARD_COLUMNS,
  BOARD_COLUMNS_KEY_PREFIX,
  type BoardColumn,
  type BoardColumnAction,
  BoardColumnDef,
  type BoardColumns,
  boardColumnsInvalid,
  CardInvalid,
  columnActionOf,
  defaultBoardColumns,
  resolveCardColumn,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * P7b custom columns, server side. A board's columns (`BoardColumnDef`) are stored as JSON under
 * `board.columns.<projectId>`; none stored (or an unreadable value) is the fixed columns. The
 * engine works on each column's `countsAs` stage only: a column adds its prompt and agent to the
 * turns started while a card sits in it, may hold a Review card for a person (`columnWaits`), and
 * caps the dispatcher's pulls into the first Started column (`dispatchCapacity`).
 */

export const boardColumnsKey = (projectId: string) => projectKey(BOARD_COLUMNS_KEY_PREFIX, projectId);

const decodeColumns = Schema.decodeUnknownOption(Schema.Array(BoardColumnDef));

/** A stored value as columns, or null when it is unreadable or fails `boardColumnsInvalid`. */
export const parseBoardColumns = (raw: string): ReadonlyArray<BoardColumnDef> | null => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const decoded = decodeColumns(json);
  if (Option.isNone(decoded) || boardColumnsInvalid(decoded.value) !== null) return null;
  return decoded.value;
};

/** Trimmed names and prompts; an empty prompt is no prompt. */
export const cleanColumns = (columns: ReadonlyArray<BoardColumnDef>): ReadonlyArray<BoardColumnDef> =>
  columns.map((c) => {
    const { prompt, ...rest } = c;
    const text = prompt?.trim() ?? "";
    return { ...rest, name: c.name.trim(), ...(text === "" ? {} : { prompt: text }) };
  });

/** Every board's stored columns, by project id (unreadable ones left out: the fixed columns). */
export const readAllBoardColumns = Effect.gen(function* () {
  const out = new Map<string, ReadonlyArray<BoardColumnDef>>();
  const prefix = `${BOARD_COLUMNS_KEY_PREFIX}.`;
  for (const [key, raw] of yield* Settings.listPrefix(prefix)) {
    const projectId = key.slice(prefix.length);
    const columns = parseBoardColumns(raw);
    if (projectId !== "" && columns !== null) out.set(projectId, columns);
  }
  return out;
});

/** One board's columns (the fixed ones when none are stored). Needs the SQL client. */
export const readBoardColumns = (projectId: string) =>
  Effect.map(Settings.get(boardColumnsKey(projectId)), (raw) =>
    Option.isNone(raw) ? defaultBoardColumns() : (parseBoardColumns(raw.value) ?? defaultBoardColumns()),
  );

/**
 * Replaces the board's columns in one transaction: an empty list deletes the row (the fixed
 * columns again). Cards whose column is gone, or no longer counts as their stage, go back to
 * their stage's first column; no card changes stage. Fails `CardInvalid("board-columns")` and
 * writes nothing when the columns fail `boardColumnsInvalid`.
 */
export const writeBoardColumns = (projectId: string, given: ReadonlyArray<BoardColumnDef>) =>
  Effect.gen(function* () {
    const columns = cleanColumns(given);
    if (columns.length > 0 && boardColumnsInvalid(columns) !== null) {
      return yield* Effect.fail(new CardInvalid({ reason: "board-columns" }));
    }
    const sql = yield* SqlClient.SqlClient;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (columns.length === 0) yield* Settings.remove(boardColumnsKey(projectId));
          else yield* Settings.set(boardColumnsKey(projectId), JSON.stringify(columns));
          const placed = yield* sql<{ readonly id: string; readonly stage: BoardColumn; readonly def: string }>`
            SELECT id, column_id AS stage, column_def_id AS def FROM cards
            WHERE project_id = ${projectId} AND column_def_id IS NOT NULL`;
          for (const card of placed) {
            if (columns.some((c) => c.id === card.def && c.countsAs === card.stage)) continue;
            yield* sql`UPDATE cards SET column_def_id = NULL WHERE id = ${card.id}`;
          }
        }),
      )
      .pipe(Effect.orDie);
    return {
      projectId,
      columns: columns.length === 0 ? defaultBoardColumns() : columns,
      custom: columns.length > 0,
    } satisfies BoardColumns;
  });

/**
 * The board column a card moved from `fromStage` (in `fromDefId`) to `toStage` lands in; null is
 * the stage's first column. `explicit` (the owner's drop): that column when it counts as
 * `toStage`. A reorder keeps the card's column. Else the column it left names the next step: a
 * move forward is `onApproved`, a move back `onChangesRequested`, taken only when that column
 * counts as the stage the card really goes to (the engine's routing always wins).
 */
export const landingColumnDefId = (
  columns: ReadonlyArray<BoardColumnDef>,
  fromStage: BoardColumn,
  fromDefId: string | null,
  toStage: BoardColumn,
  explicit?: string | undefined,
): string | null => {
  const counts = (id: string | undefined) => {
    const def = id === undefined ? undefined : columns.find((c) => c.id === id);
    return def !== undefined && def.countsAs === toStage ? def.id : null;
  };
  if (explicit !== undefined) return counts(explicit);
  if (fromStage === toStage) return counts(fromDefId ?? undefined);
  const from = resolveCardColumn(columns, fromStage, fromDefId);
  const forward = BOARD_COLUMNS.indexOf(toStage) > BOARD_COLUMNS.indexOf(fromStage);
  return counts(forward ? from?.onApproved : from?.onChangesRequested);
};

/** A Review column that holds its cards for a person (`ask`, `none`): no review run starts there. */
export const columnWaits = (def: BoardColumnDef | undefined): boolean =>
  def !== undefined && def.countsAs === "review" && (columnActionOf(def) === "ask" || columnActionOf(def) === "none");

/** The built-in instruction of the actions the stage does not run by itself. */
export const COLUMN_ACTION_INSTRUCTIONS: Readonly<Partial<Record<BoardColumnAction, string>>> = {
  triage:
    "This column triages the card. Read the card and the code it touches, then record its scope, size, risks and the files involved with board_set_progress. Do not change code: end by asking the owner with board_ask_owner whether to go on, with your summary.",
  research:
    "This column researches the card. Read the code and docs it needs and record what you learn and the open questions with board_set_progress. Do not change code: end by asking the owner with board_ask_owner whether to go on, with your findings.",
  plan: "This column plans before it builds. First write a step-by-step plan (files, changes, tests) with board_set_progress, then do the work by that plan.",
  docs: "This column writes the docs. Change only documentation (README, docs, code comments) so it matches the card's change, then commit it.",
  release:
    "This column prepares a release. Update the version and the changelog for the card's change and commit them. Do not push, tag or publish: that happens after the merge.",
  security:
    "This review is a security check. Look for injection, unsafe input handling, secrets in code, authentication and permission mistakes, unsafe file or shell use and risky dependencies. Request changes for each real risk, with file:line.",
};

/** `{card.title}` and `{card.description}` in a column prompt, filled in; other placeholders stay. */
export const fillColumnPrompt = (prompt: string, card: { readonly title: string; readonly description: string }): string =>
  prompt.replaceAll("{card.title}", card.title).replaceAll("{card.description}", card.description);

/**
 * What a turn started in `def` adds after the board's instructions (the presets): the action's
 * built-in instruction and the column prompt. Null: nothing (a fixed column with no prompt).
 */
export const columnTurnAppend = (
  def: BoardColumnDef | undefined,
  card: { readonly title: string; readonly description: string },
): string | null => {
  if (def === undefined) return null;
  const instruction = COLUMN_ACTION_INSTRUCTIONS[columnActionOf(def)];
  const prompt = def.prompt === undefined ? "" : fillColumnPrompt(def.prompt, card).trim();
  if (instruction === undefined && prompt === "") return null;
  return [`Board column "${def.name}":`, ...(instruction === undefined ? [] : [instruction]), ...(prompt === "" ? [] : [prompt])].join("\n");
};

/**
 * How many more cards the dispatcher may pull into the board's first Started column (its WIP
 * limit less the cards there), or undefined when that column has no limit.
 */
export const dispatchCapacity = (
  columns: ReadonlyArray<BoardColumnDef>,
  cards: ReadonlyArray<{ readonly column: BoardColumn; readonly columnDefId?: string | null | undefined }>,
): number | undefined => {
  const first = columns.find((c) => c.countsAs === "in_progress");
  if (first === undefined || first.wip === undefined) return undefined;
  const there = cards.filter(
    (c) => c.column === "in_progress" && resolveCardColumn(columns, "in_progress", c.columnDefId ?? null)?.id === first.id,
  ).length;
  return Math.max(0, first.wip - there);
};

/** UI v3 P8a: the column Undo puts a card back in: `defId` while it counts as `stage`, else null (the stage's first). */
export const columnBackTo = (columns: ReadonlyArray<BoardColumnDef>, stage: BoardColumn, defId: string | null): string | null =>
  defId !== null && columns.some((c) => c.id === defId && c.countsAs === stage) ? defId : null;

/**
 * UI v3 P8a within-stage chaining: the column of the same stage a verdict in the card's column
 * sends it to before the engine moves it out of the stage, or null (the engine's own routing).
 * `approve` follows `onApproved` only to a later column of the stage (so a chain of approvals
 * always ends); `changes` follows `onChangesRequested` to any other column of the stage (each such
 * step spends a round, so a loop of reviews ends with the rounds).
 */
export const inStageNext = (
  columns: ReadonlyArray<BoardColumnDef>,
  stage: BoardColumn,
  fromDefId: string | null,
  verdict: "approve" | "changes",
): BoardColumnDef | null => {
  const from = resolveCardColumn(columns, stage, fromDefId);
  if (from === undefined) return null;
  const id = verdict === "approve" ? from.onApproved : from.onChangesRequested;
  if (id === undefined || id === from.id) return null;
  const to = columns.find((c) => c.id === id);
  if (to === undefined || to.countsAs !== stage) return null;
  if (verdict === "approve" && columns.indexOf(to) < columns.indexOf(from)) return null;
  return to;
};

/**
 * AFT-642: the effort a chat a column starts runs with: the column's, when the column's agent is
 * the chat's own (else none). Stored as picked; the turn hands the agent only what its model
 * offers (`turnEffort`, chat-service).
 */
export const columnEffort = (
  def: Pick<BoardColumnDef, "agent"> | undefined,
  agent: AgentId,
): { readonly effort?: string } => {
  const pick = def?.agent;
  return pick?.effort === undefined || pick.provider !== agent ? {} : { effort: pick.effort };
};
