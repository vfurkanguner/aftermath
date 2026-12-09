import { randomUUID } from "node:crypto";
import {
  BOARD_CARDS_MAX,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_TITLE_MAX,
  FLAKY_THRESHOLD,
  FLAKY_WINDOW_DAYS,
  type TestReport,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as TestFlakes from "../db/test-flakes.js";
import type { TestFlake } from "../db/test-flakes.js";
import { rankAt } from "./ranks.js";

/*
 * Flaky-test policy (owner 2026-12-09). A test run's report lists the tests that failed, then
 * passed on their retry on the same branch (`TestReport.flaky`); they never fail the run. Each is
 * recorded in the append-only flaky ledger (`test_flakes`). A test flaky `FLAKY_THRESHOLD` times
 * within `FLAKY_WINDOW_DAYS` days opens, or joins, the project's one "Flaky tests: …" Todo card,
 * with the evidence, so it gets fixed rather than retried forever.
 */

export const FLAKY_CARD_PREFIX = "Flaky tests: ";
const DAY_MS = 24 * 60 * 60_000;
/** Evidence lines per test in the card (the newest). */
const EVIDENCE_PER_TEST = 10;
const EVIDENCE_MESSAGE_MAX = 200;
const HEADING = "## ";

/** The card's activity line for a run with flaky tests (exact copy). */
export const flakyRunLine = (count: number): string =>
  `${count} flaky ${count === 1 ? "test" : "tests"} (failed, then passed on retry): not counted as failures`;
export const FLAKY_CARD_OPENED_LINE = `Opened by the flaky-test policy: flaky ${FLAKY_THRESHOLD}+ times in ${FLAKY_WINDOW_DAYS} days`;
export const flakyCardUpdatedLine = (names: ReadonlyArray<string>): string => `Flaky tests added: ${names.join("; ")}`;

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** A test's title (the last part of `spec › … › title`): short enough for a card title. */
const titleOf = (name: string): string => name.split(" › ").at(-1) ?? name;

/** The card's title: `Flaky tests: <test titles>`, clipped to the board's limit. */
export const flakyCardTitle = (names: ReadonlyArray<string>): string =>
  clip(`${FLAKY_CARD_PREFIX}${names.map(titleOf).join(", ")}`, CARD_TITLE_MAX);

/** The tests a "Flaky tests" card is about: its `## <name>` headings. */
export const flakyCardNames = (description: string): ReadonlyArray<string> =>
  description
    .split("\n")
    .filter((l) => l.startsWith(HEADING))
    .map((l) => l.slice(HEADING.length).trim())
    .filter((n) => n !== "");

const evidenceLine = (f: TestFlake): string => {
  const at = f.at.slice(0, 16).replace("T", " ");
  const sha = f.sha === null ? "no sha" : f.sha.slice(0, 10);
  const message = clip((f.message.split("\n").find((l) => l.trim() !== "") ?? "").trim(), EVIDENCE_MESSAGE_MAX);
  return `- ${at} · ${sha} · “${f.cardTitle}” · ${message}`;
};

/**
 * The card's description: what to do, then one section per test with its flakes in the window
 * (newest `EVIDENCE_PER_TEST`). Tests that no longer fit the description's size limit are left out.
 */
export const flakyCardDescription = (names: ReadonlyArray<string>, flakes: ReadonlyArray<TestFlake>): string => {
  const intro = [
    `These tests failed, then passed when re-run once on the same branch, ${FLAKY_THRESHOLD} or more times in ${FLAKY_WINDOW_DAYS} days (the board's flaky ledger). The retry kept them from failing cards; it does not fix them.`,
    "Make each pass the first time: find the race, the timing or the shared state it depends on, and fix that. Never skip a test, add retries, or raise a timeout to hide it.",
  ].join("\n\n");
  let out = intro;
  for (const name of names) {
    const own = flakes.filter((f) => f.name === name);
    const lines = own.slice(-EVIDENCE_PER_TEST).map(evidenceLine);
    const section = [
      "",
      `${HEADING}${name}`,
      own.length === 0
        ? `Not flaky in the last ${FLAKY_WINDOW_DAYS} days.`
        : `Flaky ${own.length} ${own.length === 1 ? "time" : "times"} in the last ${FLAKY_WINDOW_DAYS} days:`,
      ...lines,
    ].join("\n");
    if (Buffer.byteLength(`${out}\n${section}`, "utf8") > CARD_DESCRIPTION_MAX_BYTES) break;
    out = `${out}\n${section}`;
  }
  return out;
};

/** The tests of `flakes` flaky at least `FLAKY_THRESHOLD` times, in the order first seen. */
export const overThreshold = (flakes: ReadonlyArray<TestFlake>): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const f of flakes) counts.set(f.name, (counts.get(f.name) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= FLAKY_THRESHOLD).map(([name]) => name);
};

export const windowStart = (now: Date): string => new Date(now.getTime() - FLAKY_WINDOW_DAYS * DAY_MS).toISOString();

const isOpenFlakyCard = (c: CardRow) =>
  c.title.startsWith(FLAKY_CARD_PREFIX) && c.column !== "done" && c.attention !== "cancelled";
const waiting = (c: CardRow) => c.column === "backlog" || c.column === "todo";

/**
 * The database side of a test run's report (inside the run's end transaction): its flaky tests go
 * into the ledger, and the card's activity says how many. Those now at the threshold open the
 * project's one "Flaky tests: …" Todo card, or join it while it still waits (Backlog or Todo). A
 * test already on a card being worked on (In progress and on) is left to it. Returns the flaky
 * card's id when one was opened or changed, else null.
 */
export const flakyLedgerWrite = (card: CardRow, runId: string, report: TestReport, now: Date = new Date()) =>
  Effect.gen(function* () {
    const flaky = report.flaky ?? [];
    if (flaky.length === 0) return null;
    const at = now.toISOString();
    yield* TestFlakes.add(
      flaky.map((f) => ({
        projectId: card.projectId,
        cardId: card.id,
        cardTitle: card.title,
        runId,
        name: f.name,
        message: f.message,
        sha: report.commit ?? null,
        at,
      })),
    );
    yield* CardActivity.add(card.id, flakyRunLine(flaky.length + (report.flakyOmitted ?? 0)));
    const since = windowStart(now);
    const over = overThreshold(yield* TestFlakes.since(card.projectId, since, [...new Set(flaky.map((f) => f.name))]));
    if (over.length === 0) return null;

    const open = (yield* Cards.listByProject(card.projectId)).filter(isOpenFlakyCard);
    const covered = new Set(open.filter((c) => !waiting(c)).flatMap((c) => flakyCardNames(c.description)));
    const target = open.find(waiting);
    const listed = new Set(target === undefined ? [] : flakyCardNames(target.description));
    const fresh = over.filter((n) => !covered.has(n) && !listed.has(n));
    if (fresh.length === 0) return null;

    if (target !== undefined) {
      const names = [...listed, ...fresh];
      const flakes = yield* TestFlakes.since(card.projectId, since, names);
      yield* Cards.update(target.id, { title: flakyCardTitle(names), description: flakyCardDescription(names, flakes) });
      yield* CardActivity.add(target.id, flakyCardUpdatedLine(fresh));
      return target.id;
    }
    if ((yield* Cards.countByProject(card.projectId)) >= BOARD_CARDS_MAX) return null;
    const flakes = yield* TestFlakes.since(card.projectId, since, fresh);
    const ranks = yield* Cards.neighbours(card.projectId, "todo");
    const opened = yield* Cards.insert({
      id: randomUUID(),
      projectId: card.projectId,
      column: "todo",
      rank: rankAt(ranks, ranks.length),
      title: flakyCardTitle(fresh),
      description: flakyCardDescription(fresh, flakes),
      agent: card.agent,
      model: card.model,
      permissionMode: card.permissionMode,
      accountId: card.accountId,
    }).pipe(Effect.option);
    if (Option.isNone(opened)) return null;
    yield* CardActivity.add(opened.value.id, FLAKY_CARD_OPENED_LINE);
    return opened.value.id;
  });

/** The Test column's badge: distinct tests flaky in the project's window (0: no badge). */
export const flakyCount = (projectId: string, now: Date = new Date()) => TestFlakes.distinctSince(projectId, windowStart(now));
