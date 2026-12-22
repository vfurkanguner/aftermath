import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { SearchFailed } from "@aftermath/contracts";
import { Context, Deferred, Effect, Exit, Scope } from "effect";
import { SqlClient } from "effect/sql";
import type { TimingRing } from "../chat/hub.js";
import { gitBinary } from "../git/binary.js";
import { gitBaseEnv } from "../git/env.js";
import { projectGitDir, worktreeGitDir, type ProjectGitCheck } from "../git/project-git-dir.js";

/** A project's path list is re-read from git when older than this. */
export const FILE_INDEX_TTL_MS = 30_000;
/** Paths kept per project; the rest are cut and the result says `filesTruncated`. */
export const FILE_INDEX_MAX_PATHS = 100_000;
/** `git ls-files` is killed after this long; the project then gives no file hits. */
export const GIT_LS_FILES_TIMEOUT_MS = 5_000;

/**
 * Review P10-M7: a worktree thread's own path list is stored like a project's, under the key
 * `worktree:<worktree id>` in `file_paths.project_id` (no foreign key there). Never searched by an
 * all-projects query; the oldest is dropped past `WORKTREE_INDEXES_MAX`, and every one is swept
 * at boot (the in-memory LRU starts empty).
 */
export const WORKTREE_INDEX_PREFIX = "worktree:";
export const WORKTREE_INDEXES_MAX = 4;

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
  readonly digest: string;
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
        const data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
        let start = 0;
        let at = data.indexOf(NUL, start);
        while (at !== -1) {
          if (at > start) seen.add(data.subarray(start, at).toString("utf8"));
          if (seen.size > FILE_INDEX_MAX_PATHS) {
            truncated = true;
            kill();
            const paths = [...seen].slice(0, FILE_INDEX_MAX_PATHS);
            const h = createHash("sha256");
            h.update("1\0");
            for (const p of paths) h.update(`${p}\0`);
            return settle(Effect.succeed({ paths, truncated, digest: h.digest("hex") }));
          }
          start = at + 1;
          at = data.indexOf(NUL, start);
        }
        rest = start === 0 ? Buffer.from(data) : Buffer.from(data.subarray(start));
      });
      child.on("close", (code) => {
        if (code === 0) {
          const paths = [...seen];
          const h = createHash("sha256");
          h.update(truncated ? "1\0" : "0\0");
          for (const p of paths) h.update(`${p}\0`);
          settle(Effect.succeed({ paths, truncated, digest: h.digest("hex") }));
        } else fail();
      });
    }),
  );

type Row = Readonly<Record<string, unknown>>;

const placeholders = (rows: number, perRow: string) => Array.from({ length: rows }, () => perRow).join(", ");

/** Replaces the project's stored paths with `listing` by difference, and stamps its state; read/diff runs outside the write lock. */
const storeListing = (projectId: string, listing: Listing, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Read and diff outside `withTransaction` so SQLite's global `BEGIN IMMEDIATE` write lock is
    // not held across up to 100k row reads and JS Set diffing when few or zero files changed.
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
    if (gone.length === 0 && added.length === 0) {
      yield* sql.unsafe(
        `INSERT INTO file_index_state (project_id, refreshed_ms, truncated) VALUES (?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET refreshed_ms = excluded.refreshed_ms, truncated = excluded.truncated`,
        [projectId, nowMs, listing.truncated ? 1 : 0],
      );
      return;
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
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
  /**
   * Review P10-M7: the same for the worktree of `threadId` (a worktree chat's or a card's), listed
   * in the worktree itself and checked with `worktreeGitDir`. `null` when the thread has no active
   * worktree; otherwise the index key its paths are stored under and the worktree's project.
   */
  readonly ensureFreshWorktree: (
    threadId: string,
  ) => Effect.Effect<
    { readonly key: string; readonly projectId: string; readonly truncated: boolean } | null,
    SearchFailed
  >;
  /** Drops every stored worktree listing (at boot: none is in the in-memory LRU yet). */
  readonly sweepWorktrees: () => Effect.Effect<void, SearchFailed>;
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
  /** Digest of the last listing stored in SQLite per key; unchanged refreshes skip 100k-row SQLite scan/diff. */
  const lastDigest = new Map<string, string>();

  /** Worktree index keys, least recently searched first (review P10-M7). */
  const worktreeKeys: Array<string> = [];

  /**
   * Review m-4: a worktree listing evicted from `worktreeKeys` while its refresh was running is
   * skipped by the eviction loop (its rows are still being written); once that refresh settles,
   * its rows and state are dropped here, so at most `WORKTREE_INDEXES_MAX` listings stay stored.
   */
  const dropIfEvicted = (key: string) =>
    key.startsWith(WORKTREE_INDEX_PREFIX) && !worktreeKeys.includes(key)
      ? Effect.sync(() => {
          failedAt.delete(key);
          lastDigest.delete(key);
        }).pipe(
          Effect.andThen(clearProject(key).pipe(withDb)),
          Effect.catchCause(() => Effect.void),
        )
      : Effect.void;

  const refresh = (projectId: string, root: string, gitCheck: () => ProjectGitCheck) =>
    Effect.gen(function* () {
      const started = performance.now();
      const check = gitCheck();
      const listing = check.ok ? yield* Effect.exit(listFiles(root)) : Exit.fail(new SearchFailed({ reason: "git" }));
      if (Exit.isFailure(listing)) {
        failedAt.set(projectId, Date.now());
        lastDigest.delete(projectId);
        yield* toDbFailure(clearProject(projectId).pipe(withDb));
        timing.record(performance.now() - started);
        return yield* Effect.fail(new SearchFailed({ reason: "git" }));
      }
      failedAt.delete(projectId);
      if (lastDigest.get(projectId) === listing.value.digest) {
        yield* toDbFailure(
          SqlClient.SqlClient.pipe(
            Effect.flatMap((sql) =>
              sql.unsafe(
                `INSERT INTO file_index_state (project_id, refreshed_ms, truncated) VALUES (?, ?, ?)
                  ON CONFLICT(project_id) DO UPDATE SET refreshed_ms = excluded.refreshed_ms, truncated = excluded.truncated`,
                [projectId, Date.now(), listing.value.truncated ? 1 : 0],
              ),
            ),
            withDb,
          ),
        );
      } else {
        yield* toDbFailure(storeListing(projectId, listing.value, Date.now()).pipe(withDb));
        lastDigest.set(projectId, listing.value.digest);
      }
      timing.record(performance.now() - started);
      return { truncated: listing.value.truncated };
    });

  /**
   * `projectId` here is the index key (a project id, or a `worktree:` key); `row` holds the
   * listing root and the key's stored state.
   */
  const ensureKey = (projectId: string, row: Row, gitCheck: () => ProjectGitCheck) =>
    Effect.gen(function* () {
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
      yield* refresh(projectId, String(row.root), gitCheck).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.sync(() => inflight.delete(projectId)).pipe(
            Effect.andThen(dropIfEvicted(projectId)),
            Effect.andThen(Deferred.done(done, exit)),
          ),
        ),
        Effect.forkIn(scope),
      );
      return yield* Deferred.await(done);
    });

  const ensureFresh: FileIndexShape["ensureFresh"] = (projectId) =>
    Effect.gen(function* () {
      const running = inflight.get(projectId);
      if (running !== undefined) return yield* Deferred.await(running);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<Row & { readonly kind?: string | null }>(
        `SELECT p.path AS root, p.kind AS kind, s.refreshed_ms, s.truncated
          FROM projects p LEFT JOIN file_index_state s ON s.project_id = p.id WHERE p.id = ?`,
        [projectId],
      );
      const row = rows[0];
      if (row === undefined || row.kind === "general") return { truncated: false };
      const root = String(row.root);
      return yield* ensureKey(projectId, row, () => projectGitDir(root));
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  const ensureFreshWorktree: FileIndexShape["ensureFreshWorktree"] = (threadId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const found = yield* sql.unsafe<Row>(
        `SELECT w.id AS worktree_id, w.path AS root, p.path AS project_root, p.id AS project_id
          FROM worktrees w JOIN projects p ON p.id = w.project_id
          WHERE w.thread_id = ? AND w.state = 'active'`,
        [threadId],
      );
      const wt = found[0];
      if (wt === undefined) return null;
      const key = `${WORKTREE_INDEX_PREFIX}${String(wt.worktree_id)}`;
      const projectId = String(wt.project_id);
      const root = String(wt.root);
      const projectRoot = String(wt.project_root);
      // Most recent last; the oldest listing past the cap is dropped (rows and state).
      const at = worktreeKeys.indexOf(key);
      if (at !== -1) worktreeKeys.splice(at, 1);
      worktreeKeys.push(key);
      while (worktreeKeys.length > WORKTREE_INDEXES_MAX) {
        const evicted = worktreeKeys.shift();
        if (evicted !== undefined && !inflight.has(evicted)) {
          failedAt.delete(evicted);
          lastDigest.delete(evicted);
          yield* clearProject(evicted);
        }
      }
      const state = yield* sql.unsafe<Row>(
        `SELECT refreshed_ms, truncated FROM file_index_state WHERE project_id = ?`,
        [key],
      );
      const row: Row = { root, refreshed_ms: state[0]?.refreshed_ms ?? null, truncated: state[0]?.truncated ?? 0 };
      const listed = inflight.get(key);
      const result =
        listed !== undefined
          ? yield* Deferred.await(listed)
          : yield* ensureKey(key, row, () => worktreeGitDir(projectRoot, root));
      return { key, projectId, truncated: result.truncated };
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  const sweepWorktrees: FileIndexShape["sweepWorktrees"] = () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const like = `${WORKTREE_INDEX_PREFIX}%`;
      for (const k of lastDigest.keys()) {
        if (k.startsWith(WORKTREE_INDEX_PREFIX)) lastDigest.delete(k);
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(`DELETE FROM file_paths WHERE project_id LIKE ?`, [like]);
          yield* sql.unsafe(`DELETE FROM file_index_state WHERE project_id LIKE ?`, [like]);
        }),
      );
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  const projectIds: FileIndexShape["projectIds"] = () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<Row>(`SELECT id FROM projects WHERE kind != 'general'`);
      return rows.map((row) => String(row.id));
    }).pipe(
      Effect.catchTag("SqlError", () => Effect.fail(new SearchFailed({ reason: "db" }))),
      withDb,
    );

  return { ensureFresh, ensureFreshWorktree, sweepWorktrees, projectIds };
};
