import { randomUUID } from "node:crypto";
import { BOARD_CARDS_MAX, PROBLEM_KIND_COPY, type ProblemKind } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as CardActivity from "../db/card-activity.js";
import * as ProblemReports from "../db/problem-reports.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import {
  harnessCardDescription,
  harnessCardSubject,
  harnessCardTitle,
  harnessCardWithEvidence,
  harnessErrorCopy,
  harnessEvidence,
  harnessFailureLine,
  harnessKey,
  type HarnessReason,
  harnessStreak,
  sameSubjectCard,
} from "./harness-failures.js";
import {
  builtBeforeLastFix,
  isHarnessKind,
  problemActivityLine,
  problemCountSince,
  problemEvidence,
  problemHarnessDescription,
  problemHarnessTitle,
  problemRepeated,
} from "./problem-reports.js";
import { rankAt } from "./ranks.js";
import { HARNESS_CARD_FIELDS } from "./card-fields.js";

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
    const harnessCardId = yield* openHarnessCard(card, {
      title,
      subject: harnessCardSubject(f.where, f.reason),
      description: harnessCardDescription(f.where, f.reason, evidence),
      evidence,
      openedLine: `Opened by the harness: “${card.title}” stopped on it`,
    });
    const message = harnessErrorCopy({ where: f.where, reason: f.reason, detail: f.detail, stoppedFor: title, retried: f.retried });
    yield* Cards.setAttention(card.id, "harness-error", message);
    yield* CardActivity.add(card.id, harnessFailureLine(f.where, f.reason, true, f.retried));
    return { stopped: true, harnessCardId, message } satisfies HarnessOutcome;
  });

/**
 * The project's one open "Harness: …" card titled `title`: `card`'s evidence added to it (once per
 * card), or it is opened in Todo with `description` (on `card`'s agent, model and account) when
 * none is open and the board has room. Its id, or null (the board is full).
 */
export const openHarnessCard = (
  card: CardRow,
  p: {
    readonly title: string;
    /** What it is about: an open card on the same subject gets the evidence instead (`sameSubjectCard`). */
    readonly subject: string;
    readonly description: string;
    readonly evidence: string;
    readonly openedLine: string;
  },
) =>
  Effect.gen(function* () {
    // AFT-606: never a second card on a subject an open card (the owner's own included) tracks.
    const existing = sameSubjectCard(yield* Cards.listByProject(card.projectId), p.title, p.subject);
    if (existing !== undefined) {
      const description = harnessCardWithEvidence(existing.description, card.id, p.evidence);
      if (description !== null) yield* Cards.update(existing.id, { description });
      return existing.id;
    }
    if ((yield* Cards.countByProject(card.projectId)) >= BOARD_CARDS_MAX) return null;
    const ranks = yield* Cards.neighbours(card.projectId, "todo");
    const opened = yield* Cards.insert({
      id: randomUUID(),
      projectId: card.projectId,
      column: "todo",
      rank: rankAt(ranks, ranks.length),
      title: p.title,
      description: p.description,
      agent: card.agent,
      model: card.model,
      permissionMode: card.permissionMode,
      accountId: card.accountId,
      // Card fields: the harness's own cards are urgent bugs.
      ...HARNESS_CARD_FIELDS,
    }).pipe(Effect.option);
    if (Option.isNone(opened)) return null;
    yield* CardActivity.add(opened.value.id, p.openedLine);
    return opened.value.id;
  });

/**
 * 2026-12-12: the database side of `board_report_problem` (inside the caller's project lock): the
 * report stored, a line on the card's activity, and for an environment kind reported again within
 * the window (`problemRepeated`) the project's one "Harness: agents report …" card opened in Todo
 * with every reporting card's evidence, or this card's added to it. The card itself is untouched.
 * The harness card's title, or null when none tracks it.
 */
export const problemReportWrite = (
  card: CardRow,
  p: {
    readonly id: string;
    readonly kind: ProblemKind;
    readonly message: string;
    readonly nowMs: number;
    /** When the running app was built (ISO; null or absent when unknown, a dev run). */
    readonly builtAt?: string | null;
  },
) =>
  Effect.gen(function* () {
    const at = new Date(p.nowMs).toISOString();
    const title = isHarnessKind(p.kind) ? problemHarnessTitle(p.kind) : null;
    // Only reports since the last such harness card reached Done count (`problemCountSince`).
    const lastDoneAt = title === null ? null : Option.getOrNull(yield* Cards.lastDoneAtByTitle(card.projectId, title));
    // An app built before that card's fix merged cannot hold it: it reopens nothing
    // (`builtBeforeLastFix`), and its report never counts later either (stored as stale).
    const stale = builtBeforeLastFix(p.builtAt, lastDoneAt);
    yield* ProblemReports.insert({ id: p.id, projectId: card.projectId, cardId: card.id, cardTitle: card.title, kind: p.kind, message: p.message, at, stale });
    yield* CardActivity.add(card.id, problemActivityLine(p.kind, p.message));
    if (title === null || stale) return null;
    const recent = yield* ProblemReports.listKindSince(card.projectId, p.kind, problemCountSince(p.nowMs, lastDoneAt));
    // Each reporting card once, with its latest report (this one last).
    const latest = new Map(recent.map((r) => [r.cardId, r]));
    if (!problemRepeated(p.kind, latest.size)) return null;
    const evidenceOf = (r: (typeof recent)[number]) =>
      problemEvidence({ cardTitle: r.cardTitle, cardId: r.cardId, kind: r.kind, message: r.message, at: r.at });
    const opened = yield* openHarnessCard(card, {
      title,
      subject: PROBLEM_KIND_COPY[p.kind],
      description: problemHarnessDescription(p.kind, [...latest.values()].map(evidenceOf).join("\n")),
      evidence: evidenceOf(latest.get(card.id)!),
      openedLine: `Opened by the harness: card agents reported “${p.kind}” problems from ${latest.size} cards`,
    });
    return opened === null ? null : title;
  });

/** The card passed where it failed before (a merge check ran clean): its streak starts over. */
export const clearHarnessStreak = (card: Pick<CardRow, "id" | "harnessReason" | "harnessCount">) =>
  card.harnessReason === null && card.harnessCount === 0 ? Effect.void : Cards.setHarness(card.id, null, 0);
