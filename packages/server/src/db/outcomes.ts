import { randomBytes } from "node:crypto";
import { type FindingOutcome, REVIEW_SEVERITIES, type ReviewSeverity } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Culprit, FindingRoute, FindingRow, MainRedEvent } from "../kanban/outcomes.js";

/*
 * 2026-12-12 (review precision and outcome metrics), migration 0063. Two tables, both kept with
 * their project (a card's id is kept, not referenced: a deleted card's history stays):
 *
 * - `review_findings`: one row per minor or nit finding an approve left open: where it went (a
 *   follow-up card, or the reviewed card's progress note) and, once a follow-up card's turn worked
 *   it, its outcome (`fixed`, or `skipped` with why). Its id is quoted in the follow-up card's
 *   description, so that card's turn can name it (`board_finding_outcome`).
 * - `main_red_events`: one row per main commit found red after a merge, by the nightly's whole
 *   suite or by a merge check that fails on main alone, with the merged cards it was traced to.
 */

export const OUTCOMES_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS review_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_card_id TEXT NOT NULL,
    severity TEXT NOT NULL,
    finding_key TEXT NOT NULL,
    route TEXT NOT NULL CHECK (route IN ('follow-up', 'note')),
    holder_card_id TEXT,
    at TEXT NOT NULL,
    outcome TEXT CHECK (outcome IN ('fixed', 'skipped')),
    reason TEXT,
    outcome_at TEXT,
    outcome_card_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS review_findings_project ON review_findings (project_id, at)`,
  `CREATE TABLE IF NOT EXISTS main_red_events (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('nightly', 'merge-check')),
    sha TEXT NOT NULL,
    main_red_card_id TEXT,
    card_title TEXT,
    opened INTEGER NOT NULL DEFAULT 0,
    culprits TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (project_id, source, sha)
  )`,
];

/** Migration `0063_outcomes`. Idempotent. */
export const outcomesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of OUTCOMES_DDL) yield* sql.unsafe(statement);
});

/** A finding's id, as quoted in a follow-up card: `f` and 8 hex digits. */
export const newFindingId = (): string => `f${randomBytes(4).toString("hex")}`;

export interface NewFinding {
  readonly id: string;
  readonly projectId: string;
  readonly sourceCardId: string;
  readonly severity: ReviewSeverity;
  readonly key: string;
  readonly route: FindingRoute;
  readonly holderCardId: string | null;
}

const NOW = () => new Date().toISOString();

export const insertFindings = (rows: ReadonlyArray<NewFinding>, at: string = NOW()) =>
  Effect.gen(function* () {
    if (rows.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        rows,
        (r) =>
          sql`INSERT OR IGNORE INTO review_findings (id, project_id, source_card_id, severity, finding_key, route, holder_card_id, at)
            VALUES (${r.id}, ${r.projectId}, ${r.sourceCardId}, ${r.severity}, ${r.key}, ${r.route}, ${r.holderCardId}, ${at})`,
        { discard: true },
      ),
    );
  }).pipe(Effect.orDie);

/** The keys of the nits already noted for `sourceCardId` (route `note`): a repeated nit is counted once. */
export const noteKeysOf = (sourceCardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly key: string }>`
      SELECT DISTINCT finding_key AS key FROM review_findings WHERE source_card_id = ${sourceCardId} AND route = 'note'`;
    return new Set(rows.map((r) => r.key));
  }).pipe(Effect.orDie);

/** A finding the card may record: of its project, on a follow-up card, and one of the card's own (its id or its key). */
export interface HeldFinding {
  readonly id: string;
  readonly key: string;
  readonly holderCardId: string | null;
}

export const findingsById = (projectId: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return [] as HeldFinding[];
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly key: string; readonly holder: string | null }>`
      SELECT id, finding_key AS key, holder_card_id AS holder FROM review_findings
      WHERE project_id = ${projectId} AND route = 'follow-up' AND id IN ${sql.in(ids)}`;
    return rows.map((r): HeldFinding => ({ id: r.id, key: r.key, holderCardId: r.holder }));
  }).pipe(Effect.orDie);

export const setFindingOutcome = (p: {
  readonly id: string;
  readonly outcome: FindingOutcome;
  readonly reason: string | null;
  readonly cardId: string;
  readonly at?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE review_findings SET outcome = ${p.outcome}, reason = ${p.reason}, outcome_at = ${p.at ?? NOW()},
      outcome_card_id = ${p.cardId} WHERE id = ${p.id}`;
  }).pipe(Effect.orDie);

const isSeverity = (s: string): s is ReviewSeverity => (REVIEW_SEVERITIES as ReadonlyArray<string>).includes(s);

export const listFindings = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly id: string;
      readonly severity: string;
      readonly route: string;
      readonly at: string;
      readonly outcome: string | null;
    }>`SELECT id, severity, route, at, outcome FROM review_findings WHERE project_id = ${projectId}`;
    return rows.flatMap((r): FindingRow[] =>
      isSeverity(r.severity)
        ? [
            {
              id: r.id,
              severity: r.severity,
              route: r.route === "note" ? "note" : "follow-up",
              at: r.at,
              outcome: r.outcome === "fixed" || r.outcome === "skipped" ? r.outcome : null,
            },
          ]
        : [],
    );
  }).pipe(Effect.orDie);

/**
 * Main found red at `sha` (once per project, source and commit: a later night red at the same
 * commit is the same event). `culprits`: the merged cards it was traced to.
 */
export const recordMainRed = (e: {
  readonly projectId: string;
  readonly source: MainRedEvent["source"];
  readonly sha: string;
  readonly mainRedCardId: string | null;
  readonly cardTitle: string | null;
  readonly opened: boolean;
  readonly culprits: ReadonlyArray<Culprit>;
  readonly at?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO main_red_events (project_id, at, source, sha, main_red_card_id, card_title, opened, culprits)
      VALUES (${e.projectId}, ${e.at ?? NOW()}, ${e.source}, ${e.sha}, ${e.mainRedCardId}, ${e.cardTitle}, ${e.opened ? 1 : 0},
        ${JSON.stringify(e.culprits)})`;
  }).pipe(Effect.orDie);

const parseCulprits = (text: string): Culprit[] => {
  try {
    const value = JSON.parse(text) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((c: unknown) => {
      if (typeof c !== "object" || c === null) return [];
      const { cardId, title } = c as Record<string, unknown>;
      return typeof cardId === "string" && typeof title === "string" ? [{ cardId, title }] : [];
    });
  } catch {
    return [];
  }
};

export const listMainRed = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly at: string;
      readonly source: string;
      readonly sha: string;
      readonly opened: number;
      readonly cardTitle: string | null;
      readonly mainRedCardId: string | null;
      readonly culprits: string;
    }>`SELECT at, source, sha, opened, card_title AS cardTitle, main_red_card_id AS mainRedCardId, culprits
      FROM main_red_events WHERE project_id = ${projectId}`;
    return rows.map(
      (r): MainRedEvent => ({
        at: r.at,
        source: r.source === "nightly" ? "nightly" : "merge-check",
        sha: r.sha,
        opened: Number(r.opened) === 1,
        cardTitle: r.cardTitle,
        mainRedCardId: r.mainRedCardId,
        culprits: parseCulprits(r.culprits),
      }),
    );
  }).pipe(Effect.orDie);

/** The project's merged cards (id, title, merge commit): what a red event is traced to. */
export const mergedCards = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: string; readonly title: string; readonly mergedSha: string | null }>`
      SELECT id, title, merged_sha AS mergedSha FROM cards WHERE project_id = ${projectId} AND merged_sha IS NOT NULL`;
  }).pipe(Effect.orDie);

/** The merged cards whose merge commit starts with `prefix` (a hold reason keeps a short sha). */
export const mergedCardsAt = (projectId: string, prefix: string) =>
  mergedCards(projectId).pipe(Effect.map((cards) => cards.filter((c) => c.mergedSha !== null && prefix.length >= 7 && c.mergedSha.startsWith(prefix))));
