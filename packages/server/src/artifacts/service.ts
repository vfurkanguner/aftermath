import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type AgentId,
  type Artifact,
  ARTIFACT_ENTRY,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_NOTE_MAX,
  ARTIFACT_TITLE_MAX,
  type ArtifactDetail,
  ArtifactFailed,
  type HtmlRenderGrant,
} from "@aftermath/contracts";
import { Cause, Clock, Effect, Option, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import * as Threads from "../db/threads.js";
import type { HtmlRendersShape } from "../frames/html-renders.js";
import { excludedFor, workdirFor } from "../workdir.js";
import { readSource, SOURCE_COPY, type SourceFile, SourceRefused } from "./source.js";
import * as store from "./store.js";

/*
 * Artifacts: publishing keeps a copy of the page's files in the app's data folder
 * (`artifacts/<id>/v<version>/`, owner-only), so a version outlives the chat's worktree and nothing
 * enters the repo. The files are written beside their place and renamed into it, then the rows are
 * stored; a version whose rows failed is removed again. One publish runs at a time.
 */

export const ARTIFACTS_DIR = "artifacts";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** The folders this service makes, and nothing else, are the boot sweep's to remove. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNTITLED = "Untitled";

export const ARTIFACT_COPY = {
  noVersion: "There is no such version of this artifact.",
  oneSource: "Pass either path or html, not both and not neither.",
  notFound: "There is no artifact with that id in this project. artifact_list lists them.",
  noTitle: "title is required for a new artifact.",
  failed: "Aftermath could not store the artifact. Nothing was published.",
} as const;

export interface PublishInput {
  readonly threadId: string;
  readonly projectId: string;
  readonly path?: string;
  readonly html?: string;
  readonly title?: string;
  readonly note?: string;
  /** The artifact this is a new version of. */
  readonly artifactId?: string;
  /** In place of `path` and `html`: the files of this earlier version of it. */
  readonly fromVersion?: number;
}

/** What went wrong, for the agent: a refusal it can act on, or the fixed `failed` line. */
export class PublishRefused {
  readonly _tag = "PublishRefused";
  constructor(readonly message: string) {}
}

export interface ArtifactFiles {
  readonly artifact: Artifact;
  readonly version: number;
  readonly files: ReadonlyArray<string>;
  /** The asked file's bytes; null when the version has no such file. */
  readonly bytes: Uint8Array | null;
}

export interface ArtifactsShape {
  readonly publish: (input: PublishInput) => Effect.Effect<Artifact, PublishRefused>;
  readonly list: (projectId: string) => Effect.Effect<ReadonlyArray<Artifact>, ArtifactFailed>;
  readonly get: (id: string) => Effect.Effect<ArtifactDetail, ArtifactFailed>;
  readonly read: (projectId: string, id: string, version: number | undefined, file: string) => Effect.Effect<ArtifactFiles, ArtifactFailed>;
  readonly grant: (id: string, version: number) => Effect.Effect<HtmlRenderGrant, ArtifactFailed>;
  /** Sets the title. */
  readonly rename: (projectId: string, id: string, title: string) => Effect.Effect<Artifact, ArtifactFailed>;
  /** Deletes the artifact, every version of it and their files. */
  readonly remove: (projectId: string, id: string) => Effect.Effect<Artifact, ArtifactFailed>;
  /** Boot: removes the folders of artifacts that are gone (their project was removed). */
  readonly sweep: Effect.Effect<void>;
}

/** One line, trimmed, at most `max` characters. */
const oneLine = (text: string, max: number): string => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");

const log = (what: string) => Effect.sync(() => console.error(`[server] artifacts: ${what}`));
const fail = (reason: "db" | "not-found" | "storage") => Effect.fail(new ArtifactFailed({ reason }));

export const makeArtifacts = (opts: {
  readonly dataDir: string;
  readonly sql: SqlClient.SqlClient;
  readonly renders: Pick<HtmlRendersShape, "grantArtifact">;
}): ArtifactsShape => {
  const root = join(opts.dataDir, ARTIFACTS_DIR);
  const versionDir = (id: string, version: number): string => join(root, id, `v${version}`);
  const provide = Effect.provideService(SqlClient.SqlClient, opts.sql);
  const publishing = Semaphore.makeUnsafe(1);
  /** A database call: any error or defect of it is the typed `db` failure. */
  const db = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Effect.Effect<A, ArtifactFailed> =>
    effect.pipe(
      provide,
      Effect.catchCause(() => log("a database call failed").pipe(Effect.andThen(fail("db")))),
    );

  const writeVersion = async (id: string, version: number, files: ReadonlyArray<SourceFile>): Promise<void> => {
    const dir = versionDir(id, version);
    const partial = join(root, id, `.partial-${randomUUID()}`);
    try {
      await mkdir(partial, { recursive: true, mode: DIR_MODE });
      for (const file of files) {
        const target = join(partial, file.path);
        await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
        await writeFile(target, file.bytes, { mode: FILE_MODE, flag: "wx" });
      }
      // Left by a publish cut before its rows were stored: no row names this version.
      await rm(dir, { recursive: true, force: true });
      await rename(partial, dir);
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  const filesIn = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
      .sort();

  const sourceOf = (input: PublishInput) =>
    Effect.gen(function* () {
      if (input.fromVersion !== undefined) {
        const found = yield* versionOf(input.artifactId ?? "", input.fromVersion).pipe(Effect.mapError(() => new PublishRefused(ARTIFACT_COPY.noVersion)));
        return yield* Effect.tryPromise({
          try: async () => Promise.all((await filesIn(found.dir)).map(async (path): Promise<SourceFile> => ({ path, bytes: await readFile(join(found.dir, path)) }))),
          catch: () => new PublishRefused(ARTIFACT_COPY.failed),
        });
      }
      if ((input.path === undefined) === (input.html === undefined)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.oneSource));
      if (input.html !== undefined) {
        const bytes = Buffer.from(input.html, "utf8");
        if (bytes.byteLength > ARTIFACT_MAX_BYTES) return yield* Effect.fail(new PublishRefused(SOURCE_COPY.tooLarge));
        return [{ path: ARTIFACT_ENTRY, bytes }] satisfies SourceFile[];
      }
      const path = input.path ?? "";
      const workdir = yield* workdirFor(input.projectId, input.threadId);
      const excluded = yield* excludedFor(input.threadId);
      return yield* Effect.tryPromise({
        try: async () => readSource(workdir.path, await realpath(workdir.path), excluded, path),
        catch: (error) => new PublishRefused(error instanceof SourceRefused ? error.message : SOURCE_COPY.unreadable(path)),
      });
    });

  const publish: ArtifactsShape["publish"] = (input) =>
    Effect.gen(function* () {
      const thread = yield* Threads.get(input.threadId);
      if (Option.isNone(thread)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.failed));
      const agent: AgentId = thread.value.agent;
      const previous = input.artifactId === undefined ? Option.none<Artifact>() : yield* store.get(input.artifactId);
      if (input.artifactId !== undefined && (Option.isNone(previous) || previous.value.projectId !== input.projectId)) {
        return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      }
      const title = oneLine(input.title ?? "", ARTIFACT_TITLE_MAX);
      if (Option.isNone(previous) && title === "") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noTitle));
      const files = yield* sourceOf(input);
      const now = yield* Clock.currentTimeMillis;
      const next: Artifact = Option.isSome(previous)
        ? { ...previous.value, title: title === "" ? previous.value.title : title, agent, version: previous.value.version + 1, updatedMs: now }
        : {
            id: randomUUID(),
            projectId: input.projectId,
            threadId: input.threadId,
            kind: "page",
            title: title === "" ? UNTITLED : title,
            agent,
            version: 1,
            createdMs: now,
            updatedMs: now,
          };
      yield* Effect.tryPromise(() => writeVersion(next.id, next.version, files));
      yield* store.publish(next, oneLine(input.note ?? "", ARTIFACT_NOTE_MAX)).pipe(
        Effect.tapCause(() =>
          Effect.promise(() => rm(next.version === 1 ? join(root, next.id) : versionDir(next.id, next.version), { recursive: true, force: true }).catch(() => undefined)),
        ),
      );
      return next;
    }).pipe(
      provide,
      Effect.catchCause((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        return error instanceof PublishRefused ? Effect.fail(error) : log("a publish failed").pipe(Effect.andThen(Effect.fail(new PublishRefused(ARTIFACT_COPY.failed))));
      }),
      Effect.uninterruptible,
      publishing.withPermits(1),
    );

  const get: ArtifactsShape["get"] = (id) =>
    Effect.gen(function* () {
      const artifact = yield* db(store.get(id));
      if (Option.isNone(artifact)) return yield* fail("not-found");
      return { artifact: artifact.value, versions: yield* db(store.versions(id)) };
    });

  /** The artifact, once `version` is one of its stored ones. */
  const versionOf = (id: string, version: number | undefined) =>
    Effect.gen(function* () {
      const detail = yield* get(id);
      const n = version ?? detail.artifact.version;
      if (!detail.versions.some((v) => v.version === n)) return yield* fail("not-found");
      return { artifact: detail.artifact, version: n, dir: versionDir(id, n) };
    });

  const read: ArtifactsShape["read"] = (projectId, id, version, file) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.projectId !== projectId) return yield* fail("not-found");
      return yield* Effect.tryPromise({
        try: async (): Promise<ArtifactFiles> => {
          const files = await filesIn(found.dir);
          // Only a listed file is read, so `file` can never leave the version's folder.
          const bytes = files.includes(file) ? await readFile(join(found.dir, file)) : null;
          return { artifact: found.artifact, version: found.version, files, bytes };
        },
        catch: () => new ArtifactFailed({ reason: "storage" }),
      });
    });

  const grant: ArtifactsShape["grant"] = (id, version) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      const dir = yield* Effect.tryPromise({ try: () => realpath(found.dir), catch: () => new ArtifactFailed({ reason: "storage" }) });
      return { url: opts.renders.grantArtifact(found.artifact.projectId, dir, ARTIFACT_ENTRY) };
    });

  /** The project's own artifact, or `not-found`. */
  const owned = (projectId: string, id: string) =>
    get(id).pipe(Effect.flatMap((d) => (d.artifact.projectId === projectId ? Effect.succeed(d.artifact) : fail("not-found"))));

  const retitle: ArtifactsShape["rename"] = (projectId, id, title) =>
    Effect.gen(function* () {
      const artifact = yield* owned(projectId, id);
      const clean = oneLine(title, ARTIFACT_TITLE_MAX);
      if (clean === "") return artifact;
      yield* db(store.setTitle(id, clean));
      return { ...artifact, title: clean };
    }).pipe(publishing.withPermits(1));

  const remove: ArtifactsShape["remove"] = (projectId, id) =>
    Effect.gen(function* () {
      const artifact = yield* owned(projectId, id);
      yield* db(store.remove(id));
      // Files left by a failed removal have no row: the next boot's sweep takes them.
      yield* Effect.promise(() => rm(join(root, artifact.id), { recursive: true, force: true }).catch(() => undefined));
      return artifact;
    }).pipe(Effect.uninterruptible, publishing.withPermits(1));

  const sweep = Effect.gen(function* () {
    // The folders first: one made after this read is not looked at.
    const names = yield* Effect.promise(() => readdir(root).then((n) => n, () => [] as string[]));
    const live = yield* db(store.allIds);
    for (const name of names) {
      if (!ID.test(name) || live.has(name)) continue;
      yield* Effect.promise(() => rm(join(root, name), { recursive: true, force: true }).catch(() => undefined));
    }
  }).pipe(publishing.withPermits(1), Effect.ignore);

  return { publish, list: (projectId) => db(store.list(projectId)), get, read, grant, rename: retitle, remove, sweep };
};
