import { createHash, randomUUID } from "node:crypto";
import { cardRefText, type CardRefFields } from "./card-ref.js";
import {
  type AgentId,
  BOARD_CARDS_MAX,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_PROGRESS_MAX,
  CARD_TITLE_MAX,
  FOLLOW_UPS_TASK_PROMPT,
  FOLLOW_UPS_TASK_SCHEDULE,
  FOLLOW_UPS_TASK_TITLE,
  parseSchedule,
  type PermissionMode,
  type ReviewFinding,
  type ReviewReport,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Outcomes from "../db/outcomes.js";
import { firstSlotAfter } from "../scheduled/due.js";
import * as ScheduledStore from "../scheduled/store.js";
import {
  FOLLOW_UPS_OPENED_LINE,
  findingLabel,
  followUpFindings,
  followUpsLine,
  followUpsTitle,
  nextRound,
  nitsNotedLine,
  noteFindings,
  noteWithNits,
  type NotFixedCause,
  notFixedLine,
  outOfScopeLine,
  polishSplit,
} from "./pipeline.js";
import { findCycle, sameIds } from "./dependencies.js";
import { isResolved } from "./goals.js";
import { FINDING_OUTCOME_ASK, followUpsSection } from "./prompt.js";
import { rankAt } from "./ranks.js";

/*
 * Review follow-ups (owner decision 2026-12-08). An approve of an ordinary card that left minor and
 * nit findings open puts them on the card's follow-up card (`kind: "follow-up"`, Backlog, never
 * auto-pulled); a finding already open on a follow-up card is added there, not opened again. Once a
 * week the project's "Collect follow-ups" scheduled task gathers every open follow-up card into one
 * "Follow-ups week <date>" card in To do and archives them. A follow-up card's own review never
 * opens a follow-up card (`isFollowUpCard`): its in-scope findings go back to its own fix run.
 * 2026-12-12 (review precision): only minor findings go to a follow-up card; nits stay in the
 * reviewed card's progress note (`nitsWrite`). Each finding is counted in `review_findings`, and a
 * follow-up card's turn records its outcome by the id its description quotes.
 */

/** Between two approves' sections of one follow-up card. */
const SECTION_SEPARATOR = "\n\n---\n\n";

const fits = (description: string): boolean => Buffer.byteLength(description, "utf8") <= CARD_DESCRIPTION_MAX_BYTES;

/**
 * A follow-up card (or the weekly card): its kind says so, or, for a card made before kinds or by
 * hand, its title starts with the word "Follow-ups" (then a space, ":" or the end: "Follow-upsell
 * banner" is an ordinary card). Its review opens no follow-up card.
 */
export const isFollowUpCard = (card: Pick<CardRow, "kind" | "title">): boolean =>
  card.kind !== null || /^Follow-ups(?:[\s:]|$)/.test(card.title.trimStart());

/** What an approve's open minor and nit findings came to (`approveFindingsWrite`). */
export type ApproveFindingsOutcome =
  /** None open. */
  | { readonly kind: "none" }
  /** An ordinary card: its follow-up card (null: nothing written, or every finding already open). */
  | { readonly kind: "follow-up"; readonly id: string | null }
  /** A follow-up card with findings its change introduced and a round left: its own fix run. */
  | { readonly kind: "own-fix"; readonly report: ReviewReport; readonly round: number }
  /** A follow-up card: every finding recorded on it (older code, or no round left) and dropped. */
  | { readonly kind: "recorded" };

/**
 * The database side of an approve's open minor and nit findings (inside the review's end
 * transaction). An ordinary card: `followUpsWrite`. A follow-up card (`isFollowUpCard`) never opens
 * one: each finding about older code is recorded on it as out of scope; the ones its change
 * introduced go to its own fix run when nothing blocks one (`blockedBy` null: the pipeline goes on
 * from here) and a round is left (the step counts it), else they are recorded as not fixed, with
 * the actual cause, and the card approves. An older-code finding already recorded on the card (an
 * earlier round's review found it too) is not recorded twice.
 */
export const approveFindingsWrite = (
  card: CardRow,
  report: ReviewReport,
  p: {
    readonly blockedBy: NotFixedCause | null;
    readonly autoRounds: number;
    /** Risk policy: a light card's findings are recorded on it, never a follow-up card. */
    readonly light?: boolean;
  },
) =>
  Effect.gen(function* () {
    // 2026-12-12 (review precision): nits stay in the card's own progress note, whatever its kind.
    yield* nitsWrite(card, noteFindings(report));
    const open = followUpFindings(report);
    if (open.length === 0) return { kind: "none" } as ApproveFindingsOutcome;
    if (!isFollowUpCard(card) && p.light === true) {
      for (const f of open) yield* CardActivity.add(card.id, lightRecordedLine(f));
      return { kind: "recorded" } as ApproveFindingsOutcome;
    }
    if (!isFollowUpCard(card)) return { kind: "follow-up", id: yield* followUpsWrite(card, open) } as ApproveFindingsOutcome;
    const { introduced, older } = polishSplit(open);
    const recorded = new Set((yield* CardActivity.list(card.id, RECORDED_LINES_SCAN)).map((r) => r.text));
    for (const f of older) {
      const line = outOfScopeLine(f);
      if (recorded.has(line)) continue;
      recorded.add(line);
      yield* CardActivity.add(card.id, line);
    }
    const next = nextRound(card.autoRounds, p.autoRounds);
    if (introduced.length > 0 && p.blockedBy === null && next.kind === "fix") {
      return { kind: "own-fix", report: { ...report, findings: introduced }, round: next.round } as ApproveFindingsOutcome;
    }
    // The rounds ran out only when nothing else blocked the fix run.
    for (const f of introduced) yield* CardActivity.add(card.id, notFixedLine(f, p.blockedBy));
    return { kind: "recorded" } as ApproveFindingsOutcome;
  });

/**
 * 2026-12-12 (review precision): an approve's nits go into the reviewed card's progress note (as
 * many as fit) with one activity line, and are counted (`review_findings`, route `note`).
 */
export const nitsWrite = (card: CardRow, nits: ReadonlyArray<ReviewFinding>) =>
  Effect.gen(function* () {
    if (nits.length === 0) return;
    const note = noteWithNits(yield* Cards.progress(card.id), nits, CARD_PROGRESS_MAX);
    if (note !== null) yield* Cards.setProgress(card.id, note);
    yield* CardActivity.add(card.id, nitsNotedLine(nits.length));
    // A nit this card's note already holds (an earlier approve) is counted once.
    const seen = yield* Outcomes.noteKeysOf(card.id);
    const fresh = nits.flatMap((f) => {
      const key = followUpKey(f);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ f, key }];
    });
    yield* Outcomes.insertFindings(
      fresh.map(({ f, key }) => ({
        id: Outcomes.newFindingId(),
        projectId: card.projectId,
        sourceCardId: card.id,
        severity: f.severity,
        key,
        route: "note" as const,
        holderCardId: null,
      })),
    );
  });

/** Risk policy: a light card's minor or nit finding, recorded on it (no follow-up card). */
export const LIGHT_RECORDED_PREFIX = "Recorded, light change (no follow-up card):";
export const lightRecordedLine = (f: ReviewFinding): string => `${LIGHT_RECORDED_PREFIX} ${findingLabel(f)}`;

/** How many of a follow-up card's latest activity lines are checked for an already-recorded finding. */
const RECORDED_LINES_SCAN = 500;

/** A finding's dedupe key: its file and its text, whitespace folded (line and severity left out). */
export const followUpKey = (f: Pick<ReviewFinding, "file" | "text">): string =>
  createHash("sha256")
    .update(`${(f.file ?? "").trim()}\n${f.text.replace(/\s+/g, " ").trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);

/** Still open for dedupe: a follow-up or weekly card not in Done and not archived. */
const openFollowUp = (c: CardRow): boolean => c.kind !== null && c.column !== "done" && c.attention !== "cancelled";

/** Card activity of a finding already open on another follow-up card (exact copy). */
export const followUpSeenAgainLine = (title: string, count: number): string =>
  `${count === 1 ? "A finding" : `${count} findings`} of this card seen again by the review of “${title.replace(/\s+/g, " ").trim()}”`;
/** A deduped finding's line in its holder's description: which card's review saw it again, and where. */
export const alsoSeenLine = (card: Pick<CardRow, "id" | "title"> & Omit<CardRefFields, "id">, f: ReviewFinding): string =>
  `Also seen by the review of “${card.title.replace(/\s+/g, " ").trim()}” (card ${cardRefText(card)}): ${findingLabel(f)}`;
/** The reviewed card's activity when every finding was already open elsewhere (exact copy). */
export const followUpsDedupedLine = (count: number): string =>
  `Review approved with ${count} minor/nit finding${count === 1 ? "" : "s"} already on a follow-up card`;

/**
 * Review convergence: the database side of an approve that left minor and nit findings open
 * (inside the review's end transaction). Never for a follow-up card (`isFollowUpCard`: the caller
 * routes those to the card's own fix run). Each finding already open on a follow-up card (same
 * file and text) is added to that card's activity; the rest go to the card's one "Follow-ups:
 * <title>" card: a new Backlog card (`kind: "follow-up"`) that depends on the card, or, while the
 * one opened earlier still waits in Backlog or Todo, a new section of its description. Opening the
 * project's first follow-up card seeds its weekly "Collect follow-ups" task. Nothing is written
 * past the board's card limit or the description's size limit. Returns the follow-up card's id, or
 * null when no section was written.
 */
export const followUpsWrite = (
  card: CardRow,
  findings: ReadonlyArray<ReviewFinding>,
  seed: { readonly nowMs: number; readonly timezone: string } = { nowMs: Date.now(), timezone: localTimeZone() },
) =>
  Effect.gen(function* () {
    if (findings.length === 0 || isFollowUpCard(card)) return null;
    const cards = yield* Cards.listByProject(card.projectId);
    const open = cards.filter(openFollowUp);
    const fresh: ReviewFinding[] = [];
    const freshKeys: string[] = [];
    const seenAgain = new Map<string, ReviewFinding[]>();
    for (const f of findings) {
      const key = followUpKey(f);
      const holder = open.find((c) => c.followUpKeys.includes(key));
      if (holder !== undefined) seenAgain.set(holder.id, [...(seenAgain.get(holder.id) ?? []), f]);
      else if (!freshKeys.includes(key)) {
        fresh.push(f);
        freshKeys.push(key);
      }
    }
    let deduped = 0;
    for (const [holderId, seen] of seenAgain) {
      deduped += seen.length;
      yield* CardActivity.add(holderId, followUpSeenAgainLine(card.title, seen.length));
      // Follow-ups G: the finding as this review saw it (its card, file and line) goes into the
      // holder's description too, which is what the weekly batch copies; activity alone was lost.
      const holder = open.find((c) => c.id === holderId);
      if (holder === undefined || (holder.column !== "backlog" && holder.column !== "todo")) continue;
      const description = `${holder.description}\n\n${seen.map((f) => alsoSeenLine(card, f)).join("\n")}`;
      if (!fits(description)) continue;
      if (yield* Cards.anyConfined([card.id])) yield* Cards.keepSandboxed(holderId);
      yield* Cards.update(holderId, { description });
    }
    if (fresh.length === 0) {
      yield* CardActivity.add(card.id, followUpsDedupedLine(findings.length));
      return null;
    }
    // Follow-ups G: a partial dedupe says so on the reviewed card too, beside its follow-up line.
    if (deduped > 0) yield* CardActivity.add(card.id, followUpsDedupedLine(deduped));
    // 2026-12-12: each fresh finding gets an id the follow-up card's turn records its outcome by.
    const ids = fresh.map(() => Outcomes.newFindingId());
    const section = followUpsSection(card, fresh, ids);
    const recordFindings = (holderCardId: string) =>
      Outcomes.insertFindings(
        fresh.map((f, i) => ({
          id: ids[i]!,
          projectId: card.projectId,
          sourceCardId: card.id,
          severity: f.severity,
          key: freshKeys[i]!,
          route: "follow-up" as const,
          holderCardId,
        })),
      );
    // Re-read when a holder's description just changed: it may be this card's own follow-up card.
    const now = deduped > 0 ? yield* Cards.listByProject(card.projectId) : cards;
    // Goals 4: a goal's card puts its findings on the goal's one follow-up child, never a loose card.
    const goal = openGoalOf(card, now);
    if (goal !== null) {
      const id = yield* goalFollowUpAdd(goal, section, freshKeys, now, card, card.id);
      if (id !== null) {
        yield* CardActivity.add(card.id, followUpsLine(fresh.length));
        yield* recordFindings(id);
      }
      return id;
    }
    const title = followUpsTitle(card.title);
    const existing = Option.fromNullishOr(
      now.find(
        (c) => c.title === title && c.kind === "follow-up" && c.parentId === null && c.attention !== "cancelled" && c.column !== "done",
      ),
    );
    let id: string | null = null;
    if (Option.isSome(existing) && (existing.value.column === "backlog" || existing.value.column === "todo")) {
      const description = `${existing.value.description}${SECTION_SEPARATOR}${section}`;
      if (fits(description)) {
        if (yield* Cards.anyConfined([card.id])) yield* Cards.keepSandboxed(existing.value.id);
        yield* Cards.update(existing.value.id, { description });
        yield* Cards.setFollowUpKeys(existing.value.id, [...existing.value.followUpKeys, ...freshKeys]);
        id = existing.value.id;
        // Follow-ups G: any follow-up write seeds the weekly task (once), not only a new card: a
        // card made before the task existed (migration 0053) is collected too.
        yield* seedFollowUpsTask(card, seed.nowMs, seed.timezone);
      }
    } else if (cards.length < BOARD_CARDS_MAX && fits(section)) {
      const ranks = yield* Cards.neighbours(card.projectId, "backlog");
      const opened = yield* Cards.insert({
        id: randomUUID(),
        projectId: card.projectId,
        column: "backlog",
        rank: rankAt(ranks, ranks.length),
        title,
        description: section,
        agent: card.agent,
        model: card.model,
        permissionMode: card.permissionMode,
        accountId: card.accountId,
        kind: "follow-up",
        followUpKeys: freshKeys,
        keepSandboxed: yield* Cards.anyConfined([card.id]),
      }).pipe(Effect.option);
      if (Option.isSome(opened)) {
        id = opened.value.id;
        // Linked to the card: it waits on it (a new card, so no loop and the same project).
        yield* Cards.setDependsOn(id, [card.id]);
        yield* CardActivity.add(id, FOLLOW_UPS_OPENED_LINE);
        yield* seedFollowUpsTask(card, seed.nowMs, seed.timezone);
      }
    }
    if (id !== null) {
      yield* CardActivity.add(card.id, followUpsLine(fresh.length));
      yield* recordFindings(id);
    }
    return id;
  });

/*
 * Goals 4 (owner decision 2026-12-11): follow-ups belong to their goal. The minor and nit findings
 * of a goal's card go to the goal's one open follow-up child ("Follow-ups: <goal title>", `kind:
 * "follow-up"`, To do), never to a loose Backlog card: it depends on the goal's other open
 * children, so the dispatcher pulls it last, and the goal is Done only once it is Done (or
 * archived) too (`goalStatusOf` counts it as any child). The weekly batch never collects it, and
 * its own review opens no follow-up (`isFollowUpCard`). Cards with no goal keep the weekly batch.
 */

/** The card's goal when it has one that is not archived, else null (its findings go the usual way). */
export const openGoalOf = (card: Pick<CardRow, "parentId">, cards: ReadonlyArray<CardRow>): CardRow | null => {
  if (card.parentId === null) return null;
  const goal = cards.find((c) => c.id === card.parentId);
  return goal !== undefined && goal.kind === "goal" && goal.attention !== "cancelled" ? goal : null;
};

/** A goal's follow-up child (the goal's findings card), as opposed to a loose follow-up card. */
export const isGoalFollowUp = (c: Pick<CardRow, "kind" | "parentId">): boolean => c.kind === "follow-up" && c.parentId !== null;

/** The goal's follow-up child that still takes findings: not started (Backlog or To do), not archived. */
export const goalFollowUpOf = <C extends Pick<CardRow, "kind" | "parentId" | "column" | "attention">>(
  cards: ReadonlyArray<C>,
  goalId: string,
): C | undefined =>
  cards.find(
    (c) => c.parentId === goalId && c.kind === "follow-up" && (c.column === "backlog" || c.column === "todo") && c.attention !== "cancelled",
  );

/**
 * What the goal's follow-up child waits on: its dependencies on cards outside the goal (kept as
 * they are), then each of the goal's other open children (neither Done nor archived), leaving out
 * any that would close a dependency loop (a sibling that waits on the follow-up child itself).
 */
export const goalFollowUpDependsOn = (
  followUp: Pick<CardRow, "id" | "parentId" | "dependsOn">,
  cards: ReadonlyArray<Pick<CardRow, "id" | "parentId" | "column" | "attention" | "dependsOn">>,
): string[] => {
  const byId = new Map(cards.map((c) => [c.id, c] as const));
  const ids = followUp.dependsOn.filter((id) => {
    const dep = byId.get(id);
    return dep !== undefined && dep.parentId !== followUp.parentId;
  });
  const graph = new Map(cards.map((c) => [c.id, c.dependsOn] as const));
  for (const c of cards) {
    if (c.id === followUp.id || c.parentId !== followUp.parentId || isResolved(c)) continue;
    if (findCycle(graph, followUp.id, [...ids, c.id]) === null) ids.push(c.id);
  }
  return ids;
};

/**
 * Keeps the goal's follow-up child last: re-points its dependencies at the goal's other open
 * children (`goalFollowUpDependsOn`) while it has not started. Called whenever the goal's children
 * change: findings written, a child made or archived or restored. Whether anything changed.
 */
export const syncGoalFollowUp = (projectId: string, goalId: string) =>
  Effect.gen(function* () {
    const cards = yield* Cards.listByProject(projectId);
    const followUp = goalFollowUpOf(cards, goalId);
    if (followUp === undefined) return false;
    const next = goalFollowUpDependsOn(followUp, cards);
    if (sameIds(next, followUp.dependsOn)) return false;
    yield* Cards.setDependsOn(followUp.id, next);
    return true;
  });

/** The goal's follow-up child's own first activity line (exact copy). */
export const GOAL_FOLLOW_UPS_OPENED_LINE =
  "Opened by the harness: minor and nit findings of the goal's approved reviews; it runs once the goal's other cards are done";

/**
 * One section of findings (already deduped, `keys` theirs) onto the goal's follow-up child: a new
 * section of the open one, or a new child in To do (its agent and model `from`'s). The goal's cap
 * on cards does not apply to it (the harness makes it). Returns its id, or null when nothing was
 * written (the board's card limit or the description's size limit).
 */
const goalFollowUpAdd = (
  goal: CardRow,
  section: string,
  keys: ReadonlyArray<string>,
  cards: ReadonlyArray<CardRow>,
  from: Pick<CardRow, "agent" | "model" | "permissionMode" | "accountId">,
  /** The card the section's text comes from: the child stays as confined as it (0101). */
  sourceId: string,
) =>
  Effect.gen(function* () {
    const keepSandboxed = yield* Cards.anyConfined([sourceId]);
    const existing = goalFollowUpOf(cards, goal.id);
    let id: string;
    if (existing !== undefined) {
      const description = `${existing.description}${SECTION_SEPARATOR}${section}`;
      if (!fits(description)) return null;
      if (keepSandboxed) yield* Cards.keepSandboxed(existing.id);
      yield* Cards.update(existing.id, { description });
      yield* Cards.setFollowUpKeys(existing.id, [...new Set([...existing.followUpKeys, ...keys])]);
      id = existing.id;
    } else {
      if (cards.length >= BOARD_CARDS_MAX || !fits(section)) return null;
      const ranks = yield* Cards.neighbours(goal.projectId, "todo");
      const opened = yield* Cards.insert({
        id: randomUUID(),
        projectId: goal.projectId,
        column: "todo",
        rank: rankAt(ranks, ranks.length),
        title: followUpsTitle(goal.title),
        description: section,
        agent: from.agent,
        model: from.model,
        permissionMode: from.permissionMode,
        accountId: from.accountId,
        kind: "follow-up",
        followUpKeys: [...new Set(keys)],
        parentId: goal.id,
        keepSandboxed,
      }).pipe(Effect.option);
      if (Option.isNone(opened)) return null;
      id = opened.value.id;
      yield* CardActivity.add(id, GOAL_FOLLOW_UPS_OPENED_LINE);
    }
    yield* syncGoalFollowUp(goal.projectId, goal.id);
    return id;
  });

/** A migrated loose follow-up card's activity line and archive message (exact copy). */
export const movedToGoalLine = (title: string): string => `Moved into its goal's “${title}” and archived`;

/**
 * Goals 4 migration: every open loose follow-up card (Backlog or To do, not archived, not `busy`)
 * whose source card (one it depends on) belongs to a goal goes, under its own heading
 * (`batchSection`), into that goal's follow-up child, with its finding keys; it is then archived
 * and linked to it, as the weekly batch does. Idempotent (an archived card is never taken again).
 * Returns how many were moved.
 */
export const migrateGoalFollowUps = (projectId: string, busy: (cardId: string) => boolean = () => false) =>
  Effect.gen(function* () {
    const loose = (yield* Cards.listByProject(projectId)).filter(
      (c) =>
        c.kind === "follow-up" &&
        c.parentId === null &&
        (c.column === "backlog" || c.column === "todo") &&
        c.attention !== "cancelled" &&
        !busy(c.id),
    );
    let moved = 0;
    for (const c of loose) {
      const cards = yield* Cards.listByProject(projectId);
      let goal: CardRow | null = null;
      for (const depId of c.dependsOn) {
        const source = cards.find((s) => s.id === depId);
        goal = source === undefined ? null : openGoalOf(source, cards);
        if (goal !== null) break;
      }
      if (goal === null) continue;
      // Follow-ups 5.3: findings the goal's follow-up child holds already (written before this
      // migration ran) are not written twice; the loose card is still archived into it.
      const held = goalFollowUpOf(cards, goal.id);
      const id =
        held !== undefined && c.followUpKeys.length > 0 && c.followUpKeys.every((k) => held.followUpKeys.includes(k))
          ? held.id
          : yield* goalFollowUpAdd(goal, batchSection(c), c.followUpKeys, cards, c, c.id);
      if (id === null) continue;
      const line = movedToGoalLine(followUpsTitle(goal.title));
      if (c.column !== "backlog") {
        const ranks = yield* Cards.neighbours(projectId, "backlog");
        yield* Cards.move(c.id, "backlog", rankAt(ranks, ranks.length)).pipe(Effect.orDie);
      }
      yield* Cards.archiveIntoBatch(c.id, id, line);
      const cleared = archiveClearedLine(c);
      if (cleared !== null) yield* CardActivity.add(c.id, cleared);
      yield* CardActivity.add(c.id, line);
      moved += 1;
    }
    return moved;
  });

/** Goals 4, at boot: `migrateGoalFollowUps` for every project, each in one transaction. The projects changed. */
export const migrateGoalFollowUpsAtBoot = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const changed: string[] = [];
    for (const projectId of yield* Cards.projectIdsWithCards()) {
      if ((yield* sql.withTransaction(migrateGoalFollowUps(projectId))) > 0) changed.push(projectId);
    }
    return changed;
  });

/** The server's own time zone (the seeded task's; the owner can change it in the panel). */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/**
 * The project's weekly "Collect follow-ups" task (Mondays 09:00, on), seeded once: never again
 * after the owner deleted it. Its agent and model are the reviewed card's (the weekly card's runs).
 */
export const seedFollowUpsTask = (
  card: Pick<CardRow, "projectId" | "agent" | "model" | "permissionMode">,
  nowMs: number,
  timezone: string,
) =>
  Effect.gen(function* () {
    const parsed = parseSchedule(FOLLOW_UPS_TASK_SCHEDULE);
    if (!parsed.ok) return null;
    const slot = { trigger: "cron" as const, cron: parsed.cron, runAt: null, timezone };
    return yield* ScheduledStore.seedActionTask(
      {
        projectId: card.projectId,
        title: FOLLOW_UPS_TASK_TITLE,
        prompt: FOLLOW_UPS_TASK_PROMPT,
        ...slot,
        scheduleText: FOLLOW_UPS_TASK_SCHEDULE,
        target: "card",
        cardColumn: "todo",
        action: "follow-ups",
        agent: card.agent,
        model: card.model,
        accountId: null,
        permissionMode: card.permissionMode,
        maxTurns: null,
        dailyCap: 1,
        enabled: true,
        nextRunAt: firstSlotAfter(slot, nowMs),
      },
      nowMs,
    );
  });

/**
 * Follow-ups G, at boot: every project with an open follow-up card (Backlog or To do, not
 * archived; e.g. the cards migration 0053 flagged) gets its weekly task, seeded once like any other
 * (never again after the owner deleted it). Without it nothing ever collected those cards. Returns
 * the projects a task was made for.
 */
export const seedFollowUpsTasksAtBoot = (nowMs: number, timezone: string) =>
  Effect.gen(function* () {
    const seeded: string[] = [];
    for (const projectId of yield* Cards.projectIdsWithCards()) {
      const cards = yield* Cards.listByProject(projectId);
      const open = cards.find(
        (c) =>
          c.kind === "follow-up" && c.parentId === null && (c.column === "backlog" || c.column === "todo") && c.attention !== "cancelled",
      );
      if (open === undefined) continue;
      if ((yield* seedFollowUpsTask(open, nowMs, timezone)) !== null) seeded.push(projectId);
    }
    return seeded;
  });

/**
 * Follow-ups E: archiving replaces the Backlog card's earlier flag (Restore brings none back). The
 * activity line that keeps what that flag said, or null when the card had none. The owner's
 * archive and the weekly batch's both write it.
 */
export const archiveClearedLine = (card: { readonly attention: string | null; readonly lastError: string | null }): string | null =>
  card.attention === null || card.attention === "cancelled"
    ? null
    : `Its earlier flag (${card.attention}) was cleared by the archive${card.lastError ? `: ${card.lastError}` : ""}`;

/** A follow-up card the weekly batch left for a later week: what its source still waits on (exact copy). */
export const notCollectedLine = (waitingOn: ReadonlyArray<Pick<CardRow, "title" | "column">>): string =>
  `Not collected by the weekly follow-ups batch: waits on ${waitingOn
    .map((c) => `“${c.title.replace(/\s+/g, " ").trim()}” (${c.column})`)
    .join(", ")}`;

/** The weekly card's title: `Follow-ups week 2026-12-14`. */
export const followUpsWeekTitle = (date: string): string => `Follow-ups week ${date}`.slice(0, CARD_TITLE_MAX);
/** The weekly card's first activity line (exact copy). */
export const followUpsBatchOpenedLine = (count: number): string =>
  `Opened by the weekly follow-ups batch: ${count} follow-up card${count === 1 ? "" : "s"} collected`;
/** An archived original's activity line and archive message (exact copy). */
export const collectedIntoLine = (title: string): string => `Collected into “${title}” and archived`;

const BATCH_INTRO = `The open follow-up cards of this project, collected by the weekly batch: the minor and nit findings of approved reviews. Address the ones still worth doing; say in your reply which ones you leave and why. ${FINDING_OUTCOME_ASK}`;

/**
 * One collected card under its own heading: its title, then its description as it was. A card
 * that was started (it has a branch) names that branch: a stopped run may have left work there.
 */
export const batchSection = (c: Pick<CardRow, "id" | "title" | "description" | "slug"> & Omit<CardRefFields, "id">): string =>
  `## ${c.title.replace(/\s+/g, " ").trim()}\n\n(card ${cardRefText(c)}${
    c.slug === null ? "" : `; it was started: earlier work may be on its branch aftermath/${c.slug}`
  })\n\n${c.description.trim()}`;

/** The cards a follow-up card's source work still waits on (not Done, not gone, not archived). */
const unsettledSources = (card: Pick<CardRow, "dependsOn">, byId: ReadonlyMap<string, CardRow>): CardRow[] =>
  card.dependsOn.flatMap((id) => {
    const dep = byId.get(id);
    return dep === undefined || dep.column === "done" || dep.attention === "cancelled" ? [] : [dep];
  });

/**
 * Whether a follow-up card's source work has landed for the weekly batch: each card it waits on is
 * Done, gone, or archived (cancelled: it will never land, so its findings are collected for the
 * weekly card to judge). Anything else (In progress, Review, a stuck card) keeps only this
 * follow-up card waiting in the Backlog for a later week, never the whole weekly card.
 */
export const sourcesSettled = (card: Pick<CardRow, "dependsOn">, byId: ReadonlyMap<string, CardRow>): boolean =>
  unsettledSources(card, byId).length === 0;

/**
 * The weekly batch (no agent turn), under the project lock, in one transaction: every open
 * follow-up card of the project (Backlog or To do, not archived, not `busy`; started and stopped
 * ones too) whose source work has settled (`sourcesSettled`), in board order, as many as fit one
 * description, goes under its own heading in one new "Follow-ups week <date>" card in To do
 * (`kind: "follow-up-batch"`, with no dependencies: every source is settled); each is then
 * archived (Backlog, `cancelled`) and linked to it. Null: nothing to collect, or the board is full.
 */
export const followUpsBatchWrite = (p: {
  readonly projectId: string;
  readonly date: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly accountId: string;
  readonly createdByTask: { readonly label: string; readonly runId: string };
  readonly busy?: (cardId: string) => boolean;
}) =>
  Effect.gen(function* () {
    const cards = yield* Cards.listByProject(p.projectId);
    const byId = new Map(cards.map((c) => [c.id, c] as const));
    const open = cards.filter(
      (c) =>
        c.kind === "follow-up" &&
        // Goals 4: a goal's follow-up child runs with its goal, never in the weekly card.
        c.parentId === null &&
        (c.column === "backlog" || c.column === "todo") &&
        c.attention !== "cancelled" &&
        !(p.busy?.(c.id) ?? false),
    );
    // Follow-ups G: a card left for a later week says why on itself (once per batch run).
    for (const c of open) {
      const waitingOn = unsettledSources(c, byId);
      if (waitingOn.length > 0) yield* CardActivity.add(c.id, notCollectedLine(waitingOn));
    }
    const candidates = open.filter((c) => sourcesSettled(c, byId));
    if (candidates.length === 0 || cards.length >= BOARD_CARDS_MAX) return null;
    const title = followUpsWeekTitle(p.date);
    const taken: CardRow[] = [];
    let description = `${BATCH_INTRO}`;
    for (const c of candidates) {
      const next = `${description}\n\n${batchSection(c)}`;
      if (!fits(next)) continue;
      description = next;
      taken.push(c);
    }
    if (taken.length === 0) return null;
    const keys = [...new Set(taken.flatMap((c) => c.followUpKeys))];
    const todoRanks = yield* Cards.neighbours(p.projectId, "todo");
    const batch = yield* Cards.insert({
      id: randomUUID(),
      projectId: p.projectId,
      column: "todo",
      rank: rankAt(todoRanks, todoRanks.length),
      title,
      description,
      agent: p.agent,
      model: p.model,
      permissionMode: p.permissionMode,
      accountId: p.accountId,
      createdByTask: p.createdByTask,
      kind: "follow-up-batch",
      followUpKeys: keys,
      keepSandboxed: yield* Cards.anyConfined(taken.map((c) => c.id)),
    });
    yield* CardActivity.add(batch.id, followUpsBatchOpenedLine(taken.length));
    for (const c of taken) {
      if (c.column !== "backlog") {
        const ranks = yield* Cards.neighbours(p.projectId, "backlog");
        yield* Cards.move(c.id, "backlog", rankAt(ranks, ranks.length)).pipe(Effect.orDie);
      }
      yield* Cards.archiveIntoBatch(c.id, batch.id, collectedIntoLine(title));
      // As the owner's archive does (Follow-ups G): a stopped card's flag is not lost silently.
      const cleared = archiveClearedLine(c);
      if (cleared !== null) yield* CardActivity.add(c.id, cleared);
      yield* CardActivity.add(c.id, collectedIntoLine(title));
    }
    return { id: batch.id, collected: taken.length, skipped: open.length - candidates.length };
  });
