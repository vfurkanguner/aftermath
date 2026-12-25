import { createHash, randomUUID } from "node:crypto";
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
import * as TestQuarantine from "../db/test-quarantine.js";
import { branchCandidates, quarantineName, quarantineWrite } from "./flaky-quarantine.js";
import { rankAt } from "./ranks.js";

/*
 * Flaky-test policy (owner 2026-12-09). A test run's report lists the tests that failed, then
 * passed on a retry on the same branch (`TestReport.flaky`); they never fail the run. Each is
 * recorded in the append-only flaky ledger (`test_flakes`). A test flaky `FLAKY_THRESHOLD` times
 * within `FLAKY_WINDOW_DAYS` days opens, or joins, the project's one "Flaky tests: …" Todo card,
 * with the evidence, so it gets fixed rather than retried forever.
 *
 * Both kinds of retry count: the board's adapter re-running a failed test (`flakyOnRetry`), and a
 * project's own runner retries (Playwright `retries > 0`). A test that needs either to pass is
 * flaky all the same, and retrying it forever is what the policy is against; the copy says "a
 * retry", never which one.
 *
 * The policy's card is marked by its keys (`cards.follow_up_keys`, `flaky:<name>` per test it
 * lists; `kind` stays null): which tests it covers is read from them, never from its title or its
 * `## ` headings, which the owner and agents can edit and the size limit can cut.
 *
 * A second card while the first is worked on (owner question, review 2026-12-10): a test newly over
 * the threshold while the policy's card is In progress or later opens a new Todo card rather than
 * joining a card whose run already started (its agent would not see the new test). Left as is.
 */

export const FLAKY_CARD_PREFIX = "Flaky tests: ";
/** A policy card's key per test it lists (`cards.follow_up_keys`). */
export const FLAKY_KEY_PREFIX = "flaky:";
const DAY_MS = 24 * 60 * 60_000;
/** Harness-written (unchanged since the first cards): how a card opened before the keys is recognised. */
const LEGACY_MARK = "The retry kept them from failing cards; it does not fix them.";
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

/** The `## <name>` headings of a "Flaky tests" card's description (what it shows, not what it lists). */
export const flakyCardNames = (description: string): ReadonlyArray<string> =>
  description
    .split("\n")
    .filter((l) => l.startsWith(HEADING))
    .map((l) => l.slice(HEADING.length).trim())
    .filter((n) => n !== "");

/**
 * A key holding a hash of the description the ledger last wrote on its card (review of batch 4):
 * while the card's description still hashes to it, nobody edited it and the ledger may rewrite it.
 * (Rebuilding the text from the current window could not tell: a flake that ages out changes it.)
 */
export const FLAKY_TEXT_KEY_PREFIX = "flaky-text:";
export const flakyTextKey = (description: string): string =>
  `${FLAKY_TEXT_KEY_PREFIX}${createHash("sha256").update(description).digest("hex").slice(0, 32)}`;

/** The keys that mark a policy card listing `names`; with `written`, the text the ledger wrote. */
export const flakyKeys = (names: ReadonlyArray<string>, written?: string): ReadonlyArray<string> => [
  ...names.map((n) => `${FLAKY_KEY_PREFIX}${n}`),
  ...(written === undefined ? [] : [flakyTextKey(written)]),
];

/**
 * The tests the flaky-test policy's card lists (its `flaky:` keys); empty for any other card. A
 * card opened before the keys (no keys, the policy's title and its own intro): its headings.
 */
export const flakyCardListed = (c: Pick<CardRow, "kind" | "followUpKeys" | "title" | "description">): ReadonlyArray<string> => {
  if (c.kind !== null) return [];
  const keyed = c.followUpKeys.filter((k) => k.startsWith(FLAKY_KEY_PREFIX)).map((k) => k.slice(FLAKY_KEY_PREFIX.length));
  if (keyed.length > 0) return keyed;
  return c.followUpKeys.length === 0 && c.title.startsWith(FLAKY_CARD_PREFIX) && c.description.includes(LEGACY_MARK)
    ? flakyCardNames(c.description)
    : [];
};

const evidenceLine = (f: TestFlake): string => {
  const at = f.at.slice(0, 16).replace("T", " ");
  const sha = f.sha === null ? "no sha" : f.sha.slice(0, 10);
  const message = clip((f.message.split("\n").find((l) => l.trim() !== "") ?? "").trim(), EVIDENCE_MESSAGE_MAX);
  return `- ${at} · ${sha} · “${f.cardTitle}” · ${message}`;
};

/**
 * The card's description: what to do, then one section per test with its flakes in the window
 * (newest `EVIDENCE_PER_TEST`). Tests that no longer fit the description's size limit are named in
 * a last line (the card still lists them: `flakyCardListed`).
 */
const flakyCardIntro = (): string =>
  [
    `These tests failed, then passed on a retry on the same branch (the board's re-run of a failed test, or the test runner's own retries), ${FLAKY_THRESHOLD} or more times in ${FLAKY_WINDOW_DAYS} days (the board's flaky ledger). ${LEGACY_MARK}`,
    "Make each pass the first time: find the race, the timing or the shared state it depends on, and fix that. Never skip a test, add retries, or raise a timeout to hide it.",
  ].join("\n\n");

export const flakyCardDescription = (names: ReadonlyArray<string>, flakes: ReadonlyArray<TestFlake>): string => {
  const intro = flakyCardIntro();
  let out = intro;
  for (const [index, name] of names.entries()) {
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
    if (Buffer.byteLength(`${out}\n${section}`, "utf8") > CARD_DESCRIPTION_MAX_BYTES) {
      const rest = names.slice(index);
      const more = `\n\nAlso flaky, evidence left out (the description's size limit): ${rest.join("; ")}`;
      const short = `\n\nAlso flaky, evidence left out (the description's size limit): ${rest.length} more ${rest.length === 1 ? "test" : "tests"}.`;
      for (const tail of [more, short])
        if (Buffer.byteLength(`${out}${tail}`, "utf8") <= CARD_DESCRIPTION_MAX_BYTES) return `${out}${tail}`;
      return out;
    }
    out = `${out}\n${section}`;
  }
  return out;
};

/**
 * A hand-edited policy card's description with the sections of `fresh` (tests newly over the
 * threshold) appended, its own text kept; null when there is nothing to add. Past the size limit
 * only their names are added, or nothing (the card's keys still list them).
 */
export const withSectionsOf = (
  current: string,
  fresh: ReadonlyArray<string>,
  flakes: ReadonlyArray<TestFlake>,
): string | null => {
  if (fresh.length === 0) return null;
  const sections = flakyCardDescription(fresh, flakes).slice(flakyCardIntro().length);
  for (const tail of [sections, `\n\nAlso flaky: ${fresh.join("; ")}`])
    if (Buffer.byteLength(`${current}${tail}`, "utf8") <= CARD_DESCRIPTION_MAX_BYTES) return `${current}${tail}`;
  return current;
};

/** The tests of `flakes` flaky at least `FLAKY_THRESHOLD` times, in the order first seen. */
export const overThreshold = (flakes: ReadonlyArray<TestFlake>): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const f of flakes) counts.set(f.name, (counts.get(f.name) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= FLAKY_THRESHOLD).map(([name]) => name);
};

export const windowStart = (now: Date): string => new Date(now.getTime() - FLAKY_WINDOW_DAYS * DAY_MS).toISOString();

const waiting = (c: CardRow) => c.column === "backlog" || c.column === "todo";

/** The cards whose runs showed these flakes; one deleted since counts as confined (`Cards.anyConfined`). */
const cardsOf = (flakes: ReadonlyArray<TestFlake>): ReadonlyArray<string> => flakes.flatMap((f) => (f.cardId === null ? [] : [f.cardId]));

/**
 * The database side of a test run's report (inside the run's end transaction): its flaky tests go
 * into the ledger, and the card's activity says how many. Those now at the threshold open the
 * project's one "Flaky tests: …" Todo card, or join it while it still waits (Backlog or Todo); one
 * it already lists has its evidence refreshed. A test already on a card being worked on (In
 * progress and on) is left to it. Flakes from before the latest Done policy card that listed a
 * test (its fix) do not count for it. Returns the flaky card's id when one was opened or changed,
 * else null.
 *
 * `all`: every flaky test of the run (the kept report lists at most `TEST_FAILURES_KEPT_MAX`;
 * `reportFlakyAll`), so none past the cap misses the ledger; default the report's list.
 */
export const flakyLedgerWrite = (
  card: CardRow,
  runId: string,
  report: TestReport,
  now: Date = new Date(),
  all: ReadonlyArray<{ readonly name: string; readonly message: string }> = report.flaky ?? [],
) =>
  Effect.gen(function* () {
    if (all.length === 0) return null;
    const at = now.toISOString();
    yield* TestFlakes.add(
      all.map((f) => ({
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
    yield* CardActivity.add(card.id, flakyRunLine(Math.max(all.length, (report.flaky?.length ?? 0) + (report.flakyOmitted ?? 0))));
    const since = windowStart(now);

    // Automatic quarantine (owner 2026-12-13): flaky on 2 branches within 24 h → quarantined, with
    // its own fix card (flaky-quarantine.ts). A quarantined test leaves this policy's card to it.
    const names = [...new Set(all.map((f) => f.name))];
    const seen = yield* TestFlakes.since(card.projectId, since, names);
    // 0101: names and messages are what those cards' runs printed: a card made from them is as confined.
    const keepSandboxed = yield* Cards.anyConfined([card.id, ...cardsOf(seen)]);
    const auto = yield* quarantineWrite(
      card.projectId,
      branchCandidates(seen, now),
      { agent: card.agent, model: card.model, permissionMode: card.permissionMode, accountId: card.accountId, keepSandboxed },
      now,
    );
    const quarantined = new Set((yield* TestQuarantine.list(card.projectId)).map((q) => q.name));
    const notQuarantined = (n: string) => !quarantined.has(quarantineName(n) ?? n);
    const fixCard = auto.opened[0] ?? null;

    const policyCards = (yield* Cards.listByProject(card.projectId))
      .map((c) => ({ card: c, listed: flakyCardListed(c) }))
      .filter((c) => c.listed.length > 0);
    // When each test's latest Done policy card got there (its fix): flakes before it were its
    // evidence, not new ones (`updatedAt`: a Done card is rarely changed after its move).
    const fixedAt = new Map<string, string>();
    for (const { card: c, listed } of policyCards)
      if (c.column === "done")
        for (const n of listed) if ((fixedAt.get(n) ?? "") < c.updatedAt) fixedAt.set(n, c.updatedAt);
    const sinceFix = (flakes: ReadonlyArray<TestFlake>) => flakes.filter((f) => f.at > (fixedAt.get(f.name) ?? ""));

    const over = overThreshold(sinceFix(yield* TestFlakes.since(card.projectId, since, names))).filter(notQuarantined);
    if (over.length === 0) return fixCard;

    const open = policyCards.filter(({ card: c }) => c.column !== "done" && c.attention !== "cancelled");
    const covered = new Set(open.filter(({ card: c }) => !waiting(c)).flatMap((c) => c.listed));
    const target = open.find(({ card: c }) => waiting(c));
    const listed = target?.listed ?? [];
    const fresh = over.filter((n) => !covered.has(n) && !listed.includes(n));

    if (target !== undefined) {
      // A listed test that flaked again: its evidence is refreshed, with no "added" line.
      if (fresh.length === 0 && !over.some((n) => listed.includes(n))) return fixCard;
      const names = [...listed, ...fresh];
      const flakes = sinceFix(yield* TestFlakes.since(card.projectId, since, names));
      // Review of batch 4: the description is rewritten only while it is still the text the ledger
      // last wrote (its hash key). Once the owner or an agent edited it, their text stays: a repeat
      // flake changes nothing, a new test's section is appended (and the card stays theirs).
      // A card written before the hash key: the old check, the same text without this run's flakes.
      const stamped = target.card.followUpKeys.some((k) => k.startsWith(FLAKY_TEXT_KEY_PREFIX));
      const ours = stamped
        ? target.card.followUpKeys.includes(flakyTextKey(target.card.description))
        : target.card.description === flakyCardDescription(listed, flakes.filter((f) => f.runId !== runId));
      const description = ours ? flakyCardDescription(names, flakes) : withSectionsOf(target.card.description, fresh, flakes);
      if (description === null) return fixCard;
      if (yield* Cards.anyConfined([card.id, ...cardsOf(flakes)])) yield* Cards.keepSandboxed(target.card.id);
      yield* Cards.update(target.card.id, { title: flakyCardTitle(names), description });
      // Not ours: the old (now unmatched) stamp stays, so the card stays the owner's.
      const stale = target.card.followUpKeys.filter((k) => k.startsWith(FLAKY_TEXT_KEY_PREFIX));
      if (ours || fresh.length > 0)
        yield* Cards.setFollowUpKeys(target.card.id, ours ? flakyKeys(names, description) : [...flakyKeys(names), ...stale]);
      if (fresh.length > 0) yield* CardActivity.add(target.card.id, flakyCardUpdatedLine(fresh));
      return target.card.id;
    }
    if (fresh.length === 0) return fixCard;
    if ((yield* Cards.countByProject(card.projectId)) >= BOARD_CARDS_MAX) return fixCard;
    const flakes = sinceFix(yield* TestFlakes.since(card.projectId, since, fresh));
    const description = flakyCardDescription(fresh, flakes);
    const ranks = yield* Cards.neighbours(card.projectId, "todo");
    const opened = yield* Cards.insert({
      id: randomUUID(),
      projectId: card.projectId,
      column: "todo",
      rank: rankAt(ranks, ranks.length),
      title: flakyCardTitle(fresh),
      description,
      agent: card.agent,
      model: card.model,
      permissionMode: card.permissionMode,
      accountId: card.accountId,
      followUpKeys: flakyKeys(fresh, description),
      keepSandboxed,
    }).pipe(Effect.option);
    if (Option.isNone(opened)) return fixCard;
    yield* CardActivity.add(opened.value.id, FLAKY_CARD_OPENED_LINE);
    return opened.value.id;
  });

/** The Test column's badge: distinct tests flaky in the project's window (0: no badge). */
export const flakyCount = (projectId: string, now: Date = new Date()) => TestFlakes.distinctSince(projectId, windowStart(now));

/**
 * In how many ms the project's oldest flake in the window leaves it, so the badge may change with
 * nothing else on the board changing (null: no flake in the window).
 */
export const flakyBadgeExpiresInMs = (projectId: string, now: Date = new Date()) =>
  TestFlakes.oldestSince(projectId, windowStart(now)).pipe(
    Effect.map((oldest) =>
      oldest === null ? null : Math.max(0, Date.parse(oldest) + FLAKY_WINDOW_DAYS * DAY_MS - now.getTime()),
    ),
  );
