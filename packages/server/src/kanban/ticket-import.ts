import {
  type AgentId,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_TITLE_MAX,
  IMPORT_MAX,
  IMPORT_SKIP,
  type ImportColumn,
  type ImportedTicket,
  type ImportSkip,
  type ImportSummary,
  mapTicketPriority,
  mapTicketType,
  NotFound,
  type TrackerSource,
  ticketKey,
  ticketPlainText,
  ticketUrl,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import type { BoardServiceShape } from "./board-service.js";

/*
 * Ticket import (2026-12-14): the one core both ways in go through, the board's CSV import
 * (`ImportTickets`) and an agent's `board_create_card` with `source`/`sourceKey`/`sourceUrl`.
 * One way, one shot: nothing here talks to Jira or Linear. One card per (project, source, key):
 * a ticket already on the board is updated while its card is in Backlog or To do (title,
 * description, priority, type, link), else left alone and reported "already on the board".
 * Descriptions are stored as plain text (`ticketPlainText`).
 */

/** A ticket as the board stores it, or why it is skipped. */
export type PreparedTicket =
  | {
      readonly ok: true;
      readonly source: TrackerSource;
      readonly key: string;
      readonly url: string | null;
      readonly title: string;
      readonly description: string;
      readonly priority: ReturnType<typeof mapTicketPriority>;
      readonly type: ReturnType<typeof mapTicketType>;
    }
  | { readonly ok: false; readonly skip: ImportSkip };

/** Cuts `text` to at most `max` UTF-8 bytes, on a character boundary. */
const cutBytes = (text: string, max: number): string => {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let out = text.slice(0, max);
  while (Buffer.byteLength(out, "utf8") > max) out = out.slice(0, -1);
  return out;
};

/** The mapping (pure): key, title, plain-text description, link, priority and type. */
export const prepareTicket = (t: ImportedTicket): PreparedTicket => {
  const key = ticketKey(t.key);
  if (key === null) return { ok: false, skip: { key: t.key.trim().slice(0, 40) || "(no key)", reason: IMPORT_SKIP.badKey } };
  const title = t.title.replace(/\s+/g, " ").trim().slice(0, CARD_TITLE_MAX);
  if (title === "") return { ok: false, skip: { key, reason: IMPORT_SKIP.noTitle } };
  return {
    ok: true,
    source: t.source,
    key,
    url: ticketUrl(t.url) ?? null,
    title,
    description: cutBytes(ticketPlainText(t.description), CARD_DESCRIPTION_MAX_BYTES),
    priority: mapTicketPriority(t.source, t.priority),
    type: mapTicketType(t.source, t.type, t.labels ?? []),
  };
};

/** One ticket's outcome. */
export type TicketOutcome =
  | { readonly kind: "added"; readonly key: string; readonly cardId: string }
  | { readonly kind: "updated"; readonly key: string; readonly cardId: string }
  | { readonly kind: "skipped"; readonly key: string; readonly reason: string; readonly cardId?: string };

const OPEN_COLUMNS: ReadonlySet<string> = new Set(["backlog", "todo"]);

export const IMPORT_UPDATE_SKIP = {
  goal: "a goal, not a ticket's card",
  goalCard: "a goal's card: only the owner's chat or the goal's planning run edits it",
} as const;

/**
 * What a re-import may change on the card already made for the ticket (pure). Any caller: a goal
 * is never rewritten from a ticket, and an Urgent card keeps its priority (Urgent is the owner's;
 * the import's top level is High). An agent (`board_create_card`), as `board_update_card` holds
 * it: a goal's card only where it may manage that goal, and a type only where none is set.
 */
export const updateRules = (
  existing: Pick<Cards.CardRow, "kind" | "parentId" | "priority" | "cardType">,
  t: Pick<Extract<PreparedTicket, { ok: true }>, "priority" | "type">,
  who: { readonly agent: boolean; readonly goalAllowed: boolean },
): { readonly skip: string } | { readonly priority: PreparedPriority; readonly type: PreparedType } => {
  if (existing.kind === "goal") return { skip: IMPORT_UPDATE_SKIP.goal };
  if (who.agent && existing.parentId !== null && !who.goalAllowed) return { skip: IMPORT_UPDATE_SKIP.goalCard };
  return {
    priority: existing.priority === "urgent" ? undefined : t.priority,
    type: who.agent && existing.cardType !== null ? undefined : t.type,
  };
};
type PreparedPriority = ReturnType<typeof mapTicketPriority>;
type PreparedType = ReturnType<typeof mapTicketType>;

/**
 * Imports one prepared ticket: creates its card in `column`, or updates the card already made
 * for it while that card is in Backlog or To do. `createdBy`: an agent's create.
 */
export const importOne = (
  board: BoardServiceShape,
  p: {
    readonly projectId: string;
    readonly ticket: Extract<PreparedTicket, { ok: true }>;
    readonly column: ImportColumn;
    readonly by: string;
    readonly createdBy?: { readonly runId: string | null; readonly threadId: string; readonly agent: AgentId } | undefined;
    /** An agent's create: its agent, model, account and mode for the new card. */
    readonly extra?: Pick<Parameters<BoardServiceShape["create"]>[0], "agent" | "model" | "permissionMode" | "accountId" | "nonOwnerAuthor">;
    /**
     * An agent's import (`board_create_card`): the trust rules `board_update_card` applies to an
     * agent hold on the update branch too (`updateRules`). `mayManageGoal`: whether this agent may
     * edit a goal's cards (the owner's own chat or the goal's planning run).
     */
    readonly agent?: { readonly mayManageGoal: (goalId: string) => Effect.Effect<boolean>; readonly keepSandboxed?: true } | undefined;
  },
): Effect.Effect<TicketOutcome, NotFound, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const t = p.ticket;
    const existing = yield* Cards.byTicket(p.projectId, t.source, t.key);
    if (existing !== null) {
      if (!OPEN_COLUMNS.has(existing.column)) {
        return { kind: "skipped", key: t.key, reason: IMPORT_SKIP.inProgress, cardId: existing.id } as const;
      }
      const goalId = existing.kind === "goal" ? existing.id : existing.parentId;
      const goalAllowed = goalId === null || p.agent === undefined ? true : yield* p.agent.mayManageGoal(goalId);
      const rules = updateRules(existing, t, { agent: p.agent !== undefined, goalAllowed });
      if ("skip" in rules) return { kind: "skipped", key: t.key, reason: rules.skip, cardId: existing.id } as const;
      const saved = yield* Effect.gen(function* () {
        // C1: a remote non-owner rewriting the card's prompt is recorded on it, as `board_update_card`
        // records it, so the dispatcher starts the card as them, never as this Mac.
        const nonOwnerAuthor = p.extra?.nonOwnerAuthor;
        yield* board.update({
          cardId: existing.id,
          title: t.title,
          description: t.description,
          ...(nonOwnerAuthor === undefined ? {} : { nonOwnerAuthor }),
          ...(p.agent?.keepSandboxed === true ? { keepSandboxed: true } : {}),
        });
        if (rules.priority !== undefined || rules.type !== undefined) {
          yield* board.setFields({
            cardId: existing.id,
            ...(rules.priority === undefined ? {} : { priority: rules.priority }),
            ...(rules.type === undefined ? {} : { type: rules.type }),
            by: p.by,
          });
        }
        yield* Cards.setTicket(existing.id, { source: t.source, key: t.key, url: t.url });
        return true;
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      return saved
        ? ({ kind: "updated", key: t.key, cardId: existing.id } as const)
        : ({ kind: "skipped", key: t.key, reason: "couldn't be updated", cardId: existing.id } as const);
    }
    const made = yield* board
      .create({
        projectId: p.projectId,
        column: p.column,
        title: t.title,
        description: t.description,
        ...(t.priority === undefined ? {} : { priority: t.priority }),
        ...(t.type === undefined ? {} : { cardType: t.type }),
        ticket: { source: t.source, key: t.key, url: t.url },
        ...(p.createdBy === undefined ? {} : { createdBy: p.createdBy }),
        ...p.extra,
        ...(p.agent?.keepSandboxed === true ? { keepSandboxed: true } : {}),
      })
      .pipe(
        Effect.map((card) => ({ kind: "added", key: t.key, cardId: card.id }) as const),
        Effect.catchTag("NotFound", (e) => Effect.fail(e)),
        Effect.catch((e) =>
          Effect.succeed({ kind: "skipped", key: t.key, reason: `couldn't be added (${(e as { _tag?: string })._tag ?? "error"})` } as const),
        ),
      );
    return made;
  });

/**
 * The board's CSV import: at most `IMPORT_MAX` tickets, one per key (the first wins), in order.
 * A missing project fails `NotFound`; every other problem is one ticket's skip.
 */
export const importTickets = (
  board: BoardServiceShape,
  p: { readonly projectId: string; readonly tickets: ReadonlyArray<ImportedTicket>; readonly column: ImportColumn },
): Effect.Effect<ImportSummary, NotFound, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const added: string[] = [];
    const updated: string[] = [];
    const skipped: ImportSkip[] = [];
    const seen = new Set<string>();
    for (const [i, raw] of p.tickets.entries()) {
      if (i >= IMPORT_MAX) {
        skipped.push({ key: raw.key.trim().slice(0, 40), reason: IMPORT_SKIP.overCap });
        continue;
      }
      const t = prepareTicket(raw);
      if (!t.ok) {
        skipped.push(t.skip);
        continue;
      }
      const id = `${t.source}\u0000${t.key}`;
      if (seen.has(id)) {
        skipped.push({ key: t.key, reason: IMPORT_SKIP.duplicate });
        continue;
      }
      seen.add(id);
      const out = yield* importOne(board, { projectId: p.projectId, ticket: t, column: p.column, by: "by the owner's import" });
      if (out.kind === "added") added.push(out.key);
      else if (out.kind === "updated") updated.push(out.key);
      else skipped.push({ key: out.key, reason: out.reason });
    }
    return { added, updated, skipped };
  });

/** An agent's ticket arguments (`source`, `sourceKey`, `sourceUrl`): none, a refusal, or the ticket. */
export type TicketArgs =
  | undefined
  | { readonly refused: string }
  | { readonly source: TrackerSource; readonly key: string; readonly url: string | null };

export const TICKET_ARGS_COPY = {
  source: "source must be jira or linear, given with sourceKey.",
  key: "sourceKey must be a ticket key such as ATT-123 or ENG-42.",
  url: "sourceUrl must be an http(s) link to the ticket.",
  column: "An imported ticket goes to backlog or todo.",
  goal: "An imported ticket is a card, never a goal.",
  placement:
    "An imported ticket is made with no goal and no dependencies. For a goal's card, make it without source and sourceKey, then link the ticket with board_update_card; set dependsOn with board_update_card.",
  taken: (key: string, title: string) => `${key} is already on the board as another card ("${title}").`,
} as const;

export const ticketArgs = (input: Readonly<Record<string, unknown>>): TicketArgs => {
  const { source, sourceKey, sourceUrl } = input;
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (!given(source) && !given(sourceKey) && !given(sourceUrl)) return undefined;
  if (source !== "jira" && source !== "linear") return { refused: TICKET_ARGS_COPY.source };
  const key = typeof sourceKey === "string" ? ticketKey(sourceKey) : null;
  if (key === null) return { refused: TICKET_ARGS_COPY.key };
  if (given(sourceUrl)) {
    const url = typeof sourceUrl === "string" ? ticketUrl(sourceUrl) : undefined;
    if (url === undefined) return { refused: TICKET_ARGS_COPY.url };
    return { source, key, url };
  }
  return { source, key, url: null };
};
