import { spawn } from "node:child_process";
import { SearchFailed } from "@aftermath/contracts";
import { Context, Deferred, Effect, Exit, Scope } from "effect";
import { SqlClient } from "effect/sql";
import type { TimingRing } from "../chat/hub.js";
import { gitBinary } from "../git/binary.js";
import { gitBaseEnv } from "../git/env.js";
import { projectGitDir } from "../git/project-git-dir.js";

/** A project's path list is re-read from git when older than this. */
export const FILE_INDEX_TTL_MS = 30_000;
/** Paths kept per project; the rest are cut and the result says `filesTruncated`. */
export const FILE_INDEX_MAX_PATHS = 100_000;
/** `git ls-files` is killed after this long; the project then gives no file hits. */
export const GIT_LS_FILES_TIMEOUT_MS = 5_000;

/** Rows per multi-row statement (two parameters each), well under SQLite's variable limit. */
const WRITE_BATCH = 400;
const NUL = 0;
const KILL_SIGNAL = "SIGKILL";

/**
 * Read-only listing in a repository the owner (or an agent) controls: no hooks, no fsmonitor
 * daemon, no auto-gc, no split or sparse index write, no submodule recursion, no optional locks.
 */
const LS_FILES_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "core.splitIndex=false",
  "-c",
  "index.sparse=false",
  "-c",
  "submodule.recurse=false",
] as const;
const LS_FILES_ARGS = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"] as const;

interface Listing {
  readonly paths: ReadonlyArray<string>;
  readonly truncated: boolean;
}

/**
 * `git ls-files -z` in `root`, streamed: NUL-separated (a path may hold a newline), duplicates
 * (unmerged stages) dropped, stopped and killed once `FILE_INDEX_MAX_PATHS + 1` paths are seen
 * (`truncated`), killed after `GIT_LS_FILES_TIMEOUT_MS`. Fails on a timeout, a missing git or a
 * non-zero exit. Interrupting it kills the child.
 */
const listFiles = (root: string): Effect.Effect<Listing, SearchFailed> =>
  Effect.flatMap(gitBinary, (git) =>
    Effect.callback<Listing, SearchFailed>((resume, signal) => {
      const seen = new Set<string>();
      let rest: Buffer = Buffer.alloc(0);
      let truncated = false;
      let settled = false;
      const child = spawn(git, ["-C", root, ...LS_FILES_FLAGS, ...LS_FILES_ARGS], {
        cwd: root,
        env: { ...gitBaseEnv(), GIT_OPTIONAL_LOCKS: "0" },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const settle = (result: Effect.Effect<Listing, SearchFailed>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resume(result);
      };
      const kill = () => {
        try {
          child.kill(KILL_SIGNAL);
        } catch {
          // Already gone.
        }
      };
      const fail = () => {
        kill();
        settle(Effect.fail(new SearchFailed({ reason: "git" })));
      };
      const timer = setTimeout(fail, GIT_LS_FILES_TIMEOUT_MS);
      const onAbort = () => {
        kill();
        settled = true;
        clearTimeout(timer);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", fail);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        let data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
        let at = data.indexOf(NUL);
        while (at !== -1) {
          if (at > 0) seen.add(data.subarray(0, at).toString("utf8"));
          if (seen.size > FILE_INDEX_MAX_PATHS) {
            truncated = true;
            kill();
            return settle(Effect.succeed({ paths: [...seen].slice(0, FILE_INDEX_MAX_PATHS), truncated }));
          }
          data = data.subarray(at + 1);
          at = data.indexOf(NUL);
        }
        rest = Buffer.from(data);
      });
      child.on("close", (code) => {
        if (code === 0) settle(Effect.succeed({ paths: [...seen], truncated }));
        else fail();
      });
    }),
  );

type Row = Readonly<Record<string, unknown>>;

const placeholders = (rows: number, perRow: string) => Array.from({ length: rows }, () => perRow).join(", ");

/** Replaces the project's stored paths with `listing` by difference, and stamps its state; one transaction. */
const storeListing = (projectId: string, listing: Listing, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* sql.unsafe<Row>(`SELECT rowid, path FROM file_paths WHERE project_id = ?`, [projectId]);
        const next = new Set(listing.paths);
        const have = new Set<string>();
        const gone: Array<number> = [];
        for (const row of existing) {
          const path = String(row.path);
          have.add(path);
          if (!next.has(path)) gone.push(Number(row.rowid));
        }
        const added = listing.paths.filter((path) => !have.has(path));
        for (let i = 0; i < gone.length; i += WRITE_BATCH) {
          const batch = gone.slice(i, i + WRITE_BATCH);
          yield* sql.unsafe(`DELETE FROM file_paths WHERE rowid IN (${placeholders(batch.length, "?")})`, batch);
        }
        for (let i = 0; i < added.length; i += WRITE_BATCH) {
          const batch = added.slice(i, i + WRITE_BATCH);
          yield* sql.unsafe(
            `INSERT INTO file_paths (project_id, path) VALUES ${placeholders(batch.length, "(?, ?)")}`,
            batch.flatMap((path) => [projectId, path]),
          );
        }
        yield* sql.unsafe(
          `INSERT INTO file_index_state (project_id, refreshed_ms, truncated) VALUES (?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET refreshed_ms = excluded.refreshed_ms, truncated = excluded.truncated`,
          [projectId, nowMs, listing.truncated ? 1 : 0],
        );
      }),
    );
  });

/** A project whose listing failed keeps no paths (no stale hits) and no state. */
const clearProject = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(`DELETE FROM file_paths WHERE project_id = ?`, [projectId]);
        yield* sql.unsafe(`DELETE FROM file_index_state WHERE project_id = ?`, [projectId]);
      }),
    );
  });

export interface FileIndexShape {
  /**
   * Makes the project's path list at most `FILE_INDEX_TTL_MS` old, running `git ls-files` when it
   * is not; one refresh per project at a time (concurrent callers await it). An unknown project
   * succeeds with nothing. Fails `SearchFailed{git}` when the project is no trustworthy repository
   * or git fails (remembered for `FILE_INDEX_TTL_MS`, so a failing git is not re-run per
   * keystroke), `SearchFailed{db}` on a database error.
   */
  readonly ensureFresh: (projectId: string) => Effect.Effect<{ readonly truncated: boolean }, SearchFailed>;
  /** Every project id (for an all-projects file search). */
  readonly projectIds: () => Effect.Effect<ReadonlyArray<string>, SearchFailed>;
}

const toDbFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catchCause(() => Effect.fail(new SearchFailed({ reason: "db" }))));

/** The file index of one server: refresh fibers live in `scope`, timings go to `timing`. */
export const makeFileIndex = (
  scope: Scope.Scope,
  db: Context.Context<SqlClient.SqlClient>,
  timing: TimingRing,
): FileIndexShape => {
  const withDb = Effect.provideContext(db);
  const inflight = new Map<string, Deferred.Deferred<{ readonly truncated: boolean }, SearchFailed>>();
  /** Projects whose last listing failed, and when. */
  const failedAt = new Map<string, number>();

  const refresh = (projectId: string, root: string) =>
    Effect.gen(function* () {
      const started = performance.now();
      const check = projectGitDir(root);
      const listing = check.ok ? yield* Effect.exit(listFiles(root)) : Exit.fail(new SearchFailed({ reason: "git" }));
      if (Exit.isFailure(listing)) {
        failedAt.set(projectId, Date.now());
        yield* toDbFailure(clearProject(projectId).pipe(withDb));
        timing.record(performance.now() - started);
        return yield* Effect.fail(new SearchFailed({ reason: "git" }));
      }
      failedAt.delete(projectId);
      yield* toDbFailure(storeListing(projectId, listing.value, Date.now()).pipe(withDb));
      timing.record(performance.now() - started);
      return { truncated: listing.value.truncated };
    });

  const ensureFresh: FileIndexShape["ensureFresh"] = (projectId) =>
    Effect.gen(function* () {
      const running = inflight.get(projectId);
      if (running !== undefined) return yield* Deferred.await(running);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<Row>(
        `SELECT p.path AS root, s.refreshed_ms, s.truncated
          FROM projects p LEFT JOIN file_index_state s ON s.project_id = p.id WHERE p.id = ?`,
        [projectId],
      );
      const row = rows[0];
      if (row === undefined) return { truncated: false };
      const now = Date.now();
      const failed = failedAt.get(projectId);
      if (failed !== undefined && now - failed < FILE_INDEX_TTL_MS) {
        return yield* Effect.fail(new SearchFailed({ reason: "git" }));
      }
      const refreshedMs = row.refreshed_ms === null || row.refreshed_ms === undefined ? null : Number(row.refreshed_ms);
      if (refreshedMs !== null && now - refreshedMs < FILE_INDEX_TTL_MS) {
        return { truncated: Number(row.truncated) === 1 };
      }
      // Checked again after the read, and claimed in the same step: another caller may have
      // started the refresh meanwhile, and two callers can never both fork one.
      const fresh = Deferred.makeUnsafe<{ readonly truncated: boolean }, SearchFailed>();
      const claim = yield* Effect.sync(() => {
        const running = inflight.get(projectId);
        if (running !== undefined) return { owner: false as const, done: running };
        inflight.set(projectId, fresh);
        return { owner: true as const, done: fresh };
      });
      if (!claim.owner) return yield* Deferred.await(claim.done);
      const done = claim.done;
      // In the service scope: a caller interrupted by a newer query never kills the refresh.
      yield* refresh(projectId, String(row.root)).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.sync(() => inflight.delete(projectId)).pipe(Effect.andThen(Deferred.done(done, exit))),
        ),
        Effect.forkIn(scope),
      );
      return yield* Deferred.await(done);
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  const projectIds: FileIndexShape["projectIds"] = () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<Row>(`SELECT id FROM projects`);
      return rows.map((row) => String(row.id));
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  return { ensureFresh, projectIds };
};
