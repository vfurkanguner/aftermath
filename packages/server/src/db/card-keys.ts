import { deriveProjectKey, isProjectKey, parseCardKey } from "@aftermath/contracts";
import { Data, Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Card keys (owner 2026-12-15, "AFT-1"): `projects.card_key` (the project's short uppercase key,
 * unique across projects), `projects.next_card_number` (the project's sequence: the next card's
 * number; it only grows, so a number is never reused, even after a delete) and `cards.number`
 * (unique per project). The uuid stays every table's key.
 */

/**
 * 0080 (card keys, 2026-12-15): the columns, the existing cards numbered in creation order
 * (`created_at`, then `rowid`) per project, each project's sequence past its highest number, and
 * each project's key derived from its name (oldest project first; a taken key gets a digit). One
 * window-function pass over `cards`, so it stays linear on a large database. Idempotent: a card
 * that already has a number keeps it. Undone by e2e/helpers/later-migrations.ts (indexes, then
 * columns).
 */
export const cardKeysMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('projects')`;
  if (!projectColumns.some((c) => c.name === "card_key")) yield* sql`ALTER TABLE projects ADD COLUMN card_key TEXT`;
  if (!projectColumns.some((c) => c.name === "next_card_number"))
    yield* sql`ALTER TABLE projects ADD COLUMN next_card_number INTEGER NOT NULL DEFAULT 1`;
  const cardColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!cardColumns.some((c) => c.name === "number")) yield* sql`ALTER TABLE cards ADD COLUMN number INTEGER`;

  yield* sql`UPDATE cards SET number = n.num
    FROM (
      SELECT c.id AS id,
        (SELECT COALESCE(MAX(x.number), 0) FROM cards x WHERE x.project_id = c.project_id)
          + ROW_NUMBER() OVER (PARTITION BY c.project_id ORDER BY c.created_at, c.rowid) AS num
      FROM cards c WHERE c.number IS NULL
    ) AS n
    WHERE cards.id = n.id`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS cards_project_number ON cards (project_id, number) WHERE number IS NOT NULL`;
  yield* sql`UPDATE projects SET next_card_number = MAX(next_card_number,
      (SELECT COALESCE(MAX(number), 0) + 1 FROM cards WHERE cards.project_id = projects.id))`;

  const projects = yield* sql<{ readonly id: string; readonly name: string; readonly cardKey: string | null }>`
    SELECT id, name, card_key AS cardKey FROM projects ORDER BY created_at, rowid`;
  const taken = projects.flatMap((p) => (p.cardKey === null ? [] : [p.cardKey]));
  for (const p of projects) {
    if (p.cardKey !== null) continue;
    const key = deriveProjectKey(p.name, taken);
    taken.push(key);
    yield* sql`UPDATE projects SET card_key = ${key} WHERE id = ${p.id}`;
  }
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS projects_card_key ON projects (card_key) WHERE card_key IS NOT NULL`;
});

/** The keys every project holds now (a new project's key avoids them). */
export const takenKeys = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly k: string }>`SELECT card_key AS k FROM projects WHERE card_key IS NOT NULL`;
    return rows.map((r) => r.k);
  }).pipe(Effect.orDie);

/** Gives a project without a key (a new one) the key derived from its name. */
export const ensureProjectKey = (projectId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly k: string | null }>`SELECT card_key AS k FROM projects WHERE id = ${projectId}`;
    if (rows.length === 0 || rows[0]!.k !== null) return;
    const key = deriveProjectKey(name, yield* takenKeys());
    yield* sql`UPDATE projects SET card_key = ${key} WHERE id = ${projectId} AND card_key IS NULL`;
  }).pipe(Effect.orDie);

export class ProjectKeyInvalid extends Data.TaggedError("ProjectKeyInvalid")<{}> {}
export class ProjectKeyTaken extends Data.TaggedError("ProjectKeyTaken")<{}> {}

/** Project settings: a new key ("aft" → AFT). The cards keep their numbers; their keys follow. */
export const setProjectKey = (projectId: string, key: string) =>
  Effect.gen(function* () {
    const next = key.trim().toUpperCase();
    if (!isProjectKey(next)) return yield* Effect.fail(new ProjectKeyInvalid());
    const sql = yield* SqlClient.SqlClient;
    const clash = yield* sql<{ readonly id: string }>`SELECT id FROM projects WHERE card_key = ${next} AND id <> ${projectId}`;
    if (clash.length > 0) return yield* Effect.fail(new ProjectKeyTaken());
    yield* sql`UPDATE projects SET card_key = ${next} WHERE id = ${projectId}`.pipe(Effect.orDie);
    return next;
  }).pipe(Effect.catchTag("SqlError", Effect.die));

/** "AFT-123" (any case) → that card's id; null when the text is no key or no card holds it. */
export const cardIdByKey = (text: string) =>
  Effect.gen(function* () {
    const parsed = parseCardKey(text);
    if (parsed === null) return null;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`SELECT c.id FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.card_key = ${parsed.projectKey} AND c.number = ${parsed.number}`;
    return rows[0]?.id ?? null;
  }).pipe(Effect.orDie);
