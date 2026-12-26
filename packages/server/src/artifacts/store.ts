import type { AgentId, Artifact, ArtifactKind, ArtifactVersion } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

/** Artifact rows (`artifacts`, `artifact_versions`, migration 0098). Times are epoch ms. */

interface Row {
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string | null;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly agent: AgentId;
  readonly version: number;
  readonly createdMs: number;
  readonly updatedMs: number;
}

const COLUMNS = `id, project_id AS "projectId", thread_id AS "threadId", kind, title, agent, version,
  created_at AS "createdMs", updated_at AS "updatedMs"`;

const toArtifact = (r: Row): Artifact => ({
  ...r,
  version: Number(r.version),
  createdMs: Number(r.createdMs),
  updatedMs: Number(r.updatedMs),
});

/** The most recently published first (the id breaks ties, so the order is stable). */
export const list = (projectId?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(
      `SELECT ${COLUMNS} FROM artifacts ${projectId === undefined ? "" : "WHERE project_id = ?"} ORDER BY updated_at DESC, id`,
      projectId === undefined ? [] : [projectId],
    );
    return rows.map(toArtifact);
  });

export const get = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`SELECT ${COLUMNS} FROM artifacts WHERE id = ?`, [id]);
    return rows[0] === undefined ? Option.none<Artifact>() : Option.some(toArtifact(rows[0]));
  });

export const allIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string }>`SELECT id FROM artifacts`;
  return new Set(rows.map((r) => r.id));
});

/** Newest first. */
export const versions = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<ArtifactVersion>`SELECT version, note, agent, created_at AS "createdMs" FROM artifact_versions
      WHERE artifact_id = ${id} ORDER BY version DESC`;
    return rows.map((r): ArtifactVersion => ({ ...r, version: Number(r.version), createdMs: Number(r.createdMs) }));
  });

/** Stores `artifact` (new, or its newest version's fields) and that version's row, together. */
export const publish = (artifact: Artifact, note: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const a = artifact;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (a.version === 1) {
          yield* sql`INSERT INTO artifacts (id, project_id, thread_id, kind, title, agent, version, created_at, updated_at)
            VALUES (${a.id}, ${a.projectId}, ${a.threadId}, ${a.kind}, ${a.title}, ${a.agent}, ${a.version}, ${a.createdMs}, ${a.updatedMs})`;
        } else {
          yield* sql`UPDATE artifacts SET title = ${a.title}, agent = ${a.agent}, version = ${a.version}, updated_at = ${a.updatedMs}
            WHERE id = ${a.id}`;
        }
        // A project removed meanwhile took the artifact with it: the foreign key fails the whole write.
        yield* sql`INSERT INTO artifact_versions (artifact_id, version, note, agent, created_at)
          VALUES (${a.id}, ${a.version}, ${note}, ${a.agent}, ${a.updatedMs})`;
      }),
    );
  });

/** A design's newest version was drawn on: only the time moves. */
export const touch = (id: string, updatedMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE artifacts SET updated_at = ${updatedMs} WHERE id = ${id}`;
  });

export const setTitle = (id: string, title: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE artifacts SET title = ${title} WHERE id = ${id}`;
  });

/** Its versions' rows go with it (the foreign key cascades). */
export const remove = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM artifacts WHERE id = ${id}`;
  });
