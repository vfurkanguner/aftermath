import { randomUUID } from "node:crypto";
import {
  type AgentId,
  BOARD_CARDS_MAX,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_TITLE_MAX,
  FLAKY_FIX_CARD_PREFIX,
  FLAKY_QUARANTINE_BRANCHES,
  FLAKY_QUARANTINE_WINDOW_HOURS,
  type PermissionMode,
  type QuarantinedTest,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import type { TestFlake } from "../db/test-flakes.js";
import * as TestQuarantine from "../db/test-quarantine.js";
import type { QuarantineRow, QuarantineSource } from "../db/test-quarantine.js";
import { readTestSettings } from "./e2e-config.js";
import { rankAt } from "./ranks.js";

/*
 * Automatic quarantine (owner 2026-12-13). Flaky and red-on-main tests failed many cards' runs on
 * 2026-12-13; flaky-test cards were opened by hand. Now:
 * - A test that failed, then passed on a retry, in runs of `FLAKY_QUARANTINE_BRANCHES` different
 *   branches (cards) within `FLAKY_QUARANTINE_WINDOW_HOURS` (the flaky ledger), or that failed on
 *   main and passed when re-run there (the nightly's flaky tests), is quarantined: a row of
 *   `test_quarantine`, with the reason and the run ids.
 * - Every suite the board runs is told the list (`E2E_QUARANTINE_AUTO`, scripts/board-e2e merges it
 *   with e2e/quarantine.json): quarantined tests still run and are reported, apart, never blocking.
 * - Each quarantined test gets one "Flaky: <spec › test>" fix card (low priority; affected tests
 *   only), deduplicated by the test's name (`flaky-fix:<name>` key): quarantine alone would lose the
 *   coverage (GitLab's and Airtable's lesson), so the test also gets an owner and a fix.
 * - A test leaves quarantine after the project's `quarantineReleaseAfter` (default 5) passes on main
 *   in a row (the nightly): a failure or a flaky pass there starts the count again.
 * The rules are pure; the writes run in the caller's transaction.
 */

const HOUR_MS = 60 * 60_000;
export const FIX_KEY_PREFIX = "flaky-fix:";
export const fixKey = (name: string): string => `${FIX_KEY_PREFIX}${name}`;
const NAME_SEPARATOR = " › ";
const RUN_IDS_MAX = 10;
/** At most this many tests go to a suite (the env var stays small). */
export const QUARANTINE_ENV_MAX = 100;

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * A ledger name (`<file> › … › <title>`, as the kept report names it) as the quarantine list's
 * `{ spec, title }`: the spec file's name and the last title. Null when it is not an e2e spec's
 * test, or its name was clipped (it could not be matched).
 */
export const splitName = (name: string): { readonly spec: string; readonly title: string } | null => {
  if (name.endsWith("…")) return null;
  const parts = name.split(NAME_SEPARATOR);
  if (parts.length < 2) return null;
  const spec = (parts[0] ?? "").split("/").pop() ?? "";
  const title = (parts.at(-1) ?? "").trim();
  if (!/\.spec\.ts$/.test(spec) || title === "") return null;
  return { spec, title };
};

/** The name the quarantine uses for a test: `spec › title` (the spec's file name, its last title). */
export const quarantineName = (name: string): string | null => {
  const s = splitName(name);
  return s === null ? null : `${s.spec}${NAME_SEPARATOR}${s.title}`;
};

export interface QuarantineCandidate {
  readonly name: string;
  readonly reason: string;
  readonly source: QuarantineSource;
  readonly runIds: ReadonlyArray<string>;
}

export const branchesReason = (branches: number): string =>
  `failed, then passed on retry, on ${branches} branches within ${FLAKY_QUARANTINE_WINDOW_HOURS} h`;
export const MAIN_REASON = "failed on main, passed when re-run";

/**
 * The tests of the ledger (the project's flakes) flaky on `FLAKY_QUARANTINE_BRANCHES` or more
 * branches within the `FLAKY_QUARANTINE_WINDOW_HOURS` before `now`, in the order first seen. A
 * branch is a card (a flake with no card counts as its own run).
 */
export const branchCandidates = (flakes: ReadonlyArray<TestFlake>, now: Date): ReadonlyArray<QuarantineCandidate> => {
  const since = new Date(now.getTime() - FLAKY_QUARANTINE_WINDOW_HOURS * HOUR_MS).toISOString();
  const byName = new Map<string, { branches: Set<string>; runIds: string[] }>();
  for (const f of flakes) {
    if (f.at < since) continue;
    const name = quarantineName(f.name);
    if (name === null) continue;
    const entry = byName.get(name) ?? { branches: new Set<string>(), runIds: [] };
    entry.branches.add(f.cardId ?? `run:${f.runId ?? f.at}`);
    if (f.runId !== null && !entry.runIds.includes(f.runId)) entry.runIds.push(f.runId);
    byName.set(name, entry);
  }
  return [...byName]
    .filter(([, e]) => e.branches.size >= FLAKY_QUARANTINE_BRANCHES)
    .map(([name, e]) => ({ name, reason: branchesReason(e.branches.size), source: "branches" as const, runIds: e.runIds.slice(-RUN_IDS_MAX) }));
};

/** The nightly's flaky tests (failed on main, passed when re-run there): each is a candidate. */
export const mainCandidates = (flaky: ReadonlyArray<{ readonly name: string }>, runId: string): ReadonlyArray<QuarantineCandidate> => {
  const seen = new Set<string>();
  const out: QuarantineCandidate[] = [];
  for (const f of flaky) {
    const name = quarantineName(f.name);
    if (name === null || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, reason: MAIN_REASON, source: "main", runIds: [runId] });
  }
  return out;
};

/**
 * After a run on main: each quarantined test's passes on main in a row. A pass counts one more; a
 * failure or a flaky pass sets it back to 0; a test the run did not run keeps its count. At
 * `releaseAfter` it is released.
 */
export const releaseStep = (
  rows: ReadonlyArray<Pick<QuarantineRow, "name" | "cleanOnMain">>,
  statusOf: ReadonlyMap<string, QuarantinedTest["status"]>,
  releaseAfter: number,
): { readonly counts: ReadonlyArray<{ readonly name: string; readonly clean: number }>; readonly released: ReadonlyArray<string> } => {
  const counts: Array<{ name: string; clean: number }> = [];
  const released: string[] = [];
  for (const r of rows) {
    const status = statusOf.get(r.name) ?? "not-run";
    const clean = status === "not-run" ? r.cleanOnMain : status === "passed" ? r.cleanOnMain + 1 : 0;
    if (clean >= releaseAfter) released.push(r.name);
    else counts.push({ name: r.name, clean });
  }
  return { counts, released };
};

/**
 * The tests a card's `flaky-fix:` keys name (`spec › title`): a "Flaky: …" fix card's own tests,
 * which its Test stage repeats alone (harness 2026-12-15). None: not such a card.
 */
export const flakyFixTests = (followUpKeys: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(followUpKeys.filter((k) => k.startsWith(FIX_KEY_PREFIX)).map((k) => k.slice(FIX_KEY_PREFIX.length))),
];

/** What a fix card's test report says of the run, as the proof reads it (`TestReport`'s fields). */
export interface FlakyProofReport {
  readonly failed: number;
  readonly flaky?: ReadonlyArray<unknown>;
  readonly repeated?: ReadonlyArray<{ readonly name: string; readonly runs: number; readonly passed: number }>;
}

/**
 * Whether a flaky fix card's run proved its fix (harness 2026-12-15, review): nothing failed,
 * nothing passed only on a retry, and each of its tests ran at least `each` times in that run,
 * every time passing on its first attempt. The count is the test's own (`TestReport.repeated`),
 * never the run's total of passed tests: a run that left the test out (renamed, or not runnable
 * here) proves nothing however many other tests passed.
 */
export const flakyFixProven = (report: FlakyProofReport, tests: ReadonlyArray<string>, each: number): boolean =>
  tests.length > 0 &&
  report.failed === 0 &&
  (report.flaky?.length ?? 0) === 0 &&
  tests.every((name) => {
    const r = report.repeated?.find((x) => x.name === name);
    return r !== undefined && r.runs >= Math.max(1, each) && r.passed === r.runs;
  });

/** The card's activity line when its merge carried a proven fix (exact copy). */
export const flakyFixProofLine = (names: ReadonlyArray<string>, each: number): string =>
  `Flaky test fix merged: ${names.join("; ")} passed ${each} times in a row here; it leaves quarantine after its next clean run on main`;

/**
 * A flaky fix card's proof feeds the quarantine (harness 2026-12-15), applied when the card
 * merges (review: a card sent back or never merged must not shorten its test's release): each of
 * its tests still quarantined is one clean run on main short of release, so the first clean run on
 * main with the fix releases it. Released at once, the next branches cut before the fix reached
 * them would block on it again. `report`: the card's newest test report. Returns the tests counted.
 */
export const flakyFixProofWrite = (
  card: { readonly id: string; readonly projectId: string; readonly followUpKeys: ReadonlyArray<string> },
  report: FlakyProofReport,
  p: { readonly each: number; readonly releaseAfter: number },
) =>
  Effect.gen(function* () {
    const tests = flakyFixTests(card.followUpKeys);
    if (!flakyFixProven(report, tests, p.each)) return [] as ReadonlyArray<string>;
    const rows = yield* TestQuarantine.list(card.projectId);
    const counted: string[] = [];
    for (const name of tests) {
      const row = rows.find((r) => r.name === name);
      if (row === undefined) continue;
      const clean = Math.max(row.cleanOnMain, p.releaseAfter - 1);
      if (clean !== row.cleanOnMain) yield* TestQuarantine.setCleanOnMain(card.projectId, name, clean);
      counted.push(name);
    }
    if (counted.length > 0) yield* CardActivity.add(card.id, flakyFixProofLine(counted, p.each));
    return counted as ReadonlyArray<string>;
  });

/**
 * The merge queue's hook for a merged card (harness 2026-12-15): when it is a "Flaky: …" fix
 * card, its newest stored test report (`CardRuns.latestTestReport`) and the project's repeat and
 * release settings feed `flakyFixProofWrite`. The card row is read here, at the merge, never
 * passed in: its `flaky-fix:` keys are the stored ones. Returns the tests counted.
 */
export const flakyFixMergedWrite = (cardId: string) =>
  Effect.gen(function* () {
    const card = yield* Cards.get(cardId);
    if (Option.isNone(card) || flakyFixTests(card.value.followUpKeys).length === 0) return [] as ReadonlyArray<string>;
    const report = yield* CardRuns.latestTestReport(cardId);
    if (Option.isNone(report)) return [] as ReadonlyArray<string>;
    const settings = yield* readTestSettings(card.value.projectId);
    return yield* flakyFixProofWrite(card.value, report.value, { each: settings.flakyRepeat, releaseAfter: settings.quarantineReleaseAfter });
  });

/** The list less the tests a card's `flaky-fix:` keys name: that fix card's runs count its test. */
export const withoutFixedBy = <R extends { readonly name: string }>(rows: ReadonlyArray<R>, followUpKeys: ReadonlyArray<string>): ReadonlyArray<R> => {
  const fixing = new Set(followUpKeys.filter((k) => k.startsWith(FIX_KEY_PREFIX)).map((k) => k.slice(FIX_KEY_PREFIX.length)));
  return fixing.size === 0 ? rows : rows.filter((r) => !fixing.has(r.name));
};

/** What a suite is told (`E2E_QUARANTINE_AUTO`): the list as scripts/board-e2e reads it. */
export const autoQuarantineJson = (rows: ReadonlyArray<QuarantineRow>): string =>
  JSON.stringify(
    rows.slice(0, QUARANTINE_ENV_MAX).flatMap((r) => {
      const s = splitName(r.name);
      return s === null ? [] : [{ spec: s.spec, title: s.title, reason: r.reason, since: r.since.slice(0, 10), runIds: r.runIds }];
    }),
  );

// ---------------------------------------------------------------- the fix card

export const fixCardTitle = (name: string): string => clip(`${FLAKY_FIX_CARD_PREFIX}${name}`, CARD_TITLE_MAX);

export const FIX_CARD_OPENED_LINE = "Opened by the automatic quarantine: the test is quarantined until it is fixed";
export const quarantinedLine = (name: string, reason: string): string => `Quarantined ${name}: ${reason}`;

export const fixCardDescription = (c: QuarantineCandidate): string => {
  const s = splitName(c.name);
  const text = [
    `The board quarantined \`${c.name}\`: it ${c.reason}. It still runs in every test run, reported apart, but it no longer blocks a card. Quarantine alone loses its coverage: this card is its fix.`,
    `Runs that showed it: ${c.runIds.length === 0 ? "(none recorded)" : c.runIds.join(", ")}.`,
    "Make it pass the first time: find the race, the timing or the shared state it depends on, and fix that. Never skip the test, add retries, or raise a timeout to hide it.",
    `Run only the affected tests: this test${s === null ? "" : ` (\`e2e/${s.spec}\`, \`--grep "${s.title}"\`)`} and those your change selects. Never ask for the whole suite. Repeat it to show it is stable ("run it 5×").`,
    "In this card's own test runs the test is not quarantined: it counts, so it must pass for the card to reach Done.",
    "It leaves quarantine by itself once it passed on main enough times in a row (the project's test settings).",
  ].join("\n\n");
  return Buffer.byteLength(text, "utf8") <= CARD_DESCRIPTION_MAX_BYTES ? text : clip(text, CARD_DESCRIPTION_MAX_BYTES / 4);
};

export interface FixCardTemplate {
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly accountId: string;
  readonly createdByTask?: { readonly label: string; readonly runId: string };
  /** 0101: the test's name comes from a confined card's run (`Cards.anyConfined`). */
  readonly keepSandboxed?: boolean;
}

/**
 * The test's fix card: none is opened while a card for that test is still open (any column but
 * Done: a cancelled one is the owner's call; it is told instead). Returns the card opened, else null.
 * `cards`: the project's cards, kept up to date across calls.
 */
const ensureFixCard = (
  projectId: string,
  c: QuarantineCandidate,
  template: FixCardTemplate,
  cards: { list: ReadonlyArray<Cards.CardRow> | null },
  line: string,
) =>
  Effect.gen(function* () {
    cards.list ??= yield* Cards.listByProject(projectId);
    const open = cards.list.find((k) => k.column !== "done" && k.followUpKeys.includes(fixKey(c.name)));
    if (open !== undefined) {
      yield* CardActivity.add(open.id, line);
      return null;
    }
    if ((yield* Cards.countByProject(projectId)) >= BOARD_CARDS_MAX) return null;
    const ranks = yield* Cards.neighbours(projectId, "todo");
    const card = yield* Cards.insert({
      id: randomUUID(),
      projectId,
      column: "todo",
      rank: rankAt(ranks, ranks.length),
      title: fixCardTitle(c.name),
      description: fixCardDescription(c),
      agent: template.agent,
      model: template.model,
      permissionMode: template.permissionMode,
      accountId: template.accountId,
      ...(template.createdByTask === undefined ? {} : { createdByTask: template.createdByTask }),
      ...(template.keepSandboxed === true ? { keepSandboxed: true } : {}),
      followUpKeys: [fixKey(c.name)],
      priority: "low",
      cardType: "bug",
    }).pipe(Effect.option);
    if (Option.isNone(card)) return null;
    cards.list = [...cards.list, card.value];
    yield* CardActivity.add(card.value.id, FIX_CARD_OPENED_LINE);
    yield* CardActivity.add(card.value.id, line);
    return card.value.id;
  });

/**
 * Quarantines the candidates the project has not quarantined yet, and opens each one's fix card in
 * To do (`ensureFixCard`); an already quarantined one that never got its card gets it then. Returns
 * the newly quarantined names and the cards opened.
 */
export const quarantineWrite = (
  projectId: string,
  candidates: ReadonlyArray<QuarantineCandidate>,
  template: FixCardTemplate,
  now: Date = new Date(),
) =>
  Effect.gen(function* () {
    const quarantined: string[] = [];
    const opened: string[] = [];
    const cards = { list: null as ReadonlyArray<Cards.CardRow> | null };
    let rows: ReadonlyArray<QuarantineRow> | null = null;
    for (const c of candidates) {
      const added = yield* TestQuarantine.add({
        projectId,
        name: c.name,
        reason: c.reason,
        source: c.source,
        runIds: c.runIds,
        since: now.toISOString(),
      });
      if (!added) {
        // Review 2026-12-14: quarantined earlier but its fix card could not be opened (the board was
        // full, or the insert failed): it gets one now. Only when this quarantine never had one (a
        // card created since the row was written): a Done card with the window's older flakes is not
        // reopened (main's still-failing path covers that), and an open one is not told again on
        // every flake. A card from an earlier quarantine, before a release, does not count.
        rows ??= yield* TestQuarantine.list(projectId);
        const since = rows.find((r) => r.name === c.name)?.since ?? "";
        cards.list ??= yield* Cards.listByProject(projectId);
        if (cards.list.some((k) => k.followUpKeys.includes(fixKey(c.name)) && k.createdAt >= since)) continue;
        const id = yield* ensureFixCard(projectId, c, template, cards, quarantinedLine(c.name, c.reason));
        if (id !== null) opened.push(id);
        continue;
      }
      quarantined.push(c.name);
      const id = yield* ensureFixCard(projectId, c, template, cards, quarantinedLine(c.name, c.reason));
      if (id !== null) opened.push(id);
    }
    return { quarantined, opened };
  });

export const STILL_FAILING_REASON = "still fails on main while quarantined, and no fix card is open";
export const stillFailingLine = (name: string, runId: string): string => `Still failing on main (run ${runId}): ${name}`;

/**
 * After a run on main (the nightly): its flaky tests are quarantined (with their fix cards), each
 * quarantined test it ran counts toward its release (`releaseStep`), and one that still failed there
 * keeps an open fix card.
 */
export const mainQuarantineWrite = (p: {
  readonly projectId: string;
  readonly runId: string;
  readonly flaky: ReadonlyArray<{ readonly name: string }>;
  readonly quarantine: ReadonlyArray<QuarantinedTest>;
  readonly releaseAfter: number;
  readonly template: FixCardTemplate;
  readonly now?: Date;
}) =>
  Effect.gen(function* () {
    const rows = yield* TestQuarantine.list(p.projectId);
    const statusOf = new Map<string, QuarantinedTest["status"]>();
    for (const q of p.quarantine) {
      const name = quarantineName(q.name) ?? q.name;
      statusOf.set(name, q.status);
    }
    const step = releaseStep(rows, statusOf, p.releaseAfter);
    for (const c of step.counts) yield* TestQuarantine.setCleanOnMain(p.projectId, c.name, c.clean);
    for (const name of step.released) yield* TestQuarantine.remove(p.projectId, name);
    const written = yield* quarantineWrite(p.projectId, mainCandidates(p.flaky, p.runId), p.template, p.now);
    // Review 2026-12-13: a quarantined test that still fails (or flakes) on main keeps an owner. Its
    // fix card, if open, is told; if the last one is Done (or none is left), a new one is opened.
    const cards = { list: null as ReadonlyArray<Cards.CardRow> | null };
    const opened = [...written.opened];
    for (const r of rows) {
      const status = statusOf.get(r.name);
      if (status !== "failed" && status !== "flaky") continue;
      const id = yield* ensureFixCard(
        p.projectId,
        { name: r.name, reason: `${r.reason}; ${STILL_FAILING_REASON}`, source: r.source, runIds: [...r.runIds, p.runId].slice(-RUN_IDS_MAX) },
        p.template,
        cards,
        stillFailingLine(r.name, p.runId),
      );
      if (id !== null) opened.push(id);
    }
    return { ...written, opened, released: step.released };
  });
