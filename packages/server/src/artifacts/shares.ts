import { type Artifact, ArtifactFailed, type ArtifactFailureReason, type ArtifactShare, type ArtifactSharing, type SharingChange } from "@aftermath/contracts";
import { Effect, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountClient } from "../auth/account-client.js";
import type { ArtifactsShape } from "./service.js";
import { type DesignStickiesShape, stickiesHash } from "./stickies.js";

/*
 * Sharing an artifact by link: a copy of its newest version goes to the account's server (the auth
 * Worker's `/shares`, kept in R2), which shows it to whoever the owner lets in: a new link opens for
 * nobody else until they do (`sharing`), and only the account's server knows for whom. Nothing
 * leaves this Mac before the owner, or an agent they asked, shares it. Sharing again replaces the
 * copy and keeps the link. An artifact is deleted only once its link has ended.
 */

export interface ArtifactSharesShape {
  readonly get: (id: string) => Effect.Effect<ArtifactShare | null, ArtifactFailed>;
  /** Shares the newest version, or puts it behind the link there is. `projectId`: only that project's. */
  readonly share: (id: string, projectId?: string) => Effect.Effect<ArtifactShare, ArtifactFailed>;
  readonly unshare: (id: string, projectId?: string) => Effect.Effect<Artifact, ArtifactFailed>;
  /** Who the link opens for, after `change` when there is one. */
  readonly sharing: (id: string, change?: SharingChange) => Effect.Effect<ArtifactSharing, ArtifactFailed>;
  /** Ends the link, then deletes the artifact (`ArtifactsShape.remove`). */
  readonly remove: ArtifactsShape["remove"];
  /** Boot: ends the links of artifacts that went with their project; one that fails is tried at the next. */
  readonly sweep: Effect.Effect<void>;
}

interface Row {
  readonly artifactId: string;
  readonly shareId: string;
  readonly url: string;
  readonly version: number;
  readonly updatedMs: number;
  /** `stickiesHash` of the notes it shows. */
  readonly notes: string | null;
}

const NOT_FOUND = 404;
const REASONS: Readonly<Record<number, ArtifactFailureReason>> = { 0: "offline", 401: "signed-out", 403: "other-account", 409: "share-full", 413: "too-large", 503: "sharing-off" };
const failed = (reason: ArtifactFailureReason) => Effect.fail(new ArtifactFailed({ reason }));

/** The Worker's body: the manifest as one line of JSON, then the files' bytes in its order. */
const bodyOf = (pack: Effect.Success<ReturnType<ArtifactsShape["pack"]>>): Uint8Array =>
  Buffer.concat([
    Buffer.from(
      `${JSON.stringify({
        // The server knows two: a design's screens, and one page.
        kind: pack.artifact.kind === "design" ? "design" : "page",
        title: pack.artifact.title,
        // Of a new link; an update leaves it as it is.
        access: "invited",
        files: pack.files.map((f) => ({ path: f.path, size: f.bytes.byteLength })),
        ...(pack.artifact.kind === "design" ? { screens: pack.screens } : {}),
      })}\n`,
      "utf8",
    ),
    ...pack.files.map((f) => f.bytes),
  ]);

export const makeArtifactShares = (opts: {
  readonly sql: SqlClient.SqlClient;
  readonly artifacts: Pick<ArtifactsShape, "get" | "pack" | "remove">;
  readonly stickies: Pick<DesignStickiesShape, "list">;
  /** `AccountClient.shareRequest`; undefined when no account is signed in on this Mac. */
  readonly request: (...args: Parameters<AccountClient["shareRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["shareRequest"]>> | undefined>;
}): ArtifactSharesShape => {
  const { sql, artifacts } = opts;
  const one = Semaphore.makeUnsafe(1);
  const db = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ArtifactFailed> => effect.pipe(Effect.catchCause(() => failed("db")));

  const rowOf = (id: string) =>
    db(sql<Row>`SELECT artifact_id AS "artifactId", share_id AS "shareId", url, version, updated_at AS "updatedMs", notes FROM artifact_shares WHERE artifact_id = ${id}`).pipe(Effect.map((rows) => rows[0]));
  const forget = (id: string) => db(sql`DELETE FROM artifact_shares WHERE artifact_id = ${id}`);

  const ask = (...args: Parameters<typeof opts.request>) =>
    opts.request(...args).pipe(Effect.flatMap((r) => (r === undefined ? failed("signed-out") : Effect.succeed(r))));
  const refusal = (status: number) => failed(REASONS[status] ?? "offline");

  const artifactOf = (id: string, projectId: string | undefined) =>
    artifacts.get(id).pipe(Effect.flatMap(({ artifact }) => (projectId === undefined || artifact.projectId === projectId ? Effect.succeed(artifact) : failed("not-found"))));

  const notesOf = (artifact: Artifact) => (artifact.kind === "design" ? opts.stickies.list(artifact.id) : Effect.succeed([]));

  /** Ends a link; one the server no longer has counts as ended. */
  const end = (row: Row) =>
    Effect.gen(function* () {
      const r = yield* ask("DELETE", row.shareId);
      if (r.status !== 200 && r.status !== NOT_FOUND) return yield* refusal(r.status);
      yield* forget(row.artifactId);
    });

  const shareOf = (r: Pick<Row, "url" | "version" | "updatedMs">): ArtifactShare => ({ url: r.url, version: Number(r.version), updatedMs: Number(r.updatedMs) });

  return {
    get: (id) =>
      Effect.gen(function* () {
        const row = yield* rowOf(id);
        if (row === undefined) return null;
        return { ...shareOf(row), ...(stickiesHash(yield* notesOf(yield* artifactOf(id, undefined))) === row.notes ? {} : { notesChanged: true }) };
      }),
    share: (id, projectId) =>
      Effect.gen(function* () {
        const notes = yield* notesOf(yield* artifactOf(id, projectId));
        const pack = yield* artifacts.pack(id, notes);
        // A design with nothing drawn has nothing to show.
        if (pack.artifact.kind === "design" && pack.screens.length === 0) return yield* failed("nothing-drawn");
        const body = bodyOf(pack);
        const old = yield* rowOf(id);
        let r = yield* ask(old === undefined ? "POST" : "PUT", old?.shareId ?? null, body);
        // The link there was has ended elsewhere: this one is new.
        if (old !== undefined && r.status === NOT_FOUND) r = yield* ask("POST", null, body);
        if (r.status !== 200 || r.share === undefined) return yield* refusal(r.status);
        const { version, updatedMs } = pack.artifact;
        yield* db(
          sql`INSERT INTO artifact_shares (artifact_id, share_id, url, version, updated_at, notes) VALUES (${id}, ${r.share.id}, ${r.share.url}, ${version}, ${updatedMs}, ${stickiesHash(notes)})
            ON CONFLICT (artifact_id) DO UPDATE SET share_id = excluded.share_id, url = excluded.url, version = excluded.version, updated_at = excluded.updated_at, notes = excluded.notes`,
        );
        return shareOf({ url: r.share.url, version, updatedMs });
      }).pipe(Effect.uninterruptible, one.withPermits(1)),
    unshare: (id, projectId) =>
      Effect.gen(function* () {
        const artifact = yield* artifactOf(id, projectId);
        const row = yield* rowOf(id);
        if (row !== undefined) yield* end(row);
        return artifact;
      }).pipe(Effect.uninterruptible, one.withPermits(1)),
    sharing: (id, change) =>
      Effect.gen(function* () {
        const row = yield* rowOf(id);
        if (row === undefined) return yield* failed("not-found");
        const r = yield* change === undefined ? ask("GET", row.shareId) : ask("PATCH", row.shareId, Buffer.from(JSON.stringify(change), "utf8"));
        if (r.sharing !== undefined) return r.sharing;
        return yield* r.status === 409 ? failed("people-full") : r.status === 400 ? failed("refused") : r.status === NOT_FOUND ? failed("not-found") : refusal(r.status);
      }).pipe(change === undefined ? (e) => e : (e) => e.pipe(Effect.uninterruptible, one.withPermits(1))),
    remove: (projectId, id) =>
      Effect.gen(function* () {
        yield* artifactOf(id, projectId);
        const row = yield* rowOf(id);
        if (row !== undefined) yield* end(row);
        return yield* artifacts.remove(projectId, id);
      }).pipe(Effect.uninterruptible, one.withPermits(1)),
    sweep: Effect.gen(function* () {
      const rows = yield* db(
        sql<Row>`SELECT artifact_id AS "artifactId", share_id AS "shareId", url, version, updated_at AS "updatedMs" FROM artifact_shares
          WHERE artifact_id NOT IN (SELECT id FROM artifacts)`,
      );
      for (const row of rows) yield* end(row).pipe(Effect.ignore);
    }).pipe(one.withPermits(1), Effect.ignore),
  };
};
