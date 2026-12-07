import { randomUUID } from "node:crypto";
import { BOARD_CARDS_MAX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import {
  harnessCardDescription,
  harnessCardTitle,
  harnessCardWithEvidence,
  harnessErrorCopy,
  harnessEvidence,
  harnessFailureLine,
  harnessKey,
  type HarnessReason,
  harnessStreak,
} from "./harness-failures.js";
import { rankAt } from "./ranks.js";

/**
 * A failure classified `harness` (`harness-failures.ts`), where it happened. A `transient` one
 * never comes here: it bumps no streak and never stops the card (the caller just tries again).
 */
export interface HarnessFailure {
  readonly origin: "harness";
  /** The check or gate that failed, e.g. `pnpm test`, `secret gate`. */
  readonly where: string;
  readonly reason: HarnessReason;
  readonly detail: string;
  /**
   * Something tries the step again by itself (the merge queue's sync cycle); false (a gate stop in
   * Review): it waits for the owner. Only the message and the activity line differ.
   */
  readonly retried: boolean;
}

export interface HarnessOutcome {
  /** The card stopped (`HARNESS_REPEAT_LIMIT` identical failures): no retry. */
  readonly stopped: boolean;
  /** The "Harness: …" Todo card opened or updated when it stopped, else null. */
  readonly harnessCardId: string | null;
  /** The card's message (also its `last_error` when an attention was set). */
  readonly message: string;
}

/**
 * The database side of a harness-caused failure (inside the caller's transaction or project lock).
 * It never spends an automatic round. The card's streak (`harness_reason`, `harness_count`) goes up
 * on an identical failure, else starts again at 1 (a move to another column, or the step passing,
 * clears it). Below the limit: the card is flagged `harness-error` with the raw reason.
 * At the limit: the card stops with `harness-error`, and the project's one open "Harness: <reason>"
 * card is opened in Todo (or has this card's evidence added), named in the stuck card's message.
 */
export const harnessFailureWrite = (card: CardRow, f: HarnessFailure) =>
  Effect.gen(function* () {
    const key = harnessKey(f.where, f.reason);
    const streak = harnessStreak({ lastKey: card.harnessReason, lastCount: card.harnessCount, key });
    yield* Cards.setHarness(card.id, key, streak.count);
    if (!streak.stop) {
      const message = harnessErrorCopy({ where: f.where, reason: f.reason, detail: f.detail, stoppedFor: null, retried: f.retried });
      yield* Cards.setAttention(card.id, "harness-error", message);
      yield* CardActivity.add(card.id, harnessFailureLine(f.where, f.reason, false, f.retried));
      return { stopped: false, harnessCardId: null, message } satisfies HarnessOutcome;
    }
    const title = harnessCardTitle(f.where, f.reason);
    const evidence = harnessEvidence({
      cardTitle: card.title,
      cardId: card.id,
      where: f.where,
      reason: f.reason,
      detail: f.detail,
      at: new Date().toISOString(),
    });
    const existing = yield* Cards.openByTitle(card.projectId, title);
    let harnessCardId: string | null = null;
    if (Option.isSome(existing)) {
      harnessCardId = existing.value.id;
      const description = harnessCardWithEvidence(existing.value.description, card.id, evidence);
      if (description !== null) yield* Cards.update(existing.value.id, { description });
    } else if ((yield* Cards.countByProject(card.projectId)) < BOARD_CARDS_MAX) {
      const ranks = yield* Cards.neighbours(card.projectId, "todo");
      const opened = yield* Cards.insert({
        id: randomUUID(),
        projectId: card.projectId,
        column: "todo",
        rank: rankAt(ranks, ranks.length),
        title,
        description: harnessCardDescription(f.where, f.reason, evidence),
        agent: card.agent,
        model: card.model,
        permissionMode: card.permissionMode,
        accountId: card.accountId,
      }).pipe(Effect.option);
      if (Option.isSome(opened)) {
        harnessCardId = opened.value.id;
        yield* CardActivity.add(opened.value.id, `Opened by the harness: “${card.title}” stopped on it`);
      }
    }
    const message = harnessErrorCopy({ where: f.where, reason: f.reason, detail: f.detail, stoppedFor: title, retried: f.retried });
    yield* Cards.setAttention(card.id, "harness-error", message);
    yield* CardActivity.add(card.id, harnessFailureLine(f.where, f.reason, true, f.retried));
    return { stopped: true, harnessCardId, message } satisfies HarnessOutcome;
  });

/** The card passed where it failed before (a merge check ran clean): its streak starts over. */
export const clearHarnessStreak = (card: Pick<CardRow, "id" | "harnessReason" | "harnessCount">) =>
  card.harnessReason === null && card.harnessCount === 0 ? Effect.void : Cards.setHarness(card.id, null, 0);
