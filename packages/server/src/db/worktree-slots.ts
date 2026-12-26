import type { WorktreeSlot, WorktreeSlotState } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Board Workflow v2.1 (`worktree_slots`, 0103): fixed-path reusable warm worktree slots.
 *
 * Concurrency & integrity invariants (B2, M8):
 *   - `claimIdleSlot` uses an atomic `UPDATE ... WHERE slot_id = (SELECT ...) AND state = 'idle' RETURNING *`
 *     so two concurrent cards can NEVER claim the same idle slot.
 *   - `allocateNewSlot` runs inside a SQLite transaction using plain `INSERT` (never `INSERT OR REPLACE`)
 *     and selects the lowest unused slot index `< maxSlots`.
 *   - `project_id` cascades on delete; deleting a card triggers a clean release (`state = 'idle', card_id = NULL`).
 */

export const WORKTREE_SLOTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS worktree_slots (
    slot_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('idle', 'busy', 'refreshing', 'broken')),
    card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
    base_sha TEXT,
    deps_hash TEXT,
    port_base INTEGER NOT NULL,
    last_used_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS worktree_slots_project_state
    ON worktree_slots (project_id, state, last_used_at)`,
  `CREATE TRIGGER IF NOT EXISTS worktree_slots_release_on_card_delete
    BEFORE DELETE ON cards
    BEGIN
      UPDATE worktree_slots
      SET state = 'idle', card_id = NULL
      WHERE card_id = OLD.id AND state = 'busy';
    END`,
];

/** Migration `0103_worktree_slots`. Idempotent. */
export const worktreeSlotsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of WORKTREE_SLOTS_DDL) yield* sql.unsafe(statement);
});

interface Row {
  readonly slot_id: string;
  readonly project_id: string;
  readonly path: string;
  readonly state: WorktreeSlotState;
  readonly card_id: string | null;
  readonly base_sha: string | null;
  readonly deps_hash: string | null;
  readonly port_base: number;
  readonly last_used_at: string;
}

const fromRow = (r: Row): WorktreeSlot => ({
  slotId: r.slot_id,
  projectId: r.project_id,
  path: r.path,
  state: r.state,
  cardId: r.card_id,
  baseSha: r.base_sha,
  depsHash: r.deps_hash,
  portBase: Number(r.port_base),
  lastUsedAt: r.last_used_at,
});

export const upsertSlot = (s: WorktreeSlot) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO worktree_slots
      (slot_id, project_id, path, state, card_id, base_sha, deps_hash, port_base, last_used_at)
      VALUES (${s.slotId}, ${s.projectId}, ${s.path}, ${s.state}, ${s.cardId}, ${s.baseSha}, ${s.depsHash}, ${s.portBase}, ${s.lastUsedAt})`;
  }).pipe(Effect.orDie);

export const listSlots = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM worktree_slots
      WHERE project_id = ${projectId}
      ORDER BY port_base ASC, slot_id ASC`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);

export const getSlotForCard = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM worktree_slots WHERE card_id = ${cardId} LIMIT 1`;
    return rows[0] === undefined ? null : fromRow(rows[0]);
  }).pipe(Effect.orDie);

/**
 * Atomically claims one idle slot for `cardId` using `UPDATE ... RETURNING *`.
 * Returns `null` when no idle slot is available (immune to concurrent double-allocation).
 */
export const claimIdleSlot = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly at: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`UPDATE worktree_slots
      SET state = 'busy', card_id = ${p.cardId}, last_used_at = ${p.at}
      WHERE slot_id = (
        SELECT slot_id FROM worktree_slots
        WHERE project_id = ${p.projectId} AND state = 'idle'
        ORDER BY last_used_at DESC LIMIT 1
      ) AND state = 'idle'
      RETURNING *`;
    return rows[0] === undefined ? null : fromRow(rows[0]);
  }).pipe(Effect.orDie);

/**
 * Atomically claims an idle slot OR inserts a brand-new slot (lowest unused 1-based index <= `maxSlots`)
 * inside a single SQLite transaction. Never overwrites another busy card's slot row.
 */
export const claimOrAllocateSlot = (p: {
  readonly projectId: string;
  readonly cardId: string;
  readonly maxSlots: number;
  readonly buildSlot: (slotIndex: number) => WorktreeSlot;
  readonly at: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const claimed = yield* sql<Row>`UPDATE worktree_slots
          SET state = 'busy', card_id = ${p.cardId}, last_used_at = ${p.at}
          WHERE slot_id = (
            SELECT slot_id FROM worktree_slots
            WHERE project_id = ${p.projectId} AND state = 'idle'
            ORDER BY last_used_at DESC LIMIT 1
          ) AND state = 'idle'
          RETURNING *`;
        if (claimed[0] !== undefined) return fromRow(claimed[0]);

        const existing = yield* sql<{ readonly slot_id: string }>`SELECT slot_id FROM worktree_slots
          WHERE project_id = ${p.projectId}`;
        if (existing.length >= p.maxSlots) return null;

        const used = new Set(existing.map((r) => r.slot_id));
        for (let idx = 0; idx < p.maxSlots; idx++) {
          const candidate = p.buildSlot(idx);
          if (used.has(candidate.slotId)) continue;
          yield* sql`INSERT INTO worktree_slots
            (slot_id, project_id, path, state, card_id, base_sha, deps_hash, port_base, last_used_at)
            VALUES (${candidate.slotId}, ${candidate.projectId}, ${candidate.path}, 'busy', ${p.cardId}, ${candidate.baseSha}, ${candidate.depsHash}, ${candidate.portBase}, ${p.at})`;
          return { ...candidate, state: "busy" as const, cardId: p.cardId, lastUsedAt: p.at } satisfies WorktreeSlot;
        }
        return null;
      }),
    );
  }).pipe(Effect.orDie);

export const updateSlotMetadata = (p: {
  readonly slotId: string;
  readonly baseSha: string | null;
  readonly depsHash: string | null;
  readonly at: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktree_slots
      SET base_sha = ${p.baseSha}, deps_hash = ${p.depsHash}, last_used_at = ${p.at}
      WHERE slot_id = ${p.slotId}`;
  }).pipe(Effect.orDie);

export const releaseSlot = (p: {
  readonly slotId: string;
  readonly state: Extract<WorktreeSlotState, "idle" | "broken">;
  readonly baseSha: string | null;
  readonly depsHash: string | null;
  readonly at: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktree_slots
      SET state = ${p.state}, card_id = NULL, base_sha = ${p.baseSha}, deps_hash = ${p.depsHash}, last_used_at = ${p.at}
      WHERE slot_id = ${p.slotId}`;
  }).pipe(Effect.orDie);

/**
 * Boot reconciliation (M2): resets any stale `busy`, `refreshing`, or `broken` slots left behind
 * by a prior crash/restart back to `idle` with `deps_hash = NULL` so the pool never exhausts.
 */
export const recoverStaleSlots = (at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`UPDATE worktree_slots
      SET state = 'idle', card_id = NULL, deps_hash = NULL, last_used_at = ${at}
      WHERE state != 'idle'
      RETURNING *`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);
