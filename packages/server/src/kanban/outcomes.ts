import {
  type BoardOutcomes,
  type BrokeLaterCard,
  type BugAfterMerge,
  type CardMetrics,
  type FindingOutcome,
  type FindingOutcomeCounts,
  REVIEW_SEVERITIES,
  type ReviewSeverity,
} from "@aftermath/contracts";

/*
 * 2026-12-12 (review precision and outcome metrics). Review comments are subjective, so the board
 * also measures outcomes: main red after a merge (the nightly's whole suite, a merge check that
 * fails on main alone), "main is red" cards opened, merged cards that later needed a fix-forward or
 * a revert, and what each follow-up finding came to (fixed, or skipped and why). Pure: the rows
 * come from `db/outcomes.ts`.
 */

/** Where an approve's open finding went: a follow-up card, or the reviewed card's progress note (nits). */
export type FindingRoute = "follow-up" | "note";

/** One `review_findings` row. */
export interface FindingRow {
  readonly id: string;
  readonly severity: ReviewSeverity;
  readonly route: FindingRoute;
  /** When the approve left it open (ISO). */
  readonly at: string;
  readonly outcome: FindingOutcome | null;
}

/** A merged card a red event was traced to (its `merged_sha` is among the merges since main was last green). */
export interface Culprit {
  readonly cardId: string;
  readonly title: string;
}

/** One `main_red_events` row: main found red after a merge. */
export interface MainRedEvent {
  readonly at: string;
  readonly source: "nightly" | "merge-check";
  readonly sha: string;
  /** The nightly opened a new "main is red" card for it. */
  readonly opened: boolean;
  /** The nightly's "main is red" card's title, when it has one. */
  readonly cardTitle: string | null;
  /** Card fields: that card's id, when it has one (its bug is traced to `culprits`). Absent: unknown. */
  readonly mainRedCardId?: string | null;
  readonly culprits: ReadonlyArray<Culprit>;
}

const ms = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
/** In the half-open window (since, until]; a null bound is open. */
const inPeriod = (iso: string | null, since: number | null, until: number | null): boolean => {
  const t = ms(iso);
  if (t === null) return false;
  return (since === null || t > since) && (until === null || t <= until);
};
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Per severity, blocker → nit: what the period's findings came to. */
export const findingCounts = (rows: ReadonlyArray<FindingRow>): ReadonlyArray<FindingOutcomeCounts> =>
  REVIEW_SEVERITIES.map((severity) => {
    const mine = rows.filter((r) => r.severity === severity);
    const followUp = mine.filter((r) => r.route === "follow-up");
    const fixed = followUp.filter((r) => r.outcome === "fixed").length;
    const skipped = followUp.filter((r) => r.outcome === "skipped").length;
    return {
      severity,
      raised: mine.length,
      followUp: followUp.length,
      note: mine.length - followUp.length,
      fixed,
      skipped,
      ledToChangePct: fixed + skipped === 0 ? null : round2((100 * fixed) / (fixed + skipped)),
    };
  });

/** "the merge check at 1a2b3c4d5e" or the "main is red" card's title. */
const tracedBy = (e: MainRedEvent): string =>
  e.source === "nightly" ? (e.cardTitle ?? `the nightly at ${e.sha.slice(0, 10)}`) : `the merge check at ${e.sha.slice(0, 10)}`;

/**
 * The outcomes in the window (since, until] (epoch ms; null: open). A red event counts when it
 * happened in it; a revert when the card was reverted in it; a finding when the approve left it
 * open in it (whenever its outcome was recorded). A card both reverted and traced is "reverted";
 * a red event's card is a fix-forward only when the event has that one culprit.
 */
export const outcomeMetrics = (p: {
  readonly findings: ReadonlyArray<FindingRow>;
  readonly events: ReadonlyArray<MainRedEvent>;
  readonly cards: ReadonlyArray<
    Pick<CardMetrics, "cardId" | "title" | "reverted" | "revertedAt"> & Partial<Pick<CardMetrics, "type" | "createdAt">>
  >;
  readonly since: number | null;
  readonly until: number | null;
}): BoardOutcomes => {
  const events = p.events.filter((e) => inPeriod(e.at, p.since, p.until)).sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0));
  const broke = new Map<string, BrokeLaterCard>();
  for (const c of p.cards) {
    if (c.reverted && inPeriod(c.revertedAt, p.since, p.until)) broke.set(c.cardId, { cardId: c.cardId, title: c.title, why: "reverted" });
  }
  for (const e of events) {
    // Only an event with one culprit (bisected, or one merge since green) names who broke main:
    // several merges since the last green run are suspects, not fix-forwards.
    if (e.culprits.length !== 1) continue;
    for (const c of e.culprits) {
      if (!broke.has(c.cardId)) broke.set(c.cardId, { cardId: c.cardId, title: c.title, why: "fix-forward", by: tracedBy(e) });
    }
  }
  return {
    mainRedNightly: events.filter((e) => e.source === "nightly").length,
    mainRedMergeCheck: events.filter((e) => e.source === "merge-check").length,
    mainRedCards: events.filter((e) => e.source === "nightly" && e.opened).length,
    traced: events.filter((e) => e.culprits.length > 0).length,
    brokeLater: [...broke.values()],
    findings: findingCounts(p.findings.filter((f) => inPeriod(f.at, p.since, p.until))),
    bugs: bugsAfterMerge(p.cards, p.events, p.since, p.until),
  };
};

/** The fix card a revert opens (`merge-queue.ts` `fixCardTitle`): "Fix: " and the reverted card's title. */
const REVERT_FIX_PREFIX = "Fix: ";

/**
 * Card fields: the bug cards made in the window, each traced to the merged cards that caused it
 * when known: a "main is red" card to the merges main went red after (its red events' culprits);
 * a revert's fix card ("Fix: <title>", made at or after the revert) to the reverted card.
 */
export const bugsAfterMerge = (
  cards: ReadonlyArray<
    Pick<CardMetrics, "cardId" | "title"> & Partial<Pick<CardMetrics, "type" | "createdAt" | "reverted" | "revertedAt">>
  >,
  events: ReadonlyArray<MainRedEvent>,
  since: number | null,
  until: number | null,
): ReadonlyArray<BugAfterMerge> =>
  cards
    .filter((c) => c.type === "bug" && inPeriod(c.createdAt ?? null, since, until))
    .map((c) => {
      const causedBy = new Map<string, Culprit>();
      for (const e of events) {
        if ((e.mainRedCardId ?? null) !== c.cardId) continue;
        for (const culprit of e.culprits) if (culprit.cardId !== c.cardId) causedBy.set(culprit.cardId, culprit);
      }
      const made = ms(c.createdAt ?? null);
      for (const r of cards) {
        if (r.cardId === c.cardId || r.reverted !== true || `${REVERT_FIX_PREFIX}${r.title}` !== c.title) continue;
        const reverted = ms(r.revertedAt ?? null);
        if (made !== null && reverted !== null && made >= reverted) causedBy.set(r.cardId, { cardId: r.cardId, title: r.title });
      }
      return { cardId: c.cardId, title: c.title, causedBy: [...causedBy.values()] };
    });

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const NAMED_MAX = 5;

/**
 * The outcomes as a few sentences (the daily report's and `board_metrics`'s summary). Nothing to
 * say (no red, nothing broke, no finding): no line.
 */
export const outcomeLines = (o: BoardOutcomes): string[] => {
  const lines: string[] = [];
  const red = o.mainRedNightly + o.mainRedMergeCheck;
  if (red > 0) {
    lines.push(
      `Main red after a merge: ${red} (nightly ${o.mainRedNightly}, merge check ${o.mainRedMergeCheck}); ${plural(o.mainRedCards, "“main is red” card")} opened; ${o.traced} of ${red} traced to a merged card.`,
    );
  }
  if (o.brokeLater.length > 0) {
    const shown = o.brokeLater.slice(0, NAMED_MAX).map((c) => `“${c.title}” (${c.why === "reverted" ? "reverted" : `fix-forward, ${c.by ?? "traced"}`})`);
    const more = o.brokeLater.length > NAMED_MAX ? ` and ${o.brokeLater.length - NAMED_MAX} more` : "";
    lines.push(`Broke later: ${shown.join(", ")}${more}.`);
  }
  const bugs = o.bugs ?? [];
  if (bugs.length > 0) {
    const traced = bugs.filter((b) => b.causedBy.length > 0);
    const shown = traced
      .slice(0, NAMED_MAX)
      .map((b) => `“${b.title}” ← ${b.causedBy.map((c) => `“${c.title}”`).join(", ")}`);
    lines.push(
      `Bugs: ${plural(bugs.length, "bug card")}, ${traced.length} traced to the merge that caused it${shown.length > 0 ? `: ${shown.join("; ")}` : ""}.`,
    );
  }
  const worked = o.findings.filter((f) => f.raised > 0);
  if (worked.length > 0) {
    lines.push(
      `Review findings: ${worked
        .map(
          (f) =>
            `${f.severity} ${f.raised} (${f.followUp} to follow-ups${f.note > 0 ? `, ${f.note} kept in the note` : ""}${
              f.ledToChangePct === null ? "" : `; ${f.fixed} fixed, ${f.skipped} skipped: ${Math.round(f.ledToChangePct)}% led to a change`
            })`,
        )
        .join("; ")}.`,
    );
  }
  return lines;
};

/** The merged cards among `cards` whose merge commit is one of `shas` (the merges since main was last green). */
export const culpritsOf = (
  shas: ReadonlyArray<string>,
  cards: ReadonlyArray<{ readonly id: string; readonly title: string; readonly mergedSha: string | null }>,
): Culprit[] => {
  const wanted = new Set(shas);
  return cards.filter((c) => c.mergedSha !== null && wanted.has(c.mergedSha)).map((c) => ({ cardId: c.id, title: c.title }));
};

/*
 * The finding-outcome tool's input (`board_finding_outcome`): `findings`, a JSON array (or its
 * string) of `{ id, outcome: "fixed" | "skipped", reason }`; a skipped one says why.
 */

export const OUTCOME_FINDINGS_JSON =
  'Give findings as a JSON array: [{"id":"f1a2b3c4d","outcome":"fixed"},{"id":"f5e6f7a8b","outcome":"skipped","reason":"why"}].';
export const OUTCOME_SKIPPED_REASON = "A skipped finding needs its reason (why it is not worth doing, or no longer applies).";
export const OUTCOME_UNKNOWN = "Not a finding this card holds:";
export const OUTCOME_REVIEW_REFUSED = "A review turn cannot record finding outcomes.";
const OUTCOMES_MAX = 100;
const REASON_MAX = 500;

export interface OutcomeEntry {
  readonly id: string;
  readonly outcome: FindingOutcome;
  readonly reason: string | null;
}

/** The parsed entries, or the refusal. */
export const parseOutcomeInput = (raw: unknown): { readonly entries: ReadonlyArray<OutcomeEntry> } | { readonly refused: string } => {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return { refused: OUTCOME_FINDINGS_JSON };
    }
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > OUTCOMES_MAX) return { refused: OUTCOME_FINDINGS_JSON };
  const entries: OutcomeEntry[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) return { refused: OUTCOME_FINDINGS_JSON };
    const { id, outcome, reason } = item as Record<string, unknown>;
    if (typeof id !== "string" || id.trim() === "" || (outcome !== "fixed" && outcome !== "skipped")) return { refused: OUTCOME_FINDINGS_JSON };
    const why = typeof reason === "string" && reason.trim() !== "" ? reason.trim().slice(0, REASON_MAX) : null;
    if (outcome === "skipped" && why === null) return { refused: OUTCOME_SKIPPED_REASON };
    entries.push({ id: id.trim(), outcome, reason: why });
  }
  return { entries };
};
