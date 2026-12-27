import type { AttestationStatus, CheckAttestation } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Board Workflow v2.1 (`check_attestations`, 0102): content-addressed verification receipts so
 * identical `(tree_sha, check_id, inputs_hash, env_fingerprint)` checks never run redundantly
 * across Precheck, Hand-in, Verify, and Merge Queue.
 *
 * Security & soundness (B3, M8):
 *   - Foreign key to `projects(id) ON DELETE CASCADE` and `cards(id) ON DELETE SET NULL`.
 *   - Lookups always inspect the NEWEST attestation regardless of status, and reuse ONLY when the
 *     newest status is `'passed'` (a newer failure always invalidates an older pass).
 */

export const CHECK_ATTESTATIONS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS check_attestations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
    tree_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    check_id TEXT NOT NULL,
    inputs_hash TEXT NOT NULL,
    env_fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'skipped')),
    duration_ms INTEGER NOT NULL,
    summary TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS check_attestations_lookup
    ON check_attestations (project_id, tree_sha, check_id, inputs_hash, created_at)`,
  `CREATE INDEX IF NOT EXISTS check_attestations_inputs
    ON check_attestations (project_id, check_id, inputs_hash, env_fingerprint, created_at)`,
  `CREATE INDEX IF NOT EXISTS check_attestations_card
    ON check_attestations (card_id, created_at)`,
];

/** Migration `0102_check_attestations`. Idempotent. */
export const checkAttestationsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CHECK_ATTESTATIONS_DDL) yield* sql.unsafe(statement);
});

interface Row {
  readonly id: string;
  readonly project_id: string;
  readonly card_id: string | null;
  readonly tree_sha: string;
  readonly base_sha: string;
  readonly check_id: string;
  readonly inputs_hash: string;
  readonly env_fingerprint: string;
  readonly status: AttestationStatus;
  readonly duration_ms: number;
  readonly summary: string | null;
  readonly created_at: string;
}

const fromRow = (r: Row): CheckAttestation => ({
  id: r.id,
  projectId: r.project_id,
  cardId: r.card_id,
  treeSha: r.tree_sha,
  baseSha: r.base_sha,
  checkId: r.check_id,
  inputsHash: r.inputs_hash,
  envFingerprint: r.env_fingerprint,
  status: r.status,
  durationMs: Number(r.duration_ms),
  summary: r.summary,
  createdAt: r.created_at,
});

export const recordAttestation = (a: CheckAttestation) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO check_attestations
      (id, project_id, card_id, tree_sha, base_sha, check_id, inputs_hash, env_fingerprint, status, duration_ms, summary, created_at)
      VALUES (${a.id}, ${a.projectId}, ${a.cardId}, ${a.treeSha}, ${a.baseSha}, ${a.checkId}, ${a.inputsHash}, ${a.envFingerprint}, ${a.status}, ${a.durationMs}, ${a.summary}, ${a.createdAt})`;
  }).pipe(Effect.orDie);

/**
 * Inspects the NEWEST attestation for exact `(projectId, treeSha, checkId, inputsHash, envFingerprint)`.
 * Returns it ONLY if that newest record has `status === 'passed'` (a newer failure beats an older pass).
 */
export const findMatchingPass = (p: {
  readonly projectId: string;
  readonly treeSha: string;
  readonly checkId: string;
  readonly inputsHash: string;
  readonly envFingerprint: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM check_attestations
      WHERE project_id = ${p.projectId}
        AND tree_sha = ${p.treeSha}
        AND check_id = ${p.checkId}
        AND inputs_hash = ${p.inputsHash}
        AND env_fingerprint = ${p.envFingerprint}
      ORDER BY created_at DESC, rowid DESC LIMIT 1`;
    const latest = rows[0];
    return latest !== undefined && latest.status === "passed" ? fromRow(latest) : null;
  }).pipe(Effect.orDie);

/**
 * Inspects the NEWEST attestation matching `(projectId, checkId, inputsHash, envFingerprint)` across
 * trees (optionally scoped to `cardId`). Returns it ONLY if that newest record has `status === 'passed'`.
 */
export const findPassByInputs = (p: {
  readonly projectId: string;
  readonly cardId?: string | null;
  readonly checkId: string;
  readonly inputsHash: string;
  readonly envFingerprint: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      p.cardId !== undefined && p.cardId !== null
        ? yield* sql<Row>`SELECT * FROM check_attestations
            WHERE project_id = ${p.projectId}
              AND card_id = ${p.cardId}
              AND check_id = ${p.checkId}
              AND inputs_hash = ${p.inputsHash}
              AND env_fingerprint = ${p.envFingerprint}
            ORDER BY created_at DESC, rowid DESC LIMIT 1`
        : yield* sql<Row>`SELECT * FROM check_attestations
            WHERE project_id = ${p.projectId}
              AND check_id = ${p.checkId}
              AND inputs_hash = ${p.inputsHash}
              AND env_fingerprint = ${p.envFingerprint}
            ORDER BY created_at DESC, rowid DESC LIMIT 1`;
    const latest = rows[0];
    return latest !== undefined && latest.status === "passed" ? fromRow(latest) : null;
  }).pipe(Effect.orDie);

export const listForCard = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM check_attestations
      WHERE card_id = ${cardId}
      ORDER BY created_at DESC`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);

export const pruneOlderThan = (isoCutoff: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM check_attestations WHERE created_at < ${isoCutoff}`;
  }).pipe(Effect.orDie);
