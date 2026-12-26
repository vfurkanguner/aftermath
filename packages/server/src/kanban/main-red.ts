import { randomUUID } from "node:crypto";
import {
  type AgentId,
  BOARD_CARDS_MAX,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_TITLE_MAX,
  type PermissionMode,
  type TestFailure,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Outcomes from "../db/outcomes.js";
import { culpritsOf } from "./outcomes.js";
import { rankAt } from "./ranks.js";
import { HARNESS_CARD_FIELDS } from "./card-fields.js";
import { type BisectResult, culpritCardLine, culpritLine } from "../scheduled/main-batch.js";
import { BOARD_WHY } from "./merge-queue.js";

/*
 * The nightly (2026-12-10): card runs and merge checks run only the e2e tests a change affects,
 * so main can collect failures in specs nobody selected. The scheduled `main-e2e` task runs the
 * whole suite at main's head each night; when it is red, this opens the project's one "main is
 * red: <specs>" To do card, or updates it (never a second). Its own run then fixes main.
 *
 * Harness 2026-12-14: the card is opened with no attention (`MAIN_RED_ATTENTION`), so the
 * dispatcher pulls it at once: Urgent, first in To do, it takes the next free slot before any other
 * card. It used to wait in Needs you (`tests-failed`), and the dispatcher never pulls a card with an
 * attention, so it sat for hours while the merge queue held every merge for it. It shows in Needs
 * you only if its run fails to start (the start path sets that attention).
 */

/**
 * The attention a "main is red" card is opened or refreshed with: none, so the dispatcher pulls it.
 * The failing tests stay in its description and activity.
 */
export const MAIN_RED_ATTENTION = null;

/**
 * Review 2026-12-21: with the project's auto-pull off, the dispatcher never pulls the red card, and
 * with no attention it never shows in Needs you either: it would sit unseen while the merge queue
 * holds every merge for it. So on such a board the card waits in Needs you, with this reason.
 */
export const MAIN_RED_AUTO_PULL_OFF =
  "main is red and auto-pull is off on this board, so nothing starts this card: start it (the merge queue holds every merge until main is green).";

/** Puts a waiting red card with no attention in Needs you when the board's auto-pull is off. */
export const holdMainRedWhenAutoPullOff = (cardId: string, autoPull: boolean) =>
  autoPull
    ? Effect.void
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE cards SET attention = 'tests-failed', last_error = ${MAIN_RED_AUTO_PULL_OFF},
          updated_at = ${new Date().toISOString()}
          WHERE id = ${cardId} AND attention IS NULL AND column_id IN ('backlog', 'todo')`;
      });

/**
 * Auto-pull came back on: release the red cards `holdMainRedWhenAutoPullOff` parked (only that hold,
 * by its reason), so the dispatcher pulls them. Returns how many were released.
 */
export const releaseMainRedAutoPullHold = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`UPDATE cards SET attention = NULL, last_error = NULL,
      updated_at = ${new Date().toISOString()}
      WHERE project_id = ${projectId} AND attention = 'tests-failed' AND last_error = ${MAIN_RED_AUTO_PULL_OFF}
        AND column_id IN ('backlog', 'todo')
      RETURNING id`;
    return rows.length;
  });

export const MAIN_RED_PREFIX = "main is red: ";
const MESSAGE_MAX = 300;
const MERGES_MAX = 30;

export interface MainRedMerge {
  readonly sha: string;
  readonly subject: string;
  /** Review 2026-12-14: its first parent (absent: not read). */
  readonly parent?: string;
}

export interface MainRedInput {
  readonly projectId: string;
  /** Main's head the suite ran at. */
  readonly sha: string;
  readonly branch: string;
  /** Main's last green sha (null: none recorded yet). */
  readonly lastGreen: string | null;
  /** First-parent merges into main since `lastGreen` (newest first): the likely culprits. */
  readonly merges: ReadonlyArray<MainRedMerge>;
  readonly failures: ReadonlyArray<TestFailure>;
  readonly failuresOmitted: number;
  /** The kept HTML report, when the suite wrote one. */
  readonly reportPath: string | null;
  /** When the run ended (ISO). */
  readonly at: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly accountId: string;
  readonly createdByTask: { readonly label: string; readonly runId: string };
  /**
   * 2026-12-13 (main batch): the bisection's answer. `found`: the merge that broke main (its card,
   * if a board card merged it, is named and linked); `unknown`: why it could not tell. Absent: not
   * bisected (the merges since the last green run stay the likely culprits).
   */
  readonly bisect?: BisectResult;
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const short = (sha: string) => sha.slice(0, 10);

/** A failure's spec: the first part of `spec › … › title` (the whole name when it has none). */
export const specOf = (name: string): string => (name.split(" › ")[0] ?? name).trim();

/** The failing specs, in the order first seen. */
export const failingSpecs = (failures: ReadonlyArray<TestFailure>): ReadonlyArray<string> => [...new Set(failures.map((f) => specOf(f.name)))];

/** `main is red: <specs>`, clipped to the board's limit. */
export const mainRedTitle = (failures: ReadonlyArray<TestFailure>): string => {
  const specs = failingSpecs(failures);
  return clip(`${MAIN_RED_PREFIX}${specs.length === 0 ? "the e2e suite" : specs.join(", ")}`, CARD_TITLE_MAX);
};

/** The activity line of a red night (exact copy). */
export const mainRedLine = (count: number, sha: string): string =>
  `Main is red at ${short(sha)}: ${count} ${count === 1 ? "test fails" : "tests fail"} in the nightly e2e run`;
export const MAIN_RED_OPENED_LINE = "Opened by the nightly e2e run on main";

const firstLine = (message: string): string => clip((message.split("\n").find((l) => l.trim() !== "") ?? "").trim(), MESSAGE_MAX);

/** The card's description: what to do, where it ran, the failures, the report, the merges since the last green run. */
export const mainRedDescription = (
  p: Pick<MainRedInput, "sha" | "branch" | "lastGreen" | "merges" | "failures" | "failuresOmitted" | "reportPath" | "at" | "bisect">,
  culpritCard: { readonly id: string; readonly title: string } | null = null,
): string => {
  const count = p.failures.length + p.failuresOmitted;
  const head = [
    `The nightly run of the whole e2e suite failed on ${p.branch} at ${p.sha} (${p.at.slice(0, 16).replace("T", " ")} UTC): ${count} failing ${count === 1 ? "test" : "tests"}.`,
    "Card runs and merge checks run only the tests a change affects, so these failures are on main itself. Fix main so the whole suite passes again. Never skip a test, add retries, or raise a timeout to hide a failure.",
    p.reportPath === null ? "Report: the suite wrote no HTML report." : `Report: file://${encodeURI(p.reportPath)}`,
    ...(p.bisect === undefined
      ? []
      : [p.bisect.kind === "found" ? culpritLine(p.bisect.merge, culpritCard) : `Bisection: the merge that broke main is not known (${p.bisect.reason}).`]),
  ].join("\n\n");
  const failures = [
    "",
    "## Failing tests",
    ...p.failures.map((f) => `- ${f.name} · ${firstLine(f.message)}`),
    ...(p.failuresOmitted > 0 ? [`- and ${p.failuresOmitted} more (see the report)`] : []),
  ].join("\n");
  const since = p.lastGreen === null ? "no green run recorded yet" : `since the last green run at ${short(p.lastGreen)}`;
  const merges = [
    "",
    `## Merges into ${p.branch} ${since} (the likely culprits)`,
    ...(p.lastGreen === null
      ? ["Not known: the nightly has not seen main green yet."]
      : p.merges.length === 0
        ? ["None: main moved by commits that are not merges."]
        : p.merges.slice(0, MERGES_MAX).map((m) => `- ${short(m.sha)} ${clip(m.subject, 200)}`)),
    ...(p.merges.length > MERGES_MAX ? [`- and ${p.merges.length - MERGES_MAX} more`] : []),
  ].join("\n");
  let out = head;
  for (const part of [merges, failures]) {
    if (Buffer.byteLength(`${out}\n${part}`, "utf8") > CARD_DESCRIPTION_MAX_BYTES) continue;
    out = `${out}\n${part}`;
  }
  return out;
};

/**
 * Whether a card may be the project's open "main is red" card: not Done, not archived, and made by
 * a scheduled task's run. Its title is not what names it (review of 2026-12-10): the owner or the
 * fixing run may rename it, and an owner's own card may start with the prefix. `mainRedWrite`
 * then requires the marker line only this file writes (`MAIN_RED_OPENED_LINE`).
 */
export const isOpenMainRedCard = (c: CardRow): boolean =>
  c.createdByTaskRun !== null && c.column !== "done" && c.attention !== "cancelled";
const waiting = (c: CardRow) => c.column === "backlog" || c.column === "todo";

/**
 * Review 2026-12-14: a "main is red" card the board opened from cards' test runs (not the nightly).
 * It stores no scheduled run (`createdByTaskRun` is a scheduled task run's id), only its label, and
 * carries this opening line instead of the nightly's.
 */
export const MAIN_RED_CARDS_OPENED_LINE = "Opened by the board: the same tests fail on main and on cards' test runs";
const isOpenBoardMainRedCard = (c: CardRow): boolean =>
  c.createdByTaskRun === null && c.createdByLabel !== null && c.column !== "done" && c.attention !== "cancelled";

/**
 * The project's open "main is red" cards: the nightly's (made by a scheduled run, with its opening
 * line) and the board's (`MAIN_RED_CARDS_OPENED_LINE`), with who opened each.
 */
const openMainRedCardsBy = (projectId: string) =>
  Effect.gen(function* () {
    const out: Array<{ readonly card: CardRow; readonly by: "nightly" | "board" }> = [];
    for (const c of yield* Cards.listByProject(projectId)) {
      if (isOpenMainRedCard(c) && (yield* CardActivity.hasLine(c.id, MAIN_RED_OPENED_LINE))) out.push({ card: c, by: "nightly" });
      else if (isOpenBoardMainRedCard(c) && (yield* CardActivity.hasLine(c.id, MAIN_RED_CARDS_OPENED_LINE))) out.push({ card: c, by: "board" });
    }
    return out;
  });
/**
 * Harness 2026-12-15: the ids of the project's open "main is red" cards (the ones holding its
 * merges, as `openMainRedTitle` reads them). Empty: main is green. The engine's test-slot queue
 * puts their e2e runs first and holds other cards' Test runs while it is not empty.
 */
export const openMainRedCardIds = (projectId: string) =>
  openMainRedCardsBy(projectId).pipe(Effect.map((all): ReadonlySet<string> => new Set(all.map((o) => o.card.id))));
const openMainRedCards = (projectId: string) => openMainRedCardsBy(projectId).pipe(Effect.map((all) => all.map((o) => o.card)));

/**
 * 2026-12-11 (board steward): whether the nightly says main is red: the title of the project's open
 * "main is red" card other than `cardId` (the fixing card itself is never held for its own red),
 * or null. Review 2026-12-14: a card the board opened from cards' test runs is named as the
 * board's (`BOARD_WHY` before its title), so a held merge never says the nightly saw it.
 */
export const openMainRedTitle = (projectId: string, cardId: string) =>
  openMainRedCardsBy(projectId).pipe(
    Effect.map((all) => {
      const found = all.find((o) => o.card.id !== cardId);
      return found === undefined ? null : found.by === "board" ? `${BOARD_WHY}${found.card.title}` : found.card.title;
    }),
  );

/**
 * A red night's card write (in a transaction, under the project lock): the open "main is red"
 * card waiting in Backlog or To do gets the new title and description (and leaves Needs you); one being
 * worked on (In progress and on) gets only an activity line (its run is not rewritten under it).
 * None open: a new To do card. Returns its id, or null when the board is full.
 */
export const mainRedWrite = (p: MainRedInput) =>
  mainRedCardWrite(p).pipe(Effect.tap((out) => recordNightlyRed(p, out)));

/**
 * 2026-12-12 (outcome metrics): the red night as an outcome event, traced to the merged cards whose
 * merge commits are among the merges since main was last green (none known: not traced).
 */
const recordNightlyRed = (p: MainRedInput, out: { readonly id: string; readonly opened: boolean } | null) =>
  Effect.gen(function* () {
    const merged = yield* Outcomes.mergedCards(p.projectId);
    // A bisected batch names its one culprit; else every merge since main was last green.
    const culprits =
      p.bisect?.kind === "found"
        ? culpritsOf([p.bisect.merge.sha], merged)
        : p.lastGreen === null
          ? []
          : culpritsOf(p.merges.map((m) => m.sha), merged);
    const card = out === null ? null : Option.getOrNull(yield* Cards.get(out.id));
    yield* Outcomes.recordMainRed({
      projectId: p.projectId,
      source: "nightly",
      sha: p.sha,
      mainRedCardId: out?.id ?? null,
      cardTitle: card?.title ?? null,
      opened: out?.opened ?? false,
      culprits,
      at: p.at,
    });
  });

/**
 * Harness 2026-12-14 (card "main's test baseline is empty"): the same test failed the same way on
 * two or more cards within a few hours, and main's check says it fails on main too. Instead of
 * failing each card (they pass: red on main is not theirs), the project's one "main is red" card is
 * opened or updated, naming the test and the cards it was seen on.
 */
export interface MainRedFromCardsInput {
  readonly projectId: string;
  /** Main's commit the test was seen failing at (the baseline's). */
  readonly sha: string;
  readonly failures: ReadonlyArray<TestFailure>;
  /** The cards whose test runs hit it (this one included), at most a few named. */
  readonly cards: ReadonlyArray<{ readonly id: string; readonly title: string; readonly key?: string; readonly number?: number }>;
  readonly at: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly accountId: string;
  /** Who opened it ("Created by"): the board, never a scheduled run (review 2026-12-14). */
  readonly label: string;
}

/** How many hours back the same failure on another card counts (step 3 of the card). */
export const SAME_FAILURE_WINDOW_HOURS = 3;

/** The activity line of a red main seen on cards (exact copy). */
export const mainRedCardsLine = (count: number, sha: string, cards: number): string =>
  `Main is red at ${short(sha)}: ${count} ${count === 1 ? "test fails" : "tests fail"} on main and on ${cards} cards' test runs`;
export const mainRedCardsDescription = (p: Pick<MainRedFromCardsInput, "sha" | "failures" | "cards" | "at">): string => {
  const head = [
    `The same ${p.failures.length === 1 ? "test" : "tests"} failed the same way on ${p.cards.length} cards' test runs (${p.at.slice(0, 16).replace("T", " ")} UTC), and re-run at main's head (${p.sha}) ${p.failures.length === 1 ? "it fails" : "they fail"} there too: main is red, not the cards. Their rounds were not spent.`,
    "Fix main so these tests pass again. Never skip a test, add retries, or raise a timeout to hide a failure.",
  ].join("\n\n");
  const failures = ["", "## Failing tests", ...p.failures.map((f) => `- ${f.name} · ${firstLine(f.message)}`)].join("\n");
  const cards = ["", "## Seen on", ...p.cards.slice(0, 10).map((c) => `- ${clip(c.title, 200)} (${c.key !== undefined && (c.number ?? 1) > 0 ? c.key : c.id.slice(0, 8)})`)].join("\n");
  let out = head;
  for (const part of [failures, cards]) {
    if (Buffer.byteLength(`${out}\n${part}`, "utf8") > CARD_DESCRIPTION_MAX_BYTES) continue;
    out = `${out}\n${part}`;
  }
  return out;
};

/** The activity line on an open "main is red" card that cards' test runs saw again (exact copy). */
export const mainRedCardsSeenLine = (failures: ReadonlyArray<TestFailure>, sha: string, cards: number): string =>
  clip(`Also failing on main at ${short(sha)} and on ${cards} cards' test runs: ${failures.map((f) => f.name).join(", ")}`, MESSAGE_MAX);

/** A spec's bare name (`e2e/phase-10-audit.spec.ts` → `phase-10-audit`), lower case. */
const specStem = (spec: string): string => ((spec.split("/").at(-1) ?? spec).split(".")[0] ?? spec).toLowerCase();

/**
 * Review 2026-12-14: an open card (not Done, not archived) the owner or an agent made for main being
 * red, by its title: it starts with the prefix and names one of the failing specs. The board then
 * opens no second card beside the one already fixing it.
 */
const namesRedSpec = (c: CardRow, failures: ReadonlyArray<TestFailure>): boolean => {
  if (c.column === "done" || c.attention === "cancelled") return false;
  const title = c.title.toLowerCase();
  if (!title.startsWith(MAIN_RED_PREFIX)) return false;
  return failingSpecs(failures).some((s) => specStem(s) !== "" && title.includes(specStem(s)));
};

/**
 * The "seen on cards" write (in a transaction, under the project lock). Review 2026-12-14: an open
 * "main is red" card (the nightly's, the board's, or one whose title names a failing spec) only
 * gets an activity line: its title and description (the nightly's culprit, its other failing
 * specs) are never overwritten with this narrower sighting. None open: a new To do card, as
 * `mainRedWrite`'s, with its own copy and opening line, made by the board (no scheduled run).
 */
export const mainRedFromCardsWrite = (p: MainRedFromCardsInput) =>
  Effect.gen(function* () {
    const line = mainRedCardsSeenLine(p.failures, p.sha, p.cards.length);
    const marked = (yield* openMainRedCards(p.projectId))[0];
    const existing = marked ?? (yield* Cards.listByProject(p.projectId)).find((c) => namesRedSpec(c, p.failures));
    if (existing !== undefined) {
      yield* CardActivity.add(existing.id, line);
      return { id: existing.id, opened: false };
    }
    // 0101: the failures are what those cards' runs printed: the card is as confined as they are.
    const keepSandboxed = yield* Cards.anyConfined(p.cards.map((c) => c.id));
    return yield* mainRedCardWrite(
      {
        keepSandboxed,
        projectId: p.projectId,
        sha: p.sha,
        failures: p.failures,
        failuresOmitted: 0,
        agent: p.agent,
        model: p.model,
        permissionMode: p.permissionMode,
        accountId: p.accountId,
        createdByTask: { label: p.label, runId: null },
      },
      {
        description: mainRedCardsDescription(p),
        line: mainRedCardsLine(p.failures.length, p.sha, p.cards.length),
        opened: MAIN_RED_CARDS_OPENED_LINE,
      },
    );
  });

type MainRedCardFields = Pick<MainRedInput, "projectId" | "sha" | "failures" | "failuresOmitted" | "agent" | "model" | "permissionMode" | "accountId"> & {
  readonly createdByTask: { readonly label: string; readonly runId: string | null };
  readonly keepSandboxed?: boolean;
};

const mainRedCardWrite = (
  p: MainRedCardFields & Partial<Omit<MainRedInput, "createdByTask">>,
  copy?: { readonly description: string; readonly line: string; readonly opened: string },
) =>
  Effect.gen(function* () {
    const count = p.failures.length + p.failuresOmitted;
    const title = mainRedTitle(p.failures);
    const found = p.bisect?.kind === "found" ? p.bisect.merge.sha : null;
    const culpritCard = found === null ? null : (culpritsOf([found], yield* Outcomes.mergedCards(p.projectId))[0] ?? null);
    const description =
      copy?.description ??
      mainRedDescription(p as MainRedInput, culpritCard === null ? null : { id: culpritCard.cardId, title: culpritCard.title });
    const line = copy?.line ?? mainRedLine(count, p.sha);
    // The culprit's card hears of it (a line in its activity): the link back from the merge.
    if (found !== null && culpritCard !== null) yield* CardActivity.add(culpritCard.cardId, culpritCardLine(found));
    const open = yield* openMainRedCards(p.projectId);
    const existing = open.find(waiting) ?? open[0];
    if (existing !== undefined) {
      if (waiting(existing)) {
        if (p.keepSandboxed === true) yield* Cards.keepSandboxed(existing.id);
        yield* Cards.update(existing.id, { title, description });
        // A card still parked in Needs you by the old rule is released to the dispatcher; any other
        // attention (its run failed to start, say) stays the owner's.
        if (existing.attention === "tests-failed") yield* Cards.setAttention(existing.id, MAIN_RED_ATTENTION, null);
      }
      yield* CardActivity.add(existing.id, line);
      return { id: existing.id, opened: false };
    }
    if ((yield* Cards.countByProject(p.projectId)) >= BOARD_CARDS_MAX) return null;
    const ranks = yield* Cards.neighbours(p.projectId, "todo");
    const opened = yield* Cards.insert({
      id: randomUUID(),
      projectId: p.projectId,
      column: "todo",
      // First in To do: main being red blocks every other card's whole-suite run.
      rank: rankAt(ranks, 0),
      title,
      description,
      agent: p.agent,
      model: p.model,
      permissionMode: p.permissionMode,
      accountId: p.accountId,
      createdByTask: p.createdByTask,
      // Card fields: the harness's own cards are urgent bugs.
      ...HARNESS_CARD_FIELDS,
      ...(p.keepSandboxed === true ? { keepSandboxed: true } : {}),
    }).pipe(Effect.option);
    if (Option.isNone(opened)) return null;
    yield* CardActivity.add(opened.value.id, copy?.opened ?? MAIN_RED_OPENED_LINE);
    yield* CardActivity.add(opened.value.id, line);
    return { id: opened.value.id, opened: true };
  });
